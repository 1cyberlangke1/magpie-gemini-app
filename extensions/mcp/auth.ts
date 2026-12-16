import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import {
  startLoopbackLogin as defaultStartLoopbackLogin,
  refreshNativeCredential as defaultRefreshNativeCredential,
} from '../../native-wire/oauth-loopback.ts';
import {
  acceptGoogleMainTerms as defaultAcceptGoogleMainTerms,
  termsFailureCode,
} from '../../src/gateway/terms.ts';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.ts';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.ts';
import { identifyGoogleAccount as defaultIdentifyGoogleAccount } from '../../src/gateway/oauth-identity.ts';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.ts';
import { bestEffort } from '../../src/best-effort.ts';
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

// 输入：外部函数原始实现；输出：本模块类型视图；预期：运行时不变，仅收紧签名。
export type FetchPayloadFunction = (
  accessToken: string,
  options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined },
) => Promise<{ payload: Uint8Array }>;
export type DecodeSubscriptionFunction = (payload: Uint8Array) => { tier?: string | undefined };
export type IdentifyGoogleAccountFunction = (
  tokens: { accessToken: string },
  options: { timeoutMs: number; signal?: AbortSignal | undefined },
) => Promise<{ email?: string | null | undefined } | null | undefined>;
export type RefreshNativeCredentialFunction = (
  config: OAuthConfig,
  refreshToken: string,
  dependencies?: { signal?: AbortSignal | undefined },
) => Promise<OAuthTokenResult | null | undefined>;
import {
  DEFAULT_MCP_HOME_DIRNAME,
  MCP_AUTH_OWNER,
  assertWritableManagedAuthFile,
  clearStoredCredential,
  normalizeAccountEmail,
  normalizeTermsReceipt,
  readManagedFileIdentity,
  readStoredCredential,
  resolveAuthFilePath,
  updatePinnedCredentialInPlace,
  withAuthFileLock,
  writeStoredCredential,
} from './auth-store.ts';
import type { AuthStoreOwnerOpts, CredentialToWrite, ManagedFileIdentity, TermsReceipt } from './auth-store.ts';
export { DEFAULT_AUTH_FILENAME, DEFAULT_MCP_HOME_DIRNAME, clearStoredCredential, readStoredCredential, resolveAuthFilePath, writeStoredCredential } from './auth-store.ts';
export type { AuthStoreOwnerOpts, CredentialToWrite, ManagedFileIdentity, RawCredentialRecord, StoredCredential, TermsReceipt } from './auth-store.ts';

// 输入：内存中的外部凭据；输出：manager 统一凭据视图；预期：diskRefresh 区分磁盘身份。
export interface MemoryCredential {
  type: string;
  refresh: string;
  access: string;
  expires: number;
  subscriptionTier: string;
  subscriptionRpc?: string | undefined;
  accountEmail?: string | undefined;
  loginId?: string | undefined;
  termsAcceptedAt?: string | undefined;
  termsVersion?: number | undefined;
  readOnlyExternal: boolean;
  [key: string]: unknown;
}
export interface McpCredential extends MemoryCredential {
  diskRefresh: string;
  accountEpoch: number;
}

// 输入：外部函数原始实现；输出：本模块类型视图；预期：运行时不变，仅收紧签名。
export type McpStartLoopbackLoginFunction = (
  config: OAuthConfig,
  dependencies?: { signal?: AbortSignal | undefined },
) => Promise<LoopbackLoginSession>;
export interface TermsAcceptResult {
  acceptedAt?: string | null | undefined;
  version?: number | null | undefined;
  legacyVersion?: number | null | undefined;
  [key: string]: unknown;
}
export type McpAcceptGoogleMainTermsFunction = (
  accessToken: string,
  options: { signal?: AbortSignal | undefined; timeoutMs: number; beforeAccept?: (() => void) | undefined },
) => Promise<TermsAcceptResult>;

const defaultStartLoopbackLoginTyped =
  defaultStartLoopbackLogin as McpStartLoopbackLoginFunction;
const defaultRefreshNativeCredentialTyped =
  defaultRefreshNativeCredential as RefreshNativeCredentialFunction;
const defaultAcceptGoogleMainTermsTyped: McpAcceptGoogleMainTermsFunction =
  defaultAcceptGoogleMainTerms;
const defaultFetchGoogleSubscriptionTyped =
  defaultFetchGoogleSubscription as FetchPayloadFunction;
const defaultDecodeSubscriptionTyped =
  defaultDecodeSubscription as DecodeSubscriptionFunction;
const defaultIdentifyGoogleAccountTyped =
  defaultIdentifyGoogleAccount as IdentifyGoogleAccountFunction;
const defaultTermsFailureCode = termsFailureCode;
const defaultOAuthProfile: OAuthProfile = { ...DEFAULT_OAUTH_PROFILE, scopes: [...DEFAULT_OAUTH_PROFILE.scopes] };

const FLEXIBLE_API_SCOPE = 'https://www.googleapis.com/auth/flexible-api';
const FALLBACK_REFRESH_SCOPES = [
  'https://www.googleapis.com/auth/assistant',
  'https://www.googleapis.com/auth/gemini',
];

// 输入：默认 profile 与环境；输出：loopback 登录配置；预期：未配置 client ID 时抛错。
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

// 输入：有效期秒数（可缺失）；输出：过期毫秒戳；预期：无效值回落 3600 秒。
export function computeExpiresAtMs(expiresInSeconds: number | null | undefined): number {
  const ttlSeconds = Number.isFinite(expiresInSeconds) && (expiresInSeconds as number) > 0 ? (expiresInSeconds as number) : 3600;
  return Date.now() + Math.max(60, ttlSeconds - 300) * 1000;
}

// 输入：登录流程快照；输出：对外状态视图；预期：URL 仅在显式要求时出现。
export interface LoginFlowSnapshot {
  flowId: string;
  state: string;
  authorizationUrl?: string | undefined;
  acceptTerms: boolean;
  startedAt: string;
  expiresAt: string;
  subscriptionTier?: string | undefined;
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
}

// 输入：login 完成结果；输出：CLI 与工具层消费视图；预期：termsVersion 仅在接受后出现。
export interface McpLoginResult {
  authPath: string;
  subscriptionTier: string;
  accountEmail: string | null;
  termsAccepted: boolean;
  termsVersion?: number | undefined;
  expires: number;
}

// 输入：status() 结果；输出：面板与 CLI 消费视图；预期：未登录时 signedIn=false。
export interface McpAuthStatus {
  mode: 'oauth';
  authPath: string;
  signedIn: boolean;
  readOnlyExternal: boolean;
  accountEpoch: number;
  accountEmail: string | null;
  termsAccepted: boolean;
  termsVersion: number | null;
  termsAcceptedAt: string | null;
  subscriptionTier: string;
  subscriptionRpc: string | null;
  accessTokenValid: boolean;
  expiresAt: string | null;
  pendingLogin: LoginFlowSnapshot | null;
  lastLoginOutcome: LoginFlowSnapshot | null;
}

// 输入：manager 依赖；输出：工厂参数视图；预期：登录与网络依赖可注入测试替身。
export interface McpAuthManagerDeps {
  authPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  owner?: string | undefined;
  authPathEnv?: string | undefined;
  homeEnv?: string | undefined;
  defaultHomeDirname?: string | undefined;
  loginCommand?: string | undefined;
  startLoopbackLogin?: McpStartLoopbackLoginFunction | undefined;
  refreshNativeCredential?: RefreshNativeCredentialFunction | undefined;
  acceptGoogleMainTerms?: McpAcceptGoogleMainTermsFunction | undefined;
  fetchGoogleSubscription?: FetchPayloadFunction | undefined;
  fetchGoogleUsageInfo?: FetchPayloadFunction | undefined;
  decodeSubscription?: DecodeSubscriptionFunction | undefined;
  identifyGoogleAccount?: IdentifyGoogleAccountFunction | undefined;
  defaultProfile?: OAuthProfile | undefined;
  now?: (() => number) | undefined;
}

export interface McpAuthManager {
  authPath: string;
  loadCredential: () => McpCredential | null;
  refreshCredential: (credential: McpCredential, options?: { signal?: AbortSignal | undefined }) => Promise<McpCredential>;
  getValidCredential: (options?: { signal?: AbortSignal | undefined; forceRefresh?: boolean | undefined; expectedAccountEpoch?: number | undefined }) => Promise<McpCredential>;
  ensureAccountEmail: (options?: { signal?: AbortSignal | undefined; force?: boolean | undefined }) => Promise<string | null>;
  recordVerifiedSubscription: (tier: unknown, options?: { expectedAccountEpoch?: number | undefined }) => boolean;
  acceptTermsNow: (options?: { signal?: AbortSignal | undefined; expectedAccountEpoch?: number | undefined }) => Promise<{ status: 'accepted'; version: number | null; acceptedAt: string | null }>;
  login: (options?: { remote?: boolean | undefined; acceptTerms?: boolean | undefined; signal?: AbortSignal | undefined; output?: NodeJS.WritableStream | undefined; input?: NodeJS.ReadableStream | undefined }) => Promise<McpLoginResult>;
  beginLogin: (options?: { acceptTerms?: boolean | undefined }) => Promise<LoginFlowSnapshot | null>;
  getLoginFlow: (flowId?: string | null, options?: { includeUrl?: boolean | undefined }) => LoginFlowSnapshot | null;
  completeLoginCallback: (flowId: string | null | undefined, callbackUrl: unknown) => Promise<LoginFlowSnapshot | null>;
  cancelLogin: (flowId?: string | null) => LoginFlowSnapshot | null;
  logout: (options?: { expectedAccountEpoch?: number | undefined }) => boolean;
  dispose: () => void;
  status: (options?: { includeLoginUrl?: boolean | undefined }) => McpAuthStatus;
}

// 输入：manager 依赖；输出：MCP 认证管理器；预期：所有状态按账号 epoch/generation 隔离。
export function createMcpAuthManager({
  authPath,
  env = process.env,
  owner = MCP_AUTH_OWNER,
  authPathEnv = 'GEMINI_MCP_AUTH_PATH',
  homeEnv = 'GEMINI_MCP_HOME',
  defaultHomeDirname = DEFAULT_MCP_HOME_DIRNAME,
  loginCommand = 'npx mcp-gemini-app login',
  startLoopbackLogin = defaultStartLoopbackLoginTyped,
  refreshNativeCredential = defaultRefreshNativeCredentialTyped,
  acceptGoogleMainTerms = defaultAcceptGoogleMainTermsTyped,
  fetchGoogleSubscription,
  fetchGoogleUsageInfo,
  decodeSubscription = defaultDecodeSubscriptionTyped,
  identifyGoogleAccount,
  defaultProfile = defaultOAuthProfile,
  now = Date.now,
}: McpAuthManagerDeps = {}): McpAuthManager {
  const subscriptionFetch: FetchPayloadFunction =
    fetchGoogleSubscription || fetchGoogleUsageInfo || defaultFetchGoogleSubscriptionTyped;
  const accountIdentifier: IdentifyGoogleAccountFunction | null =
    identifyGoogleAccount ??
    (fetchGoogleSubscription || fetchGoogleUsageInfo ? null : defaultIdentifyGoogleAccountTyped);
  const resolvedAuthPath = authPath
    ? path.resolve(authPath)
    : resolveAuthFilePath(env, { authPathEnv, homeEnv, defaultHomeDirname });
  const ownerOpts: AuthStoreOwnerOpts = { expectedOwner: owner, authPathEnv };
  let inflightRefresh: Promise<McpCredential> | null = null;
  let inflightIdentity: string | null = null;
  let inflightGen = -1;
  let inflightEmailBackfill: Promise<string | null> | null = null;
  let inflightEmailIdentity: string | null = null;
  let inflightEmailGen = -1;
  let emailBackfillAttemptedEpoch = -1;
  let authGeneration = 0;
  let accountEpoch = 0;
  let lastSeenDiskRefresh: string | null = null;
  // Separate external file identity (diskRefresh) from live in-memory rotated credential.
  let memoryExternalState: { diskRefresh: string; cred: MemoryCredential } | null = null;
  let externalEmailCache: { diskRefresh: string | null; email: string | null } = { diskRefresh: null, email: null };
  let externalTermsCache: { diskRefresh: string | null; termsAcceptedAt: string | null; termsVersion: number | null } = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
  let externalSubscriptionCache: { diskRefresh: string | null; subscriptionTier: string | null; subscriptionRpc: string | null } = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };

  async function detectSubscriptionTier(accessToken: string, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<string> {
    try {
      const { payload } = await subscriptionFetch(accessToken, { signal, timeoutMs: 8000 });
      const sub = decodeSubscription(payload);
      return typeof sub.tier === 'string' && sub.tier ? sub.tier : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async function detectAccountEmail(accessToken: string, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<string | null> {
    if (typeof accountIdentifier !== 'function' || !accessToken) return null;
    try {
      const identity = await accountIdentifier({ accessToken }, { signal, timeoutMs: 5000 });
      return normalizeAccountEmail(identity?.email);
    } catch (err) {
      if (signal?.aborted) throw err;
      return null;
    }
  }

  function loadCredential(): McpCredential | null {
    const stored = readStoredCredential(resolvedAuthPath, ownerOpts);
    if (!stored) {
      if (lastSeenDiskRefresh !== null) {
        accountEpoch++;
        lastSeenDiskRefresh = null;
        emailBackfillAttemptedEpoch = -1;
      }
      memoryExternalState = null;
      externalEmailCache = { diskRefresh: null, email: null };
      externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
      externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
      return null;
    }
    if (lastSeenDiskRefresh !== stored.refresh) {
      if (lastSeenDiskRefresh !== null) {
        accountEpoch++;
        memoryExternalState = null;
        externalEmailCache = { diskRefresh: null, email: null };
        externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
        externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
        emailBackfillAttemptedEpoch = -1;
      }
      if (
        activeLoginFlow &&
        (activeLoginFlow.state === 'failed' || activeLoginFlow.state === 'expired' || activeLoginFlow.state === 'cancelled')
      ) {
        activeLoginFlow = null;
      }
    }
    lastSeenDiskRefresh = stored.refresh;
    const cachedExternalEmail =
      stored.readOnlyExternal && externalEmailCache.diskRefresh === stored.refresh
        ? externalEmailCache.email
        : null;
    const cachedExternalTerms =
      stored.readOnlyExternal && externalTermsCache.diskRefresh === stored.refresh && externalTermsCache.termsAcceptedAt
        ? {
            termsAcceptedAt: externalTermsCache.termsAcceptedAt,
            ...(externalTermsCache.termsVersion !== null ? { termsVersion: externalTermsCache.termsVersion } : {}),
          }
        : {};
    const cachedExternalSub =
      stored.readOnlyExternal &&
      externalSubscriptionCache.diskRefresh === stored.refresh &&
      externalSubscriptionCache.subscriptionRpc === 'GetUserStatus' &&
      externalSubscriptionCache.subscriptionTier &&
      externalSubscriptionCache.subscriptionTier !== 'unknown'
        ? {
            subscriptionTier: externalSubscriptionCache.subscriptionTier,
            subscriptionRpc: 'GetUserStatus',
          }
        : null;
    if (stored.readOnlyExternal && memoryExternalState && memoryExternalState.diskRefresh === stored.refresh) {
      // Always prefer our in-memory refreshed/rotated credential for this external disk identity,
      // even if its access expiry is equal or shorter than the stale file entry.
      const resolvedEmail = memoryExternalState.cred.accountEmail || stored.accountEmail || cachedExternalEmail;
      const mergedTerms = normalizeTermsReceipt(
        memoryExternalState.cred.termsAcceptedAt ? memoryExternalState.cred : (stored.termsAcceptedAt ? stored : cachedExternalTerms),
      );
      return {
        ...memoryExternalState.cred,
        ...(cachedExternalSub ? cachedExternalSub : {}),
        ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
        ...mergedTerms,
        diskRefresh: stored.refresh,
        accountEpoch,
      };
    }
    const resolvedEmail = stored.accountEmail || cachedExternalEmail;
    const mergedTerms = normalizeTermsReceipt(stored.termsAcceptedAt ? stored : cachedExternalTerms);
    return {
      ...stored,
      ...(cachedExternalSub ? cachedExternalSub : {}),
      ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
      ...mergedTerms,
      diskRefresh: stored.refresh,
      accountEpoch,
    };
  }

  async function refreshCredential(credential: McpCredential, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<McpCredential> {
    if (!credential.refresh) {
      throw Object.assign(
        new Error(`Not signed in to Google Gemini. Run \`${loginCommand}\` in your terminal first.`),
        { code: 'MCP_AUTH_REQUIRED' },
      );
    }
    const startRefresh = credential.refresh;
    const startDiskRefresh = credential.diskRefresh || credential.refresh;
    const startGen = authGeneration;
    const startEpoch = credential.accountEpoch;
    if (inflightRefresh && inflightIdentity === startDiskRefresh && inflightGen === startGen) {
      return inflightRefresh;
    }
    const refreshPromise = (async () => {
      // Pin the original MCP-owned file inode BEFORE starting any network wait so a concurrent
      // login (rename to a new inode) or logout (unlink) during refresh can never be overwritten.
      let pinnedFd: number | null = null;
      let pinnedStat: fs.Stats | null = null;
      if (!credential.readOnlyExternal) {
        try {
          if (process.platform === "win32") {
            // Windows 打开句柄会阻止外部原子 rename；先仅记录文件身份，提交时在锁内重新打开。
            pinnedStat = fs.lstatSync(resolvedAuthPath);
          } else {
            pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
            pinnedStat = fs.fstatSync(pinnedFd);
          }
          if (!pinnedStat.isFile()) {
            throw Object.assign(new Error(`Credential path is not a regular file: ${resolvedAuthPath}`), {
              code: "UNSAFE_AUTH_PATH",
            });
          }
        } catch (err) {
          if (pinnedFd !== null) {
            const openedFd = pinnedFd; bestEffort(() => { fs.closeSync(openedFd); });
            pinnedFd = null;
          }
          if ((err as { code?: unknown } | null)?.code === "ENOENT") {
            throw Object.assign(new Error('Google Gemini session was signed out before token refresh.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          throw err;
        }
      }
      try {
        const config = resolveOAuthConfig({ defaultProfile, env });
        const refreshed = await refreshNativeCredential(config, startRefresh, { signal });
        if (!refreshed?.accessToken) {
          throw Object.assign(new Error('OAuth refresh did not return an access token'), {
            code: 'OAUTH_REFRESH_FAILED',
          });
        }
        const [subscriptionTier, detectedEmail] = await Promise.all([
          detectSubscriptionTier(refreshed.accessToken, { signal }),
          credential.accountEmail ? Promise.resolve(null) : detectAccountEmail(refreshed.accessToken, { signal }),
        ]);
        const commitExternalRefresh = () => {
          const currentStored = readStoredCredential(resolvedAuthPath, ownerOpts);
          if (authGeneration !== startGen || !currentStored) {
            throw Object.assign(new Error('Google Gemini session was signed out during token refresh.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          if (currentStored.refresh !== startDiskRefresh) {
            accountEpoch++;
            lastSeenDiskRefresh = currentStored.refresh;
            memoryExternalState = null;
            externalEmailCache = { diskRefresh: null, email: null };
            emailBackfillAttemptedEpoch = -1;
            throw Object.assign(new Error('Google Gemini account changed during token refresh; retry request.'), {
              code: 'OAUTH_ACCOUNT_CHANGED',
            });
          }
          const verifiedPrior =
            (credential.subscriptionRpc === 'GetUserStatus' ? credential.subscriptionTier : null) ||
            (currentStored.subscriptionRpc === 'GetUserStatus' ? currentStored.subscriptionTier : null);
          const resolvedTier = subscriptionTier !== 'unknown' ? subscriptionTier : (verifiedPrior || 'unknown');
          const resolvedEmail =
            detectedEmail ||
            normalizeAccountEmail(credential.accountEmail) ||
            normalizeAccountEmail(currentStored.accountEmail);
          const preservedTerms = normalizeTermsReceipt(
            credential.termsAcceptedAt ? credential : currentStored,
          );
          if (resolvedEmail) {
            externalEmailCache = { diskRefresh: startDiskRefresh, email: resolvedEmail };
          }
          const next: MemoryCredential = {
            type: 'oauth',
            refresh: refreshed.refreshToken || startRefresh,
            access: refreshed.accessToken as string,
            expires: computeExpiresAtMs(refreshed.expiresInSeconds),
            subscriptionTier: resolvedTier,
            ...(resolvedTier !== 'unknown' ? { subscriptionRpc: 'GetUserStatus' } : {}),
            ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
            ...preservedTerms,
            readOnlyExternal: true,
          };
          // Never write or create lockfiles next to an external/read-only auth file.
          memoryExternalState = { diskRefresh: startDiskRefresh, cred: next };
          return { ...next, diskRefresh: startDiskRefresh, accountEpoch: startEpoch };
        };
        // External/unmanaged auth files may live on read-only mounts; never create a .lock file beside them.
        if (credential.readOnlyExternal) {
          return commitExternalRefresh();
        }
        // Cross-process serialized AND pre-refresh inode-pinned compare-and-update for owned auth files.
        return withAuthFileLock(resolvedAuthPath, () => {
          if (authGeneration !== startGen) {
            throw Object.assign(new Error('Google Gemini session was signed out during token refresh.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          let next;
          let openedFd: number | null = null;
          try {
            openedFd = pinnedFd === null ? fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0)) : null;
            const commitFd = pinnedFd ?? openedFd;
            if (commitFd === null || pinnedStat === null) {
              throw Object.assign(new Error('Google Gemini session was signed out during token refresh.'), {
                code: 'OAUTH_LOGGED_OUT',
              });
            }
            next = updatePinnedCredentialInPlace(
              resolvedAuthPath,
              commitFd,
              pinnedStat,
              startDiskRefresh,
              (currentRaw) => {
                const verifiedPrior = (currentRaw.subscriptionRpc === 'GetUserStatus' ? currentRaw.subscriptionTier : null) as string | null;
                const resolvedTier = subscriptionTier !== 'unknown' ? subscriptionTier : (verifiedPrior || 'unknown');
                const resolvedEmail =
                  detectedEmail ||
                  normalizeAccountEmail(currentRaw.accountEmail) ||
                  normalizeAccountEmail(credential.accountEmail);
                const preservedTerms = normalizeTermsReceipt(
                  currentRaw.termsAcceptedAt ? currentRaw : credential,
                );
                return {
                  type: 'oauth',
                  refresh: refreshed.refreshToken || startRefresh,
                  access: refreshed.accessToken as string,
                  expires: computeExpiresAtMs(refreshed.expiresInSeconds),
                  subscriptionTier: resolvedTier,
                  ...(resolvedTier !== 'unknown' ? { subscriptionRpc: 'GetUserStatus' } : {}),
                  ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
                  ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
                  ...preservedTerms,
                  readOnlyExternal: false,
                };
              },
              ownerOpts,
            );
          } catch (err) {
            if ((err as { code?: unknown } | null)?.code === 'OAUTH_ACCOUNT_CHANGED') {
              const latest = readStoredCredential(resolvedAuthPath, ownerOpts);
              accountEpoch++;
              lastSeenDiskRefresh = latest?.refresh ?? null;
              memoryExternalState = null;
              externalEmailCache = { diskRefresh: null, email: null };
              externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
              externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
              emailBackfillAttemptedEpoch = -1;
            }
            if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
              throw Object.assign(new Error('Google Gemini session was signed out during token refresh.'), {
                code: 'OAUTH_LOGGED_OUT',
              });
            }
            throw err;
          } finally {
            if (openedFd !== null) {
              const fdToClose = openedFd;
              bestEffort(() => { fs.closeSync(fdToClose); });
            }
          }
          lastSeenDiskRefresh = next.refresh;
          return { ...next, diskRefresh: next.refresh, accountEpoch: startEpoch };
        });
      } finally {
        if (pinnedFd !== null) {
          const openedFd = pinnedFd; bestEffort(() => { fs.closeSync(openedFd); });
        }
      }
    })();
    inflightRefresh = refreshPromise;
    inflightIdentity = startDiskRefresh;
    inflightGen = startGen;
    try {
      return await refreshPromise;
    } finally {
      if (inflightRefresh === refreshPromise) {
        inflightRefresh = null;
        inflightIdentity = null;
        inflightGen = -1;
      }
    }
  }

  async function getValidCredential({ signal, forceRefresh = false, expectedAccountEpoch }: { signal?: AbortSignal | undefined; forceRefresh?: boolean | undefined; expectedAccountEpoch?: number | undefined } = {}): Promise<McpCredential> {
    const stored = loadCredential();
    if (!stored) {
      throw Object.assign(
        new Error(
          `Not signed in to Google Gemini. Open the Gemini App panel (or call \`gemini_account\` with \`action: "login"\`), or run \`${loginCommand}\` in your terminal.`,
        ),
        { code: expectedAccountEpoch !== undefined ? 'OAUTH_LOGGED_OUT' : 'MCP_AUTH_REQUIRED' },
      );
    }
    if (expectedAccountEpoch !== undefined && stored.accountEpoch !== expectedAccountEpoch) {
      throw Object.assign(new Error('Google Gemini account changed before retry; aborting to prevent cross-account replay.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
      });
    }
    if (!forceRefresh && stored.access && stored.expires > now() + 60_000) {
      return stored;
    }
    return refreshCredential(stored, { signal });
  }

  async function ensureAccountEmail({ signal, force = false }: { signal?: AbortSignal | undefined; force?: boolean | undefined } = {}): Promise<string | null> {
    const stored = loadCredential();
    if (!stored) return null;
    if (stored.accountEmail) return stored.accountEmail;
    if (typeof accountIdentifier !== 'function') return null;
    if (!force && emailBackfillAttemptedEpoch === stored.accountEpoch) return null;
    const startDiskRefresh = stored.diskRefresh || stored.refresh;
    const startGen = authGeneration;
    const startEpoch = stored.accountEpoch;
    if (inflightEmailBackfill && inflightEmailIdentity === startDiskRefresh && inflightEmailGen === startGen) {
      return inflightEmailBackfill;
    }
    const promise = (async () => {
      let pinnedFd: number | null = null;
      let pinnedStat: fs.Stats | null = null;
      if (!stored.readOnlyExternal) {
        try {
          if (process.platform === "win32") {
            pinnedStat = fs.lstatSync(resolvedAuthPath);
            if (!pinnedStat.isFile()) pinnedStat = null;
          } else {
            pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
            pinnedStat = fs.fstatSync(pinnedFd);
            if (!pinnedStat.isFile()) {
              fs.closeSync(pinnedFd);
              pinnedFd = null;
              return null;
            }
          }
        } catch {
          if (pinnedFd !== null) {
            const openedFd = pinnedFd; bestEffort(() => { fs.closeSync(openedFd); });
            pinnedFd = null;
          }
          return null;
        }
      }
      try {
        const cred = await getValidCredential({ signal, expectedAccountEpoch: startEpoch });
        if (cred.accountEmail) return cred.accountEmail;
        const email = await detectAccountEmail(cred.access, { signal });
        if (authGeneration !== startGen) return null;
        emailBackfillAttemptedEpoch = startEpoch;
        if (!email) return null;
        if (cred.readOnlyExternal) {
          const currentStored = readStoredCredential(resolvedAuthPath, ownerOpts);
          if (currentStored && currentStored.refresh === startDiskRefresh) {
            externalEmailCache = { diskRefresh: startDiskRefresh, email };
            if (memoryExternalState && memoryExternalState.diskRefresh === startDiskRefresh) {
              memoryExternalState = {
                ...memoryExternalState,
                cred: { ...memoryExternalState.cred, accountEmail: email },
              };
            }
          }
          return email;
        }
        try {
          const openedFd = pinnedFd === null ? fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0)) : null;
          try {
            withAuthFileLock(resolvedAuthPath, () => {
              if (authGeneration !== startGen) return;
              const commitFd = pinnedFd ?? openedFd;
              if (commitFd === null || pinnedStat === null) return;
              updatePinnedCredentialInPlace(
                resolvedAuthPath,
                commitFd,
                pinnedStat,
                cred.refresh,
                (currentRaw) => ({
                  type: 'oauth',
                  refresh: currentRaw.refresh.trim(),
                  access: typeof currentRaw.access === 'string' ? currentRaw.access : '',
                  expires: typeof currentRaw.expires === 'number' && Number.isFinite(currentRaw.expires) ? currentRaw.expires : 0,
                  subscriptionTier: typeof currentRaw.subscriptionTier === 'string' && currentRaw.subscriptionTier ? currentRaw.subscriptionTier : 'unknown',
                  ...(currentRaw.subscriptionRpc === 'GetUserStatus' ? { subscriptionRpc: 'GetUserStatus' } : {}),
                  ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
                  accountEmail: email,
                  ...normalizeTermsReceipt(currentRaw),
                  readOnlyExternal: false,
                }),
                ownerOpts,
              );
            });
          } finally {
            if (openedFd !== null) {
              const fdToClose = openedFd;
              bestEffort(() => { fs.closeSync(fdToClose); });
            }
          }
        } catch {
          // Concurrent login/logout/refresh changed the file; skip backfill cleanly.
        }
        return email;
      } catch (err) {
        if (signal?.aborted) throw err;
        return null;
      } finally {
        if (pinnedFd !== null) {
          const openedFd = pinnedFd; bestEffort(() => { fs.closeSync(openedFd); });
        }
      }
    })();
    inflightEmailBackfill = promise;
    inflightEmailIdentity = startDiskRefresh;
    inflightEmailGen = startGen;
    try {
      return await promise;
    } finally {
      if (inflightEmailBackfill === promise) {
        inflightEmailBackfill = null;
        inflightEmailIdentity = null;
        inflightEmailGen = -1;
      }
    }
  }

  function recordVerifiedSubscription(tier: unknown, { expectedAccountEpoch }: { expectedAccountEpoch?: number | undefined } = {}): boolean {
    const normalizedTier = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
    if (!normalizedTier || normalizedTier === 'unknown') return false;
    const stored = loadCredential();
    if (!stored) return false;
    if (expectedAccountEpoch !== undefined && stored.accountEpoch !== expectedAccountEpoch) {
      return false;
    }
    if (stored.subscriptionRpc === 'GetUserStatus' && stored.subscriptionTier === normalizedTier) {
      return true;
    }
    const startDiskRefresh = stored.diskRefresh || stored.refresh;
    const startGen = authGeneration;
    if (stored.readOnlyExternal) {
      const currentStored = readStoredCredential(resolvedAuthPath, ownerOpts);
      if (!currentStored || currentStored.refresh !== startDiskRefresh) return false;
      externalSubscriptionCache = {
        diskRefresh: startDiskRefresh,
        subscriptionTier: normalizedTier,
        subscriptionRpc: 'GetUserStatus',
      };
      if (memoryExternalState && memoryExternalState.diskRefresh === startDiskRefresh) {
        memoryExternalState = {
          ...memoryExternalState,
          cred: {
            ...memoryExternalState.cred,
            subscriptionTier: normalizedTier,
            subscriptionRpc: 'GetUserStatus',
          },
        };
      }
      return true;
    }
    let pinnedFd: number | null = null;
    let pinnedStat: fs.Stats | null = null;
    try {
      pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
      pinnedStat = fs.fstatSync(pinnedFd);
      if (!pinnedStat.isFile()) return false;
      withAuthFileLock(resolvedAuthPath, () => {
        if (authGeneration !== startGen) return;
        updatePinnedCredentialInPlace(
          resolvedAuthPath,
          pinnedFd as number,
          pinnedStat as fs.Stats,
          stored.refresh,
          (currentRaw) => ({
            type: 'oauth',
            refresh: currentRaw.refresh.trim(),
            access: typeof currentRaw.access === 'string' ? currentRaw.access : '',
            expires: typeof currentRaw.expires === 'number' && Number.isFinite(currentRaw.expires) ? currentRaw.expires : 0,
            subscriptionTier: normalizedTier,
            subscriptionRpc: 'GetUserStatus',
            ...(normalizeAccountEmail(currentRaw.accountEmail) ? { accountEmail: normalizeAccountEmail(currentRaw.accountEmail) } : {}),
            ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
            ...normalizeTermsReceipt(currentRaw),
            readOnlyExternal: false,
          }),
          ownerOpts,
        );
      });
      return true;
    } catch {
      return false;
    } finally {
      if (pinnedFd !== null) {
        const openedFd = pinnedFd; bestEffort(() => { fs.closeSync(openedFd); });
      }
    }
  }

  const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;

  // 输入：登录流程内部状态；输出：snapshot/terminate 消费视图；预期：状态单向前进。
  interface LoginFlow {
    flowId: string;
    state: 'starting' | 'pending' | 'finalizing' | 'completed' | 'failed' | 'expired' | 'cancelled';
    authorizationUrl: string | null;
    acceptTerms: boolean;
    startedAt: number;
    expiresAt: number;
    startGen: number;
    subscriptionTier: string | null;
    errorCode: string | null;
    errorMessage: string | null;
    abortController: AbortController;
    session: LoopbackLoginSession | null;
    timer: ReturnType<typeof setTimeout> | null;
    completion: Promise<void> | null;
  }

  let activeLoginFlow: LoginFlow | null = null;
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  const getFlowState = (target: LoginFlow): LoginFlow['state'] => target.state;

  const SAFE_LOGIN_ERROR_MESSAGES: Record<string, string> = Object.freeze({
    LOGIN_DECLINED: 'Google sign-in was declined.',
    LOGIN_CANCELLED: 'Google sign-in was cancelled.',
    OAUTH_FLOW_EXPIRED: 'Sign-in link expired after 5 minutes. Start a new sign-in to continue.',
    OAUTH_FLOW_NOT_PENDING: 'No active sign-in flow matches that request. Start a new sign-in first.',
    INVALID_CALLBACK_URL: 'Invalid localhost redirect URL. Paste the full redirect URL containing code and state.',
    INVALID_LOGIN_STATE: 'Redirect URL state did not match this sign-in session.',
    LOGIN_ALREADY_USED: 'This sign-in flow has already been completed.',
    OAUTH_LISTENER_UNAVAILABLE: 'Could not bind localhost OAuth callback listener.',
    OAUTH_REFRESH_FAILED: 'Could not exchange a scoped Gemini access token. Try signing in again.',
    UNSAFE_AUTH_OVERWRITE: 'Cannot overwrite an external or read-only credential file.',
    OAUTH_ACCOUNT_CHANGED: 'Another session updated the signed-in Google account while this sign-in was pending. Review the active account and retry if needed.',
    OAUTH_LOGGED_OUT: 'The Google account was signed out while this sign-in was pending. Start a new sign-in to continue.',
    OAUTH_LOGIN_FAILED: 'Google OAuth sign-in failed. Try signing in again.',
  });

  function sanitizeLoginError(err: unknown, fallbackCode = 'OAUTH_LOGIN_FAILED'): { code: string; message: string } {
    const rawCodeValue = (err as { code?: unknown } | null)?.code;
    const rawCode = typeof rawCodeValue === 'string' && rawCodeValue ? rawCodeValue : '';
    const code = Object.hasOwn(SAFE_LOGIN_ERROR_MESSAGES, rawCode) ? rawCode : fallbackCode;
    return { code, message: SAFE_LOGIN_ERROR_MESSAGES[code] || (SAFE_LOGIN_ERROR_MESSAGES.OAUTH_LOGIN_FAILED as string) };
  }

  async function finalizeOAuthTokens(
    tokens: OAuthTokenResult | null | undefined,
    { config, acceptTerms = false, signal, output = null, assertStillActive = null, expectedIdentity = null }: {
      config: OAuthConfig;
      acceptTerms?: boolean | undefined;
      signal?: AbortSignal | undefined;
      output?: { write: (text: string) => unknown } | null | undefined;
      assertStillActive?: (() => void) | null | undefined;
      expectedIdentity?: ManagedFileIdentity | null | undefined;
    },
  ): Promise<McpLoginResult> {
    assertStillActive?.();
    if (!tokens || typeof tokens.refreshToken !== 'string' || !tokens.refreshToken) {
      throw Object.assign(new Error('Google OAuth login did not return a refresh token'), {
        code: 'OAUTH_LOGIN_FAILED',
      });
    }
    output?.write('Exchanging scoped Gemini access token…\n');
    const scoped = await refreshNativeCredential(config, tokens.refreshToken, { signal });
    assertStillActive?.();
    if (!scoped?.accessToken) {
      throw Object.assign(new Error('OAuth scoped token exchange did not return an access token'), {
        code: 'OAUTH_REFRESH_FAILED',
      });
    }
    let termsReceipt: TermsReceipt = {};
    if (acceptTerms) {
      output?.write('Submitting explicit Gemini terms acceptance…\n');
      try {
        const res = await acceptGoogleMainTerms(scoped.accessToken, { signal, timeoutMs: 15_000 });
        termsReceipt = normalizeTermsReceipt({
          termsAcceptedAt: res.acceptedAt || new Date(now()).toISOString(),
          termsVersion: res.version ?? res.legacyVersion ?? null,
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        // Non-fatal: accounts with already-accepted terms continue normally; user can retry in panel.
      }
      assertStillActive?.();
    }
    output?.write('Checking subscription tier…\n');
    const [subscriptionTier, accountEmail] = await Promise.all([
      detectSubscriptionTier(scoped.accessToken, { signal }),
      detectAccountEmail(scoped.accessToken, { signal }),
    ]);
    assertStillActive?.();
    const credential: CredentialToWrite & { refresh: string; access: string; expires: number } = {
      type: 'oauth',
      refresh: scoped.refreshToken || tokens.refreshToken,
      access: scoped.accessToken,
      expires: computeExpiresAtMs(scoped.expiresInSeconds ?? tokens.expiresInSeconds),
      subscriptionTier,
      ...(subscriptionTier !== 'unknown' ? { subscriptionRpc: 'GetUserStatus' } : {}),
      ...(accountEmail ? { accountEmail } : {}),
      loginId: crypto.randomBytes(12).toString('hex'),
      ...termsReceipt,
    };
    writeStoredCredential(resolvedAuthPath, credential, { ...ownerOpts, expectedIdentity });
    authGeneration++;
    accountEpoch++;
    emailBackfillAttemptedEpoch = -1;
    memoryExternalState = null;
    externalEmailCache = { diskRefresh: null, email: null };
    externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
    externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
    lastSeenDiskRefresh = credential.refresh;
    return {
      authPath: resolvedAuthPath,
      subscriptionTier,
      accountEmail,
      termsAccepted: Boolean(termsReceipt.termsAcceptedAt),
      ...(termsReceipt.termsVersion !== undefined ? { termsVersion: termsReceipt.termsVersion } : {}),
      expires: credential.expires,
    };
  }

  async function acceptTermsNow({ signal, expectedAccountEpoch }: { signal?: AbortSignal | undefined; expectedAccountEpoch?: number | undefined } = {}): Promise<{ status: 'accepted'; version: number | null; acceptedAt: string | null }> {
    if (
      expectedAccountEpoch !== undefined &&
      (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0)
    ) {
      throw Object.assign(new Error('Invalid expected account snapshot for Terms of Service confirmation.'), {
        code: 'INVALID_TOS_CONSENT',
      });
    }
    const initial = await getValidCredential({ signal, expectedAccountEpoch });
    const startGen = authGeneration;
    const startEpoch = initial.accountEpoch;
    const startDiskRefresh = initial.diskRefresh || initial.refresh;
    let pinnedFd: number | null = null;
    let pinnedStat: fs.Stats | null = null;
    if (!initial.readOnlyExternal) {
      try {
        if (process.platform === "win32") {
          // Windows 打开的文件句柄会阻止外部 rename 原子替换；先仅记录身份，提交时在锁内重新打开。
          pinnedStat = fs.lstatSync(resolvedAuthPath);
          if (!pinnedStat.isFile()) pinnedStat = null;
        } else {
          pinnedFd = fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
          pinnedStat = fs.fstatSync(pinnedFd);
          if (!pinnedStat.isFile()) {
            fs.closeSync(pinnedFd);
            pinnedFd = null;
            pinnedStat = null;
          }
        }
      } catch {
        if (pinnedFd !== null) {
          const openedFd = pinnedFd; bestEffort(() => { fs.closeSync(openedFd); });
          pinnedFd = null;
        }
        pinnedStat = null;
      }
    }
    const assertAccountStillMatches = () => {
      const latest = loadCredential();
      if (authGeneration !== startGen || !latest || latest.accountEpoch !== startEpoch) {
        throw Object.assign(
          new Error('Google Gemini account changed before Terms of Service acceptance completed; review the active account and retry if needed.'),
          { code: !latest ? 'OAUTH_LOGGED_OUT' : 'OAUTH_ACCOUNT_CHANGED' },
        );
      }
      if (!initial.readOnlyExternal && pinnedStat !== null) {
        let currentStat: fs.Stats;
        try {
          currentStat = fs.lstatSync(resolvedAuthPath);
        } catch (err) {
          if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
            throw Object.assign(new Error('Google Gemini session was signed out before Terms of Service acceptance completed.'), {
              code: 'OAUTH_LOGGED_OUT',
            });
          }
          throw err;
        }
        if (!currentStat.isFile() || currentStat.dev !== pinnedStat.dev || currentStat.ino !== pinnedStat.ino) {
          throw Object.assign(
            new Error('Google Gemini account changed before Terms of Service acceptance completed; review the active account and retry if needed.'),
            { code: 'OAUTH_ACCOUNT_CHANGED' },
          );
        }
      }
    };
    const submitTerms = async (accessToken: string): Promise<TermsAcceptResult> => {
      try {
        return await acceptGoogleMainTerms(accessToken, {
          signal,
          timeoutMs: 15_000,
          beforeAccept: assertAccountStillMatches,
        });
      } catch (err) {
        const errView = err as { code?: unknown; termsEvidence?: { operation?: unknown; rstCode?: unknown } | null } | null;
        if (
          signal?.aborted ||
          errView?.code === 'TOS_CANCELLED' ||
          errView?.code === 'OAUTH_ACCOUNT_CHANGED' ||
          errView?.code === 'OAUTH_LOGGED_OUT'
        ) {
          throw err;
        }
        const safeCode = defaultTermsFailureCode(err);
        const ev = errView?.termsEvidence ?? null;
        const detailParts: string[] = [];
        if (typeof ev?.operation === 'string' && ev.operation) detailParts.push(`during ${ev.operation}`);
        if (typeof ev?.rstCode === 'number' && Number.isSafeInteger(ev.rstCode) && ev.rstCode > 0) detailParts.push(`rstCode=${String(ev.rstCode)}`);
        const detail = detailParts.length ? ` (${safeCode}, ${detailParts.join(', ')})` : ` (${safeCode})`;
        throw Object.assign(
          new Error(`Could not submit Gemini Terms of Service acceptance${detail}. Your Google sign-in is still active; if Gemini already works with this account, no action is needed.`),
          {
            code: safeCode,
            ...(ev ? { termsEvidence: ev } : {}),
            cause: err,
          },
        );
      }
    };
    try {
      let cred = initial;
      let result: TermsAcceptResult;
      try {
        result = await submitTerms(cred.access);
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === 'TOS_AUTH_REJECTED' && !signal?.aborted) {
          cred = await getValidCredential({ signal, forceRefresh: true, expectedAccountEpoch: startEpoch });
          result = await submitTerms(cred.access);
        } else {
          throw err;
        }
      }
      const latestBeforeCommit = loadCredential();
      if (authGeneration !== startGen || !latestBeforeCommit || latestBeforeCommit.accountEpoch !== startEpoch) {
        throw Object.assign(
          new Error('Google Gemini account changed before Terms of Service acceptance completed; review the active account and retry if needed.'),
          { code: 'OAUTH_ACCOUNT_CHANGED' },
        );
      }
      const receipt = normalizeTermsReceipt({
        termsAcceptedAt: result.acceptedAt || new Date(now()).toISOString(),
        termsVersion: result.version ?? result.legacyVersion ?? null,
      });
      if (cred.readOnlyExternal) {
        externalTermsCache = {
          diskRefresh: startDiskRefresh,
          termsAcceptedAt: receipt.termsAcceptedAt || null,
          termsVersion: receipt.termsVersion ?? null,
        };
        if (memoryExternalState && memoryExternalState.diskRefresh === startDiskRefresh) {
          memoryExternalState = {
            ...memoryExternalState,
            cred: { ...memoryExternalState.cred, ...receipt },
          };
        }
      } else if (pinnedStat !== null) {
        withAuthFileLock(resolvedAuthPath, () => {
          if (authGeneration !== startGen) {
            throw Object.assign(new Error('Google Gemini account changed during Terms of Service acceptance.'), {
              code: 'OAUTH_ACCOUNT_CHANGED',
            });
          }
          const openedFd = pinnedFd === null ? fs.openSync(resolvedAuthPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0)) : null;
          const commitFd = pinnedFd ?? openedFd;
          if (commitFd !== null) {
            try {
              updatePinnedCredentialInPlace(
                resolvedAuthPath,
                commitFd,
                pinnedStat,
                cred.refresh,
                (currentRaw) => ({
                  type: 'oauth',
                  refresh: currentRaw.refresh.trim(),
                  access: typeof currentRaw.access === 'string' ? currentRaw.access : '',
                  expires: typeof currentRaw.expires === 'number' && Number.isFinite(currentRaw.expires) ? currentRaw.expires : 0,
                  subscriptionTier: typeof currentRaw.subscriptionTier === 'string' && currentRaw.subscriptionTier ? currentRaw.subscriptionTier : 'unknown',
                  ...(currentRaw.subscriptionRpc === 'GetUserStatus' ? { subscriptionRpc: 'GetUserStatus' } : {}),
                  ...(normalizeAccountEmail(currentRaw.accountEmail) ? { accountEmail: normalizeAccountEmail(currentRaw.accountEmail) } : {}),
                  ...(typeof currentRaw.loginId === 'string' && currentRaw.loginId.trim() ? { loginId: currentRaw.loginId.trim() } : {}),
                  ...receipt,
                  readOnlyExternal: false,
                }),
                ownerOpts,
              );
            } finally {
              if (openedFd !== null) bestEffort(() => { fs.closeSync(openedFd); });
            }
          }
        });
      }
      return {
        status: 'accepted',
        version: receipt.termsVersion ?? null,
        acceptedAt: receipt.termsAcceptedAt ?? null,
      };
    } finally {
      if (pinnedFd !== null) {
        const openedFd = pinnedFd; bestEffort(() => { fs.closeSync(openedFd); });
      }
    }
  }

  function snapshotLoginFlow(flow: LoginFlow | null | undefined, { includeUrl = false }: { includeUrl?: boolean | undefined } = {}): LoginFlowSnapshot | null {
    if (!flow) return null;
    return {
      flowId: flow.flowId,
      state: flow.state,
      ...(includeUrl && flow.state === 'pending' && flow.authorizationUrl ? { authorizationUrl: flow.authorizationUrl } : {}),
      acceptTerms: flow.acceptTerms,
      startedAt: new Date(flow.startedAt).toISOString(),
      expiresAt: new Date(flow.expiresAt).toISOString(),
      ...(flow.subscriptionTier ? { subscriptionTier: flow.subscriptionTier } : {}),
      ...(flow.errorCode ? { errorCode: flow.errorCode } : {}),
      ...(flow.errorMessage ? { errorMessage: flow.errorMessage } : {}),
    };
  }

  function terminateLoginFlow(flow: LoginFlow | null | undefined, nextState: LoginFlow['state'], reason: string = 'LOGIN_CANCELLED', errorInfo: { code: string; message: string } | null = null): LoginFlowSnapshot | null {
    if (!flow) return null;
    if (flow.timer) {
      clearTimeout(flow.timer);
      flow.timer = null;
    }
    const isActive = flow.state === 'starting' || flow.state === 'pending' || flow.state === 'finalizing';
    if (isActive) {
      flow.state = nextState;
      flow.authorizationUrl = null;
      if (errorInfo) {
        flow.errorCode = errorInfo.code;
        flow.errorMessage = errorInfo.message;
      } else if (nextState === 'expired') {
        flow.errorCode = 'OAUTH_FLOW_EXPIRED';
        flow.errorMessage = SAFE_LOGIN_ERROR_MESSAGES.OAUTH_FLOW_EXPIRED as string;
      }
      bestEffort(() => { flow.abortController.abort(Object.assign(new Error(reason), { code: reason })); });
      bestEffort(() => { flow.session?.close(reason); });
    }
    flow.session = null;
    return snapshotLoginFlow(flow);
  }

  function closePendingLoginFlow(reason = 'LOGIN_CANCELLED') {
    const flow = activeLoginFlow;
    if (!flow) return null;
    const targetState = reason === 'OAUTH_FLOW_EXPIRED' ? 'expired' : 'cancelled';
    return terminateLoginFlow(flow, targetState, reason);
  }

  async function beginLogin({ acceptTerms = false }: { acceptTerms?: boolean | undefined } = {}): Promise<LoginFlowSnapshot | null> {
    if (isDisposed()) {
      throw Object.assign(new Error('Auth manager is shutting down.'), { code: 'LOGIN_CANCELLED' });
    }
    assertWritableManagedAuthFile(resolvedAuthPath, 'UNSAFE_AUTH_OVERWRITE', 'overwrite', ownerOpts);
    const startFileIdentity = readManagedFileIdentity(resolvedAuthPath, ownerOpts);
    closePendingLoginFlow('LOGIN_SUPERSEDED');

    const config = resolveOAuthConfig({ defaultProfile, env });
    const startedAt = now();
    const startGen = authGeneration;
    const flow: LoginFlow = {
      flowId: crypto.randomBytes(12).toString('hex'),
      state: 'starting',
      authorizationUrl: null,
      acceptTerms,
      startedAt,
      expiresAt: startedAt + PENDING_LOGIN_TTL_MS,
      startGen,
      subscriptionTier: null,
      errorCode: null,
      errorMessage: null,
      abortController: new AbortController(),
      session: null,
      timer: null,
      completion: null,
    };
    // Synchronously reserve ownership BEFORE awaiting listener startup so concurrent calls or dispose() never leak a listener.
    activeLoginFlow = flow;

    let session: LoopbackLoginSession;
    try {
      session = await startLoopbackLogin(config, { signal: flow.abortController.signal });
    } catch (err) {
      const safe = sanitizeLoginError(err, 'OAUTH_LISTENER_UNAVAILABLE');
      terminateLoginFlow(flow, 'failed', safe.code, safe);
      throw Object.assign(new Error(safe.message), { code: safe.code });
    }

    // Re-check ownership after async startup: dispose(), logout(), cancelLogin(), or a newer beginLogin() may have superseded us.
    if (isDisposed() || activeLoginFlow !== flow || flow.state !== 'starting' || flow.abortController.signal.aborted) {
      bestEffort(() => { session.close('LOGIN_SUPERSEDED'); });
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.LOGIN_CANCELLED), { code: 'LOGIN_CANCELLED' });
    }

    const authUrl = typeof session.authorizationUrl === 'string' && session.authorizationUrl.trim()
      ? session.authorizationUrl.trim()
      : '';
    if (!authUrl) {
      bestEffort(() => { session.close('INVALID_LOGIN_URL'); });
      const safe = sanitizeLoginError(null, 'OAUTH_LOGIN_FAILED');
      terminateLoginFlow(flow, 'failed', safe.code, safe);
      throw Object.assign(new Error(safe.message), { code: safe.code });
    }

    flow.session = session;
    flow.authorizationUrl = authUrl;
    flow.state = 'pending';

    flow.timer = setTimeout(() => {
      if (activeLoginFlow === flow && (flow.state === 'pending' || flow.state === 'finalizing')) {
        terminateLoginFlow(flow, 'expired', 'OAUTH_FLOW_EXPIRED');
      }
    }, PENDING_LOGIN_TTL_MS);
    flow.timer.unref();

    const assertStillActive = () => {
      if (
        isDisposed() ||
        activeLoginFlow !== flow ||
        flow.abortController.signal.aborted ||
        (flow.state !== 'pending' && flow.state !== 'finalizing') ||
        authGeneration !== startGen ||
        now() >= flow.expiresAt
      ) {
        throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.LOGIN_CANCELLED), { code: 'LOGIN_CANCELLED' });
      }
    };

    flow.completion = Promise.resolve()
      .then(() => session.done)
      .then(async (tokens) => {
        assertStillActive();
        flow.state = 'finalizing';
        flow.authorizationUrl = null;
        const result = await finalizeOAuthTokens(tokens, {
          config,
          acceptTerms: flow.acceptTerms,
          signal: flow.abortController.signal,
          assertStillActive,
          expectedIdentity: startFileIdentity,
        });
        if (activeLoginFlow === flow && getFlowState(flow) === 'finalizing' && !flow.abortController.signal.aborted) {
          flow.state = 'completed';
          flow.subscriptionTier = result.subscriptionTier;
        }
      })
      .catch((err: unknown) => {
        if (flow.state !== 'pending' && flow.state !== 'finalizing') return;
        const safe = sanitizeLoginError(err, 'OAUTH_LOGIN_FAILED');
        terminateLoginFlow(flow, safe.code === 'LOGIN_CANCELLED' ? 'cancelled' : 'failed', safe.code, safe);
      })
      .finally(() => {
        if (flow.timer) {
          clearTimeout(flow.timer);
          flow.timer = null;
        }
        bestEffort(() => { flow.session?.close('LOGIN_CLEANUP'); });
        flow.session = null;
      });

    return snapshotLoginFlow(flow, { includeUrl: true });
  }

  function getLoginFlow(flowId?: string | null, { includeUrl = false }: { includeUrl?: boolean | undefined } = {}): LoginFlowSnapshot | null {
    if (!activeLoginFlow) return null;
    if (flowId && activeLoginFlow.flowId !== flowId) return null;
    return snapshotLoginFlow(activeLoginFlow, { includeUrl });
  }

  async function completeLoginCallback(flowId: string | null | undefined, callbackUrl: unknown): Promise<LoginFlowSnapshot | null> {
    const flow = activeLoginFlow;
    if (!flow || (flowId && flow.flowId !== flowId)) {
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.OAUTH_FLOW_NOT_PENDING), {
        code: 'OAUTH_FLOW_NOT_PENDING',
      });
    }
    if (flow.state !== 'pending' || !flow.session) {
      const code = flow.state === 'expired' ? 'OAUTH_FLOW_EXPIRED' : 'OAUTH_FLOW_NOT_PENDING';
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES[code]), { code });
    }
    const raw = typeof callbackUrl === 'string' ? callbackUrl.trim() : '';
    if (!raw || raw.length > 8192) {
      throw Object.assign(new Error(SAFE_LOGIN_ERROR_MESSAGES.INVALID_CALLBACK_URL), {
        code: 'INVALID_CALLBACK_URL',
      });
    }
    try {
      await flow.session.completeCallbackUrl(raw);
    } catch (err) {
      const safe = sanitizeLoginError(err, 'INVALID_CALLBACK_URL');
      throw Object.assign(new Error(safe.message), { code: safe.code });
    }
    await flow.completion;
    return snapshotLoginFlow(flow);
  }

  function cancelLogin(flowId?: string | null): LoginFlowSnapshot | null {
    if (!activeLoginFlow) return null;
    if (flowId && activeLoginFlow.flowId !== flowId) return null;
    return closePendingLoginFlow('LOGIN_CANCELLED');
  }

  async function login({ remote = false, acceptTerms = true, signal, output = process.stderr, input = process.stdin }: { remote?: boolean | undefined; acceptTerms?: boolean | undefined; signal?: AbortSignal | undefined; output?: NodeJS.WritableStream | undefined; input?: NodeJS.ReadableStream | undefined } = {}): Promise<McpLoginResult> {
    // Fail fast before browser login if authPath points to an unmanaged or external file.
    assertWritableManagedAuthFile(resolvedAuthPath, 'UNSAFE_AUTH_OVERWRITE', 'overwrite', ownerOpts);
    readManagedFileIdentity(resolvedAuthPath, ownerOpts);
    closePendingLoginFlow('LOGIN_SUPERSEDED');

    const config = resolveOAuthConfig({ defaultProfile, env });
    const session = await startLoopbackLogin(config, { signal });
    let closed = false;
    const closeSession = (reason = 'LOGIN_CANCELLED') => {
      if (closed) return;
      closed = true;
      bestEffort(() => { session.close(reason); });
    };
    const onAbort = () => { closeSession('LOGIN_CANCELLED'); };
    signal?.addEventListener('abort', onAbort, { once: true });

    let rl: readline.Interface | null = null;
    try {
      const authUrl = typeof session.authorizationUrl === 'string' && session.authorizationUrl.trim()
        ? session.authorizationUrl.trim()
        : '';
      if (!authUrl) {
        throw new Error('OAuth loopback login did not return an authorization URL');
      }
      output.write('\nGoogle Gemini OAuth Sign-In\n');
      output.write('Open this URL in your browser to sign in:\n\n');
      output.write(`  ${authUrl}\n\n`);
      if (acceptTerms) {
        output.write('Completing sign-in also accepts native Gemini Terms of Service on your behalf (pass --no-accept-terms to opt out).\n\n');
      } else {
        output.write('Native Gemini Terms of Service acceptance is disabled (--no-accept-terms).\n\n');
      }
      if (remote) {
        output.write('After signing in, copy the full localhost redirect URL from your browser address bar and paste it below:\n');
        rl = readline.createInterface({ input, output });
        const lineReader = rl;
        const pasted = await new Promise<string>((resolve, reject) => {
          const onLine = (line: string) => { resolve(line.trim()); };
          const onClose = () => { reject(new Error('LOGIN_CANCELLED')); };
          lineReader.once('line', onLine);
          lineReader.once('close', onClose);
          signal?.addEventListener('abort', () => { reject(new Error('LOGIN_CANCELLED')); }, { once: true });
        });
        if (!pasted || !pasted.includes('code=')) {
          throw new Error('Expected the full localhost redirect URL containing code=');
        }
        await session.completeCallbackUrl(pasted);
      } else {
        output.write('Waiting for Google OAuth callback on localhost… (Press Ctrl-C to cancel)\n');
      }

      const tokens = await session.done;
      return await finalizeOAuthTokens(tokens, { config, acceptTerms, signal, output });
    } finally {
      rl?.close();
      signal?.removeEventListener('abort', onAbort);
      closeSession('LOGIN_CLEANUP');
    }
  }

  function logout({ expectedAccountEpoch }: { expectedAccountEpoch?: number | undefined } = {}): boolean {
    let expectedIdentity: ManagedFileIdentity | null = null;
    if (expectedAccountEpoch !== undefined) {
      if (!Number.isSafeInteger(expectedAccountEpoch) || expectedAccountEpoch < 0) {
        throw Object.assign(new Error('Invalid expected account snapshot for sign-out.'), {
          code: 'INVALID_ACCOUNT_SNAPSHOT',
        });
      }
      const current = loadCredential();
      if (!current) {
        throw Object.assign(new Error('Google Gemini session is already signed out.'), {
          code: 'OAUTH_LOGGED_OUT',
        });
      }
      if (current.accountEpoch !== expectedAccountEpoch) {
        throw Object.assign(new Error('Active Google account changed before sign-out completed.'), {
          code: 'OAUTH_ACCOUNT_CHANGED',
        });
      }
      if (current.readOnlyExternal) {
        throw Object.assign(new Error('Cannot sign out of a read-only external auth file.'), {
          code: 'REFUSE_DELETE_EXTERNAL_AUTH',
        });
      }
      expectedIdentity = readManagedFileIdentity(resolvedAuthPath, ownerOpts);
    }
    let removed: boolean;
    try {
      removed = clearStoredCredential(resolvedAuthPath, { ...ownerOpts, expectedIdentity });
    } catch (err) {
      const errCode = (err as { code?: unknown } | null)?.code;
      if (errCode === 'OAUTH_ACCOUNT_CHANGED' || errCode === 'OAUTH_LOGGED_OUT') {
        loadCredential();
      }
      throw err;
    }
    closePendingLoginFlow('LOGIN_CANCELLED');
    activeLoginFlow = null;
    authGeneration++;
    accountEpoch++;
    emailBackfillAttemptedEpoch = -1;
    lastSeenDiskRefresh = null;
    memoryExternalState = null;
    externalEmailCache = { diskRefresh: null, email: null };
    externalTermsCache = { diskRefresh: null, termsAcceptedAt: null, termsVersion: null };
    externalSubscriptionCache = { diskRefresh: null, subscriptionTier: null, subscriptionRpc: null };
    return removed;
  }

  function dispose() {
    disposed = true;
    closePendingLoginFlow('SERVER_SHUTDOWN');
  }

  function status({ includeLoginUrl = false }: { includeLoginUrl?: boolean | undefined } = {}): McpAuthStatus {
    const stored = loadCredential();
    const pending = activeLoginFlow && (activeLoginFlow.state === 'pending' || activeLoginFlow.state === 'finalizing')
      ? snapshotLoginFlow(activeLoginFlow, { includeUrl: includeLoginUrl })
      : null;
    const lastOutcome = activeLoginFlow && (activeLoginFlow.state === 'failed' || activeLoginFlow.state === 'expired' || activeLoginFlow.state === 'cancelled')
      ? snapshotLoginFlow(activeLoginFlow, { includeUrl: false })
      : null;
    return {
      mode: 'oauth',
      authPath: resolvedAuthPath,
      signedIn: Boolean(stored),
      readOnlyExternal: Boolean(stored?.readOnlyExternal),
      accountEpoch,
      accountEmail: stored?.accountEmail ?? null,
      termsAccepted: Boolean(stored?.termsAcceptedAt),
      termsVersion: stored?.termsVersion ?? null,
      termsAcceptedAt: stored?.termsAcceptedAt ?? null,
      subscriptionTier: stored?.subscriptionTier ?? 'unknown',
      subscriptionRpc: stored?.subscriptionRpc ?? null,
      accessTokenValid: Boolean(stored?.access && stored.expires > now() + 60_000),
      expiresAt: stored?.expires ? new Date(stored.expires).toISOString() : null,
      pendingLogin: pending,
      lastLoginOutcome: lastOutcome,
    };
  }

  return {
    authPath: resolvedAuthPath,
    loadCredential,
    refreshCredential,
    getValidCredential,
    ensureAccountEmail,
    recordVerifiedSubscription,
    acceptTermsNow,
    login,
    beginLogin,
    getLoginFlow,
    completeLoginCallback,
    cancelLogin,
    logout,
    dispose,
    status,
  };
}
