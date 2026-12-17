/** Generated-music download.
 * Split from native-music-generation.ts: strict contribution URL
 * validation and bounded download with format-specific byte caps.
 */
import {
  downloadContributionMedia,
  validateContributionDownloadUrl,
} from './contribution-media-download.ts';
import type { ProxyFetchImpl } from './outbound-proxy.ts';
import { MUSIC_GEN_FORMAT_TO_MIME, normalizeMusicGenFormat } from './native-music-request.ts';

export const MAX_GENERATED_MUSIC_AUDIO_BYTES = 30 * 1024 * 1024;
export const MAX_GENERATED_MUSIC_VIDEO_BYTES = 50 * 1024 * 1024;
export const DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS = 60_000;
export const MAX_SUPPLEMENTAL_COVER_TIMEOUT_MS = 15_000;

/** 输入：上游音乐 URL；输出：规范化下载 URL；行为：复用贡献媒体严格校验。 */
export function validateGeneratedMusicUrl(rawUrl: unknown): string {
  return validateContributionDownloadUrl(rawUrl, {
    errorCode: 'UNSAFE_GENERATED_MUSIC_URL',
    mediaLabel: 'music',
  });
}

/** 输入：音乐 URL/令牌/格式；输出：音频字节；行为：复用贡献媒体限长下载。 */
export interface DownloadedGeneratedMusic {
  data: Buffer;
  format: string;
  mimeType: string;
}
export interface DownloadGeneratedMusicOptions {
  format?: string | undefined;
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  fetchImpl?: ProxyFetchImpl | undefined;
}
export async function downloadGeneratedMusic(
  rawUrl: unknown,
  accessToken: unknown,
  {
    format = 'mp3',
    signal,
    timeoutMs = DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS,
    maxBytes,
    fetchImpl = fetch,
  }: DownloadGeneratedMusicOptions = {},
): Promise<DownloadedGeneratedMusic> {
  const normalizedFormat = normalizeMusicGenFormat(format);
  const expectedMimeType = MUSIC_GEN_FORMAT_TO_MIME[normalizedFormat as keyof typeof MUSIC_GEN_FORMAT_TO_MIME];
  const effectiveMaxBytes = typeof maxBytes === 'number' && Number.isSafeInteger(maxBytes) && maxBytes > 0
    ? maxBytes
    : normalizedFormat === 'mp4'
      ? MAX_GENERATED_MUSIC_VIDEO_BYTES
      : MAX_GENERATED_MUSIC_AUDIO_BYTES;

  const { data, mimeType } = await downloadContributionMedia(rawUrl, accessToken, {
    expectedMimeType,
    maxBytes: effectiveMaxBytes,
    timeoutMs,
    signal,
    fetchImpl,
    mediaLabel: 'music',
    itemLabel: `${normalizedFormat} music track`,
    codes: {
      unsafeUrl: 'UNSAFE_GENERATED_MUSIC_URL',
      auth: 'GENERATED_MUSIC_DOWNLOAD_AUTH',
      failed: 'GENERATED_MUSIC_DOWNLOAD_FAILED',
      badMime: 'UNSUPPORTED_MUSIC_FORMAT',
      tooLarge: 'GENERATED_MUSIC_TOO_LARGE',
      invalidBytes: 'GENERATED_MUSIC_INVALID_BYTES',
      timeout: 'GENERATED_MUSIC_DOWNLOAD_TIMEOUT',
    },
  });
  return {
    data,
    format: normalizedFormat,
    mimeType,
  };
}
