import { PROVIDER_ID, mergeOpenCodeConfig, filterOpenCodeModels, type OpenCodeConfig } from './models.ts';
import { createOpenCodeAuthHook, type OpenCodeAuthHookDeps, type OpenCodeAuthClient, type StoredAuthRecord } from './auth.ts';
import { parseMagpiePackageOptions } from './options.ts';
import type { MagpieToolAuthClient } from './tool-auth.ts';
import { createMagpiePluginToolHook, type MagpieToolHandlerDeps } from './tool-hook.ts';
import { ContinuationCache } from '../../src/gateway/continuation-cache.ts';
import { createContinuationStore, resolvePrefixCacheStorePath, type ContinuationStore } from '../../src/gateway/continuation-store.ts';
import { startPageServer, type RunningPageServer } from './page-server.ts';

// 输入：插件宿主注入的 client；输出：插件工厂消费的输入视图；预期：缺失时按 undefined 处理。
export interface OpenCodePluginInput {
  client?: (OpenCodeAuthClient & MagpieToolAuthClient) | undefined;
}

export interface GeminiAppOpenCodePluginDeps extends OpenCodeAuthHookDeps {
  toolDeps?: MagpieToolHandlerDeps | undefined;
  startPageServer?: boolean | undefined;
  pageDir?: string | undefined;
  pagePort?: number | undefined;
  onPageServerReady?: ((server: RunningPageServer) => void) | undefined;
}

// 输入：可选依赖覆盖（测试注入）；输出：Magpie/OpenCode 插件函数；预期：deps 可覆盖默认 auth/tool 依赖。
export function createGeminiAppOpenCodePlugin(deps: GeminiAppOpenCodePluginDeps = {}) {
  return function GeminiAppOpenCodePlugin(
    input: OpenCodePluginInput | null | undefined = {},
    packageOptions?: unknown,
  ) {
    const {
      toolDeps,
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
    const sharedStore: ContinuationStore | null = (() => {
      if (authDeps.continuationCache) return null;
      if (authDeps.prefixCacheStore !== undefined) return authDeps.prefixCacheStore;
      if (authDeps.prefixCachePersist === false || authDeps.prefixCachePersist === null) return null;
      if (typeof authDeps.prefixCachePersist === 'string' && authDeps.prefixCachePersist.trim()) {
        return createContinuationStore({ filePath: authDeps.prefixCachePersist.trim() });
      }
      const storePath = resolvePrefixCacheStorePath(authDeps.env);
      return storePath ? createContinuationStore({ filePath: storePath }) : null;
    })();
    const sharedCache = authDeps.continuationCache ?? new ContinuationCache({
      maxEntries: effectiveMaxEntries,
      maxEntriesPerOwner: effectiveMaxEntries,
      ...(sharedStore ? { store: sharedStore } : {}),
    });

    const bunMain = (globalThis as { Bun?: { main?: unknown } }).Bun?.main;
    const inTestRunner =
      process.execArgv.includes('--test') ||
      Boolean(process.env.NODE_TEST_CONTEXT) ||
      process.argv[1] === 'test' ||
      (typeof bunMain === 'string' && bunMain.endsWith('.test.ts')) ||
      process.argv.some((arg) => arg.endsWith('.test.ts'));
    const shouldStartPageServer =
      startPageServerOpt === true ||
      (startPageServerOpt !== false && !inTestRunner);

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
        try {
          const server = await startPageServer({
            cache: sharedCache,
            isPrefixCacheEnabled: () => effectivePrefixCache,
            resolveAccountLabel,
            port: pagePort ?? parsedOptions.pagePort,
            ...(pageDir ? { pageDir } : {}),
          });
          onPageServerReady?.(server);
          if (!inTestRunner) {
            process.stdin.once('end', () => {
              void server.close();
            });
          }
        } catch {
          // Best-effort local UI service; never fail plugin load if loopback bind or runtime file write fails.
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

export const GeminiAppOpenCodePlugin = createGeminiAppOpenCodePlugin();
export default GeminiAppOpenCodePlugin;
