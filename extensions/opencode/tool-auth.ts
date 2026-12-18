import { refreshNativeCredential as defaultRefreshNativeCredential } from '../../native-wire/oauth-loopback.ts';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.ts';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.ts';
import {
  resolveOAuthConfig,
  type OAuthProfile,
  type RefreshNativeCredentialFunction,
  type FetchPayloadFunction,
  type DecodeSubscriptionFunction,
} from './auth.ts';
import { PROVIDER_ID } from './models.ts';
import type { McpCredential } from '../mcp/tool-types.ts';

// 输入：Magpie 插件认证记录；输出：读取/写回视图；预期：仅消费 OAuth 字段并保留其他元数据。
export interface MagpieStoredAuthRecord {
  type: string;
  refresh?: string | undefined;
  access?: string | undefined;
  expires?: number | undefined;
  subscriptionTier?: string | undefined;
  subscriptionRpc?: string | undefined;
  accountId?: string | undefined;
  accountEmail?: string | undefined;
  [key: string]: unknown;
}

// 输入：Magpie 插件宿主 client；输出：auth.lock/set 视图；预期：缺失方法时安全拒绝。
export interface MagpieToolAuthClient {
  auth?:
    | {
        lock?:
          | ((
              request: { path: { id: string } },
              fn: (stored: MagpieStoredAuthRecord | undefined) => unknown,
            ) => Promise<unknown>)
          | undefined;
        set?:
          | ((request: { path: { id: string }; body: MagpieStoredAuthRecord }) => Promise<unknown>)
          | undefined;
      }
    | undefined;
}

// 输入：工具认证外部依赖；输出：可注入测试视图；预期：默认使用真实 OAuth/订阅实现。
export interface MagpieToolAuthDeps {
  env?: NodeJS.ProcessEnv | undefined;
  defaultProfile?: OAuthProfile | undefined;
  now?: (() => number) | undefined;
  refreshNativeCredential?: RefreshNativeCredentialFunction | undefined;
  fetchGoogleSubscription?: FetchPayloadFunction | undefined;
  decodeSubscription?: DecodeSubscriptionFunction | undefined;
}

// 输入：工具认证管理器；输出：MCP 工具所需凭据；预期：账号切换重试受 accountEpoch 保护。
export interface MagpieToolAuth {
  getValidCredential: (options?: {
    signal?: AbortSignal | undefined;
    forceRefresh?: boolean | undefined;
    expectedAccountEpoch?: number | undefined;
  }) => Promise<McpCredential>;
}

const defaultRefreshNativeCredentialTyped =
  defaultRefreshNativeCredential as RefreshNativeCredentialFunction;
const defaultFetchGoogleSubscriptionTyped =
  defaultFetchGoogleSubscription as FetchPayloadFunction;
const defaultDecodeSubscriptionTyped =
  defaultDecodeSubscription as DecodeSubscriptionFunction;

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

// 输入：OAuth 有效期秒数与当前时间；输出：过期毫秒戳；预期：与 provider auth 相同的 5 分钟缓冲规则。
function computeExpiresAt(expiresInSeconds: number | null | undefined, nowMs: number): number {
  const ttlSeconds =
    Number.isFinite(expiresInSeconds) && typeof expiresInSeconds === 'number' && expiresInSeconds > 0
      ? expiresInSeconds
      : 3600;
  return nowMs + Math.max(60, ttlSeconds - 300) * 1000;
}

// 输入：Magpie client 与可注入依赖；输出：工具认证适配器；预期：通过 client.auth.lock/set 读写插件登录。
export function createMagpieToolAuth(
  client: MagpieToolAuthClient | null | undefined,
  deps: MagpieToolAuthDeps = {},
): MagpieToolAuth {
  const {
    env = process.env,
    defaultProfile,
    now = Date.now,
    refreshNativeCredential = defaultRefreshNativeCredentialTyped,
    fetchGoogleSubscription = defaultFetchGoogleSubscriptionTyped,
    decodeSubscription = defaultDecodeSubscriptionTyped,
  } = deps;
  let currentIdentity: string | null = null;
  let accountEpoch = 0;

  function noteIdentity(refresh: string | null): number {
    if (refresh === null) {
      if (currentIdentity !== null) {
        currentIdentity = null;
        accountEpoch++;
      }
      return accountEpoch;
    }
    if (currentIdentity !== refresh) {
      currentIdentity = refresh;
      accountEpoch++;
    }
    return accountEpoch;
  }

  function buildCredential(
    stored: MagpieStoredAuthRecord,
    access: string,
    refresh: string,
    expires: number,
    epoch: number,
  ): McpCredential {
    const subscriptionTier =
      typeof stored.subscriptionTier === 'string' && stored.subscriptionTier ? stored.subscriptionTier : 'unknown';
    const subscriptionRpc =
      typeof stored.subscriptionRpc === 'string' && stored.subscriptionRpc ? stored.subscriptionRpc : undefined;
    const accountId = typeof stored.accountId === 'string' ? stored.accountId : undefined;
    const accountEmail = typeof stored.accountEmail === 'string' ? stored.accountEmail : undefined;
    return {
      type: 'oauth',
      refresh,
      access,
      expires,
      subscriptionTier,
      ...(subscriptionRpc ? { subscriptionRpc } : {}),
      ...(accountId ? { accountId } : {}),
      ...(accountEmail ? { accountEmail } : {}),
      readOnlyExternal: false,
      diskRefresh: refresh,
      accountEpoch: epoch,
    };
  }

  async function detectSubscriptionTier(
    accessToken: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    try {
      const { payload } = await fetchGoogleSubscription(accessToken, {
        ...(signal ? { signal } : {}),
        timeoutMs: 8000,
      });
      const sub = decodeSubscription(payload);
      return typeof sub.tier === 'string' && sub.tier ? sub.tier : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async function getValidCredential({
    signal,
    forceRefresh = false,
    expectedAccountEpoch,
  }: {
    signal?: AbortSignal | undefined;
    forceRefresh?: boolean | undefined;
    expectedAccountEpoch?: number | undefined;
  } = {}): Promise<McpCredential> {
    const authApi = client?.auth;
    const lock = authApi?.lock;
    if (typeof lock !== 'function') {
      return fail('MAGPIE_AUTH_UNAVAILABLE', 'Magpie client.auth.lock is unavailable.');
    }
    const result = await lock({ path: { id: PROVIDER_ID } }, async (stored) => {
      if (!stored || stored.type !== 'oauth' || typeof stored.refresh !== 'string' || !stored.refresh) {
        noteIdentity(null);
        return fail(
          expectedAccountEpoch !== undefined ? 'OAUTH_LOGGED_OUT' : 'MCP_AUTH_REQUIRED',
          'Not signed in to Google Gemini. Sign in through Magpie first.',
        );
      }
      const startRefresh = stored.refresh;
      const epoch = noteIdentity(startRefresh);
      if (expectedAccountEpoch !== undefined && expectedAccountEpoch !== epoch) {
        return fail(
          'OAUTH_ACCOUNT_CHANGED',
          'Google Gemini account changed before retry; aborting to prevent cross-account replay.',
        );
      }
      const access = typeof stored.access === 'string' ? stored.access : '';
      const expires =
        typeof stored.expires === 'number' && Number.isFinite(stored.expires) ? stored.expires : 0;
      if (!forceRefresh && access && expires > now() + 60_000) {
        return buildCredential(stored, access, startRefresh, expires, epoch);
      }

      const config = resolveOAuthConfig({
        env,
        ...(defaultProfile ? { defaultProfile } : {}),
      });
      const refreshed = await refreshNativeCredential(
        config,
        startRefresh,
        signal ? { signal } : undefined,
      );
      if (!refreshed?.accessToken) {
        return fail('OAUTH_REFRESH_FAILED', 'OAuth refresh did not return an access token.');
      }
      const nextRefresh =
        typeof refreshed.refreshToken === 'string' && refreshed.refreshToken
          ? refreshed.refreshToken
          : startRefresh;
      const nextExpires = computeExpiresAt(refreshed.expiresInSeconds, now());
      const detectedTier = await detectSubscriptionTier(refreshed.accessToken, signal);
      const nextStored: MagpieStoredAuthRecord = {
        ...stored,
        type: 'oauth',
        refresh: nextRefresh,
        access: refreshed.accessToken,
        expires: nextExpires,
        ...(detectedTier !== 'unknown'
          ? { subscriptionTier: detectedTier, subscriptionRpc: 'GetUserStatus' }
          : {}),
      };
      const set = authApi?.set;
      if (typeof set === 'function') {
        await set({ path: { id: PROVIDER_ID }, body: nextStored });
        // A refresh-token rotation is still the same signed-in account; keep accountEpoch stable.
        currentIdentity = nextRefresh;
      }
      return buildCredential(nextStored, refreshed.accessToken, nextRefresh, nextExpires, epoch);
    });
    return result as McpCredential;
  }

  return { getValidCredential };
}
