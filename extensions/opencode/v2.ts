import {
  startLoopbackLogin as defaultStartLoopbackLogin,
  refreshNativeCredential as defaultRefreshNativeCredential,
} from '../../native-wire/oauth-loopback.ts';
import { acceptGoogleMainTerms as defaultAcceptGoogleMainTerms } from '../../src/gateway/terms.ts';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.ts';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.ts';
import { identifyGoogleAccount as defaultIdentifyGoogleAccount } from '../../src/gateway/oauth-identity.ts';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.ts';
import { PROVIDER_ID, PROVIDER_NAME, buildOpenCodeV2Models, isModelExcludedForTier } from './models.ts';
import { createOpenCodeFetch, type ResolvedAccessToken } from './fetch.ts';
import { bestEffort } from '../../src/best-effort.ts';
import {
  resolveOAuthConfig,
  resolveOpenCodeAcceptTerms,
  type OAuthConfig,
  type OAuthTokenResult,
  type OAuthProfile,
  type LoopbackLoginSession,
  type RefreshNativeCredentialFunction,
  type AcceptGoogleMainTermsFunction,
  type FetchPayloadFunction,
  type DecodeSubscriptionFunction,
  type IdentifyGoogleAccountFunction,
} from './auth.ts';
import { BRIDGE_TOKEN_HEADER, BRIDGE_TIMEOUT_MS, MAX_BRIDGE_BODY_BYTES, MAX_BRIDGE_TOTAL_BODY_BYTES, startOpenCodeV2Bridge } from './v2-bridge.ts';
import type { V2ConnectionLike, V2CredentialMetadata, V2OAuthCredential, V2PluginContext, V2ResolvedCredential, OpenCodeV2PluginDeps } from './v2-types.ts';
export type { V2ConnectionLike, V2Credential, V2CredentialMetadata, V2OAuthCredential, V2PluginContext, V2PluginEvent, V2ResolvedCredential, OpenCodeV2PluginDeps } from './v2-types.ts';
export { BRIDGE_TOKEN_HEADER };

export const OPENCODE_V2_PLUGIN_ID = 'opencode-gemini-app';
export const OPENCODE_V2_OAUTH_METHOD_ID = 'google-gemini-oauth';

const defaultStartLoopbackLoginTyped = defaultStartLoopbackLogin as NonNullable<OpenCodeV2PluginDeps['startLoopbackLogin']>;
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
const defaultOAuthProfile: OAuthProfile = { ...DEFAULT_OAUTH_PROFILE, scopes: [...DEFAULT_OAUTH_PROFILE.scopes] };

// 输入：有效期秒数与时钟；输出：过期毫秒戳；预期：不小于 0 且至少保留 60 秒有效期。
function computeExpiresAtMs(expiresInSeconds: number | null | undefined, now: () => number = Date.now): number {
  const ttlSeconds = Number.isFinite(expiresInSeconds) && (expiresInSeconds as number) > 0 ? (expiresInSeconds as number) : 3600;
  return Math.max(0, Math.floor(now() + Math.max(60, ttlSeconds - 300) * 1000));
}

// 输入：任意连接对象；输出：type:id 连接键或 null；预期：两者皆缺失时返回 null。
function connectionKey(connection: unknown): string | null {
  if (!connection || typeof connection !== 'object') return null;
  const conn = connection as V2ConnectionLike;
  const type = typeof conn.type === 'string' ? conn.type : '';
  const id = typeof conn.id === 'string' ? conn.id : '';
  if (!type && !id) return null;
  return `${type}:${id}`;
}

// 输入：待等待的 Promise 与信号；输出：同结果 Promise；预期：信号中止时拒绝且移除监听。
function awaitWithSignal<T>(promise: Promise<T> | null | undefined, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise as Promise<T>;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Request aborted'), { code: 'ABORT_ERR' }),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('Request aborted'), { code: 'ABORT_ERR' }),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise as Promise<T>).then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : Object.assign(new Error('Request failed'), { cause: err }));
      },
    );
  });
}

// 输入：毫秒数与信号；输出：等待完成的 Promise；预期：中止时立即返回且清理定时器。
function sleepWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(undefined);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// 输入：V2 插件依赖；输出：插件对象；预期：setup 完成注册并返回 dispose 函数。
export function createGeminiAppOpenCodeV2Plugin(deps: OpenCodeV2PluginDeps = {}) {
  const {
    env = process.env,
    acceptTerms = resolveOpenCodeAcceptTerms(env),
    startLoopbackLogin = defaultStartLoopbackLoginTyped,
    refreshNativeCredential = defaultRefreshNativeCredentialTyped,
    acceptGoogleMainTerms = defaultAcceptGoogleMainTermsTyped,
    fetchGoogleSubscription,
    fetchGoogleUsageInfo,
    decodeSubscription = defaultDecodeSubscriptionTyped,
    identifyGoogleAccount = defaultIdentifyGoogleAccountTyped,
    defaultProfile = defaultOAuthProfile,
    openTurn,
    uploadImages,
    now = Date.now,
    timeoutMs = BRIDGE_TIMEOUT_MS,
    maxBodyBytes = MAX_BRIDGE_BODY_BYTES,
    maxTotalBodyBytes = Math.max(maxBodyBytes, MAX_BRIDGE_TOTAL_BODY_BYTES),
  } = deps;
  const subscriptionFetch: FetchPayloadFunction =
    fetchGoogleSubscription || fetchGoogleUsageInfo || defaultFetchGoogleSubscriptionTyped;
  type ForcedCred = {
    identity: string;
    connKey: string | null;
    access: string;
    expires: number;
    rotatedRefresh?: string | undefined;
  };
  type Registration = { dispose?: (() => unknown) | undefined };

  return {
    id: OPENCODE_V2_PLUGIN_ID,
    async setup(ctx: V2PluginContext) {
      let activeTier = 'unknown';
      let appliedModelTier = 'unknown';
      let accountEpoch = 0;
      let switchGeneration = 0;
      let currentConnKey: string | null = null;
      let currentIdentity: string | null = null;
      let forcedCred: ForcedCred | null = null;
      let tierState: { identity: string | null; tier: string } = { identity: null, tier: 'unknown' };
      let inflightForceRefresh: Promise<ResolvedAccessToken> | null = null;
      let inflightForceRefreshIdentity: string | null = null;
      let inflightTierProbe: Promise<string> | null = null;
      let inflightTierProbeIdentity: string | null = null;

      const eventAbort = new AbortController();
      const isEventAborted = (): boolean => eventAbort.signal.aborted;
      const activeLoginSessions = new Set<LoopbackLoginSession>();
      const registrations: Registration[] = [];
      let setupReady = false;
      let modelReloadNeeded = false;
      const isModelReloadNeeded = (): boolean => modelReloadNeeded;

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

      function verifiedMetaTier(metadata: V2CredentialMetadata | null | undefined): string | null {
        return metadata && metadata.tierRpc === 'GetUserStatus' && typeof metadata.tier === 'string' && metadata.tier
          ? metadata.tier
          : null;
      }

      // Pure credential builder — NEVER mutates activeTier/tierState directly, because the login or
      // refreshed credential may belong to a secondary saved account or precede credential.switched.
      async function finalizeOAuthCredential(
        config: OAuthConfig,
        tokens: OAuthTokenResult | null | undefined,
        previousMetadata: V2CredentialMetadata = {},
        { signal }: { signal?: AbortSignal | undefined } = {},
      ): Promise<V2OAuthCredential> {
        const throwIfAborted = () => {
          if (signal?.aborted) {
            throw (signal.reason instanceof Error
              ? signal.reason
              : Object.assign(new Error('Google OAuth login cancelled'), { code: 'LOGIN_CANCELLED' }));
          }
        };
        throwIfAborted();
        if (!tokens || typeof tokens.refreshToken !== 'string' || !tokens.refreshToken) {
          throw new Error('Google OAuth login did not return a refresh token');
        }
        const scoped = await refreshNativeCredential(config, tokens.refreshToken, ...(signal ? [{ signal }] : []));
        throwIfAborted();
        if (!scoped?.accessToken) {
          throw new Error('Google OAuth token exchange did not return an access token');
        }
        if (acceptTerms) {
          try {
            await acceptGoogleMainTerms(scoped.accessToken, { ...(signal ? { signal } : {}), timeoutMs: 15_000 });
          } catch (err) {
            if (signal?.aborted) throw err;
            // Non-fatal: accounts with already-accepted terms proceed cleanly.
          }
          throwIfAborted();
        }
        const [tier, accountId] = await Promise.all([
          detectSubscriptionTier(scoped.accessToken, ...(signal ? [{ signal }] : [])),
          detectAccountId(scoped.accessToken),
        ]);
        throwIfAborted();
        const refresh: string = scoped.refreshToken || tokens.refreshToken;
        const priorTier = verifiedMetaTier(previousMetadata);
        const resolvedTier = tier !== 'unknown' ? tier : (priorTier || 'unknown');
        const resolvedEmail = accountId || (typeof previousMetadata.email === 'string' ? previousMetadata.email : undefined);
        const metadata: V2CredentialMetadata = {
          ...(resolvedEmail ? { email: resolvedEmail } : {}),
          ...(resolvedTier !== 'unknown' ? { tier: resolvedTier, tierRpc: 'GetUserStatus' } : {}),
        };
        return {
          type: 'oauth',
          methodID: OPENCODE_V2_OAUTH_METHOD_ID,
          refresh,
          access: scoped.accessToken,
          expires: computeExpiresAtMs(scoped.expiresInSeconds ?? tokens.expiresInSeconds, now),
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        };
      }

      // Atomically read active() + resolve(connection), then verify that neither the active connection ID
      // nor switchGeneration changed while resolve() was awaiting.
      type ActiveOAuthSnapshot =
        | { stale: true }
        | { stale: false; connKey: string | null; cred: V2ResolvedCredential | null; startGen: number };

      async function resolveActiveOAuthSnapshot(): Promise<ActiveOAuthSnapshot> {
        const startGen = switchGeneration;
        const connection = await ctx.integration.connection?.active?.(PROVIDER_ID);
        if (!connection) {
          if (switchGeneration !== startGen) return { stale: true };
          return { stale: false, connKey: null, cred: null, startGen };
        }
        const connKey = connectionKey(connection);
        const cred = await ctx.integration.connection?.resolve?.(connection);
        if (switchGeneration !== startGen) {
          return { stale: true };
        }
        const verifyConn = await ctx.integration.connection?.active?.(PROVIDER_ID);
        if (switchGeneration !== startGen || connectionKey(verifyConn) !== connKey) {
          return { stale: true };
        }
        if (!cred || cred.type !== 'oauth' || typeof cred.refresh !== 'string' || !cred.refresh) {
          return { stale: false, connKey, cred: null, startGen };
        }
        return { stale: false, connKey, cred: cred as V2ResolvedCredential, startGen };
      }

      async function reloadModelsIfTierDiverged() {
        if (isEventAborted()) return;
        if (!setupReady) {
          modelReloadNeeded = true;
          return;
        }
        if (activeTier === appliedModelTier) return;
        const targetTier = activeTier;
        const reload = ctx.model?.reload;
        if (reload) await reload().catch(() => {});
        // If ctx.model.reload() doesn't re-run transform synchronously (e.g. minimal mocks), mark applied.
        if (activeTier === targetTier) {
          appliedModelTier = targetTier;
        }
      }

      async function updateTierFromActiveConnection({ reloadModels = false }: { reloadModels?: boolean | undefined } = {}): Promise<void> {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (isEventAborted()) return;
          let snap;
          try {
            snap = await resolveActiveOAuthSnapshot();
          } catch {
            return;
          }
          if (snap.stale) continue;

          if (snap.cred) {
            if (snap.cred.refresh !== currentIdentity || snap.connKey !== currentConnKey) {
              currentConnKey = snap.connKey;
              currentIdentity = snap.cred.refresh;
              forcedCred = null;
              tierState = { identity: null, tier: 'unknown' };
              accountEpoch++;
            }
            const metaTier = verifiedMetaTier(snap.cred.metadata);
            if (metaTier) {
              activeTier = metaTier;
              tierState = { identity: snap.cred.refresh, tier: metaTier };
            } else if (tierState.identity === snap.cred.refresh) {
              activeTier = tierState.tier;
            } else {
              activeTier = 'unknown';
            }
          } else {
            if (currentIdentity !== null || currentConnKey !== null) {
              currentConnKey = null;
              currentIdentity = null;
              forcedCred = null;
              tierState = { identity: null, tier: 'unknown' };
              accountEpoch++;
            }
            activeTier = 'unknown';
          }

          if (reloadModels) {
            await reloadModelsIfTierDiverged();
          }
          return;
        }
      }

      async function resolveTierForIdentity(
        accessToken: string,
        identity: string,
        connKey: string | null,
        metaTier: string | null,
        { signal }: { signal?: AbortSignal | undefined } = {},
      ): Promise<string> {
        if (typeof metaTier === 'string' && metaTier && metaTier !== 'unknown') {
          if (currentIdentity === identity && currentConnKey === connKey) {
            tierState = { identity, tier: metaTier };
            activeTier = metaTier;
            void reloadModelsIfTierDiverged();
          }
          return metaTier;
        }
        if (tierState.identity === identity && tierState.tier !== 'unknown') {
          return tierState.tier;
        }
        if (!inflightTierProbe || inflightTierProbeIdentity !== identity) {
          const startGen = switchGeneration;
          const startEpoch = accountEpoch;
          // Shared tier probe is decoupled from any single caller's signal (bound only to plugin unload).
          const probePromise = (async () => {
            const tier = await detectSubscriptionTier(accessToken, { signal: eventAbort.signal });
            const snap = await resolveActiveOAuthSnapshot();
            if (
              snap.stale ||
              !snap.cred ||
              snap.cred.refresh !== identity ||
              snap.connKey !== connKey ||
              switchGeneration !== startGen ||
              accountEpoch !== startEpoch
            ) {
              throw Object.assign(new Error('Google Gemini OAuth account changed during tier detection; retry request.'), {
                code: 'OAUTH_ACCOUNT_CHANGED',
                status: 401,
              });
            }
            // Never permanently cache transient 'unknown' failures so future turns can re-probe.
            if (tier !== 'unknown') {
              tierState = { identity, tier };
              activeTier = tier;
              void reloadModelsIfTierDiverged();
            }
            return tier;
          })();
          probePromise.catch(() => {});
          inflightTierProbe = probePromise;
          inflightTierProbeIdentity = identity;
          void probePromise.finally(() => {
            if (inflightTierProbe === probePromise) {
              inflightTierProbe = null;
              inflightTierProbeIdentity = null;
            }
          }).catch(() => {});
        }
        return awaitWithSignal(inflightTierProbe, signal);
      }

      async function resolveAccessToken(
        { signal, forceRefresh = false }: { signal?: AbortSignal | undefined; forceRefresh?: boolean | undefined } = {},
      ): Promise<ResolvedAccessToken> {
        const snap = await resolveActiveOAuthSnapshot();
        if (snap.stale) {
          throw Object.assign(new Error('Google Gemini OAuth account changed while resolving credentials; retry request.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
        const { cred, connKey } = snap;
        if (!cred) {
          if (currentIdentity !== null || currentConnKey !== null) {
            currentConnKey = null;
            currentIdentity = null;
            forcedCred = null;
            tierState = { identity: null, tier: 'unknown' };
            accountEpoch++;
          }
          activeTier = 'unknown';
          throw Object.assign(new Error('Google Gemini OAuth session is signed out. Connect Google Gemini in OpenCode to sign in.'), {
            code: 'OAUTH_LOGGED_OUT',
            status: 401,
          });
        }

        if (cred.refresh !== currentIdentity || connKey !== currentConnKey) {
          currentConnKey = connKey;
          currentIdentity = cred.refresh;
          forcedCred = null;
          tierState = { identity: null, tier: 'unknown' };
          accountEpoch++;
        }
        const activeEpoch = accountEpoch;
        const startGen = switchGeneration;
        const metaTier = verifiedMetaTier(cred.metadata);

        if (!forceRefresh) {
          const forced = forcedCred;
          let candidateAccess = cred.access;
          let candidateExpires = cred.expires;
          if (
            forced &&
            forced.identity === cred.refresh &&
            forced.connKey === connKey &&
            forced.expires > now() + 60_000 &&
            (typeof cred.expires !== 'number' || !Number.isFinite(cred.expires) || forced.expires >= cred.expires)
          ) {
            candidateAccess = forced.access;
            candidateExpires = forced.expires;
          }
          if (
            typeof candidateAccess === 'string' &&
            candidateAccess &&
            (typeof candidateExpires !== 'number' || !Number.isFinite(candidateExpires) || candidateExpires > now() + 60_000)
          ) {
            const subscriptionTier = await resolveTierForIdentity(candidateAccess, cred.refresh, connKey, metaTier, { signal });
            if (switchGeneration !== startGen || accountEpoch !== activeEpoch) {
              throw Object.assign(new Error('Google Gemini OAuth account changed before request dispatch; retry request.'), {
                code: 'OAUTH_ACCOUNT_CHANGED',
                status: 401,
              });
            }
            return { accessToken: candidateAccess, subscriptionTier, accountEpoch: activeEpoch };
          }
        }

        const startIdentity = cred.refresh;
        if (!inflightForceRefresh || inflightForceRefreshIdentity !== startIdentity) {
          const refreshTokenToUse =
            forcedCred && forcedCred.identity === startIdentity && forcedCred.connKey === connKey && forcedCred.rotatedRefresh
              ? forcedCred.rotatedRefresh
              : startIdentity;
          // Shared force-refresh is decoupled from any single caller's signal (bound only to plugin unload).
          const refreshPromise = (async () => {
            const config = resolveOAuthConfig({ defaultProfile, env });
            const refreshed = await refreshNativeCredential(config, refreshTokenToUse, { signal: eventAbort.signal });
            if (!refreshed?.accessToken) {
              throw Object.assign(new Error('OAuth refresh did not return an access token'), {
                code: 'OAUTH_REFRESH_FAILED',
                status: 401,
              });
            }
            const subscriptionTier = await resolveTierForIdentity(
              refreshed.accessToken,
              startIdentity,
              connKey,
              metaTier,
              { signal: eventAbort.signal },
            );
            // Re-verify active connection + generation + epoch AFTER all network awaits before mutating forcedCred.
            const latestSnap = await resolveActiveOAuthSnapshot();
            if (latestSnap.stale || switchGeneration !== startGen || accountEpoch !== activeEpoch) {
              throw Object.assign(new Error('Google Gemini OAuth account changed during token refresh; retry request.'), {
                code: 'OAUTH_ACCOUNT_CHANGED',
                status: 401,
              });
            }
            if (!latestSnap.cred) {
              throw Object.assign(new Error('Google Gemini OAuth session is signed out.'), {
                code: 'OAUTH_LOGGED_OUT',
                status: 401,
              });
            }
            if (latestSnap.cred.refresh !== startIdentity || latestSnap.connKey !== connKey) {
              throw Object.assign(new Error('Google Gemini OAuth account changed during token refresh; retry request.'), {
                code: 'OAUTH_ACCOUNT_CHANGED',
                status: 401,
              });
            }
            const expires = computeExpiresAtMs(refreshed.expiresInSeconds, now);
            forcedCred = {
              identity: startIdentity,
              connKey,
              access: refreshed.accessToken,
              expires,
              ...(refreshed.refreshToken && refreshed.refreshToken !== startIdentity
                ? { rotatedRefresh: refreshed.refreshToken }
                : {}),
            };
            return { accessToken: refreshed.accessToken, subscriptionTier, accountEpoch: activeEpoch };
          })();
          refreshPromise.catch(() => {});
          inflightForceRefresh = refreshPromise;
          inflightForceRefreshIdentity = startIdentity;
          void refreshPromise.finally(() => {
            if (inflightForceRefresh === refreshPromise) {
              inflightForceRefresh = null;
              inflightForceRefreshIdentity = null;
            }
          }).catch(() => {});
        }
        return awaitWithSignal(inflightForceRefresh, signal);
      }

      const openCodeFetch = createOpenCodeFetch({
        resolveAccessToken,
        getSubscriptionTier: () => activeTier,
        ...(openTurn ? { openTurn } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        timeoutMs,
      });

      const bridge = await startOpenCodeV2Bridge({ openCodeFetch, maxBodyBytes, maxTotalBodyBytes });

      let disposed = false;
      const disposeAll = async () => {
        if (disposed) return;
        disposed = true;
        eventAbort.abort(new Error('OpenCode V2 plugin unloaded'));
        for (const session of [...activeLoginSessions]) {
          bestEffort(() => { session.close('PLUGIN_UNLOADED'); });
        }
        activeLoginSessions.clear();
        while (registrations.length > 0) {
          const reg = registrations.pop();
          const dispose = reg?.dispose;
          if (typeof dispose !== 'function') continue;
          try {
            await dispose();
          } catch {
            continue;
          }
        }
        await bridge.close();
      };

      try {
        const integrationReg = await ctx.integration.transform((editor) => {
          editor.update(PROVIDER_ID, (integration) => {
            integration.name = PROVIDER_NAME;
          });
          editor.method.update({
            integrationID: PROVIDER_ID,
            method: {
              id: OPENCODE_V2_OAUTH_METHOD_ID,
              type: 'oauth',
              label: acceptTerms
                ? 'Google Gemini OAuth (Browser or Paste Redirect URL — accepts native Gemini Terms)'
                : 'Google Gemini OAuth (Browser or Paste Redirect URL)',
            },
            authorize: async (input) => {
              const config = resolveOAuthConfig({ defaultProfile, env });
              const loginSignal = input?.signal
                ? AbortSignal.any([eventAbort.signal, input.signal])
                : eventAbort.signal;
              const session = await startLoopbackLogin(config, { signal: loginSignal });
              activeLoginSessions.add(session);
              const authUrl = typeof session.authorizationUrl === 'string' && session.authorizationUrl.trim()
                ? session.authorizationUrl.trim()
                : '';
              if (!authUrl) {
                activeLoginSessions.delete(session);
                bestEffort(() => { session.close('NO_AUTH_URL'); });
                throw new Error('OAuth loopback login did not return an authorization URL');
              }
              const callback = (async () => {
                try {
                  const tokens = await session.done;
                  return await finalizeOAuthCredential(config, tokens, {}, { signal: loginSignal });
                } finally {
                  activeLoginSessions.delete(session);
                  bestEffort(() => { session.close('LOGIN_CLEANUP'); });
                }
              })();
              // Prevent UnhandledPromiseRejection if OpenCode cancels/abandons an attempt without awaiting callback.
              callback.catch(() => {});
              return {
                url: authUrl,
                instructions: acceptTerms
                  ? 'Complete Google sign-in in your browser, or paste the full localhost redirect URL (containing code=...) if running remotely. Completing sign-in also accepts native Gemini Terms of Service on your behalf (set GEMINI_OPENCODE_ACCEPT_TERMS=0 to opt out).'
                  : 'Complete Google sign-in in your browser, or paste the full localhost redirect URL (containing code=...) if running remotely. Native Gemini Terms of Service acceptance is disabled (GEMINI_OPENCODE_ACCEPT_TERMS=0).',
                mode: 'auto',
                callback,
                async submit(redirect) {
                  if (typeof redirect !== 'string' || (!redirect.includes('code=') && !redirect.includes('error='))) {
                    throw new Error('Expected full localhost redirect URL containing code=... or error=...');
                  }
                  await session.completeCallbackUrl(redirect.trim());
                },
              };
            },
            refresh: async (credential) => {
              const config = resolveOAuthConfig({ defaultProfile, env });
              const refreshed = await refreshNativeCredential(config, credential.refresh as string, { signal: eventAbort.signal });
              if (!refreshed?.accessToken) {
                throw new Error('OAuth refresh did not return an access token');
              }
              const [tier, accountId] = await Promise.all([
                detectSubscriptionTier(refreshed.accessToken, { signal: eventAbort.signal }),
                detectAccountId(refreshed.accessToken),
              ]);
              const priorTier = verifiedMetaTier(credential.metadata);
              const resolvedTier = tier !== 'unknown' ? tier : (priorTier || 'unknown');
              const resolvedEmail = accountId || (typeof credential.metadata?.email === 'string' ? credential.metadata.email : undefined);
              const priorMetadata = credential.metadata;
              const restMeta: Record<string, unknown> = priorMetadata && typeof priorMetadata === 'object' ? { ...priorMetadata } : {};
              delete restMeta.tier;
              delete restMeta.tierRpc;
              const metadata = {
                ...restMeta,
                ...(resolvedEmail ? { email: resolvedEmail } : {}),
                ...(resolvedTier !== 'unknown' ? { tier: resolvedTier, tierRpc: 'GetUserStatus' } : {}),
              };
              const nextRefresh: string = refreshed.refreshToken || (credential.refresh as string);
              // Do NOT mutate activeTier/tierState here: credential may be a secondary account.
              return {
                type: 'oauth',
                methodID: credential.methodID || OPENCODE_V2_OAUTH_METHOD_ID,
                refresh: nextRefresh,
                access: refreshed.accessToken,
                expires: computeExpiresAtMs(refreshed.expiresInSeconds, now),
                ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
              };
            },
            label: (credential) => {
              const email = credential?.metadata?.email;
              return typeof email === 'string' && email.trim() ? email.trim() : undefined;
            },
          });
        });
        if (integrationReg) registrations.push(integrationReg);

        // Subscribe to credential/integration events BEFORE taking the initial snapshot so switches
        // occurring during startup are never lost; reconnect with bounded backoff on unexpected stream errors.
        if (typeof ctx.event?.subscribe === 'function') {
          void (async () => {
            let backoffMs = 500;
            while (!isEventAborted()) {
              try {
                const stream = ctx.event?.subscribe?.({ signal: eventAbort.signal });
                if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return;
                backoffMs = 500;
                for await (const event of stream) {
                  if (isEventAborted()) return;
                  const type = event.type;
                  const integrationID =
                    event.data?.integrationID ?? event.properties?.integrationID ?? event.integrationID;
                  const isRelevantType =
                    typeof type === 'string' &&
                    (type.startsWith('credential.') || type === 'integration.updated');
                  if (isRelevantType && (!integrationID || integrationID === PROVIDER_ID)) {
                    switchGeneration++;
                    await updateTierFromActiveConnection({ reloadModels: true });
                  }
                }
                if (isEventAborted()) return;
                // Clean EOF on a finite test/mock stream: do not spin forever.
                return;
              } catch {
                if (isEventAborted()) return;
                await sleepWithSignal(backoffMs, eventAbort.signal);
                backoffMs = Math.min(5000, backoffMs * 2);
              }
            }
          })();
        }

        await updateTierFromActiveConnection({ reloadModels: false });

        const providerReg = await ctx.provider.transform((editor) => {
          editor.add({
            info: {
              id: PROVIDER_ID,
              integrationID: PROVIDER_ID,
              name: PROVIDER_NAME,
              activation: 'auto',
              package: '@opencode/ai/providers/openai-compatible',
              headers: {
                [BRIDGE_TOKEN_HEADER]: bridge.token,
              },
              settings: {
                baseURL: bridge.baseUrl,
                timeout: timeoutMs,
                headerTimeout: false,
                chunkTimeout: false,
              },
            },
            models: buildOpenCodeV2Models({ providerID: PROVIDER_ID }),
          });
        });
        if (providerReg) registrations.push(providerReg);

        if (typeof ctx.model?.transform === 'function') {
          const modelReg = await ctx.model.transform((editor) => {
            appliedModelTier = activeTier;
            const freeTier = activeTier === 'free';
            // Neon and Carbon are excluded on Free and Plus plans; Pro and Ultra keep them alongside their other models.
            if (!freeTier && !isModelExcludedForTier('gemini-neon', activeTier) && !isModelExcludedForTier('gemini-carbon', activeTier)) return;
            for (const model of editor.list(PROVIDER_ID)) {
              if (freeTier ? model.id !== 'gemini-auto' : isModelExcludedForTier(model.id, activeTier)) {
                editor.update(model.providerID, model.id, (draft) => {
                  draft.enabled = false;
                });
              }
            }
          });
          if (modelReg) registrations.push(modelReg);
        }

        setupReady = true;
        if (isModelReloadNeeded() || activeTier !== appliedModelTier) {
          modelReloadNeeded = false;
          await reloadModelsIfTierDiverged();
        }

        return disposeAll;
      } catch (err) {
        await disposeAll();
        throw err;
      }
    },
  };
}

export const GeminiAppOpenCodeV2Plugin = createGeminiAppOpenCodeV2Plugin();
export default GeminiAppOpenCodeV2Plugin;
