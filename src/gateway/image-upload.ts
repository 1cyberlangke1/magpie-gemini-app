import crypto from 'node:crypto';
import type http2 from 'node:http2';
import { LRUCache } from 'lru-cache';
import { protocolError } from '../tool-protocol.ts';
import { MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES } from '../image-input.ts';
import { connectHttp2, resolveOutboundUserAgent } from './outbound-proxy.ts';
import { NATIVE_ATTACHMENT_EXTENSIONS } from '../../native-wire/robin-current.ts';
import { bestEffort } from '../best-effort.ts';
import { hasControlChars } from '../text-guards.ts';

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const ORIGIN = 'https://push.clients6.google.com';
export const DEFAULT_UPLOAD_CONCURRENCY = 8;
export const DEFAULT_MAX_IN_FLIGHT_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_TIMEOUT_MS = 600_000;
/** 输入：后缀与状态；输出：永不返回；行为：抛 NATIVE_IMAGE_UPLOAD_* ProtocolError。 */
const fail = (suffix: string, status: number = 502): never => { throw protocolError(`NATIVE_IMAGE_UPLOAD_${suffix}`, status); };
const mimeTypes = new Set(Object.keys(NATIVE_ATTACHMENT_EXTENSIONS));
const drainError = (): void => {};
export interface ImageBlobCacheEntry { blobId: string; mimeType: string; [key: string]: unknown }
export interface ImageBlobCache {
  keyOf(accountId: string, mimeType: string, data: Buffer): string;
  get(key: string): ImageBlobCacheEntry | null;
  set(key: string, entry: { blobId?: unknown; mimeType?: unknown }): void;
  delete(key: string): void;
  deleteAccount(accountId: string): void;
  clear(): void;
  readonly size: number;
}
export interface CreateImageBlobCacheOptions {
  maxEntries?: number | undefined;
  ttlMs?: number | undefined;
  now?: (() => number) | undefined;
}
/** Ephemeral in-memory per-account hash -> blobId LRU cache. Never stores image bytes or persists to disk. */
export function createImageBlobCache({ maxEntries = 2048, ttlMs = 15 * 60 * 1000, now = Date.now }: CreateImageBlobCacheOptions = {}): ImageBlobCache {
  const limit = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : 2048;
  const ttl = Number.isSafeInteger(ttlMs) && ttlMs > 0 ? ttlMs : 15 * 60 * 1000;
  const byOwner = new Map<string, Set<string>>();
  const ownerOfKey = (key: string): string | null => {
    const nullIdx = key.indexOf('\0');
    const colonIdx = key.indexOf(':');
    const idx = nullIdx < 0 ? colonIdx : (colonIdx < 0 ? nullIdx : Math.min(nullIdx, colonIdx));
    return idx > 0 ? key.slice(0, idx) : null;
  };
  const addOwnerKey = (key: string): void => {
    const owner = ownerOfKey(key);
    if (!owner) return;
    let bucket = byOwner.get(owner);
    if (!bucket) { bucket = new Set(); byOwner.set(owner, bucket); }
    bucket.add(key);
  };
  const removeOwnerKey = (key: string): void => {
    const owner = ownerOfKey(key);
    if (!owner) return;
    const bucket = byOwner.get(owner);
    if (!bucket) return;
    bucket.delete(key);
    if (bucket.size === 0) byOwner.delete(owner);
  };
  const entries = new LRUCache<string, ImageBlobCacheEntry>({
    max: limit,
    ttl,
    ttlResolution: 0,
    perf: { now },
    dispose: (_value, key, reason) => { if (reason !== 'set') removeOwnerKey(key); },
  });
  function keyOf(accountId: string, mimeType: string, data: Buffer): string {
    const digest = crypto.createHash('sha256').update(data).digest('hex');
    return `${accountId}\0${mimeType}\0${digest}`;
  }
  function get(key: string): ImageBlobCacheEntry | null {
    const entry = entries.get(key);
    if (!entry) return null;
    return { blobId: entry.blobId, mimeType: entry.mimeType };
  }
  function set(key: string, { blobId, mimeType }: { blobId: unknown; mimeType: unknown }): void {
    if (typeof key !== 'string' || !key || typeof blobId !== 'string' || !blobId || typeof mimeType !== 'string' || !mimeTypes.has(mimeType)) return;
    addOwnerKey(key);
    entries.set(key, { blobId, mimeType });
  }
  function del(key: string): void { entries.delete(key); }
  function deleteAccount(accountId: string): void {
    if (accountId.includes('\0') || accountId.includes(':')) {
      const nullPrefix = `${accountId}\0`;
      const colonPrefix = `${accountId}:`;
      for (const key of [...entries.keys()]) {
        if (key.startsWith(nullPrefix) || key.startsWith(colonPrefix)) entries.delete(key);
      }
      return;
    }
    const bucket = byOwner.get(accountId);
    if (!bucket) return;
    for (const key of [...bucket]) entries.delete(key);
    byOwner.delete(accountId);
  }
  function clear(): void { entries.clear(); byOwner.clear(); }
  return {
    keyOf,
    get,
    set,
    delete: del,
    deleteAccount,
    clear,
    get size() { return entries.size; },
  };
}

/** 输入：待上传图片；输出：断言为合法数组；行为：非法统一抛 INVALID_RESPONSE。 */
export interface NativeUploadImage {
  data: Buffer;
  mimeType: string;
  [key: string]: unknown;
}
function validateImages(images: unknown): asserts images is NativeUploadImage[] {
  if (!Array.isArray(images) || images.length > MAX_IMAGES) fail('INVALID_RESPONSE');
  let total = 0;
  for (const image of images as unknown[]) {
    const candidate = image as { data?: unknown; mimeType?: unknown } | null;
    const dataValue = candidate?.data;
    if (!candidate || !Buffer.isBuffer(dataValue) || !dataValue.length || typeof candidate.mimeType !== 'string' || !mimeTypes.has(candidate.mimeType)) fail('INVALID_RESPONSE');
    const dataLength = (dataValue as Buffer).length;
    if (dataLength > MAX_IMAGE_BYTES) fail('INVALID_RESPONSE');
    total += dataLength;
    if (total > MAX_TOTAL_IMAGE_BYTES) fail('INVALID_RESPONSE');
  }
}

function boundedLocation(value: unknown): URL {
  if (Array.isArray(value)) value = value.length === 1 ? value[0] : null;
  if (typeof value !== 'string' || Buffer.byteLength(value) > 8192 || hasControlChars(value) || value.includes(' ') || value.includes('\\')) fail('LOCATION_REJECTED');
  let parsed!: URL;
  try { parsed = new URL(value as string); } catch { fail('LOCATION_REJECTED'); }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'push.clients6.google.com' || parsed.port !== '' || parsed.username || parsed.password || parsed.hash || !parsed.pathname.startsWith('/upload/')) fail('LOCATION_REJECTED');
  return parsed;
}

/** 输入：令牌/图片/并发预算；输出：blob 条目数组；行为：双阶段 resumable 上传，失败整批停止。 */
export interface UploadNativeImagesOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  concurrency?: number | undefined;
  maxInFlightBytes?: number | undefined;
  onUploaded?: ((index: number, uploaded: ImageBlobCacheEntry) => void) | undefined;
}
export interface UploadNativeImagesDeps {
  connect?: typeof connectHttp2 | undefined;
}
interface UploadResponseData {
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
export async function uploadNativeImages(
  token: unknown,
  images: NativeUploadImage[],
  { signal, timeoutMs = 60000, concurrency = DEFAULT_UPLOAD_CONCURRENCY, maxInFlightBytes = DEFAULT_MAX_IN_FLIGHT_BYTES, onUploaded }: UploadNativeImagesOptions = {},
  { connect = connectHttp2 }: UploadNativeImagesDeps = {},
): Promise<ImageBlobCacheEntry[]> {
  validateImages(images);
  if (!images.length) return [];
  if (
    typeof token !== 'string' ||
    !token ||
    token.length > 65536 ||
    /\s/u.test(token) ||
    hasControlChars(token) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_UPLOAD_TIMEOUT_MS ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 32 ||
    !Number.isSafeInteger(maxInFlightBytes) ||
    maxInFlightBytes < 1 ||
    (onUploaded !== undefined && typeof onUploaded !== 'function') ||
    (signal != null && typeof signal.addEventListener !== 'function') ||
    typeof connect !== 'function'
  ) return fail('INVALID_RESPONSE');
  if (signal?.aborted) fail('CANCELLED', 499);
  const deadline = Date.now() + timeoutMs;
  let session: http2.ClientHttp2Session | undefined, timeout: NodeJS.Timeout | undefined, sessionFailed = false, batchError: Error | null = null;
  let inFlightBytes = 0, activeUploads = 0;
  const activeStops = new Set<(err: unknown) => void>();
  const budgetWaiters: Array<{ bytes: number; resolve: () => void } | undefined> = [];
  let budgetHead = 0;
  const wakeBudgetWaiters = (): void => {
    while (budgetHead < budgetWaiters.length) {
      const next = budgetWaiters[budgetHead];
      if (!next) { budgetHead++; continue; }
      if (activeUploads === 0 || inFlightBytes + next.bytes <= maxInFlightBytes || batchError || sessionFailed || signal?.aborted) {
        budgetWaiters[budgetHead++] = undefined;
        next.resolve();
      } else {
        break;
      }
    }
    if (budgetHead >= budgetWaiters.length) {
      budgetWaiters.length = 0;
      budgetHead = 0;
    } else if (budgetHead >= 64 && budgetHead * 2 >= budgetWaiters.length) {
      budgetWaiters.splice(0, budgetHead);
      budgetHead = 0;
    }
  };
  const acquireByteBudget = async (bytes: number): Promise<void> => {
    while (activeUploads > 0 && inFlightBytes + bytes > maxInFlightBytes && !batchError && !sessionFailed && !signal?.aborted) {
      await new Promise<void>(resolve => budgetWaiters.push({ bytes, resolve }));
    }
    ensureAlive();
    activeUploads++;
    inFlightBytes += bytes;
  };
  const releaseByteBudget = (bytes: number): void => {
    activeUploads = Math.max(0, activeUploads - 1);
    inFlightBytes = Math.max(0, inFlightBytes - bytes);
    wakeBudgetWaiters();
  };
  const stopAll = (err: unknown): void => {
    if (!batchError) batchError = err instanceof Error ? err : protocolError('NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', 502);
    wakeBudgetWaiters();
    for (const stop of [...activeStops]) stop(err);
  };
  const getBatchError = (): Error | null => batchError;
  const abortCode = (): [string, number] | null => signal?.aborted ? ['CANCELLED', 499] : Date.now() >= deadline ? ['TIMEOUT', 504] : null;
  let finalPutEnded = 0;
  const ensureAlive = (allowClosed = false): void => {
    if (batchError) throw batchError;
    const stopped = abortCode(); if (stopped) fail(...stopped);
    if (sessionFailed || session?.destroyed || (!allowClosed && session?.closed)) fail('RESET');
  };
  const request = (headers: http2.OutgoingHttpHeaders, body: Buffer | null, maxBody: number, onCleanEnd?: () => void): Promise<UploadResponseData> => new Promise<UploadResponseData>((resolve, reject) => {
    let stream: http2.ClientHttp2Stream | undefined, responseHeaders: http2.IncomingHttpHeaders | undefined, size = 0, settled = false, ended = false;
    const chunks: Buffer[] = [];
    const cleanup = () => {
      activeStops.delete(onForcedStop);
      signal?.removeEventListener('abort', onAbort);
      stream?.removeListener('response', onResponse);
      stream?.removeListener('data', onData);
      stream?.removeListener('end', onEnd);
      stream?.removeListener('error', onError);
      stream?.removeListener('aborted', onAborted);
      stream?.removeListener('close', onClose);
      stream?.on('error', drainError);
    };
    const finish = (error: unknown, result?: UploadResponseData): void => {
      if (settled) return;
      settled = true; cleanup();
      if (error) reject(error instanceof Error ? error : protocolError('NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', 502));
      else resolve(result as UploadResponseData);
    };
    const onForcedStop = (error: unknown): void => { finish(error); bestEffort(() => { stream?.close(); }); };
    const onAbort = (): void => { const c = abortCode() || (['CANCELLED', 499] as [string, number]); onForcedStop(protocolError(`NATIVE_IMAGE_UPLOAD_${c[0]}`, c[1])); };
    const onResponse = (h: http2.IncomingHttpHeaders): void => {
      responseHeaders = h;
      let headerBytes = 0;
      for (const [key, value] of Object.entries(h as Record<string, unknown>)) {
        const text = typeof value === 'string'
          ? value
          : typeof value === 'number'
            ? String(value)
            : Array.isArray(value)
              ? (value as string[]).join('')
              : '';
        headerBytes += Buffer.byteLength(key) + Buffer.byteLength(text);
        if (headerBytes > 8192) { finish(protocolError('NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', 502)); return; }
      }
    };
    const onData = (chunk: Buffer | Uint8Array): void => { size += chunk.length; if (size > maxBody) { finish(protocolError('NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', 502)); bestEffort(() => { stream?.close(); }); return; } chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); };
    const onError = (): void => { const c = abortCode(); finish(c ? protocolError(`NATIVE_IMAGE_UPLOAD_${c[0]}`, c[1]) : protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502)); };
    const onAborted = (): void => { onError(); };
    let cleanEndRecorded = false;
    const onEnd = (): void => {
      ended = true;
      if (!cleanEndRecorded && !stream?.rstCode) {
        cleanEndRecorded = true;
        onCleanEnd?.();
      }
    };
    const onClose = (): void => {
      if (!ended || stream?.rstCode) { onError(); return; }
      const c = abortCode(); if (c) { finish(protocolError(`NATIVE_IMAGE_UPLOAD_${c[0]}`, c[1])); return; }
      if (session?.destroyed) { finish(protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502)); return; }
      if (!responseHeaders) { finish(protocolError('NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', 502)); return; }
      const status = Number(responseHeaders[':status']);
      if (status !== 200) { finish(protocolError('NATIVE_IMAGE_UPLOAD_INVALID_RESPONSE', status === 401 || status === 403 ? 403 : status === 429 ? 429 : 502)); return; }
      finish(null, { headers: responseHeaders, body: Buffer.concat(chunks) });
    };
    activeStops.add(onForcedStop);
    try {
      ensureAlive();
      stream = (session as http2.ClientHttp2Session).request(headers);
      signal?.addEventListener('abort', onAbort, { once: true });
      stream.on('response', onResponse); stream.on('data', onData); stream.on('end', onEnd); stream.on('error', onError); stream.on('aborted', onAborted); stream.on('close', onClose);
      if (signal?.aborted) onAbort();
      else if (body) stream.end(body); else stream.end();
    } catch (err) {
      const errCode = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
      if (typeof errCode === 'string' && errCode.startsWith('NATIVE_IMAGE_UPLOAD_')) { finish(err); return; }
      const c = abortCode();
      finish(c ? protocolError(`NATIVE_IMAGE_UPLOAD_${c[0]}`, c[1]) : protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502));
    }
  });
  const onSessionError = (): void => { sessionFailed = true; stopAll(protocolError('NATIVE_IMAGE_UPLOAD_RESET', 502)); };
  const onSessionClose = (): void => { if (finalPutEnded < images.length) onSessionError(); };
  const uploadOne = async (image: NativeUploadImage): Promise<ImageBlobCacheEntry> => {
    await acquireByteBudget(image.data.length);
    try {
      ensureAlive();
      const userAgent = resolveOutboundUserAgent();
      const initial = await request({ ':method': 'POST', ':path': '/upload/', authorization: `Bearer ${token}`, 'content-length': '0', 'push-id': 'feeds/mcudyrk2a4khkz', 'x-tenant-id': 'bard-storage', 'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'start', 'x-goog-upload-content-type': image.mimeType, 'x-goog-upload-content-length': String(image.data.length), 'user-agent': userAgent }, null, 8192);
      if (String(initial.headers['x-goog-upload-status'] ?? '').toLowerCase() !== 'active') fail('INVALID_RESPONSE');
      const location = boundedLocation(initial.headers['x-goog-upload-url']);
      ensureAlive();
      const final = await request({ ':method': 'PUT', ':path': location.pathname + location.search, 'content-length': String(image.data.length), 'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'upload, finalize', 'x-goog-upload-offset': '0', 'user-agent': userAgent }, image.data, 4096, () => { finalPutEnded++; });
      if (String(final.headers['x-goog-upload-status'] ?? '').toLowerCase() !== 'final') fail('INVALID_RESPONSE');
      let blobId!: string;
      try { blobId = STRICT_UTF8_DECODER.decode(final.body); } catch { fail('INVALID_RESPONSE'); }
      if (!blobId || Buffer.byteLength(blobId) > 4096 || /\s/u.test(blobId) || hasControlChars(blobId)) fail('INVALID_RESPONSE');
      ensureAlive(true);
      return { blobId, mimeType: image.mimeType };
    } finally {
      releaseByteBudget(image.data.length);
    }
  };
  const onSignalAbort = (): void => { wakeBudgetWaiters(); };
  signal?.addEventListener('abort', onSignalAbort, { once: true });
  try {
    try { session = connect(ORIGIN, { settings: { enablePush: false, maxHeaderListSize: 8192 } }); } catch { fail('RESET'); }
    if (!session || typeof session.request !== 'function') fail('RESET');
    const activeSession = session as http2.ClientHttp2Session;
    bestEffort(() => { activeSession.socket.setKeepAlive(true, 15_000); });
    activeSession.on('error', onSessionError);
    activeSession.on('close', onSessionClose);
    timeout = setTimeout(() => { stopAll(protocolError('NATIVE_IMAGE_UPLOAD_TIMEOUT', 504)); bestEffort(() => { activeSession.destroy(); }); }, Math.max(1, deadline - Date.now()));
    const results = new Array<ImageBlobCacheEntry>(images.length);
    const workerCount = Math.min(concurrency, images.length);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (!batchError) {
        const index = nextIndex++;
        if (index >= images.length) return;
        try {
          const uploaded = await uploadOne(images[index] as NativeUploadImage);
          results[index] = uploaded;
          bestEffort(() => { onUploaded?.(index, uploaded); });
        } catch (err) {
          stopAll(err);
          throw err;
        }
      }
    };
    const outcomes = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
    bestEffort(() => { activeSession.removeListener('close', onSessionClose); });
    const failed = outcomes.find(o => o.status === 'rejected');
    if (failed) throw failed.reason;
    const finalBatchError = getBatchError();
    if (finalBatchError) throw finalBatchError;
    return results;
  } catch (error) {
    const errorCode = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
    if (typeof errorCode === 'string' && errorCode.startsWith('NATIVE_IMAGE_UPLOAD_')) throw error;
    const c = abortCode(); if (c) fail(...c);
    return fail('RESET');
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onSignalAbort);
    wakeBudgetWaiters();
    const sessionRef = session;
    bestEffort(() => {
      if (sessionRef) {
        sessionRef.on('error', drainError);
        sessionRef.removeListener('error', onSessionError);
        sessionRef.removeListener('close', onSessionClose);
      }
    });
    bestEffort(() => { session?.destroy(); });
  }
}

/** Shared native attachment resolver used by both Chat (NativeDirectProvider) and
 * media generators (Nano Banana I2I). Provides:
 * - Per-account + token-scoped ephemeral blobCache reuse (when blobCache is provided)
 * - Intra-batch deduplication (even when blobCache is absent)
 * - Preservation of already-uploaded slots across retries via onUploaded
 * - Bounded NATIVE_IMAGE_UPLOAD_RESET recovery (up to 2 retries at concurrency: 1)
 */
/** 输入：令牌/图片/缓存与上传注入；输出：附件与命中缓存键；行为：批内去重保持槽位。 */
export interface ResolveNativeImageAttachmentsOptions {
  accountId?: string | null | undefined;
  blobCache?: ImageBlobCache | null | undefined;
  bypassCache?: boolean | undefined;
  uploadImages?: typeof uploadNativeImages | undefined;
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  maxUploadTimeoutMs?: number | undefined;
  retryDelayMs?: number | undefined;
  now?: (() => number) | undefined;
}
export interface ResolveNativeImageAttachmentsResult {
  attachments: ImageBlobCacheEntry[];
  usedCachedKeys: string[];
}
export async function resolveNativeImageAttachments(
  token: unknown,
  images: Array<{ data?: unknown; mimeType?: unknown }>,
  {
    accountId = null,
    blobCache = null,
    bypassCache = false,
    uploadImages = uploadNativeImages,
    signal,
    timeoutMs = 60_000,
    maxUploadTimeoutMs = 180_000,
    retryDelayMs = 200,
    now = Date.now,
  }: ResolveNativeImageAttachmentsOptions = {},
): Promise<ResolveNativeImageAttachmentsResult> {
  if (!Array.isArray(images) || !images.length) return { attachments: [], usedCachedKeys: [] };
  const safeMaxUploadTimeoutMs =
    typeof maxUploadTimeoutMs === 'number' && Number.isFinite(maxUploadTimeoutMs) && maxUploadTimeoutMs > 0
      ? Math.min(Math.floor(maxUploadTimeoutMs), MAX_UPLOAD_TIMEOUT_MS)
      : 180_000;
  const safeTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : 60_000;
  const uploadTimeoutMs = Math.max(1, Math.min(safeTimeoutMs, safeMaxUploadTimeoutMs));
  const cache = !bypassCache ? blobCache : null;
  const scope = blobCache
    ? `${accountId ? `${accountId}:` : ''}${crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16)}`
    : '';
  const cacheKeys: Array<string | null> = blobCache
    ? images.map(img =>
        Buffer.isBuffer(img.data) && typeof img.mimeType === 'string'
          ? blobCache.keyOf(scope, img.mimeType, img.data)
          : null,
      )
    : images.map(() => null);
  const dedupKeys: Array<string | null> = images.length > 1
    ? images.map((img, i) => {
        const existingKey = cacheKeys[i];
        if (existingKey) return existingKey;
        if (Buffer.isBuffer(img.data) && typeof img.mimeType === 'string') {
          const digest = crypto.createHash('sha256').update(img.data).digest('hex');
          return `${img.mimeType}\0${digest}`;
        }
        return null;
      })
    : cacheKeys;
  const attachments = new Array<ImageBlobCacheEntry>(images.length);
  const usedCachedKeys: string[] = [];
  const missImages: NativeUploadImage[] = [];
  const missKeyToSlot = new Map<string, number>();
  const missSlotIndices: number[][] = [];
  for (let i = 0; i < images.length; i++) {
    const cacheKey = cacheKeys[i];
    const cached = cache && cacheKey ? cache.get(cacheKey) : null;
    const currentImage = images[i] as { data?: unknown; mimeType?: unknown };
    if (cached && cached.mimeType === currentImage.mimeType) {
      attachments[i] = cached;
      usedCachedKeys.push(cacheKey as string);
      continue;
    }
    const dedupKey = dedupKeys[i];
    if (dedupKey && missKeyToSlot.has(dedupKey)) {
      const existingSlot = missKeyToSlot.get(dedupKey);
      const targetIndices = existingSlot !== undefined ? missSlotIndices[existingSlot] : undefined;
      if (targetIndices) targetIndices.push(i);
    } else {
      const slot = missImages.length;
      if (dedupKey) missKeyToSlot.set(dedupKey, slot);
      missImages.push(currentImage as NativeUploadImage);
      missSlotIndices.push([i]);
    }
  }
  if (missImages.length) {
    const deadline = now() + uploadTimeoutMs;
    const completed = new Array<ImageBlobCacheEntry>(missImages.length);
    const recordSlot = (slot: number, item: unknown): boolean => {
      if (!item || typeof item !== 'object') return false;
      const record = item as { mimeType?: unknown; blobId?: unknown };
      const missImage = missImages[slot] as NativeUploadImage;
      if (record.mimeType !== missImage.mimeType || typeof record.blobId !== 'string' || !record.blobId.length) return false;
      const entry = item as ImageBlobCacheEntry;
      completed[slot] = entry;
      for (const targetIndex of missSlotIndices[slot] as number[]) {
        attachments[targetIndex] = entry;
        const cacheKey = cacheKeys[targetIndex];
        if (blobCache && cacheKey) blobCache.set(cacheKey, record);
      }
      return true;
    };
    const invalidUpload = (): never => { throw protocolError('INVALID_NATIVE_IMAGE_UPLOAD', 502); };
    for (let attempt = 0; attempt < 3; attempt++) {
      const pendingSlots: number[] = [];
      for (let slot = 0; slot < missImages.length; slot++) {
        if (!completed[slot]) pendingSlots.push(slot);
      }
      if (!pendingSlots.length) break;
      const remainingMs = Math.max(1, Math.min(Math.floor(deadline - now()), MAX_UPLOAD_TIMEOUT_MS));
      const batch = pendingSlots.map(slot => missImages[slot] as NativeUploadImage);
      try {
        const uploaded = await uploadImages(token, batch, {
          ...(signal ? { signal } : {}),
          timeoutMs: remainingMs,
          ...(attempt > 0 ? { concurrency: 1 } : {}),
          onUploaded: (batchIndex, item) => {
            const slot = pendingSlots[batchIndex];
            if (slot !== undefined) recordSlot(slot, item);
          },
        });
        if (!Array.isArray(uploaded) || uploaded.length !== batch.length) invalidUpload();
        for (let batchIndex = 0; batchIndex < uploaded.length; batchIndex++) {
          if (!recordSlot(pendingSlots[batchIndex] as number, uploaded[batchIndex])) invalidUpload();
        }
        break;
      } catch (err) {
        const errCode = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
        const retryableReset = errCode === 'NATIVE_IMAGE_UPLOAD_RESET' && !signal?.aborted && attempt < 2 && now() + retryDelayMs + 50 < deadline;
        if (!retryableReset) throw err;
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => { clearTimeout(t); reject(protocolError('NATIVE_IMAGE_UPLOAD_CANCELLED', 499)); };
          const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, retryDelayMs);
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
    }
  }
  return { attachments, usedCachedKeys };
}
