import crypto from 'node:crypto';
import {
  startLoopbackLogin as defaultStartLoopbackLogin,
  refreshNativeCredential as defaultRefreshNativeCredential,
} from '../../native-wire/oauth-loopback.ts';
import { acceptGoogleMainTerms as defaultAcceptGoogleMainTerms } from '../../src/gateway/terms.ts';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.ts';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.ts';
import { identifyGoogleAccount as defaultIdentifyGoogleAccount } from '../../src/gateway/oauth-identity.ts';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.ts';
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.ts';
import { decodeUsageInfo as defaultDecodeUsageInfo } from '../../src/gateway/quota.ts';
import { GEMINI_APP_ICON, PROVIDER_ID, VIRTUAL_BASE_URL } from './models.ts';
import { bestEffort } from '../../src/best-effort.ts';
import { createOpenCodeFetch, type OpenTurnFunction, type UploadImagesFunction, type ResolvedAccessToken } from './fetch.ts';
import type { ContinuationStore } from '../../src/gateway/continuation-store.ts';
import type { ContinuationCache } from '../../src/gateway/continuation-cache.ts';
import {
  DEFAULT_OPENCODE_TIMEOUT_MS,
  MIN_OPENCODE_TIMEOUT_MS,
  MAX_OPENCODE_TIMEOUT_MS,
  OPENCODE_TIMEOUT_MS_ENV,
  parseOpenCodeTimeoutMs,
  resolveOpenCodeAcceptTerms,
  resolveOpenCodeStreamThoughts,
  resolveOpenCodeTimeoutMs,
  resolvePrefixCacheEnabled,
} from './options.ts';

export {
  DEFAULT_OPENCODE_TIMEOUT_MS,
  MIN_OPENCODE_TIMEOUT_MS,
  MAX_OPENCODE_TIMEOUT_MS,
  OPENCODE_TIMEOUT_MS_ENV,
  parseOpenCodeTimeoutMs,
  resolveOpenCodeAcceptTerms,
  resolveOpenCodeStreamThoughts,
  resolveOpenCodeTimeoutMs,
};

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
    providerPercent?: number | undefined;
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
  streamThoughts?: boolean | undefined;
  timeoutMs?: number | string | undefined;
  prefixCacheStore?: ContinuationStore | null | undefined;
  prefixCachePersist?: boolean | string | null | undefined;
  continuationCache?: ContinuationCache | undefined;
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

// 输入：上游默认实现；输出：本地类型视图；预期：运行时函数不变，仅收紧调用签名。
const defaultStartLoopbackLoginTyped =
  defaultStartLoopbackLogin as StartLoopbackLoginFunction;
const defaultRefreshNativeCredentialTyped =
  defaultRefreshNativeCredential as RefreshNativeCredentialFunction;
const defaultAcceptGoogleMainTermsTyped =
  defaultAcceptGoogleMainTerms as AcceptGoogleMainTermsFunction;
const defaultFetchGoogleSubscriptionTyped =
  defaultFetchGoogleSubscription as FetchPayloadFunction;
const defaultDecodeSubscriptionTyped =
  defaultDecodeSubscription as DecodeSubscriptionFunction;
const defaultIdentifyGoogleAccountTyped =
  defaultIdentifyGoogleAccount as IdentifyGoogleAccountFunction;
const defaultFetchGoogleUsageInfoTyped =
  defaultFetchGoogleUsageInfo as FetchPayloadFunction;
const defaultDecodeUsageInfoTyped =
  defaultDecodeUsageInfo as DecodeUsageInfoFunction;
const defaultOAuthProfile: OAuthProfile = { ...DEFAULT_OAUTH_PROFILE, scopes: [...DEFAULT_OAUTH_PROFILE.scopes] };

const FLEXIBLE_API_SCOPE = 'https://www.googleapis.com/auth/flexible-api';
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
export function formatSubscriptionPlan(tier: string | null | undefined): string {
  const raw = typeof tier === 'string' ? tier.trim() : '';
  if (!raw || raw === 'unknown') return '';
  const labels: Readonly<Record<string, string>> = {
    free: 'Free',
    pro: 'Pro',
    ultra: 'Ultra',
    plus: 'Plus',
    ultra_neon: 'Ultra Neon',
  };
  return labels[raw.toLowerCase()] ?? raw;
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
  timeoutMs,
  prefixCacheStore,
  prefixCachePersist,
  continuationCache,
  startLoopbackLogin = defaultStartLoopbackLoginTyped,
  refreshNativeCredential = defaultRefreshNativeCredentialTyped,
  acceptGoogleMainTerms = defaultAcceptGoogleMainTermsTyped,
  fetchGoogleSubscription,
  fetchGoogleUsageInfo,
  fetchUsageInfo = defaultFetchGoogleUsageInfoTyped,
  decodeUsageInfo = defaultDecodeUsageInfoTyped,
  decodeSubscription = defaultDecodeSubscriptionTyped,
  identifyGoogleAccount = defaultIdentifyGoogleAccountTyped,
  defaultProfile = defaultOAuthProfile,
  openTurn,
  uploadImages,
  postCompleteGraceMs,
  now = Date.now,
}: OpenCodeAuthHookDeps = {}) {
  // 设置页保存后宿主重载插件，本次加载内是否接受条款的值固定。
  const defaultAcceptTerms = acceptTerms ?? resolveOpenCodeAcceptTerms(env);
  const subscriptionFetch: FetchPayloadFunction =
    fetchGoogleSubscription || fetchGoogleUsageInfo || defaultFetchGoogleSubscriptionTyped;
  // Advisory display-only tier for provider.models(); each loader maintains its own isolated { identity, tier }.
  let displayTierState: { identity: string | null; tier: string } = { identity: null, tier: 'unknown' };
  const knownAccountLabels = new Map<string, string>();

  async function detectSubscriptionTier(accessToken: string, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<string> {
    try {
      const { payload } = await subscriptionFetch(accessToken, { signal, timeoutMs: 8000 });
      const sub = decodeSubscription(payload);
      return typeof sub.tier === 'string' && sub.tier ? sub.tier : 'unknown';
    } catch {
      return 'unknown';
    }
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
    return {
      type: 'success',
      refresh,
      access: scoped.accessToken,
      expires: computeExpiresAtMs(scoped.expiresInSeconds ?? tokens.expiresInSeconds, now),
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
    let tierState: { identity: string | null; tier: string } = { identity: null, tier: 'unknown' };
    let accountEpoch = 0;
    let inflightRefresh: Promise<ResolvedAccessToken> | null = null;
    let inflightRefreshIdentity: string | null = null;
    let inflightTierProbe: Promise<string> | null = null;
    let inflightTierProbeIdentity: string | null = null;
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

    const verifyIdentityMatches = async (expectedRefresh: string): Promise<StoredAuthRecord> => {
      const current = await getAuth();
      if (!current || current.type !== 'oauth' || typeof current.refresh !== 'string' || !current.refresh) {
        liveCred = null;
        diskRefresh = null;
        tierState = { identity: null, tier: 'unknown' };
        accountEpoch++;
        throw Object.assign(new Error('Google Gemini OAuth session is signed out. Run /connect to sign in again.'), {
          code: 'OAUTH_LOGGED_OUT',
          status: 401,
        });
      }
      const isInflightRotation =
        pendingDiskRefresh !== null &&
        current.refresh === pendingDiskRefresh &&
        accountEpoch === pendingDiskRefreshEpoch;
      if (current.refresh !== expectedRefresh && !isInflightRotation) {
        throw Object.assign(new Error('Google Gemini OAuth account changed during token refresh; retry request.'), {
          code: 'OAUTH_ACCOUNT_CHANGED',
          status: 401,
        });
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

    const resolveTierForIdentity = async (
      accessToken: string,
      identity: string,
      startEpoch: number,
      { signal }: { signal?: AbortSignal | undefined } = {},
    ): Promise<string> => {
      if (tierState.identity === identity && tierState.tier !== 'unknown') return tierState.tier;
      if (signal?.aborted) throw abortErrorFor(signal);
      if (inflightTierProbe && inflightTierProbeIdentity === identity) {
        return await raceWithSignal(inflightTierProbe, signal);
      }
      const probePromise = (async () => {
        const tier = await detectSubscriptionTier(accessToken);
        const currentLive = (): { refresh: string; access: string; expires: number } | null => liveCred;
        if (accountEpoch !== startEpoch || !liveCred || !diskRefresh) {
          if (!liveCred) {
            throw Object.assign(new Error('Google Gemini OAuth session is signed out. Run /connect to sign in again.'), {
              code: 'OAUTH_LOGGED_OUT',
              status: 401,
            });
          }
          throw Object.assign(new Error('Google Gemini OAuth account changed during token refresh; retry request.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        await verifyIdentityMatches(diskRefresh);
        const postVerifyLive = currentLive();
        if (accountEpoch !== startEpoch || !postVerifyLive) {
          if (!postVerifyLive) {
            throw Object.assign(new Error('Google Gemini OAuth session is signed out. Run /connect to sign in again.'), {
              code: 'OAUTH_LOGGED_OUT',
              status: 401,
            });
          }
          throw Object.assign(new Error('Google Gemini OAuth account changed during token refresh; retry request.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        if (tier !== 'unknown') {
          tierState = { identity: postVerifyLive.refresh, tier };
          displayTierState = { identity: postVerifyLive.refresh, tier };
        }
        return tier;
      })();
      inflightTierProbe = probePromise;
      inflightTierProbeIdentity = identity;
      void probePromise.finally(() => {
        if (inflightTierProbe === probePromise) {
          inflightTierProbe = null;
          inflightTierProbeIdentity = null;
        }
      }).catch(() => {});
      return await raceWithSignal(probePromise, signal);
    };

    const resolveAccessToken = async (
      { signal, forceRefresh = false }: { signal?: AbortSignal | undefined; forceRefresh?: boolean | undefined } = {},
    ): Promise<ResolvedAccessToken> => {
      const latest = await getAuth();
      if (!latest || latest.type !== 'oauth' || typeof latest.refresh !== 'string' || !latest.refresh) {
        liveCred = null;
        diskRefresh = null;
        tierState = { identity: null, tier: 'unknown' };
        accountEpoch++;
        throw Object.assign(new Error('Google Gemini OAuth session is signed out. Run /connect to sign in again.'), {
          code: 'OAUTH_LOGGED_OUT',
          status: 401,
        });
      }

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
        tierState = { identity: null, tier: 'unknown' };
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
          ...(accountLabel ? { accountLabel } : {}),
        };
      }

      const startRefreshIdentity = liveCred.refresh;
      const startDiskRefresh = diskRefresh;
      if (signal?.aborted) throw abortErrorFor(signal);
      if (inflightRefresh && inflightRefreshIdentity === startRefreshIdentity) {
        return await raceWithSignal(inflightRefresh, signal);
      }

      const refreshPromise = (async () => {
        const config = resolveOAuthConfig({ defaultProfile, env });
        const refreshed = await refreshNativeCredential(config, startRefreshIdentity);
        if (!refreshed?.accessToken) {
          throw Object.assign(new Error('OAuth refresh did not return an access token'), {
            code: 'OAUTH_REFRESH_FAILED',
            status: 401,
          });
        }
        // Probe subscription tier BEFORE mutating live state or writing back, then re-verify
        // auth identity AFTER all network awaits so account switch / logout during tier detection
        // can never overwrite the new account or return a stale token.
        const tier = await detectSubscriptionTier(refreshed.accessToken);
        const current = await verifyIdentityMatches(startDiskRefresh);
        const nextCred = {
          refresh: refreshed.refreshToken || startRefreshIdentity,
          access: refreshed.accessToken,
          expires: computeExpiresAtMs(refreshed.expiresInSeconds, now),
        };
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
              body: {
                ...current,
                type: 'oauth',
                refresh: nextCred.refresh,
                access: nextCred.access,
                expires: nextCred.expires,
              },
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
        const isSignedOut = (): boolean => liveCred === null;
        if (accountEpoch !== activeEpoch) {
          if (isSignedOut()) {
            throw Object.assign(new Error('Google Gemini OAuth session is signed out. Run /connect to sign in again.'), {
              code: 'OAUTH_LOGGED_OUT',
              status: 401,
            });
          }
          throw Object.assign(new Error('Google Gemini OAuth account changed during token refresh; retry request.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        liveCred = nextCred;
        if (persistedToDisk) {
          diskRefresh = nextCred.refresh;
        }
        if (tier !== 'unknown') {
          tierState = { identity: nextCred.refresh, tier };
          displayTierState = { identity: nextCred.refresh, tier };
        }
        const { accountKey, accountLabel } = resolveAccountIdentity({ ...current, refresh: nextCred.refresh }, nextCred.refresh);
        return {
          accessToken: nextCred.access,
          subscriptionTier: tier,
          accountEpoch: activeEpoch,
          accountKey,
          ...(accountLabel ? { accountLabel } : {}),
        };
      })();
      inflightRefresh = refreshPromise;
      inflightRefreshIdentity = startRefreshIdentity;
      void refreshPromise.finally(() => {
        if (inflightRefresh === refreshPromise) {
          inflightRefresh = null;
          inflightRefreshIdentity = null;
        }
      }).catch(() => {});
      return await raceWithSignal(refreshPromise, signal);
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
    const effectiveTimeoutMs =
      parseOpenCodeTimeoutMs(providerOptions?.timeoutMs) ??
      parseOpenCodeTimeoutMs(timeoutMs) ??
      resolveOpenCodeTimeoutMs(env);

    return {
      apiKey: 'gemini-app-oauth',
      baseURL: VIRTUAL_BASE_URL,
      fetch: createOpenCodeFetch({
        resolveAccessToken,
        getSubscriptionTier: () => tierState.tier,
        prefixCacheEnabled: effectivePrefixCache,
        streamThoughts: effectiveStreamThoughts,
        timeoutMs: effectiveTimeoutMs,
        ...(prefixCacheMaxEntries !== undefined ? { prefixCacheMaxEntries } : {}),
        ...(continuationCache ? { continuationCache } : {}),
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
      throw Object.assign(new Error('Google Gemini OAuth session is signed out. Sign in again.'), {
        code: 'OAUTH_LOGGED_OUT',
        status: 401,
        signIn: 'expired',
      });
    }
    const config = resolveOAuthConfig({ defaultProfile, env });
    const refreshed = await refreshNativeCredential(config, auth.refresh);
    if (!refreshed?.accessToken) {
      throw Object.assign(new Error('OAuth refresh did not return an access token'), {
        code: 'OAUTH_REFRESH_FAILED',
        status: 401,
        signIn: 'expired',
      });
    }
    return {
      access: refreshed.accessToken,
      refresh: refreshed.refreshToken || auth.refresh,
      expires: computeExpiresAtMs(refreshed.expiresInSeconds, now),
    };
  }

  async function usage(getAuth: GetAuthFunction) {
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
    const expectedRefresh = auth.refresh;
    let refreshedInCall = false;
    const refreshUsageToken = async (): Promise<string> => {
      const config = resolveOAuthConfig({ defaultProfile, env });
      const refreshed = await refreshNativeCredential(config, expectedRefresh);
      if (!refreshed?.accessToken) {
        throw Object.assign(new Error('OAuth refresh did not return an access token'), {
          code: 'OAUTH_REFRESH_FAILED',
          status: 401,
        });
      }
      const nextAccess = refreshed.accessToken;
      const nextRefresh = refreshed.refreshToken || expectedRefresh;
      const nextExpires = computeExpiresAtMs(refreshed.expiresInSeconds, now);
      try {
        const current = await getAuth();
        if (current && current.type === 'oauth' && current.refresh === expectedRefresh) {
          await client?.auth?.set?.({
            path: { id: PROVIDER_ID },
            body: {
              ...current,
              type: 'oauth',
              access: nextAccess,
              refresh: nextRefresh,
              expires: nextExpires,
            },
          });
        }
      } catch {
        // Non-fatal: usage can still read with the fresh in-memory access token.
      }
      return nextAccess;
    };
    let accessToken = typeof auth.access === 'string' ? auth.access : '';
    if (!accessToken || typeof auth.expires !== 'number' || !Number.isFinite(auth.expires) || auth.expires <= now() + 5_000) {
      try {
        accessToken = await refreshUsageToken();
        refreshedInCall = true;
      } catch (err) {
        const rawCode = (err as { code?: unknown } | null)?.code;
        const code = (typeof rawCode === 'string' && rawCode) || 'OAUTH_REFRESH_FAILED';
        return { error: code, windows: [], signIn: 'expired' as const };
      }
    }
    try {
      let response: { payload: Uint8Array };
      try {
        response = await fetchUsageInfo(accessToken, { timeoutMs: 10_000 });
      } catch (err) {
        const rawCode = (err as { code?: unknown } | null)?.code;
        if (rawCode === 'QUOTA_AUTH_REJECTED' && !refreshedInCall) {
          try {
            accessToken = await refreshUsageToken();
            refreshedInCall = true;
          } catch (refreshErr) {
            const refreshCode = (refreshErr as { code?: unknown } | null)?.code;
            return {
              error: (typeof refreshCode === 'string' && refreshCode) || 'OAUTH_REFRESH_FAILED',
              windows: [],
              signIn: 'expired' as const,
            };
          }
          response = await fetchUsageInfo(accessToken, { timeoutMs: 10_000 });
        } else {
          throw err;
        }
      }
      const decoded = decodeUsageInfo(response.payload);
      const windows = (decoded.usageRows || []).map((row) => ({
        name: localizeUsageWindowName(row.label),
        ...(Number.isFinite(row.providerPercent) ? { used: row.providerPercent } : {}),
        ...(row.providerTimestamp ? { resetsAt: row.providerTimestamp } : {}),
      }));
      const plan = formatSubscriptionPlan(auth.subscriptionTier);
      return {
        ...(plan ? { plan } : {}),
        ...(typeof auth.accountId === 'string' && auth.accountId ? { user: auth.accountId } : {}),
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
  };
}
