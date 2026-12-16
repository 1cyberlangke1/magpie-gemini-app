/** Single-source bounded downloader for Google `contribution.usercontent.google.com/download`
 * generated media assets (shared by Lyria music generation and Veo video generation).
 * Enforces strict origin/path/query allowlist, OAuth Bearer auth, redirect: 'error',
 * strict HTTP 200 (rejects 206 Partial Content and unsolicited Content-Range),
 * strict Content-Length header validation, streaming-only byte cap with reader cancellation,
 * and binary container magic-byte verification.
 */
import { validateMediaContainer } from '../image-input.ts';
import { fault } from './oauth-client-defaults.ts';
import { fetchWithProxy } from './outbound-proxy.ts';
import type { ProxyFetchImpl } from './outbound-proxy.ts';
import { bestEffort } from '../best-effort.ts';
import { hasControlChars } from '../text-guards.ts';

/** 输入：错误码/消息/状态/附加字段；输出：永不返回；行为：附加安全公开字段后抛错。 */
export interface ContributionDownloadError extends ReturnType<typeof fault> {
  publicMessage?: string;
  generationCommitted?: boolean;
  downloadAuthStatus?: number;
  [key: string]: unknown;
}
function rejectDownload(code: string, message: string, status: number = 502, extra: Record<string, unknown> = {}): never {
  const err = fault(code, status) as ContributionDownloadError;
  err.publicMessage = message;
  err.generationCommitted = true;
  Object.assign(err, extra);
  throw err;
}

/** 输入：原始 URL 与错误标签；输出：规范化 URL 字符串；行为：严格白名单校验。 */
export interface ValidateContributionDownloadUrlOptions {
  errorCode?: string | undefined;
  mediaLabel?: string | undefined;
}
export function validateContributionDownloadUrl(
  rawUrl: unknown,
  {
    errorCode = 'UNSAFE_GENERATED_MEDIA_URL',
    mediaLabel = 'media',
  }: ValidateContributionDownloadUrlOptions = {},
): string {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096 || hasControlChars(rawUrl) || /\s/.test(rawUrl)) {
    rejectDownload(errorCode, `Upstream returned an invalid generated ${mediaLabel} URL.`, 502);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    rejectDownload(errorCode, `Upstream returned an unparseable generated ${mediaLabel} URL.`, 502);
  }
  const cParam = parsed.searchParams.get('c');
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'contribution.usercontent.google.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== '' ||
    parsed.pathname !== '/download' ||
    !cParam ||
    cParam.length > 3072
  ) {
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
  const maxBytesLimit: number = maxBytes as number;
  const c = {
    unsafeUrl: codes.unsafeUrl || 'UNSAFE_GENERATED_MEDIA_URL',
    auth: codes.auth || 'GENERATED_MEDIA_DOWNLOAD_AUTH',
    failed: codes.failed || 'GENERATED_MEDIA_DOWNLOAD_FAILED',
    badMime: codes.badMime || 'UNSUPPORTED_MEDIA_FORMAT',
    tooLarge: codes.tooLarge || 'GENERATED_MEDIA_TOO_LARGE',
    invalidBytes: codes.invalidBytes || 'GENERATED_MEDIA_INVALID_BYTES',
    timeout: codes.timeout || 'GENERATED_MEDIA_DOWNLOAD_TIMEOUT',
  };

  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    rejectDownload('NATIVE_CREDENTIAL_REQUIRED', `Missing OAuth access token for generated ${mediaLabel} download.`, 503);
  }
  const targetUrl = validateContributionDownloadUrl(rawUrl, { errorCode: c.unsafeUrl, mediaLabel });
  if (signal?.aborted) {
    rejectDownload('REQUEST_CANCELLED', `${(mediaLabel[0] as string).toUpperCase()}${mediaLabel.slice(1)} download was cancelled.`, 499);
  }
  const boundedTimeoutMs = Math.max(1, typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 60_000);

  const controller = new AbortController();
  const onAbort = (): void => { controller.abort(signal?.reason || new Error('Aborted')); };
  signal?.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const isTimedOut = (): boolean => timedOut;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Generated ${mediaLabel} download timed out`));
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
          accept: expectedMime,
        },
        signal: controller.signal,
      },
      { fetchImpl },
    );

    if (response.status === 401 || response.status === 403) {
      rejectDownload(
        c.auth,
        `Google rejected OAuth authorization while downloading the generated ${itemLabel}.`,
        502,
        { downloadAuthStatus: response.status },
      );
    }
    // Strictly require HTTP 200: never treat 206 Partial Content or other 2xx codes as a complete media asset.
    if (response.status !== 200) {
      rejectDownload(
        c.failed,
        `Failed to download generated ${itemLabel} (upstream HTTP ${String(response.status)}).`,
        502,
      );
    }
    if (response.headers.get('content-range')) {
      rejectDownload(
        c.failed,
        `Upstream returned an unexpected Content-Range header for generated ${itemLabel}.`,
        502,
      );
    }

    const rawCt = ((response.headers.get('content-type') || '').split(';')[0] ?? '').trim().toLowerCase();
    if (rawCt && rawCt !== expectedMime && rawCt !== 'application/octet-stream') {
      rejectDownload(
        c.badMime,
        `Upstream returned unexpected MIME type (${rawCt}) for generated ${itemLabel}.`,
        502,
      );
    }

    const declaredLen = response.headers.get('content-length');
    if (declaredLen !== null) {
      const trimmedLen = declaredLen.trim();
      if (!/^\d+$/.test(trimmedLen)) {
        rejectDownload(c.failed, `Upstream returned an invalid Content-Length header for generated ${itemLabel}.`, 502);
      }
      if (Number(trimmedLen) > maxBytesLimit) {
        rejectDownload(c.tooLarge, `Generated ${itemLabel} exceeds the ${String(maxBytesLimit)}-byte safety limit.`, 502);
      }
    }

    if (!response.body || typeof response.body.getReader !== 'function') {
      rejectDownload(c.failed, `Upstream generated ${mediaLabel} response did not expose a readable stream.`, 502);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += chunk.length;
      if (total > maxBytesLimit) {
        rejectDownload(c.tooLarge, `Generated ${itemLabel} exceeds the ${String(maxBytesLimit)}-byte safety limit.`, 502);
      }
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, total);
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
    completed = true;
    return {
      data: bytes,
      mimeType: expectedMime,
      targetUrl,
    };
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { generationCommitted?: unknown }).generationCommitted === true) throw err;
    if (isTimedOut()) {
      rejectDownload(c.timeout, `Timed out while downloading generated ${itemLabel}.`, 504);
    }
    if (signal?.aborted) {
      rejectDownload('REQUEST_CANCELLED', `${(mediaLabel[0] as string).toUpperCase()}${mediaLabel.slice(1)} download was cancelled.`, 499);
    }
    return rejectDownload(c.failed, `Failed to download generated ${itemLabel} from Google.`, 502);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (!completed) {
      bestEffort(() => {
        if (reader) {
          void reader.cancel().catch(() => undefined);
        } else if (response?.body && !response.body.locked) {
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
