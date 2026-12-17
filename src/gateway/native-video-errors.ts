/** Shared error helpers for native video generation modules. */
import { ensureCommittedMediaError } from './native-media-errors.ts';
import type { MediaGenerationError } from './native-media-errors.ts';

/** 输入：错误码/消息/状态/附加字段；输出：永不返回；行为：附加公开字段后抛错。 */
export interface VideoGenerationError extends MediaGenerationError {
  cause?: unknown;
  conversationId?: string;
}
export { errorField, errorPublicMessage, isPlainObject, rejectMediaError as reject } from './native-media-errors.ts';

export function ensureCommittedError(err: unknown): VideoGenerationError {
  return ensureCommittedMediaError(
    err,
    'VIDEO_GENERATION_FAILED',
    'Video generation failed after commit.',
    { usePrimitiveDetail: true },
  );
}
