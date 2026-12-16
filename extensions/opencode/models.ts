import { MODEL_SPECS, canonicalModel } from '../../src/openai-contract.ts';
import { isCarbonExcludedTier, isNeonExcludedTier, isModelExcludedForTier } from '../../src/gateway/subscription.ts';
export { isCarbonExcludedTier, isNeonExcludedTier, isModelExcludedForTier };

// 输入：OpenCode 模型目录条目；输出：provider 配置中的模型定义形状；预期：字段与原运行时对象一致。
export interface OpenCodeModelDefinition {
  id: string;
  name: string;
  attachment: boolean;
  reasoning: boolean;
  tool_call: boolean;
  temperature: boolean;
  modalities: { input: readonly string[]; output: readonly string[] };
  cost: { input: number; output: number; cache_read: number; cache_write: number };
  limit: { context: number; output: number };
}

// 输入：虚拟 base URL 与模型目录；输出：OpenCode provider 配置；预期：options.baseURL 指向虚拟地址。
export interface OpenCodeProviderConfig {
  npm: string;
  name: string;
  api: string;
  options: { baseURL: string };
  models: Record<string, OpenCodeModelDefinition>;
}

// 输入：OpenCode 全局配置对象；输出：合并 provider 后的同一对象；预期：已有 provider 配置不被覆盖丢失。
export interface OpenCodeConfig {
  provider?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export const PROVIDER_ID = 'gemini-app';
export const PROVIDER_NAME = 'Gemini App (Direct HTTP/2)';
export const VIRTUAL_BASE_URL = 'https://gemini-app.local/v1';

export const OPENCODE_MODELS = Object.freeze(
  Object.fromEntries(
    Object.entries(MODEL_SPECS).map(([id, spec]) => [
      id,
      Object.freeze({
        id,
        name: spec.name,
        attachment: true,
        reasoning: spec.reasoning,
        tool_call: true,
        temperature: false,
        modalities: Object.freeze({
          input: Object.freeze(['text', 'image']),
          output: Object.freeze(['text']),
        }),
        cost: Object.freeze({
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
        }),
        limit: Object.freeze({
          context: spec.contextWindow,
          output: spec.maxTokens,
        }),
      }),
    ]),
  ),
);

// 输入：无；输出：可被 JSON 序列化的 provider 配置副本；预期：models 为深拷贝而非冻结原对象。
export function buildOpenCodeProviderConfig(): OpenCodeProviderConfig {
  return {
    npm: '@ai-sdk/openai-compatible',
    name: PROVIDER_NAME,
    api: VIRTUAL_BASE_URL,
    options: {
      baseURL: VIRTUAL_BASE_URL,
    },
    models: JSON.parse(JSON.stringify(OPENCODE_MODELS)) as Record<string, OpenCodeModelDefinition>,
  };
}

// 输入：配置对象或空值；输出：合并默认 provider 后的同一对象（空值原样返回）；预期：已有 options/models 优先于默认值。
export function mergeOpenCodeConfig<T extends OpenCodeConfig>(
  cfg: T | null | undefined,
): T | null | undefined {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const asRecord = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  cfg.provider = cfg.provider && typeof cfg.provider === 'object' ? cfg.provider : {};
  const existing: Record<string, unknown> = asRecord(cfg.provider[PROVIDER_ID]);
  const defaults = buildOpenCodeProviderConfig();
  cfg.provider[PROVIDER_ID] = {
    ...defaults,
    ...existing,
    options: {
      ...defaults.options,
      ...asRecord(existing.options),
    },
    models: {
      ...defaults.models,
      ...asRecord(existing.models),
    },
  };
  return cfg;
}

// 输入：任意值（期望为模型 id 字符串）；输出：规范化模型 id；预期：非字符串回落默认模型并去除 provider 前缀。
export function normalizeOpenCodeModelId(raw: unknown): string {
  if (typeof raw !== 'string') return 'gemini-neon';
  let trimmed = raw.trim();
  if (trimmed.startsWith(`${PROVIDER_ID}/`)) trimmed = trimmed.slice(PROVIDER_ID.length + 1);
  return canonicalModel(trimmed);
}

// 输入：可选 providerID；输出：V2 模型列表；预期：每个模型带能力、限额与零成本信息。
export function buildOpenCodeV2Models({ providerID = PROVIDER_ID }: { providerID?: string } = {}) {
  return Object.entries(MODEL_SPECS).map(([id, spec]) => ({
    id,
    modelID: id,
    providerID,
    name: spec.name,
    capabilities: {
      tools: true,
      input: ['text', 'image'],
      output: ['text'],
      temperature: false,
    },
    variants: [],
    time: { released: 0 },
    cost: [
      {
        input: 0,
        output: 0,
        cache: { read: 0, write: 0 },
      },
    ],
    status: 'active',
    enabled: true,
    limit: {
      context: spec.contextWindow,
      output: spec.maxTokens,
    },
  }));
}

// 输入：模型映射与订阅层级；输出：该层级可用模型子集；预期：Free 仅保留 auto，其余按层级排除规则过滤。
export function filterOpenCodeModels<T>(
  models: Record<string, T> | null | undefined,
  subscriptionTier: string | null | undefined,
): Record<string, T> {
  if (!models || typeof models !== 'object') return {};
  if (subscriptionTier === 'free') {
    const auto = models['gemini-auto'];
    return auto ? { 'gemini-auto': auto } : {};
  }
  const filtered: Record<string, T> = {};
  for (const [id, model] of Object.entries(models)) {
    if (!isModelExcludedForTier(id, subscriptionTier)) filtered[id] = model;
  }
  return filtered;
}
