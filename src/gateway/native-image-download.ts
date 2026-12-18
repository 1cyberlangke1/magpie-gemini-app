/** Generated-image download for native image generation.
 * Split from native-image-generation.ts: this module owns strict Google
 * URL validation and the bounded streaming download with magic-byte checks.
 */
import {
  decodeImageBytes,
  SUPPORTED_IMAGE_MIMES,
} from '../image-input.ts';
import type { DecodedImageBytes } from '../image-input.ts';
import type { ProxyFetchImpl } from './outbound-proxy.ts';
import { fetchBoundedMediaBytes, parseStrictGoogleHttpsUrl, validateDownloadHttpResponse } from './contribution-media-download.ts';
import { assertAccessToken, clampPositiveInt, errorField, rejectMediaError } from './native-media-errors.ts';

function rejectDownload(code: string, message: string, status: number = 502, extra: Record<string, unknown> = {}): never {
  rejectMediaError(code, message, status, { generationCommitted: true, ...extra });
}

export const MAX_GENERATED_IMAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;

const GENERATED_IMAGE_PATH_RE = /^\/gg-dl\/[A-Za-z0-9_-]{16,1024}(?:=[A-Za-z0-9_-]{1,32})?$/;
const GENERATED_THUMBNAIL_PATH_RE = /^\/(?:gg-dl|gg)\/[A-Za-z0-9_-]{16,1024}(?:=[A-Za-z0-9_-]{1,32})?$/;
const ALLOWED_GENERATED_MIMES = new Set(SUPPORTED_IMAGE_MIMES);

/** 输入：上游图片 URL；输出：规范化下载 URL；行为：严格 Google 域名/路径校验。 */
export function validateGeneratedImageUrl(rawUrl: unknown, { allowGgPath = false }: { allowGgPath?: boolean | undefined } = {}): string {
  const parsed = parseStrictGoogleHttpsUrl(rawUrl, {
    maxLength: 2048,
    hostname: 'lh3.googleusercontent.com',
    errorCode: 'UNSAFE_GENERATED_IMAGE_URL',
    mediaLabel: 'image',
  });
  const pathRe = allowGgPath ? GENERATED_THUMBNAIL_PATH_RE : GENERATED_IMAGE_PATH_RE;
  if (parsed.search !== '' || !pathRe.test(parsed.pathname)) {
    rejectDownload('UNSAFE_GENERATED_IMAGE_URL', 'Upstream generated image URL failed strict Google origin verification.');
  }
  const fullPath = parsed.pathname.includes('=') ? parsed.pathname : `${parsed.pathname}=s0`;
  return `https://lh3.googleusercontent.com${fullPath}`;
}

/** 输入：图片 URL/令牌/上限；输出：解码后图片字节；行为：流式限长且不跟随重定向。 */
export interface DownloadedGeneratedImage {
  data: Buffer;
  mimeType: string;
  width: number;
  height: number;
}
export interface DownloadGeneratedImageOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  allowGgPath?: boolean | undefined;
  fetchImpl?: ProxyFetchImpl | undefined;
}
export async function downloadGeneratedImage(
  rawUrl: unknown,
  accessToken: unknown,
  {
    signal,
    timeoutMs = DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_IMAGE_BYTES,
    allowGgPath = false,
    fetchImpl = fetch,
  }: DownloadGeneratedImageOptions = {},
): Promise<DownloadedGeneratedImage> {
  assertAccessToken(accessToken, 'Missing OAuth access token for generated image download.');
  const targetUrl = validateGeneratedImageUrl(rawUrl, { allowGgPath });
  if (signal?.aborted) {
    rejectDownload('REQUEST_CANCELLED', 'Image download was cancelled.', 499);
  }
  const boundedTimeoutMs = Math.max(1, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS);
  const boundedMaxBytes = clampPositiveInt(maxBytes, MAX_GENERATED_IMAGE_BYTES);

  let rawCt = '';
  const { bytes } = await fetchBoundedMediaBytes({
    targetUrl,
    accessToken,
    accept: SUPPORTED_IMAGE_MIMES.join(', '),
    maxBytes: boundedMaxBytes,
    timeoutMs: boundedTimeoutMs,
    timeoutMessage: 'Generated image download timed out',
    signal,
    fetchImpl,
    validateResponse: response => {
      rawCt = validateDownloadHttpResponse(response, {
        itemLabel: 'image',
        maxBytes: boundedMaxBytes,
        authCode: 'GENERATED_IMAGE_DOWNLOAD_AUTH',
        failedCode: 'GENERATED_IMAGE_DOWNLOAD_FAILED',
        tooLargeCode: 'GENERATED_IMAGE_TOO_LARGE',
        trimContentLength: false,
        invalidContentLengthCode: 'GENERATED_IMAGE_TOO_LARGE',
      });
      if (rawCt && !ALLOWED_GENERATED_MIMES.has(rawCt)) {
        rejectDownload('UNSUPPORTED_IMAGE_FORMAT', `Upstream returned unsupported image MIME type (${rawCt}).`);
      }
    },
    onNoStream: () => rejectDownload('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Upstream generated image response did not expose a readable stream.'),
    onTooLarge: () => rejectDownload('GENERATED_IMAGE_TOO_LARGE', `Generated image exceeds the ${String(boundedMaxBytes)}-byte safety limit.`),
    onError: (err, { timedOut }) => {
      if (errorField(err, 'code') && errorField(err, 'status')) throw err;
      if (signal?.aborted) rejectDownload('REQUEST_CANCELLED', 'Image download was cancelled.', 499);
      if (timedOut) rejectDownload('GENERATED_IMAGE_DOWNLOAD_TIMEOUT', 'Timed out downloading generated image from Google.', 504);
      return rejectDownload('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Failed to download generated image from Google.');
    },
  });

  if (bytes.length === 0) {
    rejectDownload('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Upstream returned an empty generated image payload.');
  }
  let decoded!: DecodedImageBytes;
  try {
    decoded = decodeImageBytes(bytes, (rawCt || undefined) as string, boundedMaxBytes);
  } catch (err) {
    if (errorField(err, 'code') === 'IMAGE_TOO_LARGE') {
      rejectDownload('GENERATED_IMAGE_TOO_LARGE', `Generated image exceeds the ${String(boundedMaxBytes)}-byte safety limit.`);
    }
    rejectDownload('UNSUPPORTED_IMAGE_FORMAT', 'Downloaded generated image failed magic-byte/header validation.');
  }
  return {
    data: decoded.data,
    mimeType: decoded.mimeType,
    width: decoded.width,
    height: decoded.height,
  };
}
