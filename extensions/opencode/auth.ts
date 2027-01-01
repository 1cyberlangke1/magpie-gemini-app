import crypto from 'node:crypto';
import {
  startLoopbackLogin as defaultStartLoopbackLogin,
  refreshNativeCredential as defaultRefreshNativeCredential,
} from '../../native-wire/oauth-loopback.ts';
import { acceptGoogleMainTerms as defaultAcceptGoogleMainTerms } from '../../src/gateway/terms.ts';
import {
  fetchGoogleSubscription as defaultFetchGoogleSubscription,
  decodeSubscription as defaultDecodeSubscription,
} from '../../src/gateway/subscription.ts';
import { identifyGoogleAccount as defaultIdentifyGoogleAccount } from '../../src/gateway/oauth-identity.ts';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.ts';
import {
  fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo,
  decodeUsageInfo as defaultDecodeUsageInfo,
  extractEarliestQuotaReset,
} from '../../src/gateway/quota.ts';
import { GEMINI_APP_ICON, PROVIDER_ID, VIRTUAL_BASE_URL } from './models.ts';
import { bestEffort } from '../../src/best-effort.ts';
import {
  createOpenCodeFetch,
  parseOpenCodeSsePrefixBufferBytes,
  resolveOpenCodeSsePrefixBufferBytes,
  type OpenTurnFunction,
  type UploadImagesFunction,
  type ResolvedAccessToken,
} from './fetch.ts';
import type { ContinuationStore } from '../../src/gateway/continuation-store.ts';
import type { ContinuationCache } from '../../src/gateway/continuation-cache.ts';
import type { AutoCleanupTokenProvider, ConversationAutoCleanup } from '../../src/gateway/conversation-auto-cleanup.ts';
import {
  parseOpenCodeTimeoutMs,
  resolveOpenCodeAcceptTerms,
  resolveOpenCodeStreamThoughts,
  resolveOpenCodeTimeoutMs,
  resolvePrefixCacheEnabled,
} from './options.ts';

// 输入：OAuth 客户端默认配置；输出：解析配置时读取的字段视图；预期：未知字段忽略。
export interface OAuthProfile {
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  scopes?: string[] | undefined;
  [key: string]: unknown;
}

// 输入：resolveOAuthConfig 结果；输出：token 端点调用配置；预期：clientSecret 仅在非空时出现。
export interface OAuthConfig {
  clientId: string;
  clientSecret?: string;
  scopes: string[];
  refreshScopes: string[];
  port: number;
  listenHost: string;
  redirectHost: string;
  nativeLoopback: boolean;
  forceConsent: boolean;
}

// 输入：token 端点原始响应；输出：本模块消费的令牌视图；预期：缺失字段为 null/undefined。
export interface OAuthTokenResult {
  accessToken?: string | null | undefined;
  refreshToken?: string | null | undefined;
  expiresInSeconds?: number | null | undefined;
  scope?: string | null | undefined;
}

// 输入：loopback 登录会话；输出：授权 URL 与回调完成接口；预期：done 在回调后解析为令牌。
export interface LoopbackLoginSession {
  authorizationUrl: string;
  redirectUri: unknown;
  done: Promise<OAuthTokenResult>;
  close: (code?: string) => void;
  completeCallbackUrl: (rawInput: string) => Promise<unknown>;
}

// 输入：已存储的 OAuth 认证记录；输出：loader/refresh/usage 消费视图；预期：额外字段在写回时保留。
export interface StoredAuthRecord {
  type: string;
  refresh?: string | undefined;
  access?: string | undefined;
  expires?: number | undefined;
  subscriptionTier?: string | undefined;
  accountId?: string | undefined;
  [key: string]: unknown;
}
export type GetAuthFunction = () => Promise<StoredAuthRecord | null | undefined>;

export interface KnownAccountHandle {
  readonly accountKey: string;
  readonly accountLabel: string;
  readonly subscriptionTier: string | null;
  getAccessToken: (forceRefresh?: boolean) => Promise<string>;
}

// 输入：认证依赖函数集合；输出：各外部调用的本地类型视图；预期：运行时实现不变。
export type StartLoopbackLoginFunction = (config: OAuthConfig) => Promise<LoopbackLoginSession>;
export type RefreshNativeCredentialFunction = (
  config: OAuthConfig,
  refreshToken: string,
  dependencies?: { signal?: AbortSignal | undefined },
) => Promise<OAuthTokenResult | null | undefined>;
export type AcceptGoogleMainTermsFunction = (
  accessToken: string,
  options: { timeoutMs: number; signal?: AbortSignal | undefined },
) => Promise<unknown>;
export type FetchPayloadFunction = (
  accessToken: string,
  options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined },
) => Promise<{ payload: Uint8Array }>;
export type DecodeSubscriptionFunction = (payload: Uint8Array) => { tier?: string | undefined };
export type IdentifyGoogleAccountFunction = (
  tokens: { accessToken: string },
  options: { timeoutMs: number; signal?: AbortSignal | undefined },
) => Promise<{ email?: string | null | undefined } | null | undefined>;
export type DecodeUsageInfoFunction = (payload: Uint8Array) => {
  usageRows?: Array<{
    label?: string | null | undefined;
    providerPercent?: number | null | undefined;
    providerTimestamp?: string | null | undefined;
  }> | null | undefined;
};

// 输入：OpenCode 客户端持久化接口；输出：auth.set 调用视图；预期：未提供时静默跳过。
export interface OpenCodeAuthClient {
  auth?: {
    set?: (request: {
      path: { id: string };
      body: StoredAuthRecord;
    }) => Promise<unknown>;
  } | undefined;
}

// 输入：createOpenCodeAuthHook 依赖；输出：hook 工厂参数视图；预期：所有依赖可注入以便测试。
export interface OpenCodeAuthHookDeps {
  client?: OpenCodeAuthClient | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  acceptTerms?: boolean | undefined;
  prefixCache?: boolean | undefined;
  prefixCacheMaxEntries?: number | undefined;
  maxTurnsEnabled?: boolean | undefined;
  maxTurnsPerConversation?: number | undefined;
  autoDeleteIdleEnabled?: boolean | undefined;
  autoDeleteIdleHours?: number | undefined;
  streamThoughts?: boolean | undefined;
  defaultReasoningEffort?: string | number | undefined;
  maxRecoveryRetries?: string | number | undefined;
  timeoutMs?: number | string | undefined;
  ssePrefixBufferBytes?: number | string | undefined;
  prefixCacheStore?: ContinuationStore | null | undefined;
  prefixCachePersist?: boolean | string | null | undefined;
  continuationCache?: ContinuationCache | undefined;
  conversationAutoCleanup?: ConversationAutoCleanup | undefined;
  getCleanupAccessToken?: AutoCleanupTokenProvider | undefined;
  startLoopbackLogin?: StartLoopbackLoginFunction | undefined;
  refreshNativeCredential?: RefreshNativeCredentialFunction | undefined;
  acceptGoogleMainTerms?: AcceptGoogleMainTermsFunction | undefined;
  fetchGoogleSubscription?: FetchPayloadFunction | undefined;
  fetchGoogleUsageInfo?: FetchPayloadFunction | undefined;
  fetchUsageInfo?: FetchPayloadFunction | undefined;
  decodeUsageInfo?: DecodeUsageInfoFunction | undefined;
  decodeSubscription?: DecodeSubscriptionFunction | undefined;
  identifyGoogleAccount?: IdentifyGoogleAccountFunction | undefined;
  defaultProfile?: OAuthProfile | undefined;
  openTurn?: OpenTurnFunction | undefined;
  uploadImages?: UploadImagesFunction | undefined;
  postCompleteGraceMs?: number | undefined;
  now?: (() => number) | undefined;
}

const defaultOAuthProfile: OAuthProfile = { ...DEFAULT_OAUTH_PROFILE, scopes: [...DEFAULT_OAUTH_PROFILE.scopes] };

const FLEXIBLE_API_SCOPE = 'https://www.googleapis.com/auth/flexible-api';
const TIER_CACHE_TTL_MS = 30 * 60_000;
const QUOTA_RESET_CACHE_TTL_MS = 60_000;
const QUOTA_RESET_PROBE_TIMEOUT_MS = 3_000;
const FALLBACK_REFRESH_SCOPES = [
  'https://www.googleapis.com/auth/assistant',
  'https://www.googleapis.com/auth/gemini',
];

// 输入：默认 profile 与环境变量；输出：loopback 登录配置；预期：未配置 client ID 时抛错。
export function resolveOAuthConfig(
  { defaultProfile = defaultOAuthProfile, env = process.env }: {
    defaultProfile?: OAuthProfile | undefined;
    env?: NodeJS.ProcessEnv | undefined;
  } = {},
): OAuthConfig {
  const envClientId = typeof env.GEMINI_OAUTH_CLIENT_ID === 'string' ? env.GEMINI_OAUTH_CLIENT_ID.trim() : '';
  const hasEnvClientId = envClientId.length > 0;
  const clientId = hasEnvClientId
    ? envClientId
    : (typeof defaultProfile.clientId === 'string' ? defaultProfile.clientId.trim() : '');
  if (!clientId) {
    throw new Error('OAuth client ID is not configured; set GEMINI_OAUTH_CLIENT_ID.');
  }
  const envClientSecret = typeof env.GEMINI_OAUTH_CLIENT_SECRET === 'string' ? env.GEMINI_OAUTH_CLIENT_SECRET.trim() : '';
  const clientSecret = hasEnvClientId
    ? envClientSecret
    : (envClientSecret || (typeof defaultProfile.clientSecret === 'string' ? defaultProfile.clientSecret.trim() : ''));
  const refreshScopes = Array.isArray(defaultProfile.scopes) && defaultProfile.scopes.length > 0
    ? [...defaultProfile.scopes]
    : [...FALLBACK_REFRESH_SCOPES];
  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    scopes: [FLEXIBLE_API_SCOPE],
    refreshScopes,
    port: 0,
    listenHost: '127.0.0.1',
    redirectHost: 'localhost',
    nativeLoopback: true,
    forceConsent: true,
  };
}

// 输入：令牌有效期秒数（可缺失）；输出：过期时间毫秒戳；预期：无效值回落 3600 秒并保留 5 分钟缓冲。
export function computeExpiresAtMs(expiresInSeconds: number | null | undefined, now: () => number = Date.now): number {
  const ttlSeconds = Number.isFinite(expiresInSeconds) && (expiresInSeconds as number) > 0 ? (expiresInSeconds as number) : 3600;
  return now() + Math.max(60, ttlSeconds - 300) * 1000;
}

// 输入：内部订阅档位（free/pro/ultra/plus/ultra_neon）；输出：Magpie 卡片展示的套餐名。
// 预期：已知档位首字母大写，未知值原样返回，空值返回空串。
const oauthError = (message: string, code: string, extra?: Record<string, unknown>): Error =>
  Object.assign(new Error(message), { code, status: 401, ...extra });

export async function probeSubscriptionTier(
  accessToken: string,
  fetchSubscription: FetchPayloadFunction,
  decodeSubscription: DecodeSubscriptionFunction,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const { payload } = await fetchSubscription(accessToken, {
      ...(signal ? { signal } : {}),
      timeoutMs: 8000,
    });
    const sub = decodeSubscription(payload);
    return typeof sub.tier === 'string' && sub.tier ? sub.tier : 'unknown';
  } catch {
    return 'unknown';
  }
}

export function buildStoredOAuthRecord<T extends Record<string, unknown>>(
  base: T,
  creds: { refresh: string; access: string; expires: number },
  tier?: string,
): T & {
  type: 'oauth';
  refresh: string;
  access: string;
  expires: number;
  subscriptionTier?: string;
  subscriptionRpc?: string;
} {
  return {
    ...base,
    type: 'oauth',
    refresh: creds.refresh,
    access: creds.access,
    expires: creds.expires,
    ...(tier && tier !== 'unknown' ? { subscriptionTier: tier, subscriptionRpc: 'GetUserStatus' } : {}),
  };
}
const loggedOutError = (): Error =>
  oauthError('Google Gemini OAuth session is signed out. Run /connect to sign in again.', 'OAUTH_LOGGED_OUT');
const accountChangedError = (): Error =>
  oauthError('Google Gemini OAuth account changed during token refresh; retry request.', 'OAUTH_ACCOUNT_CHANGED');

const SUBSCRIPTION_PLAN_LABELS: ReadonlyMap<string, string> = new Map([
  ['free', 'Free'],
  ['pro', 'Pro'],
  ['ultra', 'Ultra'],
  ['plus', 'Plus'],
  ['ultra_neon', 'Ultra Neon'],
]);

export function formatSubscriptionPlan(tier: string | null | undefined): string {
  const raw = typeof tier === 'string' ? tier.trim() : '';
  if (!raw || raw === 'unknown') return '';
  return SUBSCRIPTION_PLAN_LABELS.get(raw.toLowerCase()) ?? raw;
}

// 输入：Google GetUsageInfo 行的英文标签；输出：Magpie i18n 可翻译的窗口名。
// 预期：5 小时/每周/每日/每月映射到 Magpie 已有窗口词，其他标签原样保留。
export function localizeUsageWindowName(label: string | null | undefined): string {
  const raw = typeof label === 'string' ? label.trim() : '';
  const key = raw.toLowerCase().replace(/[\s_-]+/g, ' ');
  if (key === 'current usage' || key === '5 hours' || key === '5 hour limit' || key === '5-hour limit') return '5 hours';
  if (key === 'weekly limit' || key === 'weekly') return 'Weekly';
  if (key === 'daily limit' || key === 'daily') return 'Daily';
  if (key === 'monthly limit' || key === 'monthly') return 'Monthly';
  return raw || 'Quota';
}

// 输入：hook 依赖；输出：auth hook 与展示层级 getter；预期：依赖均可注入测试替身。
export function createOpenCodeAuthHook({
  client,
  env = process.env,
  acceptTerms,
  prefixCache,
  prefixCacheMaxEntries,
  streamThoughts,
  defaultReasoningEffort,
  maxRecoveryRetries,
  timeoutMs,
  ssePrefixBufferBytes,
  prefixCacheStore,
  prefixCachePersist,
  continuationCache,
  conversationAutoCleanup,
  getCleanupAccessToken,
  startLoopbackLogin = defaultStartLoopbackLogin,
  refreshNativeCredential = defaultRefreshNativeCredential,
  acceptGoogleMainTerms = defaultAcceptGoogleMainTerms,
  fetchGoogleSubscription,
  fetchGoogleUsageInfo,
  fetchUsageInfo = defaultFetchGoogleUsageInfo,
  decodeUsageInfo = defaultDecodeUsageInfo,
  decodeSubscription = defaultDecodeSubscription,
  identifyGoogleAccount = defaultIdentifyGoogleAccount,
  defaultProfile = defaultOAuthProfile,
  openTurn,
  uploadImages,
  postCompleteGraceMs,
  now = Date.now,
}: OpenCodeAuthHookDeps = {}) {
  // 设置页保存后宿主重载插件，本次加载内是否接受条款的值固定。
  const defaultAcceptTerms = acceptTerms ?? resolveOpenCodeAcceptTerms(env);
  const subscriptionFetch: FetchPayloadFunction =
    fetchGoogleSubscription || fetchGoogleUsageInfo || defaultFetchGoogleSubscription;
  // Advisory display-only tier for provider.models(); each loader maintains its own isolated { identity, tier }.
  let displayTierState: { identity: string | null; tier: string } = { identity: null, tier: 'unknown' };
  const knownAccountLabels = new Map<string, string>();
  const clientInstanceIds = new Map<string, string>();
  const getClientInstanceId = (accountKey: string): string => {
    const existing = clientInstanceIds.get(accountKey);
    if (existing) return existing;
    const created = crypto.randomUUID();
    clientInstanceIds.set(accountKey, created);
    return created;
  };
  const quotaResetCache = new Map<string, { resetAt: string | null; checkedAt: number }>();
  const pickQuotaResetAt = (
    rows: Array<{ label?: string | null | undefined; providerPercent?: number | null | undefined; providerTimestamp?: string | null | undefined }> | null | undefined,
  ): string | null => {
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const nowMs = now();
    let preferredShortWindow: { ts: string; ms: number } | null = null;
    for (const row of rows) {
      if (typeof row.providerTimestamp !== 'string' || !row.providerTimestamp.trim()) continue;
      const ms = Date.parse(row.providerTimestamp);
      if (!Number.isFinite(ms) || ms <= nowMs) continue;
      const iso = new Date(ms).toISOString();
      const winName = localizeUsageWindowName(row.label);
      if (winName === '5 hours' && (!preferredShortWindow || ms < preferredShortWindow.ms)) {
        preferredShortWindow = { ts: iso, ms };
      }
    }
    if (preferredShortWindow) return preferredShortWindow.ts;
    return extractEarliestQuotaReset({ usageRows: rows }, nowMs)?.resetAtIso ?? null;
  };
  const resolveQuotaResetAt = async ({
    accountKey,
    accessToken,
    signal,
  }: {
    accountKey?: string | undefined;
    accessToken?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<string | null> => {
    const nowMs = now();
    if (accountKey) {
      const cached = quotaResetCache.get(accountKey);
      if (cached) {
        if (cached.resetAt) {
          const cachedMs = Date.parse(cached.resetAt);
          if (Number.isFinite(cachedMs) && cachedMs > nowMs && nowMs - cached.checkedAt < 5 * 60_000) {
            return cached.resetAt;
          }
        } else if (nowMs - cached.checkedAt < QUOTA_RESET_CACHE_TTL_MS) {
          return null;
        }
      }
    }
    if (!accessToken || signal?.aborted) return null;
    try {
      const response = await fetchUsageInfo(accessToken, {
        ...(signal ? { signal } : {}),
        timeoutMs: QUOTA_RESET_PROBE_TIMEOUT_MS,
      });
      const decoded = decodeUsageInfo(response.payload);
      const resetAt = pickQuotaResetAt(decoded.usageRows);
      if (accountKey) {
        quotaResetCache.set(accountKey, { resetAt, checkedAt: now() });
      }
      return resetAt;
    } catch {
      if (accountKey) {
        quotaResetCache.set(accountKey, { resetAt: null, checkedAt: now() });
      }
      return null;
    }
  };
  interface KnownAccountEntry {
    accountKey: string;
    accountLabel: string;
    subscriptionTier: string | null;
    refresh: string;
    access: string;
    expires: number;
    getAuth?: GetAuthFunction | undefined;
  }
  const knownAccounts = new Map<string, KnownAccountEntry>();

  const registerKnownAccount = (
    record: {
      refresh?: string | undefined;
      access?: string | undefined;
      expires?: number | undefined;
      accountId?: string | undefined;
      subscriptionTier?: string | undefined;
    },
    getAuth?: GetAuthFunction,
  ): void => {
    const refresh = typeof record.refresh === 'string' && record.refresh ? record.refresh : '';
    if (!refresh) return;
    const label = typeof record.accountId === 'string' && record.accountId.trim() ? record.accountId.trim() : undefined;
    const identityKey = label ? `acct:${label.toLowerCase()}` : `ref:${refresh}`;
    const accountKey = crypto.createHash('sha256').update(identityKey).digest('hex').slice(0, 24);
    if (label) knownAccountLabels.set(accountKey, label);
    const prev = knownAccounts.get(accountKey);
    const nextTier =
      typeof record.subscriptionTier === 'string' && record.subscriptionTier && record.subscriptionTier !== 'unknown'
        ? record.subscriptionTier
        : (prev?.subscriptionTier ?? null);
    knownAccounts.set(accountKey, {
      accountKey,
      accountLabel: label || prev?.accountLabel || accountKey.slice(0, 8),
      subscriptionTier: nextTier,
      refresh,
      access: typeof record.access === 'string' && record.access ? record.access : (prev?.access ?? ''),
      expires: typeof record.expires === 'number' && Number.isFinite(record.expires) ? record.expires : (prev?.expires ?? 0),
      getAuth: getAuth ?? prev?.getAuth,
    });
  };

  const listKnownAccounts = (): KnownAccountHandle[] =>
    [...knownAccounts.values()].map((entry) => ({
      accountKey: entry.accountKey,
      accountLabel: entry.accountLabel,
      subscriptionTier: entry.subscriptionTier,
      async getAccessToken(forceRefresh = false): Promise<string> {
        let currentRefresh = entry.refresh;
        let currentAccess = entry.access;
        let currentExpires = entry.expires;
        let latestRecord: StoredAuthRecord | null | undefined = null;
        if (entry.getAuth) {
          try {
            latestRecord = await entry.getAuth();
            if (latestRecord && latestRecord.type === 'oauth' && typeof latestRecord.refresh === 'string' && latestRecord.refresh) {
              currentRefresh = latestRecord.refresh;
              if (typeof latestRecord.access === 'string' && latestRecord.access) currentAccess = latestRecord.access;
              if (typeof latestRecord.expires === 'number' && Number.isFinite(latestRecord.expires)) currentExpires = latestRecord.expires;
              entry.refresh = currentRefresh;
              entry.access = currentAccess;
              entry.expires = currentExpires;
            }
          } catch {
            // Fall back to cached in-memory credentials for this account.
          }
        }
        if (!forceRefresh && currentAccess && currentExpires > now() + 5_000) {
          return currentAccess;
        }
        const nextCred = await refreshTokens(currentRefresh);
        entry.access = nextCred.access;
        entry.refresh = nextCred.refresh;
        entry.expires = nextCred.expires;
        if (latestRecord && latestRecord.type === 'oauth' && latestRecord.refresh === currentRefresh) {
          try {
            await client?.auth?.set?.({
              path: { id: PROVIDER_ID },
              body: buildStoredOAuthRecord(latestRecord, nextCred),
            });
          } catch {
            // Non-fatal: in-memory access token is already fresh.
          }
        }
        return nextCred.access;
      },
    }));

  const detectSubscriptionTier = (accessToken: string, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<string> =>
    probeSubscriptionTier(accessToken, subscriptionFetch, decodeSubscription, signal);

  async function refreshTokens(
    refreshToken: string,
    extra?: Record<string, unknown>,
  ): Promise<{ access: string; refresh: string; expires: number }> {
    const config = resolveOAuthConfig({ defaultProfile, env });
    const refreshed = await refreshNativeCredential(config, refreshToken);
    if (!refreshed?.accessToken) {
      throw oauthError('OAuth refresh did not return an access token', 'OAUTH_REFRESH_FAILED', extra);
    }
    return {
      access: refreshed.accessToken,
      refresh: refreshed.refreshToken || refreshToken,
      expires: computeExpiresAtMs(refreshed.expiresInSeconds, now),
    };
  }

  async function detectAccountId(accessToken: string): Promise<string | undefined> {
    try {
      const identity = await identifyGoogleAccount({ accessToken }, { timeoutMs: 8000 });
      return typeof identity?.email === 'string' && identity.email ? identity.email : undefined;
    } catch {
      return undefined;
    }
  }

  async function finalizeLoginTokens(
    config: OAuthConfig,
    tokens: OAuthTokenResult | null | undefined,
  ): Promise<
    | { type: 'failed' }
    | {
        type: 'success';
        refresh: string;
        access: string;
        expires: number;
        accountId?: string;
        subscriptionTier?: string;
        subscriptionRpc?: string;
      }
  > {
    if (!tokens || typeof tokens.refreshToken !== 'string' || !tokens.refreshToken) {
      return { type: 'failed' };
    }
    const scoped = await refreshNativeCredential(config, tokens.refreshToken);
    if (!scoped?.accessToken) {
      return { type: 'failed' };
    }
    if (defaultAcceptTerms) {
      // 条款 RPC 首次可能因网络抖动超时（实测 Google 首次 15s 超时、重试即成功）；
      // 仅重试一次，两次都失败仍保留登录（已接受条款的账号可正常使用），并输出安全错误码便于排查。
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await acceptGoogleMainTerms(scoped.accessToken, { timeoutMs: 15_000 });
          break;
        } catch (err) {
          if (attempt === 1) {
            const rawCode = (err as { code?: unknown } | null)?.code;
            const safeCode = typeof rawCode === 'string' && rawCode ? rawCode : 'TOS_COMPLETION_FAILED';
            console.error(`[gemini-app] accepting native Gemini terms failed: ${safeCode}`);
          }
        }
      }
    }
    const [tier, accountId] = await Promise.all([
      detectSubscriptionTier(scoped.accessToken),
      detectAccountId(scoped.accessToken),
    ]);
    const refresh = scoped.refreshToken || tokens.refreshToken;
    displayTierState = { identity: refresh, tier };
    const expires = computeExpiresAtMs(scoped.expiresInSeconds ?? tokens.expiresInSeconds, now);
    registerKnownAccount({
      refresh,
      access: scoped.accessToken,
      expires,
      accountId,
      subscriptionTier: tier,
    });
    return {
      type: 'success',
      refresh,
      access: scoped.accessToken,
      expires,
      ...(accountId ? { accountId } : {}),
      ...(tier !== 'unknown' ? { subscriptionTier: tier, subscriptionRpc: 'GetUserStatus' } : {}),
    };
  }

  // 输入：无；输出：Magpie GUI 可直接自动发起的单浏览器登录流程。
  // 行为：启动本机 loopback 服务；返回 method=auto 让宿主直接打开浏览器，空 instructions 让宿主使用本地化提示；
  // 远程/无头场景由宿主把粘贴的回调地址打到本机端口，或调用 callback(url) 走 completeCallbackUrl 兜底。
  async function beginLoopbackAuthorize() {
    const config = resolveOAuthConfig({ defaultProfile, env });
    const session = await startLoopbackLogin(config);
    const authUrl = typeof session.authorizationUrl === 'string' && session.authorizationUrl.trim()
      ? session.authorizationUrl.trim()
      : '';
    if (!authUrl) {
      bestEffort(() => { session.close('NO_AUTH_URL'); });
      throw new Error('OAuth loopback login did not return an authorization URL');
    }

    return {
      url: authUrl,
      instructions: '',
      method: 'auto' as const,
      async callback(pastedUrl?: string) {
        try {
          if (typeof pastedUrl === 'string' && pastedUrl.trim()) {
            if (!pastedUrl.includes('code=')) {
              return { type: 'failed' as const };
            }
            await session.completeCallbackUrl(pastedUrl.trim());
          }
          const tokens = await session.done;
          return await finalizeLoginTokens(config, tokens);
        } catch {
          return { type: 'failed' as const };
        } finally {
          bestEffort(() => { session.close('LOGIN_CLEANUP'); });
        }
      },
    };
  }

  async function loader(
    getAuth: GetAuthFunction,
    provider?: { options?: Record<string, unknown> | undefined } | null,
  ) {
    const initial = await getAuth();
    if (!initial || initial.type !== 'oauth' || !initial.refresh) {
      return {};
    }
    registerKnownAccount(initial, getAuth);

    // Track in-memory credential, tier, and accountEpoch strictly per-loader so concurrent loaders
    // or account switches/logouts never cross-contaminate tiers, reuse stale tokens, or write back old accounts.
    let liveCred: { refresh: string; access: string; expires: number } | null = {
      refresh: initial.refresh,
      access: initial.access || '',
      expires: typeof initial.expires === 'number' && Number.isFinite(initial.expires) ? initial.expires : 0,
    };
    let diskRefresh: string | null = initial.refresh;
    let pendingDiskRefresh: string | null = null;
    let pendingDiskRefreshEpoch: number | null = null;
    let tierState: { identity: string | null; tier: string; checkedAt: number } = { identity: null, tier: 'unknown', checkedAt: 0 };
    let accountEpoch = 0;
    const inflightRefreshSlot: { promise: Promise<ResolvedAccessToken> | null; identity: string | null } = { promise: null, identity: null };
    const inflightTierSlot: { promise: Promise<string> | null; identity: string | null } = { promise: null, identity: null };
    let cachedAccountIdentity: { identityKey: string; accountKey: string; accountLabel?: string | undefined } | null = null;

    const resolveAccountIdentity = (
      record: StoredAuthRecord,
      fallbackRefresh: string,
    ): { accountKey: string; accountLabel?: string | undefined } => {
      const label = typeof record.accountId === 'string' && record.accountId.trim()
        ? record.accountId.trim()
        : undefined;
      const identityKey = label
        ? `acct:${label.toLowerCase()}`
        : `ref:${record.refresh || fallbackRefresh}`;
      if (cachedAccountIdentity && cachedAccountIdentity.identityKey === identityKey) {
        if (label && cachedAccountIdentity.accountLabel !== label) {
          cachedAccountIdentity = { ...cachedAccountIdentity, accountLabel: label };
          knownAccountLabels.set(cachedAccountIdentity.accountKey, label);
        }
        return {
          accountKey: cachedAccountIdentity.accountKey,
          ...(cachedAccountIdentity.accountLabel ? { accountLabel: cachedAccountIdentity.accountLabel } : {}),
        };
      }
      const accountKey = crypto.createHash('sha256').update(identityKey).digest('hex').slice(0, 24);
      if (label) {
        knownAccountLabels.set(accountKey, label);
      }
      cachedAccountIdentity = { identityKey, accountKey, ...(label ? { accountLabel: label } : {}) };
      return {
        accountKey,
        ...(label ? { accountLabel: label } : {}),
      };
    };

    const clearLiveSession = (): void => {
      liveCred = null;
      diskRefresh = null;
      tierState = { identity: null, tier: 'unknown', checkedAt: 0 };
      accountEpoch++;
    };

    const verifyIdentityMatches = async (expectedRefresh: string): Promise<StoredAuthRecord> => {
      const current = await getAuth();
      if (!current || current.type !== 'oauth' || typeof current.refresh !== 'string' || !current.refresh) {
        clearLiveSession();
        throw loggedOutError();
      }
      const isInflightRotation =
        pendingDiskRefresh !== null &&
        current.refresh === pendingDiskRefresh &&
        accountEpoch === pendingDiskRefreshEpoch;
      if (current.refresh !== expectedRefresh && !isInflightRotation) {
        throw accountChangedError();
      }
      return current;
    };

    const abortErrorFor = (signal: AbortSignal): Error =>
      signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Aborted'), { code: 'REQUEST_CANCELLED', status: 499 });

    const raceWithSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
      if (!signal) return promise;
      if (signal.aborted) return Promise.reject(abortErrorFor(signal));
      return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => { reject(abortErrorFor(signal)); };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
          (value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (err: unknown) => {
            signal.removeEventListener('abort', onAbort);
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      });
    };

    const assertActiveEpoch = (expectedEpoch: number, requireDiskRefresh = false): { refresh: string; access: string; expires: number } => {
      if (accountEpoch !== expectedEpoch || !liveCred || (requireDiskRefresh && !diskRefresh)) {
        throw liveCred ? accountChangedError() : loggedOutError();
      }
      return liveCred;
    };

    const runSingleflight = async <T>(
      slot: { promise: Promise<T> | null; identity: string | null },
      identity: string,
      signal: AbortSignal | undefined,
      fn: () => Promise<T>,
    ): Promise<T> => {
      if (signal?.aborted) throw abortErrorFor(signal);
      if (slot.promise && slot.identity === identity) {
        return await raceWithSignal(slot.promise, signal);
      }
      const promise = fn();
      slot.promise = promise;
      slot.identity = identity;
      void promise.finally(() => {
        if (slot.promise === promise) {
          slot.promise = null;
          slot.identity = null;
        }
      }).catch(() => {});
      return await raceWithSignal(promise, signal);
    };

    const resolveTierForIdentity = async (
      accessToken: string,
      identity: string,
      startEpoch: number,
      { signal }: { signal?: AbortSignal | undefined } = {},
    ): Promise<string> => {
      if (
        tierState.identity === identity &&
        tierState.tier !== 'unknown' &&
        now() - tierState.checkedAt < TIER_CACHE_TTL_MS
      ) {
        return tierState.tier;
      }
      return await runSingleflight(inflightTierSlot, identity, signal, async () => {
        const tier = await detectSubscriptionTier(accessToken);
        assertActiveEpoch(startEpoch, true);
        await verifyIdentityMatches(diskRefresh as string);
        const postVerifyLive = assertActiveEpoch(startEpoch);
        if (tier !== 'unknown') {
          tierState = { identity: postVerifyLive.refresh, tier, checkedAt: now() };
          displayTierState = { identity: postVerifyLive.refresh, tier };
        }
        return tier;
      });
    };

    const resolveAccessToken = async (
      { signal, forceRefresh = false }: { signal?: AbortSignal | undefined; forceRefresh?: boolean | undefined } = {},
    ): Promise<ResolvedAccessToken> => {
      const latest = await getAuth();
      if (!latest || latest.type !== 'oauth' || typeof latest.refresh !== 'string' || !latest.refresh) {
        clearLiveSession();
        throw loggedOutError();
      }
      registerKnownAccount(latest, getAuth);

      // Account switch detected: replace in-memory state immediately and bump accountEpoch.
      const isOwnInflightRotation =
        liveCred !== null &&
        pendingDiskRefresh !== null &&
        latest.refresh === pendingDiskRefresh &&
        accountEpoch === pendingDiskRefreshEpoch;
      if (!liveCred || (latest.refresh !== diskRefresh && !isOwnInflightRotation)) {
        liveCred = {
          refresh: latest.refresh,
          access: latest.access || '',
          expires: typeof latest.expires === 'number' && Number.isFinite(latest.expires) ? latest.expires : 0,
        };
        diskRefresh = latest.refresh;
        tierState = { identity: null, tier: 'unknown', checkedAt: 0 };
        accountEpoch++;
      } else {
        diskRefresh = latest.refresh;
        if (latest.access && typeof latest.expires === 'number' && Number.isFinite(latest.expires) && latest.expires > liveCred.expires) {
          liveCred = {
            refresh: latest.refresh,
            access: latest.access,
            expires: latest.expires,
          };
        }
      }

      const activeEpoch = accountEpoch;
      if (!forceRefresh && liveCred.access && liveCred.expires > now() + 60_000) {
        const currentIdentity = liveCred.refresh;
        const currentAccess = liveCred.access;
        const subscriptionTier = await resolveTierForIdentity(currentAccess, currentIdentity, activeEpoch, { signal });
        const { accountKey, accountLabel } = resolveAccountIdentity(latest, currentIdentity);
        return {
          accessToken: currentAccess,
          subscriptionTier,
          accountEpoch: activeEpoch,
          accountKey,
          clientInstanceId: getClientInstanceId(accountKey),
          ...(accountLabel ? { accountLabel } : {}),
        };
      }

      const startRefreshIdentity = liveCred.refresh;
      const startDiskRefresh = diskRefresh;
      return await runSingleflight(inflightRefreshSlot, startRefreshIdentity, signal, async () => {
        const nextCred = await refreshTokens(startRefreshIdentity);
        // Probe subscription tier BEFORE mutating live state or writing back, then re-verify
        // auth identity AFTER all network awaits so account switch / logout during tier detection
        // can never overwrite the new account or return a stale token.
        const tier = await detectSubscriptionTier(nextCred.access);
        const current = await verifyIdentityMatches(startDiskRefresh);
        let persistedToDisk = false;
        if (typeof client?.auth?.set === 'function') {
          const trackPendingRotation = nextCred.refresh !== startDiskRefresh;
          if (trackPendingRotation) {
            pendingDiskRefresh = nextCred.refresh;
            pendingDiskRefreshEpoch = activeEpoch;
          }
          try {
            await client.auth.set({
              path: { id: PROVIDER_ID },
              body: buildStoredOAuthRecord(current, nextCred, tier),
            });
            persistedToDisk = true;
          } catch {
            // Non-fatal: keep refreshed access token in memory even if client persistence fails.
          } finally {
            if (trackPendingRotation && pendingDiskRefresh === nextCred.refresh && pendingDiskRefreshEpoch === activeEpoch) {
              pendingDiskRefresh = null;
              pendingDiskRefreshEpoch = null;
            }
          }
        }
        assertActiveEpoch(activeEpoch);
        liveCred = nextCred;
        if (persistedToDisk) {
          diskRefresh = nextCred.refresh;
        }
        if (tier !== 'unknown') {
          tierState = { identity: nextCred.refresh, tier, checkedAt: now() };
          displayTierState = { identity: nextCred.refresh, tier };
        }
        const updatedRecord = {
          ...current,
          refresh: nextCred.refresh,
          access: nextCred.access,
          expires: nextCred.expires,
          ...(tier !== 'unknown' ? { subscriptionTier: tier } : {}),
        };
        registerKnownAccount(updatedRecord, getAuth);
        const { accountKey, accountLabel } = resolveAccountIdentity(updatedRecord, nextCred.refresh);
        return {
          accessToken: nextCred.access,
          subscriptionTier: tier,
          accountEpoch: activeEpoch,
          accountKey,
          clientInstanceId: getClientInstanceId(accountKey),
          ...(accountLabel ? { accountLabel } : {}),
        };
      });
    };

    const providerOptions = provider?.options;
    const effectiveStreamThoughts =
      typeof providerOptions?.streamThoughts === 'boolean'
        ? providerOptions.streamThoughts
        : (streamThoughts ?? resolveOpenCodeStreamThoughts(env));
    const effectivePrefixCache =
      typeof providerOptions?.prefixCache === 'boolean'
        ? () => providerOptions.prefixCache as boolean
        : () => prefixCache ?? resolvePrefixCacheEnabled(env);
    const effectiveDefaultReasoningEffort =
      providerOptions?.defaultReasoningEffort !== undefined
        ? (providerOptions.defaultReasoningEffort as string | number)
        : defaultReasoningEffort;
    const effectiveMaxRecoveryRetries =
      providerOptions?.maxRecoveryRetries !== undefined
        ? (providerOptions.maxRecoveryRetries as string | number)
        : maxRecoveryRetries;
    const effectiveTimeoutMs =
      parseOpenCodeTimeoutMs(providerOptions?.timeoutMs) ??
      parseOpenCodeTimeoutMs(timeoutMs) ??
      resolveOpenCodeTimeoutMs(env);
    const effectiveSsePrefixBufferBytes =
      parseOpenCodeSsePrefixBufferBytes(providerOptions?.ssePrefixBufferBytes) ??
      parseOpenCodeSsePrefixBufferBytes(ssePrefixBufferBytes) ??
      resolveOpenCodeSsePrefixBufferBytes(env);

    return {
      apiKey: 'gemini-app-oauth',
      baseURL: VIRTUAL_BASE_URL,
      fetch: createOpenCodeFetch({
        resolveAccessToken,
        resolveQuotaResetAt,
        getSubscriptionTier: () => tierState.tier,
        prefixCacheEnabled: effectivePrefixCache,
        streamThoughts: effectiveStreamThoughts,
        ...(effectiveDefaultReasoningEffort !== undefined ? { defaultReasoningEffort: effectiveDefaultReasoningEffort } : {}),
        ...(effectiveMaxRecoveryRetries !== undefined ? { maxRecoveryRetries: effectiveMaxRecoveryRetries } : {}),
        timeoutMs: effectiveTimeoutMs,
        ssePrefixBufferBytes: effectiveSsePrefixBufferBytes,
        env,
        ...(prefixCacheMaxEntries !== undefined ? { prefixCacheMaxEntries } : {}),
        ...(continuationCache ? { continuationCache } : {}),
        ...(conversationAutoCleanup ? { conversationAutoCleanup } : {}),
        ...(getCleanupAccessToken ? { getCleanupAccessToken } : {}),
        ...(prefixCacheStore !== undefined ? { prefixCacheStore } : {}),
        ...(prefixCachePersist !== undefined ? { prefixCachePersist } : {}),
        ...(openTurn ? { openTurn } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        ...(postCompleteGraceMs !== undefined ? { postCompleteGraceMs } : {}),
      }),
    };
  }

  async function refresh(auth: StoredAuthRecord | null | undefined): Promise<{ access: string; refresh: string; expires: number }> {
    if (!auth || auth.type !== 'oauth' || typeof auth.refresh !== 'string' || !auth.refresh) {
      throw oauthError('Google Gemini OAuth session is signed out. Sign in again.', 'OAUTH_LOGGED_OUT', { signIn: 'expired' });
    }
    registerKnownAccount(auth);
    const refreshed = await refreshTokens(auth.refresh, { signIn: 'expired' });
    registerKnownAccount({ ...auth, ...refreshed });
    return refreshed;
  }

  const USAGE_QUOTA_CACHE_TTL_MS = 30_000;
  type UsageWindowEntry = { name: string; used?: number; resetsAt?: string };
  const inflightUsageQuota = new Map<string, Promise<UsageWindowEntry[]>>();
  const cachedUsageQuota = new Map<string, { windows: UsageWindowEntry[]; checkedAt: number }>();

  async function usage(getAuth: GetAuthFunction, options?: { asked?: boolean | undefined }) {
    let auth: StoredAuthRecord | null | undefined;
    try {
      auth = await getAuth();
    } catch (err) {
      const message = (err as { message?: unknown } | null)?.message;
      return { error: (typeof message === 'string' && message) || 'Unable to read the Google sign-in', windows: [], signIn: 'kept' as const };
    }
    if (!auth || auth.type !== 'oauth' || typeof auth.refresh !== 'string' || !auth.refresh) {
      return { error: 'Google Gemini OAuth session is signed out. Sign in again.', windows: [], signIn: 'expired' };
    }
    registerKnownAccount(auth, getAuth);
    const expectedRefresh = auth.refresh;
    const usageLabel = typeof auth.accountId === 'string' && auth.accountId.trim() ? auth.accountId.trim() : undefined;
    const usageIdentityKey = usageLabel ? `acct:${usageLabel.toLowerCase()}` : `ref:${auth.refresh}`;
    const usageAccountKey = crypto.createHash('sha256').update(usageIdentityKey).digest('hex').slice(0, 24);
    let refreshedInCall = false;
    const refreshState: { rotatedRefresh: string | null } = { rotatedRefresh: null };
    const refreshUsageToken = async (): Promise<string> => {
      const nextCred = await refreshTokens(expectedRefresh);
      refreshState.rotatedRefresh = nextCred.refresh;
      registerKnownAccount({ ...auth, ...nextCred }, getAuth);
      try {
        const current = await getAuth();
        if (current && current.type === 'oauth' && current.refresh === expectedRefresh) {
          await client?.auth?.set?.({
            path: { id: PROVIDER_ID },
            body: buildStoredOAuthRecord(current, nextCred),
          });
        }
      } catch {
        // Non-fatal: usage can still read with the fresh in-memory access token.
      }
      return nextCred.access;
    };
    const tryRefreshUsageToken = async (): Promise<
      { ok: true; token: string } | { ok: false; failure: { error: string; windows: []; signIn: 'expired' } }
    > => {
      try {
        const token = await refreshUsageToken();
        return { ok: true, token };
      } catch (err) {
        const rawCode = (err as { code?: unknown } | null)?.code;
        return {
          ok: false,
          failure: {
            error: (typeof rawCode === 'string' && rawCode) || 'OAUTH_REFRESH_FAILED',
            windows: [],
            signIn: 'expired',
          },
        };
      }
    };
    let accessToken = typeof auth.access === 'string' ? auth.access : '';
    if (!accessToken || typeof auth.expires !== 'number' || !Number.isFinite(auth.expires) || auth.expires <= now() + 5_000) {
      const refreshed = await tryRefreshUsageToken();
      if (!refreshed.ok) return refreshed.failure;
      accessToken = refreshed.token;
      refreshedInCall = true;
    }
    const isRetryableQuotaAuthError = (err: unknown): boolean => {
      if (!err || typeof err !== 'object') return false;
      const e = err as { code?: unknown; status?: unknown; quotaEvidence?: { httpStatus?: unknown; grpcStatus?: unknown } | null };
      if (e.code !== 'QUOTA_AUTH_REJECTED') return false;
      const ev = e.quotaEvidence;
      if (ev && (ev.httpStatus != null || ev.grpcStatus != null)) {
        return ev.httpStatus === 401 || ev.grpcStatus === 16;
      }
      return e.status !== 403;
    };
    const fetchWindowsSingleflight = async (token: string, forceFresh: boolean): Promise<UsageWindowEntry[]> => {
      if (!forceFresh) {
        const cached = cachedUsageQuota.get(usageAccountKey);
        if (cached && now() - cached.checkedAt < USAGE_QUOTA_CACHE_TTL_MS) {
          return cached.windows;
        }
      }
      const existing = inflightUsageQuota.get(usageAccountKey);
      if (existing) return await existing;
      const pending = (async (): Promise<UsageWindowEntry[]> => {
        const response = await fetchUsageInfo(token, { timeoutMs: 10_000 });
        const decoded = decodeUsageInfo(response.payload);
        const usageResetAt = pickQuotaResetAt(decoded.usageRows);
        quotaResetCache.set(usageAccountKey, { resetAt: usageResetAt, checkedAt: now() });
        const windows: UsageWindowEntry[] = (decoded.usageRows || []).map((row) => ({
          name: localizeUsageWindowName(row.label),
          ...(typeof row.providerPercent === 'number' && Number.isFinite(row.providerPercent)
            ? { used: row.providerPercent }
            : {}),
          ...(row.providerTimestamp ? { resetsAt: row.providerTimestamp } : {}),
        }));
        cachedUsageQuota.set(usageAccountKey, { windows, checkedAt: now() });
        return windows;
      })();
      inflightUsageQuota.set(usageAccountKey, pending);
      try {
        return await pending;
      } finally {
        if (inflightUsageQuota.get(usageAccountKey) === pending) {
          inflightUsageQuota.delete(usageAccountKey);
        }
      }
    };
    try {
      let windows: UsageWindowEntry[];
      try {
        windows = await fetchWindowsSingleflight(accessToken, options?.asked === true);
      } catch (err) {
        if (isRetryableQuotaAuthError(err) && !refreshedInCall) {
          const refreshed = await tryRefreshUsageToken();
          if (!refreshed.ok) return refreshed.failure;
          accessToken = refreshed.token;
          windows = await fetchWindowsSingleflight(accessToken, true);
        } else {
          throw err;
        }
      }
      let postAuth: StoredAuthRecord | null | undefined;
      try {
        postAuth = await getAuth();
      } catch {
        postAuth = auth;
      }
      if (!postAuth || postAuth.type !== 'oauth' || typeof postAuth.refresh !== 'string' || !postAuth.refresh) {
        return { error: 'OAUTH_LOGGED_OUT', windows: [], signIn: 'expired' as const };
      }
      if (postAuth.refresh !== expectedRefresh && postAuth.refresh !== refreshState.rotatedRefresh) {
        return { error: 'OAUTH_ACCOUNT_CHANGED', windows: [], signIn: 'kept' as const };
      }
      const effectiveTier =
        (typeof postAuth.subscriptionTier === 'string' && postAuth.subscriptionTier) ||
        auth.subscriptionTier;
      const plan = formatSubscriptionPlan(effectiveTier);
      const user =
        (typeof postAuth.accountId === 'string' && postAuth.accountId) ||
        (typeof auth.accountId === 'string' && auth.accountId ? auth.accountId : undefined);
      return {
        ...(plan ? { plan } : {}),
        ...(user ? { user } : {}),
        windows,
        signIn: 'kept',
      };
    } catch (err) {
      const rawCode = (err as { code?: unknown } | null)?.code;
      const code = (typeof rawCode === 'string' && rawCode) || 'QUOTA_REFRESH_FAILED';
      const signIn = ['QUOTA_AUTH_REJECTED', 'OAUTH_REFRESH_FAILED', 'OAUTH_LOGGED_OUT'].includes(code)
        ? 'expired' as const
        : 'kept' as const;
      return { error: code, windows: [], signIn };
    }
  }

  return {
    auth: {
      provider: PROVIDER_ID,
      icon: GEMINI_APP_ICON,
      loader,
      refresh,
      usage,
      // 仅暴露一个 OAuth 方式：Magpie GUI 对单方式 provider 会自动打开浏览器并显示等待页；
      // 多方式会先弹出“用哪种方式登录”选择框，新插件没有 moved 内置一键逻辑。
      methods: [
        {
          type: 'oauth',
          label: 'Sign in with Google (browser)',
          labels: { zh: '使用 Google 账号登录（浏览器）' },
          authorize: () => beginLoopbackAuthorize(),
        },
      ],
    },
    getSubscriptionTier: () => displayTierState.tier,
    resolveAccountLabel: (accountKey: string) => knownAccountLabels.get(accountKey),
    listKnownAccounts,
    registerKnownAccount,
  };
}
