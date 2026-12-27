import { FREE_TIER_MODELS, MODEL_SPECS, canonicalModel } from '../../src/openai-contract.ts';
import { isModelExcludedForTier } from '../../src/gateway/subscription.ts';

export const OPENCODE_REASONING_EFFORTS: readonly string[] = Object.freeze(['none', 'low', 'medium', 'high']);

const MIN_OPENCODE_OUTPUT_LIMIT = 1;
const MAX_OPENCODE_OUTPUT_LIMIT = 131_072;
const OPENCODE_OUTPUT_LIMIT_ENV = 'GEMINI_OPENCODE_OUTPUT_LIMIT';
const OPENCODE_MODEL_OUTPUT_LIMITS_ENV = 'GEMINI_OPENCODE_MODEL_OUTPUT_LIMITS';

export interface OpenCodeOutputLimitLayer {
  outputLimit?: unknown;
  modelOutputLimits?: unknown;
}

export interface OpenCodeOutputLimitOptions {
  env?: NodeJS.ProcessEnv | undefined;
  depsOptions?: OpenCodeOutputLimitLayer | null | undefined;
  pluginOptions?: OpenCodeOutputLimitLayer | null | undefined;
  providerOptions?: Record<string, unknown> | null | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseOpenCodeOutputLimit(raw: unknown): number | undefined {
  let value: number;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return undefined;
    value = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,6}$/.test(trimmed)) return undefined;
    value = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value < MIN_OPENCODE_OUTPUT_LIMIT || value > MAX_OPENCODE_OUTPUT_LIMIT) {
    return undefined;
  }
  return value;
}

function resolveKnownOverrideModelId(rawKey: unknown): string | null {
  if (typeof rawKey !== 'string') return null;
  let trimmed = rawKey.trim();
  if (!trimmed || trimmed === '__proto__' || trimmed === 'constructor' || trimmed === 'prototype') return null;
  if (trimmed.startsWith(`${PROVIDER_ID}/`)) trimmed = trimmed.slice(PROVIDER_ID.length + 1);
  const resolved = canonicalModel(trimmed);
  return typeof resolved === 'string' && Object.hasOwn(MODEL_SPECS, resolved) ? resolved : null;
}

function parseOpenCodeModelOutputLimits(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (isPlainRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      const id = resolveKnownOverrideModelId(key);
      const parsed = parseOpenCodeOutputLimit(val);
      if (id && parsed !== undefined) out[id] = parsed;
    }
    return out;
  }
  if (typeof raw !== 'string') return out;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return out;
  if (trimmed.startsWith('{')) {
    try {
      const parsedJson = JSON.parse(trimmed) as unknown;
      if (isPlainRecord(parsedJson)) return parseOpenCodeModelOutputLimits(parsedJson);
    } catch {
      return out;
    }
    return out;
  }
  for (const entry of trimmed.split(',')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const id = resolveKnownOverrideModelId(entry.slice(0, eq));
    const parsed = parseOpenCodeOutputLimit(entry.slice(eq + 1));
    if (id && parsed !== undefined) out[id] = parsed;
  }
  return out;
}

function resolveOpenCodeModelOutputLimits({
  env = process.env,
  depsOptions = null,
  pluginOptions = null,
  providerOptions = null,
}: OpenCodeOutputLimitOptions = {}): Record<string, number> {
  const resolved: Record<string, number> = Object.fromEntries(
    Object.entries(MODEL_SPECS).map(([id, spec]) => [id, spec.maxTokens]),
  );
  const applyLayer = (globalRaw: unknown, perModelRaw: unknown): void => {
    const globalLimit = parseOpenCodeOutputLimit(globalRaw);
    if (globalLimit !== undefined) {
      for (const id of Object.keys(resolved)) resolved[id] = globalLimit;
    }
    const perModel = parseOpenCodeModelOutputLimits(perModelRaw);
    for (const [id, limit] of Object.entries(perModel)) {
      resolved[id] = limit;
    }
  };
  applyLayer(env[OPENCODE_OUTPUT_LIMIT_ENV], env[OPENCODE_MODEL_OUTPUT_LIMITS_ENV]);
  if (isPlainRecord(depsOptions)) applyLayer(depsOptions.outputLimit, depsOptions.modelOutputLimits);
  if (isPlainRecord(pluginOptions)) applyLayer(pluginOptions.outputLimit, pluginOptions.modelOutputLimits);
  if (isPlainRecord(providerOptions)) applyLayer(providerOptions.outputLimit, providerOptions.modelOutputLimits);
  return resolved;
}

// 输入：OpenCode 模型目录条目；输出：provider 配置中的模型定义形状；预期：字段与原运行时对象一致。
export interface OpenCodeModelDefinition {
  id: string;
  name: string;
  attachment: boolean;
  reasoning: boolean;
  tool_call: boolean;
  temperature: boolean;
  interleaved?: { field: string } | undefined;
  reasoning_options?: ReadonlyArray<{ type: 'effort'; values: readonly string[] }> | undefined;
  variants?: Readonly<Record<string, { reasoningEffort: string }>> | undefined;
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
export const PROVIDER_NAME = 'Gemini App';
// LobeHub Icons Gemini color SVG (MIT file license; https://github.com/lobehub/lobe-icons).
export const GEMINI_APP_ICON = 'data:image/svg+xml;base64,PHN2ZyBoZWlnaHQ9IjFlbSIgc3R5bGU9ImZsZXg6bm9uZTtsaW5lLWhlaWdodDoxIiB2aWV3Qm94PSIwIDAgMjQgMjQiIHdpZHRoPSIxZW0iIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyI+PHRpdGxlPkdlbWluaTwvdGl0bGU+PHBhdGggZD0iTTIwLjYxNiAxMC44MzVhMTQuMTQ3IDE0LjE0NyAwIDAxLTQuNDUtMy4wMDEgMTQuMTExIDE0LjExMSAwIDAxLTMuNjc4LTYuNDUyLjUwMy41MDMgMCAwMC0uOTc1IDAgMTQuMTM0IDE0LjEzNCAwIDAxLTMuNjc5IDYuNDUyIDE0LjE1NSAxNC4xNTUgMCAwMS00LjQ1IDMuMDAxYy0uNjUuMjgtMS4zMTguNTA1LTIuMDAyLjY3OGEuNTAyLjUwMiAwIDAwMCAuOTc1Yy42ODQuMTcyIDEuMzUuMzk3IDIuMDAyLjY3N2ExNC4xNDcgMTQuMTQ3IDAgMDE0LjQ1IDMuMDAxIDE0LjExMiAxNC4xMTIgMCAwMTMuNjc5IDYuNDUzLjUwMi41MDIgMCAwMC45NzUgMGMuMTcyLS42ODUuMzk3LTEuMzUxLjY3Ny0yLjAwM2ExNC4xNDUgMTQuMTQ1IDAgMDEzLjAwMS00LjQ1IDE0LjExMyAxNC4xMTMgMCAwMTYuNDUzLTMuNjc4LjUwMy41MDMgMCAwMDAtLjk3NSAxMy4yNDUgMTMuMjQ1IDAgMDEtMi4wMDMtLjY3OHoiIGZpbGw9IiMzMTg2RkYiPjwvcGF0aD48cGF0aCBkPSJNMjAuNjE2IDEwLjgzNWExNC4xNDcgMTQuMTQ3IDAgMDEtNC40NS0zLjAwMSAxNC4xMTEgMTQuMTExIDAgMDEtMy42NzgtNi40NTIuNTAzLjUwMyAwIDAwLS45NzUgMCAxNC4xMzQgMTQuMTM0IDAgMDEtMy42NzkgNi40NTIgMTQuMTU1IDE0LjE1NSAwIDAxLTQuNDUgMy4wMDFjLS42NS4yOC0xLjMxOC41MDUtMi4wMDIuNjc4YS41MDIuNTAyIDAgMDAwIC45NzVjLjY4NC4xNzIgMS4zNS4zOTcgMi4wMDIuNjc3YTE0LjE0NyAxNC4xNDcgMCAwMTQuNDUgMy4wMDEgMTQuMTEyIDE0LjExMiAwIDAxMy42NzkgNi40NTMuNTAyLjUwMiAwIDAwLjk3NSAwYy4xNzItLjY4NS4zOTctMS4zNTEuNjc3LTIuMDAzYTE0LjE0NSAxNC4xNDUgMCAwMTMuMDAxLTQuNDUgMTQuMTEzIDE0LjExMyAwIDAxNi40NTMtMy42NzguNTAzLjUwMyAwIDAwMC0uOTc1IDEzLjI0NSAxMy4yNDUgMCAwMS0yLjAwMy0uNjc4eiIgZmlsbD0idXJsKCNsb2JlLWljb25zLWdlbWluaS0wLV9SXzBfKSI+PC9wYXRoPjxwYXRoIGQ9Ik0yMC42MTYgMTAuODM1YTE0LjE0NyAxNC4xNDcgMCAwMS00LjQ1LTMuMDAxIDE0LjExMSAxNC4xMTEgMCAwMS0zLjY3OC02LjQ1Mi41MDMuNTAzIDAgMDAtLjk3NSAwIDE0LjEzNCAxNC4xMzQgMCAwMS0zLjY3OSA2LjQ1MiAxNC4xNTUgMTQuMTU1IDAgMDEtNC40NSAzLjAwMWMtLjY1LjI4LTEuMzE4LjUwNS0yLjAwMi42NzhhLjUwMi41MDIgMCAwMDAgLjk3NWMuNjg0LjE3MiAxLjM1LjM5NyAyLjAwMi42NzdhMTQuMTQ3IDE0LjE0NyAwIDAxNC40NSAzLjAwMSAxNC4xMTIgMTQuMTEyIDAgMDEzLjY3OSA2LjQ1My41MDIuNTAyIDAgMDAuOTc1IDBjLjE3Mi0uNjg1LjM5Ny0xLjM1MS42NzctMi4wMDNhMTQuMTQ1IDE0LjE0NSAwIDAxMy4wMDEtNC40NSAxNC4xMTMgMTQuMTEzIDAgMDE2LjQ1My0zLjY3OC41MDMuNTAzIDAgMDAwLS45NzUgMTMuMjQ1IDEzLjI0NSAwIDAxLTIuMDAzLS42Nzh6IiBmaWxsPSJ1cmwoI2xvYmUtaWNvbnMtZ2VtaW5pLTEtX1JfMF8pIj48L3BhdGg+PHBhdGggZD0iTTIwLjYxNiAxMC44MzVhMTQuMTQ3IDE0LjE0NyAwIDAxLTQuNDUtMy4wMDEgMTQuMTExIDE0LjExMSAwIDAxLTMuNjc4LTYuNDUyLjUwMy41MDMgMCAwMC0uOTc1IDAgMTQuMTM0IDE0LjEzNCAwIDAxLTMuNjc5IDYuNDUyIDE0LjE1NSAxNC4xNTUgMCAwMS00LjQ1IDMuMDAxYy0uNjUuMjgtMS4zMTguNTA1LTIuMDAyLjY3OGEuNTAyLjUwMiAwIDAwMCAuOTc1Yy42ODQuMTcyIDEuMzUuMzk3IDIuMDAyLjY3N2ExNC4xNDcgMTQuMTQ3IDAgMDE0LjQ1IDMuMDAxIDE0LjExMiAxNC4xMTIgMCAwMTMuNjc5IDYuNDUzLjUwMi41MDIgMCAwMC45NzUgMGMuMTcyLS42ODUuMzk3LTEuMzUxLjY3Ny0yLjAwM2ExNC4xNDUgMTQuMTQ1IDAgMDEzLjAwMS00LjQ1IDE0LjExMyAxNC4xMTMgMCAwMTYuNDUzLTMuNjc4LjUwMy41MDMgMCAwMDAtLjk3NSAxMy4yNDUgMTMuMjQ1IDAgMDEtMi4wMDMtLjY3OHoiIGZpbGw9InVybCgjbG9iZS1pY29ucy1nZW1pbmktMi1fUl8wXykiPjwvcGF0aD48ZGVmcz48bGluZWFyR3JhZGllbnQgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiIGlkPSJsb2JlLWljb25zLWdlbWluaS0wLV9SXzBfIiB4MT0iNyIgeDI9IjExIiB5MT0iMTUuNSIgeTI9IjEyIj48c3RvcCBzdG9wLWNvbG9yPSIjMDhCOTYyIj48L3N0b3A+PHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjMDhCOTYyIiBzdG9wLW9wYWNpdHk9IjAiPjwvc3RvcD48L2xpbmVhckdyYWRpZW50PjxsaW5lYXJHcmFkaWVudCBncmFkaWVudFVuaXRzPSJ1c2VyU3BhY2VPblVzZSIgaWQ9ImxvYmUtaWNvbnMtZ2VtaW5pLTEtX1JfMF8iIHgxPSI4IiB4Mj0iMTEuNSIgeTE9IjUuNSIgeTI9IjExIj48c3RvcCBzdG9wLWNvbG9yPSIjRjk0NTQzIj48L3N0b3A+PHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjRjk0NTQzIiBzdG9wLW9wYWNpdHk9IjAiPjwvc3RvcD48L2xpbmVhckdyYWRpZW50PjxsaW5lYXJHcmFkaWVudCBncmFkaWVudFVuaXRzPSJ1c2VyU3BhY2VPblVzZSIgaWQ9ImxvYmUtaWNvbnMtZ2VtaW5pLTItX1JfMF8iIHgxPSIzLjUiIHgyPSIxNy41IiB5MT0iMTMuNSIgeTI9IjEyIj48c3RvcCBzdG9wLWNvbG9yPSIjRkFCQzEyIj48L3N0b3A+PHN0b3Agb2Zmc2V0PSIuNDYiIHN0b3AtY29sb3I9IiNGQUJDMTIiIHN0b3Atb3BhY2l0eT0iMCI+PC9zdG9wPjwvbGluZWFyR3JhZGllbnQ+PC9kZWZzPjwvc3ZnPg==';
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
        ...(spec.reasoning
          ? {
              interleaved: Object.freeze({ field: 'reasoning_content' }),
              reasoning_options: Object.freeze([
                Object.freeze({ type: 'effort' as const, values: OPENCODE_REASONING_EFFORTS }),
              ]),
              variants: Object.freeze(
                Object.fromEntries(
                  OPENCODE_REASONING_EFFORTS.map((effort) => [effort, Object.freeze({ reasoningEffort: effort })]),
                ),
              ),
            }
          : {}),
        modalities: Object.freeze({
          input: Object.freeze(['text', 'image', 'audio', 'video', 'pdf']),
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

// 输入：可选输出上限覆写选项；输出：可被 JSON 序列化的 provider 配置副本；预期：models 为深拷贝而非冻结原对象。
export function buildOpenCodeProviderConfig(limitOptions: OpenCodeOutputLimitOptions = {}): OpenCodeProviderConfig {
  const outputLimits = resolveOpenCodeModelOutputLimits(limitOptions);
  const models = JSON.parse(JSON.stringify(OPENCODE_MODELS)) as Record<string, OpenCodeModelDefinition>;
  for (const [id, output] of Object.entries(outputLimits)) {
    const model = models[id];
    if (model?.limit) model.limit.output = output;
  }
  return {
    npm: '@ai-sdk/openai-compatible',
    name: PROVIDER_NAME,
    api: VIRTUAL_BASE_URL,
    options: {
      baseURL: VIRTUAL_BASE_URL,
    },
    models,
  };
}

// 输入：配置对象或空值；输出：合并默认 provider 后的同一对象（空值原样返回）；预期：已有 options/models 优先于默认值。
export function mergeOpenCodeConfig<T extends OpenCodeConfig>(
  cfg: T | null | undefined,
  limitOptions: OpenCodeOutputLimitOptions = {},
): T | null | undefined {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const asRecord = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  cfg.provider = cfg.provider && typeof cfg.provider === 'object' ? cfg.provider : {};
  const existing: Record<string, unknown> = asRecord(cfg.provider[PROVIDER_ID]);
  const existingOptions = isPlainRecord(existing.options) ? existing.options : {};
  const defaults = buildOpenCodeProviderConfig({
    ...limitOptions,
    providerOptions: existingOptions,
  });
  const mergedModels: Record<string, unknown> = { ...defaults.models };
  if (isPlainRecord(existing.models)) {
    for (const [id, userModel] of Object.entries(existing.models)) {
      if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
      const baseModel = Object.hasOwn(mergedModels, id) ? mergedModels[id] : null;
      if (isPlainRecord(baseModel) && isPlainRecord(userModel)) {
        const baseLimit = isPlainRecord(baseModel.limit) ? baseModel.limit : null;
        const userLimit = isPlainRecord(userModel.limit) ? userModel.limit : null;
        mergedModels[id] = {
          ...baseModel,
          ...userModel,
          ...(baseLimit || userLimit
            ? {
                limit: {
                  ...(baseLimit ?? {}),
                  ...(userLimit ?? {}),
                  ...(userLimit && Object.hasOwn(userLimit, 'output')
                    ? { output: parseOpenCodeOutputLimit(userLimit.output) ?? baseLimit?.output }
                    : {}),
                },
              }
            : {}),
        };
      } else {
        mergedModels[id] = userModel;
      }
    }
  }
  cfg.provider[PROVIDER_ID] = {
    ...defaults,
    ...existing,
    options: {
      ...defaults.options,
      ...existingOptions,
    },
    models: mergedModels,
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

// 输入：模型映射与订阅层级；输出：该层级可用模型子集；预期：Free 仅保留 FREE_TIER_MODELS，其余按层级排除规则过滤。
export function filterOpenCodeModels<T>(
  models: Record<string, T> | null | undefined,
  subscriptionTier: string | null | undefined,
): Record<string, T> {
  if (!models || typeof models !== 'object') return {};
  if (subscriptionTier === 'free') {
    const filtered: Record<string, T> = {};
    for (const id of FREE_TIER_MODELS) {
      const value = Object.hasOwn(models, id) ? models[id] : undefined;
      if (value !== undefined) filtered[id] = value;
    }
    return filtered;
  }
  const filtered: Record<string, T> = {};
  for (const [id, model] of Object.entries(models)) {
    if (!isModelExcludedForTier(id, subscriptionTier)) filtered[id] = model;
  }
  return filtered;
}
