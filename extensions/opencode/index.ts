import { PROVIDER_ID, mergeOpenCodeConfig, filterOpenCodeModels, type OpenCodeConfig } from './models.ts';
import { createOpenCodeAuthHook, type OpenCodeAuthHookDeps, type OpenCodeAuthClient, type StoredAuthRecord } from './auth.ts';
import type { PluginOptionValue } from './options.ts';

// 输入：插件宿主注入的 client 与 Magpie 选项读取器；输出：插件工厂消费的输入视图；预期：缺失时按 undefined 处理。
export interface OpenCodePluginInput {
  client?: OpenCodeAuthClient | undefined;
  magpie?: {
    option?: PluginOptionValue | undefined;
  } | undefined;
}

export type GeminiAppOpenCodePluginDeps = OpenCodeAuthHookDeps;

// 输入：可选依赖覆盖（测试注入）；输出：Magpie/OpenCode 插件函数；预期：deps 可覆盖默认 auth 依赖。
export function createGeminiAppOpenCodePlugin(deps: GeminiAppOpenCodePluginDeps = {}) {
  return function GeminiAppOpenCodePlugin(input: OpenCodePluginInput | null | undefined = {}) {
    const optionValue = input?.magpie?.option ?? deps.optionValue;
    const { auth, getSubscriptionTier } = createOpenCodeAuthHook({
      client: input?.client,
      ...deps,
      ...(optionValue ? { optionValue } : {}),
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
    });
  };
}

export const GeminiAppOpenCodePlugin = createGeminiAppOpenCodePlugin();
export default GeminiAppOpenCodePlugin;
