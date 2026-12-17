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
