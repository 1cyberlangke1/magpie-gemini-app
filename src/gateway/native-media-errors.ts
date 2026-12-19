/** Shared error and plain-object helpers for native media generation modules (image, music, video). */
import { canonicalModel } from '../openai-contract.ts';
import { fault } from './oauth-client-defaults.ts';
import type { FaultError } from './oauth-client-defaults.ts';
import { plainObject as isPlainObject } from '../prompt-tool-schema.ts';

export { isPlainObject };

export interface MediaGenModelSpec<TNum extends number | null = number | null> {
  id: string;
  routingModel: string;
  modeCategory: TNum;
  thinkingLevel: TNum;
  smartModelSelection: boolean;
}

export function isValidAccessToken(token: unknown): token is string {
  return typeof token === 'string' && token.length > 0 && !/\s/.test(token);
}

export function assertAccessToken(
  token: unknown,
  message: string = 'Missing OAuth access token.',
  extra: Record<string, unknown> | null = null,
): asserts token is string {
  if (!isValidAccessToken(token)) rejectMediaError('NATIVE_CREDENTIAL_REQUIRED', message, 503, extra);
}

export function clampPositiveInt(
  value: unknown,
  fallback: number,
  { min = 1, max = Number.POSITIVE_INFINITY }: { min?: number; max?: number } = {},
): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(min, Math.min(Math.floor(value), max))
    : fallback;
}

export function clampPositiveSafeInt(value: unknown, cap: number, fallback: number = cap): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, cap)
    : fallback;
}

export function extractSafeMediaBasename(rawName: unknown, safeRe: RegExp): string | null {
  if (typeof rawName !== 'string' || !rawName.trim()) return null;
  const base = rawName.trim().replace(/^.*[\\/]/, '');
  return safeRe.test(base) && !base.includes('..') ? base : null;
}

export function normalizeMediaEnum(
  raw: unknown,
  {
    defaultValue,
    allowed,
    fieldName,
    errorCode,
    aliases,
  }: {
    defaultValue: string;
    allowed: readonly string[];
    fieldName: string;
    errorCode: string;
    aliases?: Readonly<Record<string, string>>;
  },
): string {
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  if (typeof raw !== 'string') {
    rejectMediaError(errorCode, `\`${fieldName}\` must be one of: ${allowed.join(', ')}.`);
  }
  const trimmed = raw.trim().toLowerCase();
  const normalized = aliases && Object.hasOwn(aliases, trimmed) ? (aliases[trimmed] as string) : trimmed;
  if (!allowed.includes(normalized)) {
    rejectMediaError(errorCode, `Unsupported \`${fieldName}\` "${raw.trim()}". Supported: ${allowed.join(', ')}.`);
  }
  return normalized;
}

export function parseOptionalMediaBoolean(value: unknown, fieldName: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') {
    rejectMediaError('INVALID_REQUEST', `\`${fieldName}\` must be a boolean.`);
  }
  return value;
}

/** 输入：错误码/消息/状态/附加字段；输出：永不返回；行为：附加公开字段后抛错。 */
export interface MediaGenerationError extends FaultError {
  publicMessage?: string;
  generationCommitted?: boolean;
  downloadAuthStatus?: number;
  [key: string]: unknown;
}

export function rejectMediaError(
  code: string,
  message: string,
  status: number = 400,
  extra: Record<string, unknown> | null = null,
): never {
  const err = fault(code, status) as MediaGenerationError;
  err.publicMessage = message;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  throw err;
}

export function errorField(err: unknown, key: string): unknown {
  return typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined;
}

export function errorPublicMessage(err: unknown, fallback: string): string {
  const publicMessage = errorField(err, 'publicMessage');
  return typeof publicMessage === 'string' && publicMessage ? publicMessage : fallback;
}

export function ensureCommittedMediaError(
  err: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  { usePrimitiveDetail = false }: { usePrimitiveDetail?: boolean } = {},
): MediaGenerationError {
  if (err && typeof err === 'object') {
    const errorObject = err as MediaGenerationError;
    errorObject.generationCommitted = true;
    return errorObject;
  }
  const wrapped = fault(fallbackCode, 502) as MediaGenerationError;
  const detail = usePrimitiveDetail && err && (
    typeof err === 'string' ||
    typeof err === 'number' ||
    typeof err === 'boolean' ||
    typeof err === 'bigint' ||
    typeof err === 'symbol'
  ) ? String(err) : fallbackMessage;
  wrapped.publicMessage = detail;
  wrapped.generationCommitted = true;
  return wrapped;
}

/** Shared model-spec resolver for native image/music/video generation requests. */
export function resolveMediaModelSpec<TSpec>(
  specs: Readonly<Record<string, TSpec>>,
  supportedIds: readonly string[],
  rawModel: unknown,
  mediaLabel: string,
  { allowAutoModel = true, trimErrorValue = true }: { allowAutoModel?: boolean; trimErrorValue?: boolean } = {},
): TSpec {
  const supported = allowAutoModel ? supportedIds : supportedIds.filter((id) => id !== 'gemini-auto');
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    rejectMediaError('UNSUPPORTED_MODEL', `Unsupported ${mediaLabel} generation model. Supported: ${supported.join(', ')}`);
  }
  const key = canonicalModel(rawModel.trim().toLowerCase());
  if (!Object.hasOwn(specs, key) || (!allowAutoModel && key === 'gemini-auto')) {
    const shown = trimErrorValue ? rawModel.trim() : rawModel;
    rejectMediaError('UNSUPPORTED_MODEL', `Unsupported ${mediaLabel} generation model "${shown}". Supported: ${supported.join(', ')}`);
  }
  return specs[key] as TSpec;
}

/** Shared request body + allowedKeys + trimmed/UTF-8 prompt validator for music/video generation. */
export function validateMediaPromptRequest(
  body: unknown,
  allowedKeys: ReadonlySet<string>,
  mediaLabel: string,
  mediaTitle: string,
  maxPromptBytes: number,
  defaultMaxPromptBytes: number,
  promptMaxCap: number,
): { body: Record<string, unknown>; prompt: string } {
  if (!isPlainObject(body)) rejectMediaError('INVALID_REQUEST', 'Request body must be a JSON object.');
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) rejectMediaError('UNSUPPORTED_PARAMETER', `Unsupported parameter "${key}" for ${mediaLabel} generation.`);
  }
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    rejectMediaError('INVALID_PROMPT', '`prompt` must be a non-empty string.');
  }
  const prompt = body.prompt.trim();
  if (!prompt.isWellFormed()) rejectMediaError('INVALID_PROMPT', '`prompt` contains invalid unpaired UTF-16 surrogates.');
  const limit = clampPositiveSafeInt(maxPromptBytes, promptMaxCap, defaultMaxPromptBytes);
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  if (promptBytes > limit) {
    rejectMediaError('PROMPT_TOO_LARGE', `${mediaTitle} generation prompt (${String(promptBytes)} bytes) exceeds maximum (${String(limit)} bytes).`, 413);
  }
  return { body, prompt };
}
