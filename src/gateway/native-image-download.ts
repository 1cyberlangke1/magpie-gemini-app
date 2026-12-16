/** Generated-image download for native image generation.
 * Split from native-image-generation.ts: this module owns strict Google
 * URL validation and the bounded streaming download with magic-byte checks.
 */
import {
  decodeImageBytes,
  SUPPORTED_IMAGE_MIMES,
} from '../image-input.ts';
import type { DecodedImageBytes } from '../image-input.ts';
import { fetchWithProxy } from './outbound-proxy.ts';
import type { ProxyFetchImpl } from './outbound-proxy.ts';
import { errorField, reject } from './native-image-errors.ts';
import { bestEffort } from '../best-effort.ts';
import { hasControlChars } from '../text-guards.ts';

export const MAX_GENERATED_IMAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;

const GENERATED_IMAGE_PATH_RE = /^\/gg-dl\/[A-Za-z0-9_-]{16,1024}(?:=[A-Za-z0-9_-]{1,32})?$/;
const GENERATED_THUMBNAIL_PATH_RE = /^\/(?:gg-dl|gg)\/[A-Za-z0-9_-]{16,1024}(?:=[A-Za-z0-9_-]{1,32})?$/;
const ALLOWED_GENERATED_MIMES = new Set(SUPPORTED_IMAGE_MIMES);

/** 输入：上游图片 URL；输出：规范化下载 URL；行为：严格 Google 域名/路径校验。 */
export function validateGeneratedImageUrl(rawUrl: unknown, { allowGgPath = false }: { allowGgPath?: boolean | undefined } = {}): string {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 2048 || hasControlChars(rawUrl) || /\s/.test(rawUrl)) {
    reject('UNSAFE_GENERATED_IMAGE_URL', 'Upstream returned an invalid generated image URL.', 502);
  }
  let parsed!: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    reject('UNSAFE_GENERATED_IMAGE_URL', 'Upstream returned an unparseable generated image URL.', 502);
  }
  const pathRe = allowGgPath ? GENERATED_THUMBNAIL_PATH_RE : GENERATED_IMAGE_PATH_RE;
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'lh3.googleusercontent.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    !pathRe.test(parsed.pathname)
  ) {
    reject('UNSAFE_GENERATED_IMAGE_URL', 'Upstream generated image URL failed strict Google origin verification.', 502);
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
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    reject('NATIVE_CREDENTIAL_REQUIRED', 'Missing OAuth access token for generated image download.', 503);
  }
  const targetUrl = validateGeneratedImageUrl(rawUrl, { allowGgPath });
  if (signal?.aborted) {
    reject('REQUEST_CANCELLED', 'Image download was cancelled.', 499);
  }
  const boundedTimeoutMs = Math.max(1, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS);

  const controller = new AbortController();
  const onAbort = (): void => { controller.abort(signal?.reason || new Error('Aborted')); };
  signal?.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const isTimedOut = (): boolean => timedOut;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('Generated image download timed out'));
  }, boundedTimeoutMs);
  timer.unref();

  let response: Response | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let completed = false;
  try {
    response = await fetchWithProxy(
      targetUrl,
      {
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: SUPPORTED_IMAGE_MIMES.join(', '),
        },
        signal: controller.signal,
      },
      { fetchImpl },
    );

    if (response.status === 401 || response.status === 403) {
      reject(
        'GENERATED_IMAGE_DOWNLOAD_AUTH',
        'Google rejected OAuth authorization while downloading the generated image.',
        502,
        { downloadAuthStatus: response.status, generationCommitted: true },
      );
    }
    if (response.status !== 200) {
      reject(
        'GENERATED_IMAGE_DOWNLOAD_FAILED',
        `Failed to download generated image (upstream HTTP ${String(response.status)}).`,
        502,
        { generationCommitted: true },
      );
    }

    const rawCt = ((response.headers.get('content-type') || '').split(';')[0] ?? '').trim().toLowerCase();
    if (rawCt && !ALLOWED_GENERATED_MIMES.has(rawCt)) {
      reject('UNSUPPORTED_IMAGE_FORMAT', `Upstream returned unsupported image MIME type (${rawCt}).`, 502, {
        generationCommitted: true,
      });
    }

    const declaredLen = response.headers.get('content-length');
    if (declaredLen !== null && (!/^\d+$/.test(declaredLen) || Number(declaredLen) > maxBytes)) {
      reject('GENERATED_IMAGE_TOO_LARGE', `Generated image exceeds the ${String(maxBytes)}-byte safety limit.`, 502, {
        generationCommitted: true,
      });
    }

    const chunks: Buffer[] = [];
    let total = 0;
    if (!response.body || typeof response.body.getReader !== 'function') {
      reject('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Upstream generated image response did not expose a readable stream.', 502, {
        generationCommitted: true,
      });
    }
    reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        reject('GENERATED_IMAGE_TOO_LARGE', `Generated image exceeds the ${String(maxBytes)}-byte safety limit.`, 502, {
          generationCommitted: true,
        });
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }

    if (total === 0) {
      reject('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Upstream returned an empty generated image payload.', 502, {
        generationCommitted: true,
      });
    }
    const bytes = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, total);
    let decoded!: DecodedImageBytes;
    try {
      decoded = decodeImageBytes(bytes, (rawCt || undefined) as string);
    } catch {
      reject('UNSUPPORTED_IMAGE_FORMAT', 'Downloaded generated image failed magic-byte/header validation.', 502, {
        generationCommitted: true,
      });
    }
    completed = true;
    return {
      data: decoded.data,
      mimeType: decoded.mimeType,
      width: decoded.width,
      height: decoded.height,
    };
  } catch (err) {
    if (errorField(err, 'code') && errorField(err, 'status')) throw err;
    if (signal?.aborted) reject('REQUEST_CANCELLED', 'Image download was cancelled.', 499, { generationCommitted: true });
    if (isTimedOut()) {
      reject('GENERATED_IMAGE_DOWNLOAD_TIMEOUT', 'Timed out downloading generated image from Google.', 504, {
        generationCommitted: true,
      });
    }
    return reject('GENERATED_IMAGE_DOWNLOAD_FAILED', 'Failed to download generated image from Google.', 502, {
      generationCommitted: true,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (!completed) {
      bestEffort(() => {
        if (reader) {
          void reader.cancel().catch(() => undefined);
        } else if (response?.body && !response.bodyUsed && typeof response.body.cancel === 'function') {
          void response.body.cancel().catch(() => undefined);
        }
      });
      if (!controller.signal.aborted) {
        bestEffort(() => { controller.abort(); });
      }
    }
    bestEffort(() => { reader?.releaseLock(); });
  }
}
