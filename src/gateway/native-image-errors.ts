/** Shared error helpers for native image generation modules.
 * Split from native-image-generation.ts: this module owns the publicMessage /
 * generationCommitted error shape used across request normalization,
 * generation and download phases.
 */
import { ensureCommittedMediaError } from './native-media-errors.ts';
import type { MediaGenerationError } from './native-media-errors.ts';

/** 输入：错误码/消息/状态/附加字段；输出：永不返回；行为：附加公开字段后抛错。 */
export type ImageGenerationError = MediaGenerationError;
export { errorField, rejectMediaError as reject } from './native-media-errors.ts';

export function ensureCommittedError(err: unknown): ImageGenerationError {
  return ensureCommittedMediaError(err, 'NATIVE_TURN_FAILED', 'Image generation failed after commit.');
}
