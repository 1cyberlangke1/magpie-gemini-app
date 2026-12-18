import { PROVIDER_ID, mergeOpenCodeConfig, filterOpenCodeModels, type OpenCodeConfig } from './models.ts';
import { createOpenCodeAuthHook, type OpenCodeAuthHookDeps, type OpenCodeAuthClient, type StoredAuthRecord } from './auth.ts';
import { parseMagpiePackageOptions } from './options.ts';
import type { MagpieToolAuthClient } from './tool-auth.ts';
import { createMagpiePluginToolHook, type MagpieToolHandlerDeps } from './tool-hook.ts';

// 输入：插件宿主注入的 client；输出：插件工厂消费的输入视图；预期：缺失时按 undefined 处理。
export interface OpenCodePluginInput {
  client?: (OpenCodeAuthClient & MagpieToolAuthClient) | undefined;
}

export interface GeminiAppOpenCodePluginDeps extends OpenCodeAuthHookDeps {
  toolDeps?: MagpieToolHandlerDeps | undefined;
}

// 输入：可选依赖覆盖（测试注入）；输出：Magpie/OpenCode 插件函数；预期：deps 可覆盖默认 auth/tool 依赖。
export function createGeminiAppOpenCodePlugin(deps: GeminiAppOpenCodePluginDeps = {}) {
  return function GeminiAppOpenCodePlugin(
    input: OpenCodePluginInput | null | undefined = {},
    packageOptions?: unknown,
  ) {
    const { toolDeps, ...authDeps } = deps;
    const parsedOptions = parseMagpiePackageOptions(packageOptions, authDeps.env);
    const defaultModel =
      parsedOptions.defaultModel !== 'auto' ? parsedOptions.defaultModel : toolDeps?.defaultModel;
    const { auth, getSubscriptionTier } = createOpenCodeAuthHook({
      client: input?.client,
      ...authDeps,
      acceptTerms: authDeps.acceptTerms ?? parsedOptions.acceptTerms,
      prefixCache: authDeps.prefixCache ?? parsedOptions.prefixCache,
      streamThoughts: authDeps.streamThoughts ?? parsedOptions.streamThoughts,
      timeoutMs: authDeps.timeoutMs ?? parsedOptions.timeoutMs,
    });
    const tool = createMagpiePluginToolHook({
      client: input?.client,
      deps: toolDeps,
      ...(defaultModel ? { defaultModel } : {}),
      tools: parsedOptions.tools,
    });

    return Promise.resolve({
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
    });
  };
}

export const GeminiAppOpenCodePlugin = createGeminiAppOpenCodePlugin();
export default GeminiAppOpenCodePlugin;
