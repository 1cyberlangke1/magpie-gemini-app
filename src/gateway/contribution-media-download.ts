/** Single-source bounded downloader for Google `contribution.usercontent.google.com/download`
 * generated media assets (shared by Lyria music generation and Veo video generation).
 * Enforces strict origin/path/query allowlist, OAuth Bearer auth, redirect: 'error',
 * strict HTTP 200 (rejects 206 Partial Content and unsolicited Content-Range),
 * strict Content-Length header validation, streaming-only byte cap with reader cancellation,
 * and binary container magic-byte verification.
 */
import { validateMediaContainer } from '../image-input.ts';
import { fetchWithProxy } from './outbound-proxy.ts';
import type { ProxyFetchImpl } from './outbound-proxy.ts';
import { assertAccessToken, errorField, rejectMediaError } from './native-media-errors.ts';
import { bestEffort } from '../best-effort.ts';
import { hasControlChars } from '../text-guards.ts';

/** 输入：错误码/消息/状态/附加字段；输出：永不返回；行为：附加安全公开字段后抛错。 */
function rejectDownload(code: string, message: string, status: number = 502, extra: Record<string, unknown> = {}): never {
  rejectMediaError(code, message, status, { generationCommitted: true, ...extra });
}

const capitalize = (label: string): string => (label ? `${label.charAt(0).toUpperCase()}${label.slice(1)}` : 'Media');

export function validateDownloadHttpResponse(
  response: Response,
  {
    itemLabel,
    maxBytes,
    authCode,
    failedCode,
    tooLargeCode,
    rejectContentRange = false,
    trimContentLength = true,
    invalidContentLengthCode = failedCode,
  }: {
    itemLabel: string;
    maxBytes: number;
    authCode: string;
    failedCode: string;
    tooLargeCode: string;
    rejectContentRange?: boolean;
    trimContentLength?: boolean;
    invalidContentLengthCode?: string;
  },
): string {
  if (response.status === 401 || response.status === 403) {
    rejectDownload(
      authCode,
      `Google rejected OAuth authorization while downloading the generated ${itemLabel}.`,
      502,
      { downloadAuthStatus: response.status },
    );
  }
  if (response.status !== 200) {
    rejectDownload(
      failedCode,
      `Failed to download generated ${itemLabel} (upstream HTTP ${String(response.status)}).`,
      502,
    );
  }
  if (rejectContentRange && response.headers.get('content-range')) {
    rejectDownload(
      failedCode,
      `Upstream returned an unexpected Content-Range header for generated ${itemLabel}.`,
      502,
    );
  }
  const declaredLen = response.headers.get('content-length');
  if (declaredLen !== null) {
    const lenStr = trimContentLength ? declaredLen.trim() : declaredLen;
    if (!/^\d+$/.test(lenStr)) {
      rejectDownload(
        invalidContentLengthCode,
        invalidContentLengthCode === tooLargeCode
          ? `Generated ${itemLabel} exceeds the ${String(maxBytes)}-byte safety limit.`
          : `Upstream returned an invalid Content-Length header for generated ${itemLabel}.`,
        502,
      );
    }
    if (Number(lenStr) > maxBytes) {
      rejectDownload(tooLargeCode, `Generated ${itemLabel} exceeds the ${String(maxBytes)}-byte safety limit.`, 502);
    }
  }
  return ((response.headers.get('content-type') || '').split(';')[0] ?? '').trim().toLowerCase();
}

interface BoundedMediaDownloadParams {
  targetUrl: string;
  accessToken: string;
  accept: string;
  maxBytes: number;
  timeoutMs: number;
  timeoutMessage: string;
  signal?: AbortSignal | null | undefined;
  fetchImpl: ProxyFetchImpl;
  validateResponse: (response: Response) => void;
  onNoStream: () => never;
  onTooLarge: () => never;
  onError: (err: unknown, state: { timedOut: boolean }) => never;
}

/** 输入：已校验 URL 与回调；输出：限长响应字节；行为：统一超时/中止与流式读限。 */
export async function fetchBoundedMediaBytes({
  targetUrl,
  accessToken,
  accept,
  maxBytes,
  timeoutMs,
  timeoutMessage,
  signal,
  fetchImpl,
  validateResponse,
  onNoStream,
  onTooLarge,
  onError,
}: BoundedMediaDownloadParams): Promise<{ bytes: Buffer; response: Response }> {
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError('Invalid maxBytes: expected a finite positive number');
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('Invalid timeoutMs: expected a finite positive number');
  }
  const boundedMaxBytes = Math.max(1, Math.floor(maxBytes));
  const boundedTimeoutMs = Math.max(1, Math.min(Math.floor(timeoutMs), 2_147_483_647));
  if (signal?.aborted) {
    return onError(signal.reason ?? new Error('Aborted'), { timedOut: false });
  }
  const controller = new AbortController();
  const onAbort = (): void => { controller.abort(signal?.reason || new Error('Aborted')); };
  signal?.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(timeoutMessage));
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
          accept,
        },
        signal: controller.signal,
      },
      { fetchImpl },
    );
    validateResponse(response);
    if (!response.body || typeof response.body.getReader !== 'function') {
      return onNoStream();
    }
    const chunks: Buffer[] = [];
    let total = 0;
    reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.byteLength) continue;
      total += value.byteLength;
      if (total > boundedMaxBytes) {
        await reader.cancel().catch(() => undefined);
        onTooLarge();
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    const bytes = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, total);
    completed = true;
    return { bytes, response };
  } catch (err) {
    return onError(err, { timedOut });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (!completed) {
      bestEffort(() => {
        if (reader) {
          void reader.cancel().catch(() => undefined);
        } else if (response?.body && !response.bodyUsed && !response.body.locked && typeof response.body.cancel === 'function') {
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

/** 输入：原始 URL 与错误标签；输出：规范化 URL 字符串；行为：严格白名单校验。 */
export interface ValidateContributionDownloadUrlOptions {
  errorCode?: string | undefined;
  mediaLabel?: string | undefined;
}
export function parseStrictGoogleHttpsUrl(
  rawUrl: unknown,
  { maxLength, hostname, errorCode, mediaLabel }: { maxLength: number; hostname: string; errorCode: string; mediaLabel: string },
): URL {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > maxLength || hasControlChars(rawUrl) || /\s/.test(rawUrl)) {
    rejectDownload(errorCode, `Upstream returned an invalid generated ${mediaLabel} URL.`, 502);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    rejectDownload(errorCode, `Upstream returned an unparseable generated ${mediaLabel} URL.`, 502);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== hostname ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== ''
  ) {
    rejectDownload(errorCode, `Upstream generated ${mediaLabel} URL failed strict Google origin verification.`, 502);
  }
  return parsed;
}

export function validateContributionDownloadUrl(
  rawUrl: unknown,
  {
    errorCode = 'UNSAFE_GENERATED_MEDIA_URL',
    mediaLabel = 'media',
  }: ValidateContributionDownloadUrlOptions = {},
): string {
  const parsed = parseStrictGoogleHttpsUrl(rawUrl, {
    maxLength: 4096,
    hostname: 'contribution.usercontent.google.com',
    errorCode,
    mediaLabel,
  });
  const cParam = parsed.searchParams.get('c');
  if (parsed.pathname !== '/download' || !cParam || cParam.length > 3072) {
    rejectDownload(
      errorCode,
      `Upstream generated ${mediaLabel} URL failed strict Google origin verification.`,
      502,
    );
  }
  return parsed.toString();
}

/** 输入：URL/令牌/期望 MIME 与上限；输出：媒体字节；行为：流式限长并验容器魔数。 */
export interface ContributionDownloadCodes {
  unsafeUrl?: string | undefined;
  auth?: string | undefined;
  failed?: string | undefined;
  badMime?: string | undefined;
  tooLarge?: string | undefined;
  invalidBytes?: string | undefined;
  timeout?: string | undefined;
}
export interface DownloadContributionMediaOptions {
  expectedMimeType?: string | undefined;
  maxBytes?: number | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | null | undefined;
  fetchImpl?: ProxyFetchImpl | undefined;
  mediaLabel?: string | undefined;
  itemLabel?: string | undefined;
  codes?: ContributionDownloadCodes | undefined;
}
export interface ContributionMediaDownloadResult {
  data: Buffer;
  mimeType: string;
  targetUrl: string;
}
export async function downloadContributionMedia(
  rawUrl: unknown,
  accessToken: unknown,
  {
    expectedMimeType,
    maxBytes,
    timeoutMs,
    signal,
    fetchImpl = fetch,
    mediaLabel = 'media',
    itemLabel = 'file',
    codes = {},
  }: DownloadContributionMediaOptions = {},
): Promise<ContributionMediaDownloadResult> {
  const expectedMime: string = expectedMimeType as string;
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError('Invalid maxBytes: expected a finite positive number');
  }
  const maxBytesLimit = Math.max(1, Math.floor(maxBytes));
  const c = {
    unsafeUrl: codes.unsafeUrl || 'UNSAFE_GENERATED_MEDIA_URL',
    auth: codes.auth || 'GENERATED_MEDIA_DOWNLOAD_AUTH',
    failed: codes.failed || 'GENERATED_MEDIA_DOWNLOAD_FAILED',
    badMime: codes.badMime || 'UNSUPPORTED_MEDIA_FORMAT',
    tooLarge: codes.tooLarge || 'GENERATED_MEDIA_TOO_LARGE',
    invalidBytes: codes.invalidBytes || 'GENERATED_MEDIA_INVALID_BYTES',
    timeout: codes.timeout || 'GENERATED_MEDIA_DOWNLOAD_TIMEOUT',
  };

  assertAccessToken(accessToken, `Missing OAuth access token for generated ${mediaLabel} download.`);
  const targetUrl = validateContributionDownloadUrl(rawUrl, { errorCode: c.unsafeUrl, mediaLabel });
  if (signal?.aborted) {
    rejectDownload('REQUEST_CANCELLED', `${capitalize(mediaLabel)} download was cancelled.`, 499);
  }
  const boundedTimeoutMs = Math.max(1, typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 60_000);

  const { bytes } = await fetchBoundedMediaBytes({
    targetUrl,
    accessToken,
    accept: expectedMime,
    maxBytes: maxBytesLimit,
    timeoutMs: boundedTimeoutMs,
    timeoutMessage: `Generated ${mediaLabel} download timed out`,
    signal,
    fetchImpl,
    validateResponse: response => {
      // Strictly require HTTP 200: never treat 206 Partial Content or other 2xx codes as a complete media asset.
      const rawCt = validateDownloadHttpResponse(response, {
        itemLabel,
        maxBytes: maxBytesLimit,
        authCode: c.auth,
        failedCode: c.failed,
        tooLargeCode: c.tooLarge,
        rejectContentRange: true,
      });
      if (rawCt && rawCt !== expectedMime && rawCt !== 'application/octet-stream') {
        rejectDownload(
          c.badMime,
          `Upstream returned unexpected MIME type (${rawCt}) for generated ${itemLabel}.`,
          502,
        );
      }
    },
    onNoStream: () => rejectDownload(c.failed, `Upstream generated ${mediaLabel} response did not expose a readable stream.`, 502),
    onTooLarge: () => rejectDownload(c.tooLarge, `Generated ${itemLabel} exceeds the ${String(maxBytesLimit)}-byte safety limit.`, 502),
    onError: (err, { timedOut }) => {
      if (errorField(err, 'generationCommitted') === true) throw err;
      if (timedOut) {
        rejectDownload(c.timeout, `Timed out while downloading generated ${itemLabel}.`, 504);
      }
      if (signal?.aborted) {
        rejectDownload('REQUEST_CANCELLED', `${capitalize(mediaLabel)} download was cancelled.`, 499);
      }
      return rejectDownload(c.failed, `Failed to download generated ${itemLabel} from Google.`, 502);
    },
  });

  if (!bytes.length) {
    rejectDownload(c.failed, `Upstream returned an empty generated ${itemLabel}.`, 502);
  }
  try {
    validateMediaContainer(bytes, expectedMime);
  } catch {
    rejectDownload(
      c.invalidBytes,
      `Downloaded generated ${itemLabel} bytes failed ${expectedMime} container validation.`,
      502,
    );
  }
  return {
    data: bytes,
    mimeType: expectedMime,
    targetUrl,
  };
}
