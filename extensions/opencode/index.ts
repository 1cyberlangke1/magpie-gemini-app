import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refreshNativeCredential as defaultRefreshNativeCredential } from '../../native-wire/oauth-loopback.ts';
import { PROVIDER_ID, mergeOpenCodeConfig, filterOpenCodeModels, type OpenCodeConfig } from './models.ts';
import {
  computeExpiresAtMs,
  createOpenCodeAuthHook,
  formatSubscriptionPlan,
  resolveOAuthConfig,
  type KnownAccountHandle,
  type OpenCodeAuthHookDeps,
  type OpenCodeAuthClient,
  type StoredAuthRecord,
} from './auth.ts';
import { parseMagpiePackageOptions } from './options.ts';
import { createMagpieToolAuth, type MagpieToolAuthClient } from './tool-auth.ts';
import { createMagpiePluginToolHook, type MagpieToolHandlerDeps } from './tool-hook.ts';
import { ContinuationCache, DEFAULT_CONTINUATION_IDLE_TTL_MS, resolvePrefixCacheTtlEnv } from '../../src/gateway/continuation-cache.ts';
import { createConversationAutoCleanup, type AutoCleanupTokenProvider, type ConversationAutoCleanup } from '../../src/gateway/conversation-auto-cleanup.ts';
import { clearAllNativeConversations, listAllNativeConversations } from '../../src/gateway/native-conversation-cleanup.ts';
import { isInTestRunner, resolveContinuationStore } from '../../src/gateway/continuation-store.ts';
import {
  fetchGoogleHistory,
  fetchGoogleMemory,
  fetchGoogleWatermark,
  updateGoogleHistory,
  updateGoogleMemory,
  updateGoogleWatermark,
} from '../../src/gateway/subscription.ts';
import { acceptGoogleMainTerms } from '../../src/gateway/terms.ts';
import {
  startPageServer,
  type PageAccountConversationsResult,
  type PageAccountPrivacyAdapter,
  type PageAccountPrivacyEntry,
  type PageAccountPrivacyStatus,
  type PageClearConversationsResult,
  type RunningPageServer,
} from './page-server.ts';

// 输入：插件宿主注入的 client；输出：插件工厂消费的输入视图；预期：缺失时按 undefined 处理。
export interface OpenCodePluginInput {
  client?: (OpenCodeAuthClient & MagpieToolAuthClient) | undefined;
}

export interface GeminiAppOpenCodePluginDeps extends OpenCodeAuthHookDeps {
  toolDeps?: MagpieToolHandlerDeps | undefined;
  accountPrivacy?: PageAccountPrivacyAdapter | undefined;
  startPageServer?: boolean | undefined;
  pageDir?: string | undefined;
  pagePort?: number | undefined;
  onPageServerReady?: ((server: RunningPageServer) => void) | undefined;
  outputLimit?: number | string | undefined;
  modelOutputLimits?: Record<string, number | string> | string | undefined;
}

function isAuthRetryableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; code?: unknown };
  return e.status === 401 || e.code === 'NATIVE_AUTH_REJECTED' || e.code === 'NATIVE_PERMISSION_OR_AUTH';
}

function extractSafePrivacyErrorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code)) return code;
  }
  return 'PRIVACY_RPC_FAILED';
}

interface PrivacyAccountTarget {
  accountId: string;
  accountLabel: string;
  plan: string | null;
  getAccessToken: (forceRefresh?: boolean) => Promise<string>;
}

function resolveMagpiePluginAuthPath(env: NodeJS.ProcessEnv | undefined): string | null {
  const explicit = env?.MAGPIE_PLUGIN_AUTH_PATH?.trim();
  if (explicit) return explicit;
  if (isInTestRunner()) return null;
  const xdg = env?.XDG_CONFIG_HOME?.trim() || process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) {
    const candidate = path.join(xdg, 'magpie', 'plugin-auth.json');
    if (fs.existsSync(candidate)) return candidate;
  }
  const home = os.homedir();
  if (home) {
    const candidate = path.join(home, '.config', 'magpie', 'plugin-auth.json');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function readMagpiePluginAuthRecords(env?: NodeJS.ProcessEnv): StoredAuthRecord[] {
  const filePath = resolveMagpiePluginAuthPath(env);
  if (!filePath) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const records: StoredAuthRecord[] = [];
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (key !== PROVIDER_ID && !key.startsWith(`${PROVIDER_ID}#`)) continue;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const rec = value as StoredAuthRecord;
      if (rec.type === 'oauth' && typeof rec.refresh === 'string' && rec.refresh) {
        records.push(rec);
      }
    }
    return records;
  } catch {
    return [];
  }
}

function createDefaultPageAccountPrivacyAdapter(
  client: MagpieToolAuthClient | undefined,
  env: NodeJS.ProcessEnv | undefined,
  listKnownAccounts: () => KnownAccountHandle[],
  sharedCache: ContinuationCache,
  conversationAutoCleanup?: ConversationAutoCleanup,
  acceptTerms: boolean = true,
): PageAccountPrivacyAdapter & { getAccessTokenByAccountId: AutoCleanupTokenProvider } {
  const authManager = client ? createMagpieToolAuth(client, { env }) : null;
  const diskTokenCache = new Map<string, { access: string; refresh: string; expires: number }>();

  const collectTargets = async (): Promise<PrivacyAccountTarget[]> => {
    const byId = new Map<string, PrivacyAccountTarget>();
    const seenLabels = new Set<string>();
    const addTarget = (target: PrivacyAccountTarget): void => {
      if (byId.has(target.accountId)) return;
      if (target.accountLabel && seenLabels.has(target.accountLabel.toLowerCase())) return;
      byId.set(target.accountId, target);
      if (target.accountLabel) {
        seenLabels.add(target.accountLabel.toLowerCase());
      }
    };

    for (const handle of listKnownAccounts()) {
      const plan = formatSubscriptionPlan(handle.subscriptionTier) || null;
      addTarget({
        accountId: handle.accountKey,
        accountLabel: handle.accountLabel,
        plan,
        getAccessToken: handle.getAccessToken,
      });
    }

    for (const rec of readMagpiePluginAuthRecords(env)) {
      const refresh = typeof rec.refresh === 'string' ? rec.refresh : '';
      if (!refresh) continue;
      const rawLabel =
        (typeof rec.accountId === 'string' && rec.accountId.trim()) ||
        (typeof (rec as { accountEmail?: unknown }).accountEmail === 'string' &&
          String((rec as { accountEmail?: unknown }).accountEmail).trim()) ||
        '';
      const identityKey = rawLabel ? `acct:${rawLabel.toLowerCase()}` : `ref:${refresh}`;
      const accountId = crypto.createHash('sha256').update(identityKey).digest('hex').slice(0, 24);
      const plan = formatSubscriptionPlan(rec.subscriptionTier) || null;
      const initialAccess = typeof rec.access === 'string' ? rec.access : '';
      const initialExpires = typeof rec.expires === 'number' && Number.isFinite(rec.expires) ? rec.expires : 0;
      addTarget({
        accountId,
        accountLabel: rawLabel || accountId.slice(0, 8),
        plan,
        async getAccessToken(forceRefresh = false): Promise<string> {
          const cached = diskTokenCache.get(accountId);
          const curAccess = cached?.access || initialAccess;
          const curRefresh = cached?.refresh || refresh;
          const curExpires = cached ? cached.expires : initialExpires;
          if (!forceRefresh && curAccess && curExpires > Date.now() + 5_000) {
            return curAccess;
          }
          const config = resolveOAuthConfig({ env });
          const refreshed = await defaultRefreshNativeCredential(config, curRefresh);
          if (!refreshed.accessToken) {
            throw Object.assign(new Error('OAuth refresh failed'), { code: 'OAUTH_REFRESH_FAILED', status: 401 });
          }
          const next = {
            access: refreshed.accessToken,
            refresh: refreshed.refreshToken || curRefresh,
            expires: computeExpiresAtMs(refreshed.expiresInSeconds),
          };
          diskTokenCache.set(accountId, next);
          return next.access;
        },
      });
    }
    if (authManager) {
      try {
        const cred = await authManager.getValidCredential();
        const rawLabel =
          (typeof cred.accountId === 'string' && cred.accountId.trim()) ||
          (typeof cred.accountEmail === 'string' && cred.accountEmail.trim()) ||
          '';
        const identityKey = rawLabel ? `acct:${rawLabel.toLowerCase()}` : `ref:${cred.refresh}`;
        const accountId = crypto.createHash('sha256').update(identityKey).digest('hex').slice(0, 24);
        const alreadyKnown = byId.has(accountId) || (rawLabel.length > 0 && seenLabels.has(rawLabel.toLowerCase()));
        if (!alreadyKnown) {
          const plan = formatSubscriptionPlan(cred.subscriptionTier) || null;
          byId.set(accountId, {
            accountId,
            accountLabel: rawLabel || accountId.slice(0, 8),
            plan,
            async getAccessToken(forceRefresh = false): Promise<string> {
              const resolved = await authManager.getValidCredential({ forceRefresh });
              return resolved.access;
            },
          });
        }
      } catch (err) {
        const code = extractSafePrivacyErrorCode(err);
        if (code !== 'ACCOUNT_LOGIN_REQUIRED' && code !== 'NATIVE_CREDENTIAL_REQUIRED' && byId.size === 0) {
          throw err;
        }
      }
    }
    return [...byId.values()];
  };

  const withTargetToken = async <T>(target: PrivacyAccountTarget, fn: (accessToken: string) => Promise<T>): Promise<T> => {
    const token = await target.getAccessToken(false);
    try {
      return await fn(token);
    } catch (err) {
      if (!isAuthRetryableError(err)) throw err;
      const refreshed = await target.getAccessToken(true);
      return fn(refreshed);
    }
  };

  const readAccountEntry = async (target: PrivacyAccountTarget): Promise<PageAccountPrivacyEntry> => {
    const readOne = async (
      reader: (token: string) => Promise<boolean | null>,
    ): Promise<{ value: boolean | null; error: string | null }> => {
      try {
        return { value: await withTargetToken(target, reader), error: null };
      } catch (err) {
        return { value: null, error: extractSafePrivacyErrorCode(err) };
      }
    };
    const [historyRes, memoryRes, watermarkRes] = await Promise.all([
      readOne((token) => fetchGoogleHistory(token)),
      readOne((token) => fetchGoogleMemory(token)),
      readOne((token) => fetchGoogleWatermark(token)),
    ]);
    return {
      accountId: target.accountId,
      accountLabel: target.accountLabel,
      ...(target.plan ? { plan: target.plan } : {}),
      history: historyRes.value,
      memory: memoryRes.value,
      watermark: watermarkRes.value,
      ...(historyRes.error ? { historyError: historyRes.error } : {}),
      ...(memoryRes.error ? { memoryError: memoryRes.error } : {}),
      ...(watermarkRes.error ? { watermarkError: watermarkRes.error } : {}),
    };
  };

  const getStatus = async (): Promise<PageAccountPrivacyStatus> => {
    const targets = await collectTargets();
    if (targets.length === 0) {
      return { signedIn: false, accounts: [] };
    }
    const accounts = await Promise.all(targets.map((target) => readAccountEntry(target)));
    return { signedIn: true, accounts };
  };

  const resolveWriteTarget = async (accountId?: string): Promise<PrivacyAccountTarget> => {
    const targets = await collectTargets();
    if (targets.length === 0) {
      throw Object.assign(new Error('No signed-in Google account'), { code: 'ACCOUNT_LOGIN_REQUIRED', status: 401 });
    }
    if (accountId) {
      const matched = targets.find((t) => t.accountId === accountId);
      if (!matched) {
        throw Object.assign(new Error('Account not found'), { code: 'ACCOUNT_NOT_FOUND', status: 404 });
      }
      return matched;
    }
    if (targets.length === 1) {
      return targets[0] as PrivacyAccountTarget;
    }
    throw Object.assign(new Error('Multiple accounts are signed in; accountId is required'), {
      code: 'ACCOUNT_ID_REQUIRED',
      status: 400,
    });
  };

  const getAccessTokenByAccountId: AutoCleanupTokenProvider = async (accountId, opts) => {
    const targets = await collectTargets();
    const matched = targets.find((t) => t.accountId === accountId) ?? (targets.length === 1 ? targets[0] : undefined);
    if (!matched) return null;
    try {
      return await matched.getAccessToken(Boolean(opts?.forceRefresh));
    } catch {
      return null;
    }
  };

  const tryAcceptTerms = async (accessToken: string): Promise<boolean> => {
    if (!acceptTerms) return false;
    try {
      await acceptGoogleMainTerms(accessToken);
      return true;
    } catch {
      return false;
    }
  };

  return {
    getStatus,
    getAccessTokenByAccountId,
    async setHistory(enabled: boolean, accountId?: string): Promise<PageAccountPrivacyStatus> {
      const target = await resolveWriteTarget(accountId);
      await withTargetToken(target, (token) => updateGoogleHistory(token, enabled));
      return getStatus();
    },
    async setMemory(enabled: boolean, accountId?: string): Promise<PageAccountPrivacyStatus> {
      const target = await resolveWriteTarget(accountId);
      await withTargetToken(target, (token) => updateGoogleMemory(token, enabled));
      return getStatus();
    },
    async setWatermark(enabled: boolean, accountId?: string): Promise<PageAccountPrivacyStatus> {
      const target = await resolveWriteTarget(accountId);
      await withTargetToken(target, (token) => updateGoogleWatermark(token, enabled));
      return getStatus();
    },
    async listConversations(accountId?: string): Promise<PageAccountConversationsResult> {
      const target = await resolveWriteTarget(accountId);
      let token = await target.getAccessToken(false);
      let listed = await listAllNativeConversations(token);
      if (!listed.ok && listed.code === 'CLEANUP_AUTH_REJECTED') {
        token = await target.getAccessToken(true);
        listed = await listAllNativeConversations(token);
      }
      if (!listed.ok && listed.code === 'CLEANUP_TOS_REQUIRED') {
        if (await tryAcceptTerms(token)) {
          listed = await listAllNativeConversations(token);
        }
      }
      if (!listed.ok) {
        throw Object.assign(new Error(listed.code || 'LIST_CONVERSATIONS_FAILED'), {
          code: listed.code || 'LIST_CONVERSATIONS_FAILED',
          status: listed.code === 'CLEANUP_AUTH_REJECTED' ? 401 : 502,
        });
      }
      return {
        accountId: target.accountId,
        accountLabel: target.accountLabel,
        conversations: listed.conversations,
        truncated: listed.truncated,
      };
    },
    async clearAllConversations(accountId?: string): Promise<PageClearConversationsResult> {
      const target = await resolveWriteTarget(accountId);
      const excludeIds = sharedCache.getLeasedConversationIds(target.accountId);
      // Evict idle cached handles and cancel pending auto-cleanup for this account upfront
      // so concurrent requests cannot hit a conversation being deleted and no duplicate delete RPCs fire.
      sharedCache.evictAccount(target.accountId, { notifyRetire: false });
      conversationAutoCleanup?.removeAccount(target.accountId);
      const result = await clearAllNativeConversations({
        getAccessToken: (forceRefresh) => target.getAccessToken(Boolean(forceRefresh)),
        onTermsRequired: acceptTerms ? tryAcceptTerms : undefined,
        excludeIds,
      });
      return {
        ...result,
        accountId: target.accountId,
      };
    },
  };
}

// 输入：可选依赖覆盖（测试注入）；输出：Magpie/OpenCode 插件函数；预期：deps 可覆盖默认 auth/tool 依赖。
export function createGeminiAppOpenCodePlugin(deps: GeminiAppOpenCodePluginDeps = {}) {
  return function GeminiAppOpenCodePlugin(
    input: OpenCodePluginInput | null | undefined = {},
    packageOptions?: unknown,
  ) {
    const {
      toolDeps,
      accountPrivacy: accountPrivacyOpt,
      startPageServer: startPageServerOpt,
      pageDir,
      pagePort,
      onPageServerReady,
      ...authDeps
    } = deps;
    const parsedOptions = parseMagpiePackageOptions(packageOptions, authDeps.env);
    const defaultModel =
      parsedOptions.defaultModel !== 'auto' ? parsedOptions.defaultModel : toolDeps?.defaultModel;
    const effectivePrefixCache = authDeps.prefixCache ?? parsedOptions.prefixCache;
    const effectiveMaxEntries = authDeps.prefixCacheMaxEntries ?? parsedOptions.prefixCacheMaxEntries;
    const effectiveMaxTurnsEnabled = authDeps.maxTurnsEnabled ?? parsedOptions.maxTurnsEnabled;
    const effectiveMaxTurnsPerConversation = effectiveMaxTurnsEnabled
      ? (authDeps.maxTurnsPerConversation ?? parsedOptions.maxTurnsPerConversation)
      : Number.POSITIVE_INFINITY;
    const effectiveAutoDeleteIdle = authDeps.autoDeleteIdleEnabled ?? parsedOptions.autoDeleteIdleEnabled;
    const effectiveAutoDeleteIdleHours = authDeps.autoDeleteIdleHours ?? parsedOptions.autoDeleteIdleHours;
    const envPrefixTtl = resolvePrefixCacheTtlEnv(authDeps.env ?? process.env);
    const effectiveIdleTtlMs = envPrefixTtl.idleTtlMs ?? (
      effectiveAutoDeleteIdle
        ? effectiveAutoDeleteIdleHours * 60 * 60 * 1000
        : DEFAULT_CONTINUATION_IDLE_TTL_MS
    );
    const sharedStore = resolveContinuationStore({
      continuationCache: authDeps.continuationCache,
      prefixCacheStore: authDeps.prefixCacheStore,
      prefixCachePersist: authDeps.prefixCachePersist,
      env: authDeps.env,
    });
    let sharedCacheRef: ContinuationCache | null = authDeps.continuationCache ?? null;
    const conversationAutoCleanup = authDeps.conversationAutoCleanup ?? createConversationAutoCleanup({
      enabled: effectiveAutoDeleteIdle,
      isActiveConvId: (accountId, convId) => sharedCacheRef?.hasActiveConversation(accountId, convId) ?? false,
    });
    const sharedCache = authDeps.continuationCache ?? new ContinuationCache({
      maxEntries: effectiveMaxEntries,
      maxEntriesPerOwner: effectiveMaxEntries,
      idleTtlMs: effectiveIdleTtlMs,
      ...(envPrefixTtl.maxAgeMs !== undefined ? { maxAgeMs: envPrefixTtl.maxAgeMs } : {}),
      maxTurnsPerConversation: effectiveMaxTurnsPerConversation,
      ...(sharedStore ? { store: sharedStore } : {}),
      onRetire: ({ accountId, conversationId }) => {
        if (effectiveAutoDeleteIdle) {
          conversationAutoCleanup.enqueue(accountId, conversationId);
        }
      },
    });
    sharedCacheRef = sharedCache;

    const shouldStartPageServer =
      startPageServerOpt === true ||
      (startPageServerOpt !== false && !isInTestRunner());

    let resolveCleanupToken: AutoCleanupTokenProvider = authDeps.getCleanupAccessToken ?? (() => Promise.resolve(null));
    const effectiveAcceptTerms = authDeps.acceptTerms ?? parsedOptions.acceptTerms;
    const { auth, getSubscriptionTier, resolveAccountLabel, listKnownAccounts, registerKnownAccount } = createOpenCodeAuthHook({
      client: input?.client,
      ...authDeps,
      acceptTerms: effectiveAcceptTerms,
      prefixCache: effectivePrefixCache,
      prefixCacheMaxEntries: effectiveMaxEntries,
      continuationCache: sharedCache,
      conversationAutoCleanup,
      getCleanupAccessToken: (accountId, opts) => (
        resolveCleanupToken(accountId, opts)
      ),
      streamThoughts: authDeps.streamThoughts ?? parsedOptions.streamThoughts,
      timeoutMs: authDeps.timeoutMs ?? parsedOptions.timeoutMs,
    });
    const defaultPrivacyAdapter = createDefaultPageAccountPrivacyAdapter(
      input?.client,
      authDeps.env,
      listKnownAccounts,
      sharedCache,
      conversationAutoCleanup,
      effectiveAcceptTerms,
    );
    if (!authDeps.getCleanupAccessToken) {
      resolveCleanupToken = defaultPrivacyAdapter.getAccessTokenByAccountId;
    }
    const tool = createMagpiePluginToolHook({
      client: input?.client,
      deps: toolDeps,
      ...(defaultModel ? { defaultModel } : {}),
      tools: parsedOptions.tools,
    });

    return (async () => {
      if (shouldStartPageServer) {
        const launchPageServer = async (): Promise<void> => {
          try {
            const accountPrivacy = accountPrivacyOpt ?? defaultPrivacyAdapter;
            const server = await startPageServer({
              cache: sharedCache,
              isPrefixCacheEnabled: () => effectivePrefixCache,
              resolveAccountLabel,
              accountPrivacy,
              port: pagePort ?? parsedOptions.pagePort,
              ...(pageDir ? { pageDir } : {}),
            });
            onPageServerReady?.(server);
            if (!isInTestRunner()) {
              process.stdin.once('end', () => {
                void conversationAutoCleanup.flush({
                  getAccessToken: (accountId, opts) => (
                    resolveCleanupToken(accountId, opts)
                  ),
                });
                void server.close();
              });
            }
          } catch {
            // Best-effort local UI service; never fail plugin load if loopback bind or runtime file write fails.
          }
        };
        if (onPageServerReady) {
          await launchPageServer();
        } else {
          void launchPageServer();
        }
      }

      return {
      config(cfg: OpenCodeConfig) {
        mergeOpenCodeConfig(cfg, {
          env: authDeps.env,
          depsOptions: {
            outputLimit: deps.outputLimit,
            modelOutputLimits: deps.modelOutputLimits,
          },
        });
        return Promise.resolve();
      },
      auth,
      provider: {
        id: PROVIDER_ID,
        models(
          provider: { models?: Record<string, unknown> | undefined } | null | undefined,
          { auth }: { auth?: StoredAuthRecord | undefined } = {},
        ) {
          if (auth && auth.type === 'oauth' && typeof auth.refresh === 'string' && auth.refresh) {
            registerKnownAccount(auth);
          }
          // Magpie scopes provider.models per account, so prefer that account's stored
          // subscriptionTier; OpenCode calls without auth and keeps the advisory tier.
          const tier = typeof auth?.subscriptionTier === 'string' && auth.subscriptionTier
            ? auth.subscriptionTier
            : getSubscriptionTier();
          return Promise.resolve(filterOpenCodeModels(provider?.models, tier));
        },
      },
      tool,
      };
    })();
  };
}

