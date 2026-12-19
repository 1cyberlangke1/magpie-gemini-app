import { PROVIDER_ID, mergeOpenCodeConfig, filterOpenCodeModels, type OpenCodeConfig } from './models.ts';
import { createOpenCodeAuthHook, type OpenCodeAuthHookDeps, type OpenCodeAuthClient, type StoredAuthRecord } from './auth.ts';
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

function createDefaultPageAccountPrivacyAdapter(
  client: MagpieToolAuthClient | undefined,
  env: NodeJS.ProcessEnv | undefined,
): PageAccountPrivacyAdapter | undefined {
  if (!client) return undefined;
  const authManager = createMagpieToolAuth(client, { env });

  const withToken = async <T>(fn: (accessToken: string) => Promise<T>): Promise<T> => {
    const cred = await authManager.getValidCredential();
    try {
      return await fn(cred.access);
    } catch (err) {
      if (!isAuthRetryableError(err)) throw err;
      const refreshed = await authManager.getValidCredential({ forceRefresh: true });
      return fn(refreshed.access);
    }
  };

  const getStatus = async (): Promise<PageAccountPrivacyStatus> => {
    let cred: Awaited<ReturnType<typeof authManager.getValidCredential>>;
    try {
      cred = await authManager.getValidCredential();
    } catch (err) {
      const code = extractSafePrivacyErrorCode(err);
      if (code === 'ACCOUNT_LOGIN_REQUIRED' || code === 'NATIVE_CREDENTIAL_REQUIRED') {
        return { signedIn: false, history: null, memory: null };
      }
      throw err;
    }

    const readOne = async (
      reader: (token: string) => Promise<boolean | null>,
    ): Promise<{ value: boolean | null; error: string | null }> => {
      try {
        return { value: await reader(cred.access), error: null };
      } catch (err) {
        if (isAuthRetryableError(err)) {
          try {
            const refreshed = await authManager.getValidCredential({ forceRefresh: true });
            return { value: await reader(refreshed.access), error: null };
          } catch (retryErr) {
            return { value: null, error: extractSafePrivacyErrorCode(retryErr) };
          }
        }
        return { value: null, error: extractSafePrivacyErrorCode(err) };
      }
    };

    const [historyRes, memoryRes] = await Promise.all([
      readOne((token) => fetchGoogleHistory(token)),
      readOne((token) => fetchGoogleMemory(token)),
    ]);
    return {
      signedIn: true,
      ...(cred.accountId ? { accountLabel: cred.accountId } : {}),
      history: historyRes.value,
      memory: memoryRes.value,
      ...(historyRes.error ? { historyError: historyRes.error } : {}),
      ...(memoryRes.error ? { memoryError: memoryRes.error } : {}),
    };
  };

  return {
    getStatus,
    async setHistory(enabled: boolean): Promise<PageAccountPrivacyStatus> {
      await withToken((token) => updateGoogleHistory(token, enabled));
      return getStatus();
    },
    async setMemory(enabled: boolean): Promise<PageAccountPrivacyStatus> {
      await withToken((token) => updateGoogleMemory(token, enabled));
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

    const { auth, getSubscriptionTier, resolveAccountLabel } = createOpenCodeAuthHook({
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
              accountPrivacyOpt ?? createDefaultPageAccountPrivacyAdapter(input?.client, authDeps.env);
            const server = await startPageServer({
              cache: sharedCache,
              isPrefixCacheEnabled: () => effectivePrefixCache,
              resolveAccountLabel,
              ...(accountPrivacy ? { accountPrivacy } : {}),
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

