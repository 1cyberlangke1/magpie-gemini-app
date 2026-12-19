import crypto from 'node:crypto';
import { PROVIDER_ID, mergeOpenCodeConfig, filterOpenCodeModels, type OpenCodeConfig } from './models.ts';
import {
  createOpenCodeAuthHook,
  formatSubscriptionPlan,
  type KnownAccountHandle,
  type OpenCodeAuthHookDeps,
  type OpenCodeAuthClient,
  type StoredAuthRecord,
} from './auth.ts';
import { parseMagpiePackageOptions } from './options.ts';
import { createMagpieToolAuth, type MagpieToolAuthClient } from './tool-auth.ts';
import { createMagpiePluginToolHook, type MagpieToolHandlerDeps } from './tool-hook.ts';
import { ContinuationCache } from '../../src/gateway/continuation-cache.ts';
import { isInTestRunner, resolveContinuationStore } from '../../src/gateway/continuation-store.ts';
import {
  fetchGoogleHistory,
  fetchGoogleMemory,
  updateGoogleHistory,
  updateGoogleMemory,
} from '../../src/gateway/subscription.ts';
import {
  startPageServer,
  type PageAccountPrivacyAdapter,
  type PageAccountPrivacyEntry,
  type PageAccountPrivacyStatus,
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

function createDefaultPageAccountPrivacyAdapter(
  client: MagpieToolAuthClient | undefined,
  env: NodeJS.ProcessEnv | undefined,
  listKnownAccounts: () => KnownAccountHandle[],
): PageAccountPrivacyAdapter {
  const authManager = client ? createMagpieToolAuth(client, { env }) : null;

  const collectTargets = async (): Promise<PrivacyAccountTarget[]> => {
    const byId = new Map<string, PrivacyAccountTarget>();
    const seenLabels = new Set<string>();
    for (const handle of listKnownAccounts()) {
      const plan = formatSubscriptionPlan(handle.subscriptionTier) || null;
      byId.set(handle.accountKey, {
        accountId: handle.accountKey,
        accountLabel: handle.accountLabel,
        plan,
        getAccessToken: handle.getAccessToken,
      });
      if (handle.accountLabel) {
        seenLabels.add(handle.accountLabel.toLowerCase());
      }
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
    const [historyRes, memoryRes] = await Promise.all([
      readOne((token) => fetchGoogleHistory(token)),
      readOne((token) => fetchGoogleMemory(token)),
    ]);
    return {
      accountId: target.accountId,
      accountLabel: target.accountLabel,
      ...(target.plan ? { plan: target.plan } : {}),
      history: historyRes.value,
      memory: memoryRes.value,
      ...(historyRes.error ? { historyError: historyRes.error } : {}),
      ...(memoryRes.error ? { memoryError: memoryRes.error } : {}),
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

  return {
    getStatus,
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
    const sharedStore = resolveContinuationStore({
      continuationCache: authDeps.continuationCache,
      prefixCacheStore: authDeps.prefixCacheStore,
      prefixCachePersist: authDeps.prefixCachePersist,
      env: authDeps.env,
    });
    const sharedCache = authDeps.continuationCache ?? new ContinuationCache({
      maxEntries: effectiveMaxEntries,
      maxEntriesPerOwner: effectiveMaxEntries,
      ...(sharedStore ? { store: sharedStore } : {}),
    });

    const shouldStartPageServer =
      startPageServerOpt === true ||
      (startPageServerOpt !== false && !isInTestRunner());

    const { auth, getSubscriptionTier, resolveAccountLabel, listKnownAccounts } = createOpenCodeAuthHook({
      client: input?.client,
      ...authDeps,
      acceptTerms: authDeps.acceptTerms ?? parsedOptions.acceptTerms,
      prefixCache: effectivePrefixCache,
      prefixCacheMaxEntries: effectiveMaxEntries,
      continuationCache: sharedCache,
      streamThoughts: authDeps.streamThoughts ?? parsedOptions.streamThoughts,
      timeoutMs: authDeps.timeoutMs ?? parsedOptions.timeoutMs,
    });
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
            const accountPrivacy =
              accountPrivacyOpt ?? createDefaultPageAccountPrivacyAdapter(input?.client, authDeps.env, listKnownAccounts);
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
        mergeOpenCodeConfig(cfg);
        return Promise.resolve();
      },
      auth,
      provider: {
        id: PROVIDER_ID,
        models(
          provider: { models?: Record<string, unknown> | undefined } | null | undefined,
          { auth }: { auth?: StoredAuthRecord | undefined } = {},
        ) {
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

