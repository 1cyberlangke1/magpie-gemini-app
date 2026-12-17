/** Generated video/GIF download.
 * Split from native-video-generation.ts: strict URL validation and bounded
 * MP4/GIF downloads with format-specific error mapping.
 */
import {
  downloadContributionMedia,
  validateContributionDownloadUrl,
} from './contribution-media-download.ts';
import {
  downloadGeneratedImage,
  validateGeneratedImageUrl,
} from './native-image-generation.ts';
import type { DownloadedGeneratedImage } from './native-image-generation.ts';
import type { ProxyFetchImpl } from './outbound-proxy.ts';
import { ensureCommittedError, errorField, errorPublicMessage, reject } from './native-video-errors.ts';
import { sanitizeVideoFilename } from './native-video-request.ts';

export const MAX_GENERATED_VIDEO_BYTES = 100 * 1024 * 1024;
export const DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS = 90_000;
export const MAX_SUPPLEMENTAL_THUMBNAIL_TIMEOUT_MS = 15_000;

/** 输入：上游视频 URL；输出：规范化下载 URL；行为：复用贡献媒体严格校验。 */
export function validateGeneratedVideoUrl(rawUrl: unknown): string {
  return validateContributionDownloadUrl(rawUrl, {
    errorCode: 'UNSAFE_GENERATED_VIDEO_URL',
    mediaLabel: 'video',
  });
}

/** 输入：上游 GIF URL；输出：规范化下载 URL；行为：允许 gg 缩略图路径。 */
export function validateGeneratedGifUrl(rawUrl: unknown): string {
  try {
    return validateGeneratedImageUrl(rawUrl, { allowGgPath: true });
  } catch (err) {
    return reject(
      'UNSAFE_GENERATED_VIDEO_URL',
      errorPublicMessage(err, 'Generated GIF URL failed strict Google origin allowlist validation.'),
      502,
      { generationCommitted: true },
    );
  }
}

export interface DownloadedGeneratedGif {
  data: Buffer;
  mimeType: string;
  filename: string;
  width?: number;
  height?: number;
}
export interface DownloadGeneratedGifOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  fetchImpl?: ProxyFetchImpl | undefined;
  downloadImage?: typeof downloadGeneratedImage | undefined;
  filename?: string | undefined;
}
/** 输入：GIF URL/令牌/上限；输出：GIF 字节；行为：复用图片下载并映射错误码。 */
export async function downloadGeneratedGif(
  rawUrl: unknown,
  accessToken: unknown,
  {
    signal,
    timeoutMs = DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_VIDEO_BYTES,
    fetchImpl = fetch,
    downloadImage = downloadGeneratedImage,
    filename,
  }: DownloadGeneratedGifOptions = {},
): Promise<DownloadedGeneratedGif> {
  const boundedMaxBytes = typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.max(1, Math.min(Math.floor(maxBytes), MAX_GENERATED_VIDEO_BYTES))
    : MAX_GENERATED_VIDEO_BYTES;
  const validatedUrl = validateGeneratedGifUrl(rawUrl);
  let downloaded!: DownloadedGeneratedImage;
  try {
    downloaded = await downloadImage(validatedUrl, accessToken, {
      signal,
      timeoutMs,
      maxBytes: boundedMaxBytes,
      allowGgPath: true,
      fetchImpl,
    });
  } catch (err) {
    if (errorField(err, 'code') === 'GENERATED_IMAGE_DOWNLOAD_AUTH') {
      reject('GENERATED_VIDEO_DOWNLOAD_AUTH', 'Google rejected OAuth authorization while downloading the generated GIF.', 502, {
        generationCommitted: true,
      });
    }
    if (errorField(err, 'code') === 'GENERATED_IMAGE_DOWNLOAD_TIMEOUT') {
      reject('GENERATED_VIDEO_DOWNLOAD_TIMEOUT', 'Timed out downloading generated GIF from Google.', 504, {
        generationCommitted: true,
      });
    }
    if (errorField(err, 'code') === 'GENERATED_IMAGE_TOO_LARGE') {
      reject('GENERATED_VIDEO_TOO_LARGE', errorPublicMessage(err, `Generated GIF exceeds the ${String(boundedMaxBytes)}-byte safety limit.`), 502, {
        generationCommitted: true,
      });
    }
    if (errorField(err, 'code') === 'UNSUPPORTED_IMAGE_FORMAT') {
      reject('UNSUPPORTED_VIDEO_FORMAT', errorPublicMessage(err, 'Downloaded generated GIF failed GIF87a/GIF89a validation.'), 502, {
        generationCommitted: true,
      });
    }
    if (errorField(err, 'code') === 'UNSAFE_GENERATED_IMAGE_URL') {
      reject('UNSAFE_GENERATED_VIDEO_URL', errorPublicMessage(err, 'Generated GIF URL failed origin validation.'), 502, {
        generationCommitted: true,
      });
    }
    if (errorField(err, 'code') === 'REQUEST_CANCELLED' || errorField(err, 'code') === 'NATIVE_CREDENTIAL_REQUIRED') {
      throw ensureCommittedError(err);
    }
    return reject('GENERATED_VIDEO_DOWNLOAD_FAILED', errorPublicMessage(err, 'Failed to download generated GIF from Google.'), 502, {
      generationCommitted: true,
    });
  }
  if (downloaded.mimeType !== 'image/gif') {
    reject('UNSUPPORTED_VIDEO_FORMAT', `Expected image/gif from upstream GIF generation, got ${downloaded.mimeType || 'unknown'}.`, 502, {
      generationCommitted: true,
    });
  }
  return {
    data: downloaded.data,
    mimeType: 'image/gif',
    filename: sanitizeVideoFilename(filename || 'animated_image.gif', 'gif'),
    ...(Number.isSafeInteger(downloaded.width) && downloaded.width > 0 ? { width: downloaded.width } : {}),
    ...(Number.isSafeInteger(downloaded.height) && downloaded.height > 0 ? { height: downloaded.height } : {}),
  };
}

export interface DownloadedGeneratedVideo {
  data: Buffer;
  mimeType: string;
  filename: string;
}
export interface DownloadGeneratedVideoOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  fetchImpl?: ProxyFetchImpl | undefined;
}
/** 输入：视频 URL/令牌/上限；输出：MP4 字节；行为：复用贡献媒体限长下载。 */
export async function downloadGeneratedVideo(
  rawUrl: unknown,
  accessToken: unknown,
  {
    signal,
    timeoutMs = DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_VIDEO_BYTES,
    fetchImpl = fetch,
  }: DownloadGeneratedVideoOptions = {},
): Promise<DownloadedGeneratedVideo> {
  const boundedMaxBytes = typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.max(1, Math.min(Math.floor(maxBytes), MAX_GENERATED_VIDEO_BYTES))
    : MAX_GENERATED_VIDEO_BYTES;
  const { data, mimeType, targetUrl } = await downloadContributionMedia(rawUrl, accessToken, {
    expectedMimeType: 'video/mp4',
    maxBytes: boundedMaxBytes,
    timeoutMs,
    signal,
    fetchImpl,
    mediaLabel: 'video',
    itemLabel: 'MP4 video',
    codes: {
      unsafeUrl: 'UNSAFE_GENERATED_VIDEO_URL',
      auth: 'GENERATED_VIDEO_DOWNLOAD_AUTH',
      failed: 'GENERATED_VIDEO_DOWNLOAD_FAILED',
      badMime: 'UNSUPPORTED_VIDEO_FORMAT',
      tooLarge: 'GENERATED_VIDEO_TOO_LARGE',
      invalidBytes: 'GENERATED_VIDEO_INVALID_BYTES',
      timeout: 'GENERATED_VIDEO_DOWNLOAD_TIMEOUT',
    },
  });
  const urlObj = new URL(targetUrl);
  const filenameFromUrl = sanitizeVideoFilename(urlObj.searchParams.get('filename'));
  return {
    data,
    mimeType,
    filename: filenameFromUrl,
  };
}
