/** Shared error helpers for native video generation modules. */
import { fault } from './oauth-client-defaults.ts';
import type { FaultError } from './oauth-client-defaults.ts';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 输入：错误码/消息/状态/附加字段；输出：永不返回；行为：附加公开字段后抛错。 */
export interface VideoGenerationError extends FaultError {
  publicMessage?: string;
  generationCommitted?: boolean;
  downloadAuthStatus?: number;
  cause?: unknown;
  conversationId?: string;
  [key: string]: unknown;
}
export function reject(code: string, message: string, status: number = 400, extra: Record<string, unknown> = {}): never {
  const err = fault(code, status) as VideoGenerationError;
  err.publicMessage = message;
  Object.assign(err, extra);
  throw err;
}
export function ensureCommittedError(err: unknown): VideoGenerationError {
  if (err && typeof err === 'object') {
    const errorObject = err as VideoGenerationError;
    errorObject.generationCommitted = true;
    return errorObject;
  }
  const wrapped = fault('VIDEO_GENERATION_FAILED', 502) as VideoGenerationError;
  const detail = err && (typeof err === 'string' || typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint' || typeof err === 'symbol')
    ? String(err) : 'Video generation failed after commit.';
  wrapped.publicMessage = detail;
  wrapped.generationCommitted = true;
  return wrapped;
}
export function errorField(err: unknown, key: string): unknown {
  return typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined;
}
export function errorPublicMessage(err: unknown, fallback: string): string {
  const publicMessage = errorField(err, 'publicMessage');
  return typeof publicMessage === 'string' && publicMessage ? publicMessage : fallback;
}
