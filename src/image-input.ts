import { NATIVE_ATTACHMENT_EXTENSIONS, attachmentKindForMime } from '../native-wire/robin-current.ts';
import type { NativeAttachmentKind } from '../native-wire/robin-current.ts';
import { parseRemoteImageUrl } from './image-url.ts';
import { protocolError } from './tool-protocol.ts';
import { imageDimensions, hasCanonicalBase64Tail, validateMediaContainer } from './image-media-validation.ts';
import { hasControlChars } from './text-guards.ts';
export { jsCrc32, createCrc32, hasCanonicalBase64Tail, validateMediaContainer, MAX_GIF_BLOCKS, MAX_GIF_SUBBLOCKS } from './image-media-validation.ts';

// Lib ES2023 lacks String.prototype.isWellFormed (ES2024); Node 24 provides it at runtime.
declare global {
  interface String {
    isWellFormed(): boolean;
  }
}

export const MAX_IMAGES = 256;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 256 * 1024 * 1024;
export const MAX_IMAGE_URL_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 1024;
export const MAX_TOTAL_IMAGE_URL_BYTES = Math.ceil(MAX_TOTAL_IMAGE_BYTES / 3) * 4 + MAX_IMAGES * 1024;
export const SUPPORTED_IMAGE_MIMES = Object.freeze(
  Object.keys(NATIVE_ATTACHMENT_EXTENSIONS).filter(mime => attachmentKindForMime(mime) === 'image'),
);
const SUPPORTED_IMAGE_MIME_SET = new Set(SUPPORTED_IMAGE_MIMES);
export const AUDIO_FORMAT_MIMES: Readonly<Record<string, string>> = Object.freeze({
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  webm: 'audio/webm',
});
export const VIDEO_MIME_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'video/mp4': 'video/mp4',
  'video/webm': 'video/webm',
  'video/quicktime': 'video/quicktime',
  'video/mov': 'video/quicktime',
  'video/mpeg': 'video/mpeg',
});
const MAX_PIXELS = 40_000_000;
const fail = (code: string, status: number = 400): never => { throw protocolError(code, status); };
function decodeStrictBase64(b64: string, invalidCode: string, tooLargeCode: string): Buffer {
  if (typeof b64 !== 'string' || !b64.length) fail(invalidCode);
  if (Buffer.byteLength(b64) > MAX_IMAGE_URL_BYTES) fail(tooLargeCode, 413);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || !hasCanonicalBase64Tail(b64)) fail(invalidCode);
  const pad = b64.charCodeAt(b64.length - 1) === 61 ? (b64.charCodeAt(b64.length - 2) === 61 ? 2 : 1) : 0;
  const expectedBytes = (b64.length / 4) * 3 - pad;
  if (!expectedBytes || expectedBytes > MAX_IMAGE_BYTES) fail(expectedBytes > MAX_IMAGE_BYTES ? tooLargeCode : invalidCode, expectedBytes > MAX_IMAGE_BYTES ? 413 : 400);
  const data = Buffer.from(b64, 'base64');
  if (data.length !== expectedBytes) fail(invalidCode);
  return data;
}
export type ValidatedCacheKind = 'image' | 'audio' | 'video' | 'document';
export type ValidatedCacheRecord = {
  kind?: ValidatedCacheKind;
  mimeType: string;
  data: Buffer;
  width?: number;
  height?: number;
  url: string;
  rawUrl?: string;
};
export type ValidatedCacheLookup = {
  kind: ValidatedCacheKind;
  mimeType: string;
  data: Buffer;
  width: number | undefined;
  height: number | undefined;
  url: string;
};
export type ValidatedImageCache = {
  readonly size: number;
  decodeDataUrl(url: unknown): { mimeType: string; width: number; height: number; url: string };
  encodeBytes(data: Buffer, mimeType: string): { mimeType: string; width: number; height: number; url: string };
  encodeDocumentBytes(data: Buffer, mimeType?: string): { kind: string; mimeType: string; url: string };
}

const validatedImageCaches = new WeakMap<object, Map<string, ValidatedCacheRecord>>();

function lookupValidatedCache(cacheHandle: unknown, url: unknown, expectedKind: ValidatedCacheKind = 'image'): ValidatedCacheLookup | null {
  if (typeof url !== 'string' || !url.startsWith('data:')) return null;
  const store = cacheHandle && typeof cacheHandle === 'object' ? validatedImageCaches.get(cacheHandle) : undefined;
  if (!store) return null;
  const rec = store.get(url);
  if (!rec) return null;
  const recKind: ValidatedCacheKind = rec.kind ?? 'image';
  if (recKind !== expectedKind) return null;
  if (rec.url === url || rec.rawUrl === url) return { kind: recKind, mimeType: rec.mimeType, data: rec.data, width: rec.width, height: rec.height, url: rec.url };
  const comma = rec.url.indexOf(',');
  if (
    comma > 0 &&
    url.length === rec.url.length &&
    url.indexOf(',') === comma &&
    url.slice(0, comma).toLowerCase() === rec.url.slice(0, comma) &&
    url.slice(comma) === rec.url.slice(comma)
  ) {
    return { kind: recKind, mimeType: rec.mimeType, data: rec.data, width: rec.width, height: rec.height, url: rec.url };
  }
  return null;
}

function storeValidatedImageRecord(
  store: Map<string, ValidatedCacheRecord>,
  rawUrl: string,
  decoded: DecodedImageDataUrl,
): ValidatedCacheRecord {
  const record: ValidatedCacheRecord = Object.freeze({
    mimeType: decoded.mimeType,
    data: decoded.data,
    width: decoded.width,
    height: decoded.height,
    url: decoded.url,
    ...(rawUrl !== decoded.url ? { rawUrl } : {}),
  });
  store.set(rawUrl, record);
  store.set(record.url, record);
  return record;
}

/**
 * Unforgeable, request-scoped in-process cache of validated image bytes.
 * Validated Buffers stay private inside this module so callers cannot mutate
 * bytes or metadata after validation. Never cross an HTTP trust boundary.
 */
export function createValidatedImageCache(): ValidatedImageCache {
  const store = new Map<string, ValidatedCacheRecord>();
  const handle: ValidatedImageCache = Object.freeze({
    get size(): number { return store.size; },
    decodeDataUrl(url: unknown) {
      const existing = lookupValidatedCache(handle, url);
      if (existing) {
        return { mimeType: existing.mimeType, width: existing.width as number, height: existing.height as number, url: existing.url };
      }
      const record = storeValidatedImageRecord(store, url as string, decodeImageDataUrl(url));
      return { mimeType: record.mimeType, width: record.width as number, height: record.height as number, url: record.url };
    },
    encodeBytes(data: Buffer, mimeType: string) {
      if (!Buffer.isBuffer(data) || !data.length) fail('INVALID_IMAGE_BYTES');
      // Copy caller Buffer before validating so later caller mutations cannot alter stored bytes.
      const ownBytes = Buffer.from(data);
      const decoded = decodeImageBytes(ownBytes, mimeType);
      const canonicalBytes = decoded.data;
      const url = `data:${decoded.mimeType};base64,${canonicalBytes.toString('base64')}`;
      if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('IMAGE_TOO_LARGE', 413);
      const record = Object.freeze({
        mimeType: decoded.mimeType,
        data: canonicalBytes,
        width: decoded.width,
        height: decoded.height,
        url,
      });
      store.set(url, record);
      return { mimeType: record.mimeType, width: record.width, height: record.height, url };
    },
    encodeDocumentBytes(data: Buffer, mimeType: string = 'application/pdf') {
      if (!Buffer.isBuffer(data) || !data.length) fail('INVALID_MEDIA_BYTES');
      const ownBytes = Buffer.from(data);
      const decoded = decodeMediaBytes(ownBytes, mimeType);
      if (decoded.kind !== 'document') fail('UNSUPPORTED_DOCUMENT_FORMAT');
      const url = `data:${decoded.mimeType};base64,${ownBytes.toString('base64')}`;
      if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('MEDIA_TOO_LARGE', 413);
      const record = Object.freeze({
        kind: 'document',
        mimeType: decoded.mimeType,
        data: ownBytes,
        url,
      });
      store.set(url, record);
      return { kind: 'document', mimeType: record.mimeType, url };
    },
  });
  validatedImageCaches.set(handle, store);
  return handle;
}

export type DecodedImageBytes = { kind: 'image'; mimeType: string; data: Buffer; width: number; height: number };
export type DecodedImageDataUrl = DecodedImageBytes & { url: string };
export type DecodedMediaBytes = { kind: NativeAttachmentKind; mimeType: string; data: Buffer };
export type DecodedAudioInput = { kind: 'audio'; mimeType: string; format: string; data: Buffer; base64: string };
export type DecodedVideoDataUrl = { kind: 'video'; mimeType: string; data: Buffer; url: string };
export type DecodedDocumentDataUrl = { kind: 'document'; mimeType: string; data: Buffer; url: string };

/** Inline decoder only; remote downloads separately reuse decodeImageBytes. */
export function decodeImageDataUrl(urlInput: unknown): DecodedImageDataUrl {
  if (typeof urlInput !== 'string') fail('INVALID_IMAGE_URL');
  const url: string = urlInput as string;
  if (!url.startsWith('data:')) fail('UNSUPPORTED_IMAGE_URL');
  if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('IMAGE_TOO_LARGE', 413);
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/i.exec(url);
  const mimeRaw = match?.[1];
  const b64Raw = match?.[2];
  if (!match || mimeRaw === undefined || b64Raw === undefined || !SUPPORTED_IMAGE_MIME_SET.has(mimeRaw.toLowerCase()) || !hasCanonicalBase64Tail(b64Raw)) fail('INVALID_IMAGE_DATA_URL');
  const b64: string = b64Raw as string;
  const pad = b64.charCodeAt(b64.length - 1) === 61 ? (b64.charCodeAt(b64.length - 2) === 61 ? 2 : 1) : 0;
  const mimeType = (mimeRaw as string).toLowerCase(), data = Buffer.from(b64, 'base64');
  if (!data.length || data.length !== (b64.length / 4) * 3 - pad) fail('INVALID_IMAGE_DATA_URL');
  const decoded = decodeImageBytes(data, mimeType);
  const canonicalB64 = decoded.data.length === data.length ? b64 : decoded.data.toString('base64');
  return { ...decoded, url: `data:${mimeType};base64,${canonicalB64}` };
}
export function decodeImageBytes(data: Buffer, mimeType: string, maxBytes: number = MAX_IMAGE_BYTES): DecodedImageBytes {
  if (!Buffer.isBuffer(data) || !data.length) fail('INVALID_IMAGE_BYTES');
  const limit = typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0 ? Math.max(1, Math.floor(maxBytes)) : MAX_IMAGE_BYTES;
  if (data.length > limit) fail('IMAGE_TOO_LARGE', 413);
  const [width, height, canonicalEnd] = imageDimensions(data, mimeType);
  if (!width || !height || width > 32768 || height > 32768 || width * height > MAX_PIXELS) fail('IMAGE_DIMENSIONS_TOO_LARGE', 413);
  const canonicalData = canonicalEnd < data.length ? Buffer.from(data.subarray(0, canonicalEnd)) : data;
  return { kind: 'image', mimeType, data: canonicalData, width, height };
}
export function decodeMediaBytes(data: Buffer, mimeType: string): DecodedMediaBytes {
  if (!Buffer.isBuffer(data) || !data.length) fail('INVALID_MEDIA_BYTES');
  if (data.length > MAX_IMAGE_BYTES) fail('MEDIA_TOO_LARGE', 413);
  const kind = attachmentKindForMime(mimeType);
  if (kind !== 'audio' && kind !== 'video' && kind !== 'document') fail('UNSUPPORTED_MEDIA_FORMAT');
  validateMediaContainer(data, mimeType);
  return { kind: kind as NativeAttachmentKind, mimeType, data };
}
export function decodeAudioInput(inputAudio: unknown, decodedCache?: unknown): DecodedAudioInput {
  if (!inputAudio || typeof inputAudio !== 'object' || Array.isArray(inputAudio)) fail('INVALID_AUDIO_DATA');
  const audio = inputAudio as Record<string, unknown>;
  const rawFormat = typeof audio.format === 'string' && audio.format === audio.format.trim() ? audio.format.toLowerCase() : '';
  const mimeType: string = Object.hasOwn(AUDIO_FORMAT_MIMES, rawFormat) ? AUDIO_FORMAT_MIMES[rawFormat] as string : '';
  if (!mimeType) fail('UNSUPPORTED_AUDIO_FORMAT');
  const b64Raw = audio.data;
  if (typeof b64Raw !== 'string' || !b64Raw.length || b64Raw.startsWith('data:')) fail('INVALID_AUDIO_DATA');
  const b64: string = b64Raw as string;
  const cacheKey = `data:${mimeType};base64,${b64}`;
  const cached = lookupValidatedCache(decodedCache, cacheKey, 'audio');
  if (cached && cached.mimeType === mimeType) {
    return { kind: 'audio', mimeType, format: rawFormat, data: cached.data, base64: b64 };
  }
  const bytes = decodeStrictBase64(b64, 'INVALID_AUDIO_DATA', 'MEDIA_TOO_LARGE');
  const decoded = decodeMediaBytes(bytes, mimeType);
  const store = decodedCache && typeof decodedCache === 'object' ? validatedImageCaches.get(decodedCache) : undefined;
  if (store) {
    const record = Object.freeze({ kind: 'audio', mimeType: decoded.mimeType, data: decoded.data, url: cacheKey });
    store.set(cacheKey, record);
  }
  return { kind: 'audio', mimeType: decoded.mimeType, format: rawFormat, data: decoded.data, base64: b64 };
}
export function normalizeAudioInput(inputAudio: unknown, decodedCache?: unknown): { data: string; format: string } {
  const decoded = decodeAudioInput(inputAudio, decodedCache);
  return { data: decoded.base64, format: decoded.format };
}
export function decodeVideoDataUrl(urlInput: unknown, decodedCache?: unknown): DecodedVideoDataUrl {
  if (typeof urlInput !== 'string') fail('INVALID_VIDEO_URL');
  const url: string = urlInput as string;
  if (!url.startsWith('data:')) fail('UNSUPPORTED_VIDEO_URL');
  if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('MEDIA_TOO_LARGE', 413);
  const cached = lookupValidatedCache(decodedCache, url, 'video');
  if (cached) {
    return { kind: 'video', mimeType: cached.mimeType, data: cached.data, url: cached.url };
  }
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
  if (!match) fail('INVALID_VIDEO_DATA_URL');
  const rawMime = (match?.[1] ?? '').toLowerCase();
  const mimeType: string = Object.hasOwn(VIDEO_MIME_ALIASES, rawMime) ? VIDEO_MIME_ALIASES[rawMime] as string : '';
  if (!mimeType) fail('UNSUPPORTED_VIDEO_FORMAT');
  const b64: string = match?.[2] ?? '';
  const canonicalUrl = `data:${mimeType};base64,${b64}`;
  const canonicalCached = canonicalUrl !== url ? lookupValidatedCache(decodedCache, canonicalUrl, 'video') : null;
  if (canonicalCached) {
    return { kind: 'video', mimeType: canonicalCached.mimeType, data: canonicalCached.data, url: canonicalCached.url };
  }
  const bytes = decodeStrictBase64(b64, 'INVALID_VIDEO_DATA_URL', 'MEDIA_TOO_LARGE');
  const decoded = decodeMediaBytes(bytes, mimeType);
  const store = decodedCache && typeof decodedCache === 'object' ? validatedImageCaches.get(decodedCache) : undefined;
  if (store) {
    const record = Object.freeze({ kind: 'video', mimeType: decoded.mimeType, data: decoded.data, url: canonicalUrl });
    if (url.length === canonicalUrl.length) store.set(url, record);
    store.set(canonicalUrl, record);
  }
  return { kind: 'video', mimeType: decoded.mimeType, data: decoded.data, url: canonicalUrl };
}
export function normalizeVideoUrl(url: unknown, decodedCache?: unknown): string {
  return decodeVideoDataUrl(url, decodedCache).url;
}
export function decodeDocumentDataUrl(urlInput: unknown, decodedCache?: unknown): DecodedDocumentDataUrl {
  if (typeof urlInput !== 'string') fail('INVALID_DOCUMENT_URL');
  const url: string = urlInput as string;
  if (!url.startsWith('data:')) fail('UNSUPPORTED_DOCUMENT_URL');
  if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('MEDIA_TOO_LARGE', 413);
  const cached = lookupValidatedCache(decodedCache, url, 'document');
  if (cached) {
    return { kind: 'document', mimeType: cached.mimeType, data: cached.data, url: cached.url };
  }
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
  if (!match) fail('INVALID_DOCUMENT_DATA_URL');
  const mimeType = (match?.[1] ?? '').toLowerCase();
  if (mimeType !== 'application/pdf') fail('UNSUPPORTED_DOCUMENT_FORMAT');
  const b64: string = match?.[2] ?? '';
  const canonicalUrl = `data:${mimeType};base64,${b64}`;
  const canonicalCached = canonicalUrl !== url ? lookupValidatedCache(decodedCache, canonicalUrl, 'document') : null;
  if (canonicalCached) {
    return { kind: 'document', mimeType: canonicalCached.mimeType, data: canonicalCached.data, url: canonicalCached.url };
  }
  const bytes = decodeStrictBase64(b64, 'INVALID_DOCUMENT_DATA_URL', 'MEDIA_TOO_LARGE');
  const decoded = decodeMediaBytes(bytes, mimeType);
  const store = decodedCache && typeof decodedCache === 'object' ? validatedImageCaches.get(decodedCache) : undefined;
  if (store) {
    const record = Object.freeze({ kind: 'document', mimeType: decoded.mimeType, data: decoded.data, url: canonicalUrl });
    if (url.length === canonicalUrl.length) store.set(url, record);
    store.set(canonicalUrl, record);
  }
  return { kind: 'document', mimeType: decoded.mimeType, data: decoded.data, url: canonicalUrl };
}
export function normalizeDocumentFile(file: unknown, decodedCache?: unknown): { file_data: string; filename?: string } {
  if (!file || typeof file !== 'object' || Array.isArray(file)) fail('INVALID_DOCUMENT_URL');
  const fileRecord = file as Record<string, unknown>;
  const decoded = decodeDocumentDataUrl(fileRecord.file_data, decodedCache);
  let filename: string | undefined;
  if (fileRecord.filename !== undefined) {
    if (
      typeof fileRecord.filename !== 'string' ||
      !fileRecord.filename.trim() ||
      Buffer.byteLength(fileRecord.filename, 'utf8') > 255 ||
      hasControlChars(fileRecord.filename) ||
      !fileRecord.filename.isWellFormed()
    ) {
      fail('INVALID_DOCUMENT_FILENAME');
    }
    filename = (fileRecord.filename as string).trim();
  }
  return { file_data: decoded.url, ...(filename ? { filename } : {}) };
}
const SUPPORTED_IMAGE_DETAIL_SET = new Set(['auto', 'high', 'low']);
export function isSupportedImageDetail(detail: unknown): boolean {
  return detail === undefined || (typeof detail === 'string' && SUPPORTED_IMAGE_DETAIL_SET.has(detail));
}
export function normalizeImageUrl(url: unknown, detail: unknown, decodedCache?: unknown): string {
  if (!isSupportedImageDetail(detail)) fail('UNSUPPORTED_IMAGE_DETAIL');
  if (typeof url === 'string' && /^https?:/i.test(url)) return parseRemoteImageUrl(url).href;
  const cached = lookupValidatedCache(decodedCache, url);
  if (cached) return cached.url;
  const store = decodedCache && typeof decodedCache === 'object' ? validatedImageCaches.get(decodedCache) : undefined;
  const decoded = decodeImageDataUrl(url);
  if (store) storeValidatedImageRecord(store, url as string, decoded);
  return decoded.url;
}
export function resolveMaxImages(maxImages: number | null | undefined): number {
  if (maxImages === undefined || maxImages === null || maxImages === 0) return MAX_IMAGES;
  if (!Number.isSafeInteger(maxImages) || maxImages < 1 || maxImages > MAX_IMAGES) {
    throw new RangeError(`Invalid maxImages: expected integer 0..${String(MAX_IMAGES)}`);
  }
  return maxImages;
}
export type CollectInputMessage = {
  role?: unknown;
  content?: unknown;
  tool_calls?: unknown;
  tool_call_id?: unknown;
  [key: string]: unknown;
};
export type DecodedCollectable = {
  kind?: string | undefined;
  data?: Buffer | undefined;
  mimeType?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  url?: string | undefined;
  [key: string]: unknown;
};
export type CollectedImage = {
  kind: string;
  data?: Buffer | undefined;
  mimeType?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  url?: string | undefined;
  [key: string]: unknown;
};

// 输入：附件类型、1 起始序号、MIME；输出：文本占位符；预期：全量提示词与增量续写共用同一格式。
export function formatAttachmentMarker(kind: string, index: number, mimeType: unknown): string {
  const extension = (typeof mimeType === 'string' && Object.hasOwn(NATIVE_ATTACHMENT_EXTENSIONS, mimeType)) ? NATIVE_ATTACHMENT_EXTENSIONS[mimeType] as string : kind;
  return `\n[Attached user ${kind} ${String(index)}: ${kind}-${String(index)}.${extension}]\n`;
}
export function collectImageInputs(messages: CollectInputMessage[], resolvedImages?: readonly DecodedCollectable[] | null, decodedCache?: unknown, maxImages: number | null | undefined = MAX_IMAGES): { messages: CollectInputMessage[]; images: CollectedImage[] } {
  const limit = resolveMaxImages(maxImages);
  let total = 0;
  const images: CollectedImage[] = [], transcript = messages.map((message: CollectInputMessage): CollectInputMessage => {
    if (!Array.isArray(message.content)) return message;
    const content = (message.content as unknown[]).map((partRaw: unknown): unknown => {
      const part = partRaw as Record<string, unknown>;
      if (part.type === 'text') return part.text;
      if (part.type !== 'image_url' && part.type !== 'input_audio' && part.type !== 'video_url' && part.type !== 'file') fail('UNSUPPORTED_CONTENT_TYPE');
      if (message.role !== 'user') fail(part.type === 'image_url' ? 'UNSUPPORTED_IMAGE_ROLE' : 'UNSUPPORTED_MEDIA_ROLE');
      if (images.length >= limit) fail('IMAGE_COUNT_EXCEEDED', 413);
      let decoded: DecodedCollectable;
      if (resolvedImages) {
        decoded = resolvedImages[images.length] as DecodedCollectable;
      } else if (part.type === 'image_url') {
        const url = (part.image_url as Record<string, unknown> | undefined)?.url;
        decoded = /^https?:/i.test(url as string) ? { kind: 'image', url: parseRemoteImageUrl(url).href } : (lookupValidatedCache(decodedCache, url) ?? decodeImageDataUrl(url));
      } else if (part.type === 'input_audio') {
        decoded = decodeAudioInput(part.input_audio, decodedCache);
      } else if (part.type === 'video_url') {
        decoded = decodeVideoDataUrl((part.video_url as Record<string, unknown> | undefined)?.url, decodedCache);
      } else {
        decoded = decodeDocumentDataUrl((part.file as Record<string, unknown> | undefined)?.file_data, decodedCache);
      }
      const { data, mimeType, width, height } = decoded;
      const kind: string = decoded.kind ?? attachmentKindForMime(mimeType) ?? 'image';
      if ((total += (data?.length ?? 0)) > MAX_TOTAL_IMAGE_BYTES) fail('IMAGES_TOO_LARGE', 413);
      images.push((data ? { kind, data, mimeType, ...(width !== undefined ? { width, height } : {}) } : { kind, ...decoded }) as CollectedImage);
      return formatAttachmentMarker(kind, images.length, mimeType);
    }).join('');
    return { ...message, content };
  });
  return { messages: transcript, images };
}
