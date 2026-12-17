/** Shared error helpers for native image generation modules.
 * Split from native-image-generation.ts: this module owns the publicMessage /
 * generationCommitted error shape used across request normalization,
 * generation and download phases.
 */
import { fault } from './oauth-client-defaults.ts';
import type { FaultError } from './oauth-client-defaults.ts';

/** 输入：错误码/消息/状态/附加字段；输出：永不返回；行为：附加公开字段后抛错。 */
export interface ImageGenerationError extends FaultError {
  publicMessage?: string;
  generationCommitted?: boolean;
  downloadAuthStatus?: number;
  [key: string]: unknown;
}
export function reject(code: string, message: string, status: number = 400, extra: Record<string, unknown> | null = null): never {
  const err = fault(code, status) as ImageGenerationError;
  err.publicMessage = message;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  throw err;
}

export function ensureCommittedError(err: unknown): ImageGenerationError {
  if (err && typeof err === 'object') {
    const errorObject = err as ImageGenerationError;
    errorObject.generationCommitted = true;
    return errorObject;
  }
  const wrapped = fault('NATIVE_TURN_FAILED', 502) as ImageGenerationError;
  wrapped.publicMessage = 'Image generation failed after commit.';
  wrapped.generationCommitted = true;
  return wrapped;
}
export function errorField(err: unknown, key: string): unknown {
  return typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined;
}
