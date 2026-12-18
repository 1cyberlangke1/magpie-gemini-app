import { MODEL_SPECS } from '../../src/openai-contract.ts';

// 输入：插件设置默认值的环境变量；输出：是否默认接受 Gemini 原生条款。
// 预期：仅显式 0/false 关闭，未设置时默认开启。
export function resolveOpenCodeAcceptTerms(env: NodeJS.ProcessEnv | null | undefined = process.env): boolean {
  const rawValue = env?.GEMINI_OPENCODE_ACCEPT_TERMS;
  const raw = typeof rawValue === 'string' ? rawValue.trim().toLowerCase() : '';
  return raw !== '0' && raw !== 'false';
}

// 输入：环境变量；输出：prefix cache 默认开关；预期：仅显式 0/false 关闭，插件默认开启。
export function resolvePrefixCacheEnabled(env: NodeJS.ProcessEnv | null | undefined = process.env): boolean {
  const rawValue = env?.GATEWAY_PREFIX_CACHE;
  const raw = typeof rawValue === 'string' ? rawValue.trim().toLowerCase() : '';
  return raw !== '0' && raw !== 'false';
}

// 输入：环境变量；输出：是否默认流式透传推理文本（reasoning_content）；预期：仅显式 1/true 开启，默认关闭。
export function resolveOpenCodeStreamThoughts(env: NodeJS.ProcessEnv | null | undefined = process.env): boolean {
  const rawValue = env?.GEMINI_OPENCODE_STREAM_THOUGHTS;
  const raw = typeof rawValue === 'string' ? rawValue.trim().toLowerCase() : '';
  return raw === '1' || raw === 'true';
}

export const DEFAULT_OPENCODE_TIMEOUT_MS = 300_000;
export const MIN_OPENCODE_TIMEOUT_MS = 10_000;
export const MAX_OPENCODE_TIMEOUT_MS = 600_000;
export const OPENCODE_TIMEOUT_MS_ENV = 'GEMINI_OPENCODE_TIMEOUT_MS';
export const DEFAULT_PREFIX_CACHE_MAX_ENTRIES = 512;
export const MIN_PREFIX_CACHE_MAX_ENTRIES = 16;
export const MAX_PREFIX_CACHE_MAX_ENTRIES = 4096;
export const DEFAULT_PAGE_PORT = 9178;
export const MIN_PAGE_PORT = 1024;
export const MAX_PAGE_PORT = 65535;

// 输入：原始本地缓存服务端口；输出：1024-65535 范围内的整数，非法返回 undefined。
export function parsePagePort(raw: unknown): number | undefined {
  let n: number;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return undefined;
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{4,5}$/.test(trimmed)) return undefined;
    n = Number(trimmed);
  } else {
    return undefined;
  }
  if (n < MIN_PAGE_PORT || n > MAX_PAGE_PORT) return undefined;
  return n;
}

// 输入：原始 LRU 容量配置；输出：16-4096 范围内的整数，非法返回 undefined。
export function parsePrefixCacheMaxEntries(raw: unknown): number | undefined {
  let n: number;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return undefined;
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,4}$/.test(trimmed)) return undefined;
    n = Number(trimmed);
  } else {
    return undefined;
  }
  if (n < MIN_PREFIX_CACHE_MAX_ENTRIES || n > MAX_PREFIX_CACHE_MAX_ENTRIES) return undefined;
  return n;
}

// 输入：原始超时配置（数字或纯数字字符串）；输出：10s-600s 范围内的毫秒整数，非法返回 undefined。
export function parseOpenCodeTimeoutMs(raw: unknown): number | undefined {
  let n: number;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return undefined;
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,6}$/.test(trimmed)) return undefined;
    n = Number(trimmed);
  } else {
    return undefined;
  }
  if (n < MIN_OPENCODE_TIMEOUT_MS || n > MAX_OPENCODE_TIMEOUT_MS) return undefined;
  return n;
}

// 输入：环境变量；输出：OpenCode 请求超时毫秒数；预期：非法或未设置时回落默认 300_000ms。
export function resolveOpenCodeTimeoutMs(env: NodeJS.ProcessEnv | null | undefined = process.env): number {
  return parseOpenCodeTimeoutMs(env?.[OPENCODE_TIMEOUT_MS_ENV]) ?? DEFAULT_OPENCODE_TIMEOUT_MS;
}

export const DEFAULT_PACKAGE_DEFAULT_MODEL = 'auto';
export const ALLOWED_DEFAULT_MODELS = Object.freeze([
  DEFAULT_PACKAGE_DEFAULT_MODEL,
  ...Object.keys(MODEL_SPECS),
]);

// 输入：无；输出：插件保留的 Magpie 工具名清单；预期：与 tool-hook 过滤表一致。
export const MAGPIE_TOOL_NAMES = Object.freeze([
  'ask_gemini',
  'gemini_search',
  'gemini_generate_image',
  'gemini_generate_music',
  'gemini_generate_video',
  'gemini_youtube',
] as const);

export type MagpieToolName = (typeof MAGPIE_TOOL_NAMES)[number];

// 输入：Magpie 传入的插件第二参数（plugins.json 的 options）；输出：校验后的完整设置视图。
export interface MagpiePackageOptions {
  defaultModel: string;
  acceptTerms: boolean;
  prefixCache: boolean;
  prefixCacheMaxEntries: number;
  pagePort: number;
  streamThoughts: boolean;
  timeoutMs: number;
  tools: Record<MagpieToolName, boolean>;
}

const KNOWN_PACKAGE_OPTIONS = new Set(['defaultModel', 'acceptTerms', 'prefixCache', 'prefixCacheMaxEntries', 'pagePort', 'streamThoughts', 'timeoutMs', 'tools']);
const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(MAGPIE_TOOL_NAMES);

// 输入：任意字符串；输出：是否为插件保留工具名；预期：用于安全收窄工具开关键。
function isMagpieToolName(value: string): value is MagpieToolName {
  return KNOWN_TOOL_NAMES.has(value);
}

// 输入：无；输出：全部工具默认开启的开关表；预期：每次返回新对象避免共享可变状态。
function defaultTools(): Record<MagpieToolName, boolean> {
  return {
    ask_gemini: true,
    gemini_search: true,
    gemini_generate_image: true,
    gemini_generate_music: true,
    gemini_generate_video: true,
    gemini_youtube: true,
  };
}

// 输入：原始 tools 字段；输出：补齐默认值的工具开关表；预期：仅接受已知工具名与布尔值。
function parseTools(raw: unknown): Record<MagpieToolName, boolean> {
  const tools = defaultTools();
  if (raw === undefined) return tools;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid plugin option tools: must be an object.');
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!isMagpieToolName(key)) {
      throw new Error(`Unknown plugin tool option: ${key}`);
    }
    if (typeof value !== 'boolean') {
      throw new Error(`Invalid plugin option tools.${key}: must be a boolean.`);
    }
    tools[key] = value;
  }
  return tools;
}

// 输入：已校验键的记录、布尔选项键与回落值；输出：布尔设置；预期：缺省用回落，非布尔抛错。
function parseBooleanOption(
  record: Record<string, unknown>,
  key: 'acceptTerms' | 'prefixCache' | 'streamThoughts',
  fallback: boolean,
): boolean {
  if (!Object.hasOwn(record, key) || record[key] === undefined) return fallback;
  const value = record[key];
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid plugin option ${key}: must be a boolean.`);
  }
  return value;
}

// 输入：Magpie 传入的插件第二参数与环境变量；输出：白名单校验后的完整设置。
// 行为：仅接受对象与已知键；defaultModel 只允许 auto 或 MODEL_SPECS 中的模型。
export function parseMagpiePackageOptions(
  raw: unknown,
  env: NodeJS.ProcessEnv | null | undefined = process.env,
): MagpiePackageOptions {
  const defaults: MagpiePackageOptions = {
    defaultModel: DEFAULT_PACKAGE_DEFAULT_MODEL,
    acceptTerms: resolveOpenCodeAcceptTerms(env),
    prefixCache: resolvePrefixCacheEnabled(env),
    prefixCacheMaxEntries: DEFAULT_PREFIX_CACHE_MAX_ENTRIES,
    pagePort: DEFAULT_PAGE_PORT,
    streamThoughts: resolveOpenCodeStreamThoughts(env),
    timeoutMs: resolveOpenCodeTimeoutMs(env),
    tools: defaultTools(),
  };
  if (raw === undefined) return defaults;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid plugin options: expected an object.');
  }
  const record: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_PACKAGE_OPTIONS.has(key)) {
      throw new Error(`Unknown plugin option: ${key}`);
    }
    record[key] = value;
  }
  let defaultModel = defaults.defaultModel;
  if (Object.hasOwn(record, 'defaultModel') && record.defaultModel !== undefined) {
    if (typeof record.defaultModel !== 'string') {
      throw new Error('Invalid plugin option defaultModel: must be a string.');
    }
    const trimmed = record.defaultModel.trim();
    if (!ALLOWED_DEFAULT_MODELS.includes(trimmed)) {
      throw new Error(`Unsupported defaultModel "${trimmed}". Allowed: ${ALLOWED_DEFAULT_MODELS.join(', ')}`);
    }
    defaultModel = trimmed;
  }
  let timeoutMs = defaults.timeoutMs;
  if (Object.hasOwn(record, 'timeoutMs') && record.timeoutMs !== undefined) {
    const parsedTimeout = parseOpenCodeTimeoutMs(record.timeoutMs);
    if (parsedTimeout === undefined) {
      throw new Error(
        `Invalid plugin option timeoutMs: must be an integer between ${String(MIN_OPENCODE_TIMEOUT_MS)} and ${String(MAX_OPENCODE_TIMEOUT_MS)}.`,
      );
    }
    timeoutMs = parsedTimeout;
  }
  let prefixCacheMaxEntries = defaults.prefixCacheMaxEntries;
  if (Object.hasOwn(record, 'prefixCacheMaxEntries') && record.prefixCacheMaxEntries !== undefined) {
    const parsedMax = parsePrefixCacheMaxEntries(record.prefixCacheMaxEntries);
    if (parsedMax === undefined) {
      throw new Error(
        `Invalid plugin option prefixCacheMaxEntries: must be an integer between ${String(MIN_PREFIX_CACHE_MAX_ENTRIES)} and ${String(MAX_PREFIX_CACHE_MAX_ENTRIES)}.`,
      );
    }
    prefixCacheMaxEntries = parsedMax;
  }
  let pagePort = defaults.pagePort;
  if (Object.hasOwn(record, 'pagePort') && record.pagePort !== undefined) {
    const parsedPort = parsePagePort(record.pagePort);
    if (parsedPort === undefined) {
      throw new Error(
        `Invalid plugin option pagePort: must be an integer between ${String(MIN_PAGE_PORT)} and ${String(MAX_PAGE_PORT)}.`,
      );
    }
    pagePort = parsedPort;
  }
  return {
    defaultModel,
    acceptTerms: parseBooleanOption(record, 'acceptTerms', defaults.acceptTerms),
    prefixCache: parseBooleanOption(record, 'prefixCache', defaults.prefixCache),
    prefixCacheMaxEntries,
    pagePort,
    streamThoughts: parseBooleanOption(record, 'streamThoughts', defaults.streamThoughts),
    timeoutMs,
    tools: parseTools(record.tools),
  };
}
