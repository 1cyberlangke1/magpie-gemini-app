import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { parseRemoteImageUrl, isPublicImageAddress } from '../image-url.ts';
import { decodeImageBytes, MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES, SUPPORTED_IMAGE_MIMES } from '../image-input.ts';
import { protocolError, ProtocolError } from '../tool-protocol.ts';
import { hasControlChars } from '../text-guards.ts';
const REMOTE_FETCH_USER_AGENT = 'node';

/** 输入：错误码与状态；输出：永不返回；行为：抛 ProtocolError。 */
const fail = (code: string, status: number = 400): never => { throw protocolError(code, status); };
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MIME = new Set(SUPPORTED_IMAGE_MIMES);
const ACCEPT_HEADER = SUPPORTED_IMAGE_MIMES.join(', ');

const DEFAULT_DOWNLOAD_CONCURRENCY = 4;
const MAX_DOWNLOAD_CONCURRENCY = 8;

/** 输入：图片输入/选项/注入依赖；输出：补齐 data 的图片数组；行为：不走代理、不重试。 */
export interface RemoteImageInput {
  url?: string | null | undefined;
  data?: { length: number } | null | undefined;
  mimeType?: string | undefined;
  [key: string]: unknown;
}
export interface DownloadedRemoteImage extends RemoteImageInput {
  data: Buffer;
  mimeType: string;
  [key: string]: unknown;
}
export type RemoteImageResult = RemoteImageInput | DownloadedRemoteImage;
export interface DownloadRemoteImagesOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  concurrency?: number | undefined;
}
export type ImageDnsLookup = (hostname: string, options: { all: true; verbatim: true }) => Promise<Array<{ address: string; family: number }>>;
export type ImageDownloadRequest = (url: URL, options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => http.ClientRequest;
export interface DownloadRemoteImagesDeps {
  lookup?: ImageDnsLookup | undefined;
  request?: ImageDownloadRequest | undefined;
}
type DownloadAttemptResult = { next: URL } | { data: Buffer; mimeType: string };
/** No proxy, cookies, caller/Google headers, cache, retries or URL-bearing errors. */
export async function downloadRemoteImages(images: RemoteImageInput[], { signal, timeoutMs = 30000, concurrency = DEFAULT_DOWNLOAD_CONCURRENCY }: DownloadRemoteImagesOptions = {}, {
  lookup = dnsLookup, request = (url: URL, options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => (url.protocol === 'https:' ? https : http).request(url, options, callback),
}: DownloadRemoteImagesDeps = {}): Promise<RemoteImageResult[]> {
  if (!Array.isArray(images) || images.length > MAX_IMAGES) fail('IMAGE_COUNT_EXCEEDED', 413);
  if (!images.some(image => image.url)) return images;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 180000) fail('INVALID_IMAGE_DOWNLOAD_TIMEOUT');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_DOWNLOAD_CONCURRENCY) fail('INVALID_IMAGE_DOWNLOAD_CONCURRENCY');
  if (signal?.aborted) fail('IMAGE_DOWNLOAD_ABORTED', 499);
  const controller = new AbortController();
  let rejectStop: (reason?: unknown) => void = () => undefined;
  let stopError: Error | null = null;
  const getStopError = (): Error | null => stopError;
  const stopped = new Promise<never>((_, reject) => { rejectStop = reject; });
  stopped.catch(() => undefined);
  // The shared deadline includes DNS, every redirect and every image in this batch.
  const stop = (error: unknown): void => {
    if (!stopError) {
      stopError = error instanceof Error ? error : protocolError('IMAGE_DOWNLOAD_FAILED', 502);
      rejectStop(stopError);
    }
    controller.abort();
  };
  const abort = (): void => { stop(protocolError('IMAGE_DOWNLOAD_ABORTED', 499)); };
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { stop(protocolError('IMAGE_DOWNLOAD_TIMEOUT', 504)); }, timeoutMs);
  timer.unref();
  const bounded = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, stopped]);
  let sharedRemaining = MAX_TOTAL_IMAGE_BYTES - images.reduce((sum, image) => sum + (image.data?.length ?? 0), 0);
  try {
    if (sharedRemaining < 0) fail('IMAGES_TOO_LARGE', 413);
    const result: RemoteImageResult[] = new Array<RemoteImageResult>(images.length);
    const remoteTasks: Array<{ index: number; initialUrl: URL }> = [];
    for (let index = 0; index < images.length; index++) {
      const image = images[index] as RemoteImageInput;
      if (!image.url) {
        result[index] = image;
        continue;
      }
      // Validate URL syntax upfront in deterministic index order before opening any socket.
      remoteTasks.push({ index, initialUrl: parseRemoteImageUrl(image.url) });
    }

    const downloadOne = async ({ index, initialUrl }: { index: number; initialUrl: URL }): Promise<void> => {
      let url = initialUrl;
      for (let redirects = 0; ; redirects++) {
        if (controller.signal.aborted) await stopped;
        const host = url.hostname.replace(/^\[|\]$/g, '');
        const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await bounded(lookup(host, { all: true, verbatim: true }));
        if (!Array.isArray(addresses) || !addresses.length || addresses.length > 16 || addresses.some(item => !isPublicImageAddress(item.address) || isIP(item.address) !== item.family)) fail('UNSAFE_IMAGE_URL');
        const pinned = addresses[0] as { address: string; family: number };
        const response: DownloadAttemptResult = await bounded(new Promise<DownloadAttemptResult>((resolve, reject) => {
          let req: http.ClientRequest | undefined, res: http.IncomingMessage | undefined, ended = false, settled = false, size = 0;
          const finish = (error: unknown, value?: DownloadAttemptResult): void => {
            if (settled) return;
            settled = true;
            controller.signal.removeEventListener('abort', cancel);
            if (error) { res?.destroy(); req?.destroy(); reject(error instanceof Error ? error : protocolError('IMAGE_DOWNLOAD_FAILED', 502)); } else resolve(value as DownloadAttemptResult);
          };
          const cancel = (): void => { finish(stopError ?? protocolError('IMAGE_DOWNLOAD_ABORTED', 499)); };
          try {
            if (sharedRemaining <= 0) fail('IMAGES_TOO_LARGE', 413);
            req = request(url, {
              method: 'GET', agent: false, maxHeaderSize: 16384,
              headers: { accept: ACCEPT_HEADER, 'accept-encoding': 'identity', 'user-agent': REMOTE_FETCH_USER_AGENT },
              // Pin after validation; preserve original Host, SNI and certificate verification.
              lookup: (((_host: string, options: { all?: boolean } | undefined, callback: (...args: unknown[]) => void) => { callback(null, ...(options?.all ? [[pinned]] : [pinned.address, pinned.family])); }) as http.RequestOptions['lookup']),
            }, incoming => {
              res = incoming;
              res.on('error', () => { finish(protocolError('IMAGE_DOWNLOAD_FAILED', 502)); });
              res.on('aborted', () => { finish(protocolError('IMAGE_DOWNLOAD_FAILED', 502)); });
              if (res.statusCode !== undefined && REDIRECTS.has(res.statusCode)) {
                const location = res.headers.location;
                if (redirects >= 3 || typeof location !== 'string' || Buffer.byteLength(location) > 8192 || hasControlChars(location) || /\s/.test(location) || location.includes('\\')) { finish(protocolError('INVALID_IMAGE_REDIRECT')); return; }
                let next;
                try { next = parseRemoteImageUrl(new URL(location, url).href); }
                catch { finish(protocolError('UNSAFE_IMAGE_URL')); return; }
                if (url.protocol === 'https:' && next.protocol !== 'https:') { finish(protocolError('UNSAFE_IMAGE_URL')); return; }
                finish(null, { next }); res.destroy(); return;
              }
              const mimeType = (res.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
              const encoding = res.headers['content-encoding'];
              const length = res.headers['content-length'];
              if (res.statusCode !== 200) { finish(protocolError('IMAGE_DOWNLOAD_HTTP_ERROR', 502)); return; }
              if (!MIME.has(mimeType) || encoding !== undefined && encoding !== 'identity') { finish(protocolError('UNSUPPORTED_IMAGE_FORMAT')); return; }
              if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > Math.min(MAX_IMAGE_BYTES, sharedRemaining))) {
                finish(protocolError('IMAGES_TOO_LARGE', 413));
                return;
              }
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => {
                if (settled) return;
                size += chunk.length;
                sharedRemaining -= chunk.length;
                if (size > MAX_IMAGE_BYTES || sharedRemaining < 0) {
                  finish(protocolError('IMAGES_TOO_LARGE', 413));
                  return;
                }
                chunks.push(chunk);
              });
              res.on('end', () => { ended = true; });
              res.on('close', () => {
                const currentRes = res;
                if (!currentRes || !ended || !currentRes.complete) { finish(protocolError('IMAGE_DOWNLOAD_FAILED', 502)); return; }
                finish(null, { data: Buffer.concat(chunks, size), mimeType });
              });
            });
            req.on('error', () => { finish(protocolError('IMAGE_DOWNLOAD_FAILED', 502)); });
            controller.signal.addEventListener('abort', cancel, { once: true });
            if (controller.signal.aborted) cancel(); else req.end();
          } catch (error) { finish(error); }
        }));
        if ('next' in response) { url = response.next; continue; }
        result[index] = decodeImageBytes(response.data, response.mimeType);
        return;
      }
    };

    const workerCount = Math.min(concurrency, remoteTasks.length);
    let cursor = 0;
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < remoteTasks.length) {
        if (controller.signal.aborted) break;
        const task = remoteTasks[cursor++];
        if (!task) break;
        try {
          await downloadOne(task);
        } catch (error) {
          stop(error);
          throw error;
        }
      }
    });
    await Promise.all(workers);
    const finalStopError = getStopError();
    if (finalStopError) throw finalStopError;
    return result;
  } catch (error) {
    const reported = getStopError() ?? error;
    if (reported instanceof ProtocolError) throw reported;
    return fail('IMAGE_DOWNLOAD_FAILED', 502);
  } finally {
    controller.abort();
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
  }
}
