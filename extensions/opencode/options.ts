import { MODEL_SPECS } from '../../src/openai-contract.ts';
import { MODEL_ALIASES } from '../../src/openai-models.ts';

function parseEnvBool(env: NodeJS.ProcessEnv | null | undefined, key: string, defaultOn: boolean): boolean {
  const rawValue = env?.[key];
  const raw = typeof rawValue === 'string' ? rawValue.trim().toLowerCase() : '';
  return defaultOn ? raw !== '0' && raw !== 'false' : raw === '1' || raw === 'true';
}

export function resolveOpenCodeAcceptTerms(env: NodeJS.ProcessEnv | null | undefined = process.env): boolean {
  return parseEnvBool(env, 'GEMINI_OPENCODE_ACCEPT_TERMS', true);
}

export function resolvePrefixCacheEnabled(env: NodeJS.ProcessEnv | null | undefined = process.env): boolean {
  return parseEnvBool(env, 'GATEWAY_PREFIX_CACHE', true);
}

export function resolveOpenCodeStreamThoughts(env: NodeJS.ProcessEnv | null | undefined = process.env): boolean {
  return parseEnvBool(env, 'GEMINI_OPENCODE_STREAM_THOUGHTS', false);
}

export function resolveAutoDeleteIdleEnabled(env: NodeJS.ProcessEnv | null | undefined = process.env): boolean {
  return parseEnvBool(env, 'GATEWAY_AUTO_DELETE_IDLE', false);
}

export function resolveMaxTurnsEnabled(env: NodeJS.ProcessEnv | null | undefined = process.env): boolean {
  return parseEnvBool(env, 'GATEWAY_MAX_TURNS_ENABLED', true);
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
export const DEFAULT_AUTO_DELETE_IDLE_HOURS = 48;
export const MIN_AUTO_DELETE_IDLE_HOURS = 1;
export const MAX_AUTO_DELETE_IDLE_HOURS = 720;
export const AUTO_DELETE_IDLE_HOURS_ENV = 'GATEWAY_AUTO_DELETE_IDLE_HOURS';
export const DEFAULT_MAX_TURNS_PER_CONVERSATION = 72;
export const MIN_MAX_TURNS_PER_CONVERSATION = 1;
export const MAX_MAX_TURNS_PER_CONVERSATION = 512;
export const MAX_TURNS_PER_CONVERSATION_ENV = 'GATEWAY_MAX_TURNS_PER_CONVERSATION';

// 输入：原始值与闭区间上下界；输出：合法范围内的安全整数，非法返回 undefined。
function parseIntInRange(raw: unknown, min: number, max: number): number | undefined {
  let n: number;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return undefined;
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const maxDigits = String(max).length;
    if (trimmed.length === 0 || trimmed.length > maxDigits || !/^\d+$/.test(trimmed)) return undefined;
    n = Number(trimmed);
  } else {
    return undefined;
  }
  if (n < min || n > max) return undefined;
  return n;
}

// 输入：原始本地缓存服务端口；输出：1024-65535 范围内的整数，非法返回 undefined。
export function parsePagePort(raw: unknown): number | undefined {
  return parseIntInRange(raw, MIN_PAGE_PORT, MAX_PAGE_PORT);
}

// 输入：原始 LRU 容量配置；输出：16-4096 范围内的整数，非法返回 undefined。
export function parsePrefixCacheMaxEntries(raw: unknown): number | undefined {
  return parseIntInRange(raw, MIN_PREFIX_CACHE_MAX_ENTRIES, MAX_PREFIX_CACHE_MAX_ENTRIES);
}

// 输入：原始超时配置（数字或纯数字字符串）；输出：10s-600s 范围内的毫秒整数，非法返回 undefined。
export function parseOpenCodeTimeoutMs(raw: unknown): number | undefined {
  return parseIntInRange(raw, MIN_OPENCODE_TIMEOUT_MS, MAX_OPENCODE_TIMEOUT_MS);
}

// 输入：环境变量；输出：OpenCode 请求超时毫秒数；预期：非法或未设置时回落默认 300_000ms。
export function resolveOpenCodeTimeoutMs(env: NodeJS.ProcessEnv | null | undefined = process.env): number {
  return parseOpenCodeTimeoutMs(env?.[OPENCODE_TIMEOUT_MS_ENV]) ?? DEFAULT_OPENCODE_TIMEOUT_MS;
}

// 输入：原始闲置删除小时数；输出：1-720 范围内的整数，非法返回 undefined。
export function parseAutoDeleteIdleHours(raw: unknown): number | undefined {
  return parseIntInRange(raw, MIN_AUTO_DELETE_IDLE_HOURS, MAX_AUTO_DELETE_IDLE_HOURS);
}

// 输入：环境变量；输出：闲置自动删除超时小时数；预期：非法或未设置时回落默认 48 小时。
export function resolveAutoDeleteIdleHours(env: NodeJS.ProcessEnv | null | undefined = process.env): number {
  return parseAutoDeleteIdleHours(env?.[AUTO_DELETE_IDLE_HOURS_ENV]) ?? DEFAULT_AUTO_DELETE_IDLE_HOURS;
}

// 输入：原始单会话轮数上限；输出：1-512 范围内的整数，非法返回 undefined。
export function parseMaxTurnsPerConversation(raw: unknown): number | undefined {
  return parseIntInRange(raw, MIN_MAX_TURNS_PER_CONVERSATION, MAX_MAX_TURNS_PER_CONVERSATION);
}

// 输入：环境变量；输出：单会话最大轮数；预期：非法或未设置时回落默认 72 轮。
export function resolveMaxTurnsPerConversation(env: NodeJS.ProcessEnv | null | undefined = process.env): number {
  return parseMaxTurnsPerConversation(env?.[MAX_TURNS_PER_CONVERSATION_ENV]) ?? DEFAULT_MAX_TURNS_PER_CONVERSATION;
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
  maxTurnsEnabled: boolean;
  maxTurnsPerConversation: number;
  autoDeleteIdleEnabled: boolean;
  autoDeleteIdleHours: number;
  pagePort: number;
  streamThoughts: boolean;
  timeoutMs: number;
  tools: Record<MagpieToolName, boolean>;
}

const KNOWN_PACKAGE_OPTIONS = new Set([
  'defaultModel',
  'acceptTerms',
  'prefixCache',
  'prefixCacheMaxEntries',
  'maxTurnsEnabled',
  'maxTurnsPerConversation',
  'autoDeleteIdleEnabled',
  'autoDeleteIdleHours',
  'pagePort',
  'streamThoughts',
  'timeoutMs',
  'tools',
]);
const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(MAGPIE_TOOL_NAMES);

// 输入：任意字符串；输出：是否为插件保留工具名；预期：用于安全收窄工具开关键。
function isMagpieToolName(value: string): value is MagpieToolName {
  return KNOWN_TOOL_NAMES.has(value);
}

function defaultTools(): Record<MagpieToolName, boolean> {
  return Object.fromEntries(MAGPIE_TOOL_NAMES.map((name) => [name, true])) as Record<MagpieToolName, boolean>;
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
  key: 'acceptTerms' | 'prefixCache' | 'maxTurnsEnabled' | 'autoDeleteIdleEnabled' | 'streamThoughts',
  fallback: boolean,
): boolean {
  if (!Object.hasOwn(record, key) || record[key] === undefined) return fallback;
  const value = record[key];
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid plugin option ${key}: must be a boolean.`);
  }
  return value;
}

// 输入：已校验键的记录、整数选项键、回落值与解析范围；输出：整数设置；预期：缺省用回落，越界抛错。
function parseIntOption(
  record: Record<string, unknown>,
  key: 'timeoutMs' | 'prefixCacheMaxEntries' | 'maxTurnsPerConversation' | 'autoDeleteIdleHours' | 'pagePort',
  fallback: number,
  parse: (value: unknown) => number | undefined,
  min: number,
  max: number,
): number {
  if (!Object.hasOwn(record, key) || record[key] === undefined) return fallback;
  const parsed = parse(record[key]);
  if (parsed === undefined) {
    throw new Error(`Invalid plugin option ${key}: must be an integer between ${String(min)} and ${String(max)}.`);
  }
  return parsed;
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
    maxTurnsEnabled: resolveMaxTurnsEnabled(env),
    maxTurnsPerConversation: resolveMaxTurnsPerConversation(env),
    autoDeleteIdleEnabled: resolveAutoDeleteIdleEnabled(env),
    autoDeleteIdleHours: resolveAutoDeleteIdleHours(env),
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
    const resolved = MODEL_ALIASES[trimmed] ?? trimmed;
    if (!ALLOWED_DEFAULT_MODELS.includes(resolved)) {
      throw new Error(`Unsupported defaultModel "${trimmed}". Allowed: ${ALLOWED_DEFAULT_MODELS.join(', ')}`);
    }
    defaultModel = resolved;
  }
  return {
    defaultModel,
    acceptTerms: parseBooleanOption(record, 'acceptTerms', defaults.acceptTerms),
    prefixCache: parseBooleanOption(record, 'prefixCache', defaults.prefixCache),
    prefixCacheMaxEntries: parseIntOption(
      record,
      'prefixCacheMaxEntries',
      defaults.prefixCacheMaxEntries,
      parsePrefixCacheMaxEntries,
      MIN_PREFIX_CACHE_MAX_ENTRIES,
      MAX_PREFIX_CACHE_MAX_ENTRIES,
    ),
    maxTurnsEnabled: parseBooleanOption(record, 'maxTurnsEnabled', defaults.maxTurnsEnabled),
    maxTurnsPerConversation: parseIntOption(
      record,
      'maxTurnsPerConversation',
      defaults.maxTurnsPerConversation,
      parseMaxTurnsPerConversation,
      MIN_MAX_TURNS_PER_CONVERSATION,
      MAX_MAX_TURNS_PER_CONVERSATION,
    ),
    autoDeleteIdleEnabled: parseBooleanOption(record, 'autoDeleteIdleEnabled', defaults.autoDeleteIdleEnabled),
    autoDeleteIdleHours: parseIntOption(
      record,
      'autoDeleteIdleHours',
      defaults.autoDeleteIdleHours,
      parseAutoDeleteIdleHours,
      MIN_AUTO_DELETE_IDLE_HOURS,
      MAX_AUTO_DELETE_IDLE_HOURS,
    ),
    pagePort: parseIntOption(record, 'pagePort', defaults.pagePort, parsePagePort, MIN_PAGE_PORT, MAX_PAGE_PORT),
    streamThoughts: parseBooleanOption(record, 'streamThoughts', defaults.streamThoughts),
    timeoutMs: parseIntOption(
      record,
      'timeoutMs',
      defaults.timeoutMs,
      parseOpenCodeTimeoutMs,
      MIN_OPENCODE_TIMEOUT_MS,
      MAX_OPENCODE_TIMEOUT_MS,
    ),
    tools: parseTools(record.tools),
  };
}
