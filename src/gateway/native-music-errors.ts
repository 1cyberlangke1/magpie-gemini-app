/** Shared error helpers for native music generation modules. */
import { ensureCommittedMediaError } from './native-media-errors.ts';
import type { MediaGenerationError } from './native-media-errors.ts';

/** 输入：错误码/消息/状态/附加字段；输出：永不返回；行为：附加公开字段后抛错。 */
export type MusicGenerationError = MediaGenerationError;
export { errorField, isPlainObject, rejectMediaError as reject } from './native-media-errors.ts';

export function ensureCommittedError(err: unknown): MusicGenerationError {
  return ensureCommittedMediaError(
    err,
    'GENERATED_MUSIC_DOWNLOAD_FAILED',
    'Music was generated, but post-generation processing failed.',
  );
}
