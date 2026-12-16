/** Shared error helpers for native music generation modules. */
import { fault } from './oauth-client-defaults.ts';
import type { FaultError } from './oauth-client-defaults.ts';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Reflect.getPrototypeOf(value)),
  );
}

/** 输入：错误码/消息/状态/附加字段；输出：永不返回；行为：附加公开字段后抛错。 */
export interface MusicGenerationError extends FaultError {
  publicMessage?: string;
  generationCommitted?: boolean;
  downloadAuthStatus?: number;
  [key: string]: unknown;
}
export function reject(code: string, message: string, status: number = 400, extra: Record<string, unknown> | null = null): never {
  const err = fault(code, status) as MusicGenerationError;
  err.publicMessage = message;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  throw err;
}
export function errorField(err: unknown, key: string): unknown {
  return typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined;
}
export function ensureCommittedError(err: unknown): MusicGenerationError {
  if (err && typeof err === 'object') {
    const errorObject = err as MusicGenerationError;
    errorObject.generationCommitted = true;
    return errorObject;
  }
  const wrapped = fault('GENERATED_MUSIC_DOWNLOAD_FAILED', 502) as MusicGenerationError;
  wrapped.publicMessage = 'Music was generated, but post-generation processing failed.';
  wrapped.generationCommitted = true;
  return wrapped;
}
