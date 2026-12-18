/** Shared error and plain-object helpers for native media generation modules (image, music, video). */
import { fault } from './oauth-client-defaults.ts';
import type { FaultError } from './oauth-client-defaults.ts';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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
  const key = rawModel.trim().toLowerCase();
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
  const limit = Number.isSafeInteger(maxPromptBytes) && maxPromptBytes > 0
    ? Math.min(maxPromptBytes, promptMaxCap)
    : defaultMaxPromptBytes;
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  if (promptBytes > limit) {
    rejectMediaError('PROMPT_TOO_LARGE', `${mediaTitle} generation prompt (${String(promptBytes)} bytes) exceeds maximum (${String(limit)} bytes).`, 413);
  }
  return { body, prompt };
}
