import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { NATIVE_ATTACHMENT_EXTENSIONS } from '../../native-wire/robin-current.ts';
import {
  decodeDocumentDataUrl as decodeDocumentDataUrlImpl,
  decodeImageBytes as decodeImageBytesImpl,
  decodeImageDataUrl as decodeImageDataUrlImpl,
  decodeMediaBytes as decodeMediaBytesImpl,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
} from '../../src/image-input.ts';
import { MAX_MCP_TOOL_IMAGES } from '../../src/gateway/mcp-core.ts';
import { bestEffort } from '../../src/best-effort.ts';

// 输入：附件字节预算；输出：累计消费视图；预期：usedBytes 只增不减。
export interface AttachmentByteBudget {
  usedBytes: number;
  maxTotalBytes: number;
}

// 输入：图片/文档条目；输出：解析后的种类与值；预期：path/url 恰有其一。
export type MediaEntryKind = { kind: 'url'; value: string } | { kind: 'path'; value: string };

// 输入：已验证图片缓存；输出：data URL 视图；预期：size 为当前条目数。
export type ValidatedImageCache = {
  decodeDataUrl: (url: string) => { url: string; data?: Buffer | undefined };
  encodeBytes: (bytes: Buffer, mimeType: string) => { url: string };
  encodeDocumentBytes: (bytes: Buffer, mimeType: string) => { url: string };
  readonly size: number;
  [key: string]: unknown;
}

// 输入：本地/内联附件；输出：Chat 内容部件；预期：图片与文件部件形态互不混淆。
export interface McpContentPart {
  type: string;
  image_url?: { url: string; detail: string } | undefined;
  file?: { file_data: string } | undefined;
  [key: string]: unknown;
}

interface AttachmentLoadOptions {
  imageCache?: ValidatedImageCache | null | undefined;
  byteBudget?: AttachmentByteBudget | null | undefined;
}

interface MediaPartAdapter {
  validateList: (entries: unknown) => unknown[] | null;
  parseEntry: (item: unknown) => MediaEntryKind;
  buildInlinePart: (urlValue: string, budget: AttachmentByteBudget, imageCache?: ValidatedImageCache | null) => McpContentPart;
  buildLocalPart: (bytes: Buffer, filePath: string, budget: AttachmentByteBudget, imageCache?: ValidatedImageCache | null) => McpContentPart;
}

// 输入：上游实现；输出：本地类型视图；预期：运行时函数不变，仅收紧签名并隔离 src 类型演进。
const decodeImageDataUrl = decodeImageDataUrlImpl as (url: string) => { data: Buffer; url: string };
const decodeDocumentDataUrl = decodeDocumentDataUrlImpl as (url: string, cache?: unknown) => { data: Buffer; url: string };
const decodeImageBytes = decodeImageBytesImpl as (bytes: Buffer, mimeType: string) => { data: Buffer };
const decodeMediaBytes = decodeMediaBytesImpl as (bytes: Buffer, mimeType: string) => unknown;

// Use O_NONBLOCK alongside O_NOFOLLOW so a FIFO path cannot stall the event loop before fstat rejects it.
const LOCAL_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);

// 输入：字节与可选路径；输出：MIME 类型；预期：魔数优先、扩展名兜底，否则抛错。
export function detectImageMime(bytes: Buffer, filePath: string | null | undefined): string {
  if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    (bytes.toString('latin1', 0, 6) === 'GIF87a' || bytes.toString('latin1', 0, 6) === 'GIF89a')
  ) {
    return 'image/gif';
  }
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  throw Object.assign(new Error('Unsupported image format; only PNG, JPEG, WebP, and GIF are supported.'), {
    code: 'UNSUPPORTED_IMAGE_FORMAT',
  });
}

// 输入：本地路径；输出：符号链接时抛出；预期：Windows 无 O_NOFOLLOW 时仍显式拒绝符号链接。
function rejectSymlinkPath(filePath: string, resolved: string): void {
  if (process.platform !== "win32") return;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    throw Object.assign(new Error(`Image file not found or symlink refused: ${filePath}`), {
      code: "INVALID_IMAGE_PATH",
    });
  }
}

function prepareLocalImageRead(filePath: string): string {
  const resolved = path.resolve(filePath);
  rejectSymlinkPath(filePath, resolved);
  return resolved;
}

function openLocalImageError(filePath: string, cause: unknown): Error {
  return Object.assign(new Error(`Image file not found or symlink refused: ${filePath}`), {
    code: 'INVALID_IMAGE_PATH',
    cause,
  });
}

function assertWithinAttachmentBudget(byteBudget: AttachmentByteBudget | null, extraBytes: number): void {
  if (byteBudget && byteBudget.usedBytes + extraBytes > byteBudget.maxTotalBytes) {
    throw Object.assign(
      new Error(`Total attachments size exceeds maximum budget (${String(byteBudget.maxTotalBytes)} bytes)`),
      { code: 'IMAGES_TOO_LARGE', status: 413 },
    );
  }
}

function assertLocalImageStat(stat: fs.Stats, filePath: string, byteBudget: AttachmentByteBudget | null): void {
  if (!stat.isFile()) {
    throw Object.assign(new Error(`Image path is not a regular file: ${filePath}`), {
      code: 'INVALID_IMAGE_PATH',
    });
  }
  if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
    throw Object.assign(new Error(`Image file size must be between 1 byte and ${String(MAX_IMAGE_BYTES)} bytes`), {
      code: 'IMAGE_TOO_LARGE',
    });
  }
  assertWithinAttachmentBudget(byteBudget, stat.size);
}

function createBoundedChunkCollector(byteBudget: AttachmentByteBudget | null, initialChunk?: Buffer) {
  const chunks: Buffer[] = initialChunk ? [initialChunk] : [];
  let total = initialChunk ? initialChunk.length : 0;
  return {
    push(buf: Buffer, bytesRead: number): void {
      total += bytesRead;
      if (total > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error(`Image file exceeds maximum size (${String(MAX_IMAGE_BYTES)} bytes)`), {
          code: 'IMAGE_TOO_LARGE',
        });
      }
      assertWithinAttachmentBudget(byteBudget, total);
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    },
    finish(): Buffer {
      if (total === 0) {
        throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
      }
      return Buffer.concat(chunks, total);
    },
  };
}

// 输入：本地路径与字节预算；输出：文件字节；预期：拒绝符号链接/非普通文件并有界读取。
export function readLocalImageBounded(filePath: string, byteBudget: AttachmentByteBudget | null = null): Buffer {
  const resolved = prepareLocalImageRead(filePath);
  let fd: number;
  try {
    fd = fs.openSync(resolved, LOCAL_READ_FLAGS);
  } catch (err) {
    throw openLocalImageError(filePath, err);
  }
  try {
    const stat = fs.fstatSync(fd);
    assertLocalImageStat(stat, filePath, byteBudget);
    // Pre-allocate exact stat.size buffer for regular files and perform a 1-byte trailing read for TOCTOU growth protection.
    const target = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < target.length) {
      const n = fs.readSync(fd, target, offset, target.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset === 0) {
      throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
    }
    if (offset < target.length) {
      return target.subarray(0, offset);
    }
    const probe = Buffer.allocUnsafe(1);
    const extra = fs.readSync(fd, probe, 0, 1, null);
    if (extra === 0) {
      return target;
    }
    const collector = createBoundedChunkCollector(byteBudget, target);
    collector.push(probe, extra);
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      collector.push(buf, n);
    }
    return collector.finish();
  } finally {
    bestEffort(() => { fs.closeSync(fd); });
  }
}

// 输入：本地路径与字节预算；输出：文件字节；预期：异步版本语义与同步版一致。
export async function readLocalImageBoundedAsync(filePath: string, byteBudget: AttachmentByteBudget | null = null): Promise<Buffer> {
  const resolved = prepareLocalImageRead(filePath);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(resolved, LOCAL_READ_FLAGS);
  } catch (err) {
    throw openLocalImageError(filePath, err);
  }
  try {
    const stat = await handle.stat();
    assertLocalImageStat(stat, filePath, byteBudget);
    // Pre-allocate exact stat.size buffer for regular files and perform a 1-byte trailing read for TOCTOU growth protection.
    const target = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < target.length) {
      const { bytesRead } = await handle.read(target, offset, target.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset === 0) {
      throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
    }
    if (offset < target.length) {
      return target.subarray(0, offset);
    }
    const probe = Buffer.allocUnsafe(1);
    const { bytesRead: extra } = await handle.read(probe, 0, 1, null);
    if (extra === 0) {
      return target;
    }
    const collector = createBoundedChunkCollector(byteBudget, target);
    collector.push(probe, extra);
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      collector.push(buf, bytesRead);
    }
    return collector.finish();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function validateMediaEntryList(entries: unknown, kindPlural: 'images' | 'documents', maxCount: number): unknown[] | null {
  if (entries === undefined) return null;
  if (!isUnknownArray(entries)) {
    throw Object.assign(new Error(`\`${kindPlural}\` must be an array`), { code: 'INVALID_ARGUMENTS' });
  }
  if (entries.length > maxCount) {
    throw Object.assign(new Error(`Too many ${kindPlural} (max ${String(maxCount)})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  return entries;
}

function parseMediaEntry(item: unknown, kindSingular: 'image' | 'document'): MediaEntryKind {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw Object.assign(new Error(`Each ${kindSingular} entry must be an object with \`path\` or \`url\``), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  const rec = item as Record<string, unknown>;
  const pathVal: unknown = rec.path;
  const urlVal: unknown = rec.url;
  const hasPath = typeof pathVal === 'string' && pathVal.trim().length > 0;
  const hasUrl = typeof urlVal === 'string' && urlVal.trim().length > 0;
  if (hasPath === hasUrl) {
    throw Object.assign(new Error(`Each ${kindSingular} entry must specify exactly one of \`path\` or \`url\``), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  if (hasUrl) return { kind: 'url', value: typeof urlVal === 'string' ? urlVal.trim() : '' };
  return { kind: 'path', value: typeof pathVal === 'string' ? pathVal.trim() : '' };
}

// 输入：未知 images 值；输出：条目数组或 null；预期：undefined 返回 null、超量抛错。
export function validateImageEntryList(images: unknown, { maxImages = MAX_MCP_TOOL_IMAGES }: { maxImages?: number | undefined } = {}): unknown[] | null {
  return validateMediaEntryList(images, 'images', maxImages);
}

// 输入：单个图片条目；输出：kind 与 trim 后的值；预期：path/url 恰有其一。
export function parseImageEntry(item: unknown): MediaEntryKind {
  return parseMediaEntry(item, 'image');
}

// 输入：总额上限；输出：预算对象；预期：初始已用 0。
export function createAttachmentByteBudget(maxTotalBytes: number = MAX_TOTAL_IMAGE_BYTES): AttachmentByteBudget {
  return { usedBytes: 0, maxTotalBytes };
}

// 输入：预算、字节数与标签；输出：无；预期：超预算抛 IMAGES_TOO_LARGE。
export function consumeAttachmentBytes(budget: AttachmentByteBudget | null | undefined, bytes: number, label: string = 'attachments'): void {
  if (!budget) return;
  budget.usedBytes += bytes;
  if (budget.usedBytes > budget.maxTotalBytes) {
    throw Object.assign(
      new Error(`Total ${label} size exceeds maximum budget (${String(budget.maxTotalBytes)} bytes)`),
      { code: 'IMAGES_TOO_LARGE', status: 413 },
    );
  }
}

function loadMediaPartsSync(entries: unknown, { imageCache, byteBudget }: AttachmentLoadOptions, adapter: MediaPartAdapter): McpContentPart[] {
  const list = adapter.validateList(entries);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts: McpContentPart[] = [];
  for (const item of list) {
    const entry = adapter.parseEntry(item);
    if (entry.kind === 'url') {
      parts.push(adapter.buildInlinePart(entry.value, budget, imageCache));
      continue;
    }
    const bytes = readLocalImageBounded(entry.value, budget);
    parts.push(adapter.buildLocalPart(bytes, entry.value, budget, imageCache));
  }
  return parts;
}

async function loadMediaPartsAsync(entries: unknown, { imageCache, byteBudget }: AttachmentLoadOptions, adapter: MediaPartAdapter): Promise<McpContentPart[]> {
  const list = adapter.validateList(entries);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts: McpContentPart[] = [];
  for (const item of list) {
    const entry = adapter.parseEntry(item);
    if (entry.kind === 'url') {
      parts.push(adapter.buildInlinePart(entry.value, budget, imageCache));
      continue;
    }
    const bytes = await readLocalImageBoundedAsync(entry.value, budget);
    parts.push(adapter.buildLocalPart(bytes, entry.value, budget, imageCache));
  }
  return parts;
}

function decodedDataUrlByteLength(url: string): number {
  const comma = url.indexOf(',');
  if (comma < 0) return Buffer.byteLength(url, 'utf8');
  const b64Len = url.length - comma - 1;
  if (b64Len <= 0) return 0;
  const pad = url.charCodeAt(url.length - 1) === 61
    ? (b64Len >= 2 && url.charCodeAt(url.length - 2) === 61 ? 2 : 1)
    : 0;
  return Math.max(0, Math.floor((b64Len * 3) / 4) - pad);
}

const IMAGE_PART_ADAPTER: MediaPartAdapter = {
  validateList: (entries) => validateImageEntryList(entries),
  parseEntry: parseImageEntry,
  buildInlinePart(urlValue, budget, imageCache) {
    if (imageCache) {
      const cached = imageCache.decodeDataUrl(urlValue);
      const byteLength = Buffer.isBuffer(cached.data)
        ? cached.data.length
        : decodedDataUrlByteLength(cached.url);
      consumeAttachmentBytes(budget, byteLength);
      return { type: 'image_url', image_url: { url: cached.url, detail: 'auto' } };
    }
    const decoded = decodeImageDataUrl(urlValue);
    consumeAttachmentBytes(budget, decoded.data.length);
    return { type: 'image_url', image_url: { url: decoded.url, detail: 'auto' } };
  },
  buildLocalPart(bytes, filePath, budget, imageCache) {
    consumeAttachmentBytes(budget, bytes.length);
    const mimeType = detectImageMime(bytes, filePath);
    const url = imageCache
      ? imageCache.encodeBytes(bytes, mimeType).url
      : `data:${mimeType};base64,${decodeImageBytes(bytes, mimeType).data.toString('base64')}`;
    return { type: 'image_url', image_url: { url, detail: 'auto' } };
  },
};

const DOCUMENT_PART_ADAPTER: MediaPartAdapter = {
  validateList: (entries) => validateDocumentEntryList(entries),
  parseEntry: parseDocumentEntry,
  buildInlinePart(urlValue, budget, imageCache) {
    const decoded = decodeDocumentDataUrl(urlValue, imageCache);
    consumeAttachmentBytes(budget, decoded.data.length);
    return { type: 'file', file: { file_data: decoded.url } };
  },
  buildLocalPart(bytes, _filePath, budget, imageCache) {
    consumeAttachmentBytes(budget, bytes.length);
    const url = imageCache
      ? imageCache.encodeDocumentBytes(bytes, 'application/pdf').url
      : (decodeMediaBytes(bytes, 'application/pdf'), `data:application/pdf;base64,${bytes.toString('base64')}`);
    return { type: 'file', file: { file_data: url } };
  },
};

// 输入：图片条目与缓存/预算；输出：Chat 图片部件；预期：内联与本地路径统一转 data URL/缓存 URL。
export function loadLocalOrInlineImageParts(images: unknown, options: AttachmentLoadOptions = {}): McpContentPart[] {
  return loadMediaPartsSync(images, options, IMAGE_PART_ADAPTER);
}

// 输入：图片条目与缓存/预算；输出：Chat 图片部件；预期：异步版本语义与同步版一致。
export async function loadLocalOrInlineImagePartsAsync(images: unknown, options: AttachmentLoadOptions = {}): Promise<McpContentPart[]> {
  return loadMediaPartsAsync(images, options, IMAGE_PART_ADAPTER);
}

// 输入：未知 documents 值；输出：条目数组或 null；预期：undefined 返回 null、超量抛错。
export function validateDocumentEntryList(documents: unknown, { maxDocuments = MAX_MCP_TOOL_IMAGES }: { maxDocuments?: number | undefined } = {}): unknown[] | null {
  return validateMediaEntryList(documents, 'documents', maxDocuments);
}

// 输入：单个文档条目；输出：kind 与 trim 后的值；预期：path/url 恰有其一。
export function parseDocumentEntry(item: unknown): MediaEntryKind {
  return parseMediaEntry(item, 'document');
}

// 输入：文档条目与缓存/预算；输出：Chat 文件部件；预期：PDF 内联与本地路径统一处理。
export function loadLocalOrInlineDocumentParts(documents: unknown, options: AttachmentLoadOptions = {}): McpContentPart[] {
  return loadMediaPartsSync(documents, options, DOCUMENT_PART_ADAPTER);
}

// 输入：文档条目与缓存/预算；输出：Chat 文件部件；预期：异步版本语义与同步版一致。
export async function loadLocalOrInlineDocumentPartsAsync(documents: unknown, options: AttachmentLoadOptions = {}): Promise<McpContentPart[]> {
  return loadMediaPartsAsync(documents, options, DOCUMENT_PART_ADAPTER);
}

// 输入：原始图片条目与上限；输出：URL 字符串或字节对象数组；预期：undefined 原样返回 undefined。
export async function loadReferenceImagesAsync(
  rawImages: unknown,
  maxImages: number,
): Promise<Array<string | { data: Buffer; mimeType: string }> | undefined> {
  if (rawImages === undefined) return undefined;
  const list = validateImageEntryList(rawImages, { maxImages });
  if (!list) return undefined;
  const budget = createAttachmentByteBudget();
  const loaded: Array<string | { data: Buffer; mimeType: string }> = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      loaded.push(entry.value);
    } else {
      const bytes = await readLocalImageBoundedAsync(entry.value, budget);
      consumeAttachmentBytes(budget, bytes.length);
      const mimeType = detectImageMime(bytes, entry.value);
      loaded.push({ data: bytes, mimeType });
    }
  }
  return loaded;
}

export const MAX_INLINE_MCP_IMAGE_BYTES = 512 * 1024;

// 输入：请求输出路径与基准目录；输出：解析后的绝对路径或 null；预期：已存在文件拒绝覆盖。
export function preflightGeneratedImageOutputPath(requestedPath: unknown, baseDir: string = process.cwd()): string | null {
  if (!requestedPath) return null;
  if (typeof requestedPath !== 'string' || requestedPath.includes('\0')) {
    throw Object.assign(new Error('Invalid `output_path`: contains NUL byte'), { code: 'INVALID_OUTPUT_PATH' });
  }
  const targetPath = path.resolve(baseDir, requestedPath);
  const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing) {
    throw Object.assign(
      new Error(`Refusing to overwrite existing file at ${targetPath}; choose a new output_path.`),
      { code: 'OUTPUT_FILE_EXISTS' },
    );
  }
  return targetPath;
}

// 输入：字节、MIME、请求路径与默认目录；输出：落盘路径；预期：O_EXCL 创建、绝不覆盖已有文件。
export async function saveGeneratedMediaFile(
  bytes: Buffer,
  mimeType: string,
  requestedPath: string | null | undefined,
  defaultDir: string,
  {
    filenamePrefix = 'gemini-media',
    createDefaultDirMode = 0o700,
    baseDir = process.cwd(),
    mediaLabel = 'media',
    saveErrorCode = 'MEDIA_SAVE_FAILED',
  }: {
    filenamePrefix?: string | undefined;
    createDefaultDirMode?: number | undefined;
    baseDir?: string | undefined;
    mediaLabel?: string | undefined;
    saveErrorCode?: string | undefined;
  } = {},
): Promise<string> {
  const ext = (typeof mimeType === 'string' && Object.hasOwn(NATIVE_ATTACHMENT_EXTENSIONS, mimeType) ? NATIVE_ATTACHMENT_EXTENSIONS[mimeType] : undefined) || 'bin';
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const nonBlock = fs.constants.O_NONBLOCK || 0;
  // Create-only semantics (O_EXCL) prevent truncating or overwriting existing files,
  // hard-linked files, symlinks, or blocking on special files like FIFOs.
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow | nonBlock;
  let targetPath: string;
  if (requestedPath) {
    if (requestedPath.includes('\0')) {
      throw Object.assign(new Error('Invalid `output_path`: contains NUL byte'), { code: 'INVALID_OUTPUT_PATH' });
    }
    targetPath = path.resolve(baseDir, requestedPath);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  } else {
    await fs.promises.mkdir(defaultDir, { recursive: true, mode: createDefaultDirMode });
    const stamp = Date.now();
    const rand = crypto.randomBytes(4).toString('hex');
    targetPath = path.join(defaultDir, `${filenamePrefix}-${String(stamp)}-${rand}.${ext}`);
  }
  let handle: fs.promises.FileHandle | undefined;
  let created = false;
  let written = false;
  try {
    handle = await fs.promises.open(targetPath, flags, 0o600);
    created = true;
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Output path is not a regular file: ${targetPath}`), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    await handle.writeFile(bytes);
    written = true;
    return targetPath;
  } catch (err) {
    const errView = err as { code?: unknown; message?: unknown } | null;
    if (errView?.code === 'INVALID_OUTPUT_PATH') throw err;
    if (errView?.code === 'EEXIST') {
      throw Object.assign(
        new Error(`Refusing to overwrite existing file at ${targetPath}; choose a new output_path.`),
        { code: 'OUTPUT_FILE_EXISTS', cause: err },
      );
    }
    const message = typeof errView?.message === 'string' && errView.message ? errView.message : 'unknown error';
    throw Object.assign(new Error(`Failed to save generated ${mediaLabel} to ${targetPath}: ${message}`), {
      code: saveErrorCode,
      cause: err,
    });
  } finally {
    if (handle) await handle.close().catch(() => undefined);
    if (created && !written) {
      await fs.promises.unlink(targetPath).catch(() => undefined);
    }
  }
}

// 输入：图片字节、MIME、路径与默认目录；输出：落盘路径；预期：转调通用媒体保存并使用图片错误码。
export async function saveGeneratedImageFile(
  bytes: Buffer,
  mimeType: string,
  requestedPath: string | null | undefined,
  defaultDir: string,
  { filenamePrefix = 'gemini-img', createDefaultDirMode = 0o700, baseDir = process.cwd() }: {
    filenamePrefix?: string | undefined;
    createDefaultDirMode?: number | undefined;
    baseDir?: string | undefined;
  } = {},
): Promise<string> {
  return await saveGeneratedMediaFile(bytes, mimeType, requestedPath, defaultDir, {
    filenamePrefix,
    createDefaultDirMode,
    baseDir,
    mediaLabel: 'image',
    saveErrorCode: 'IMAGE_SAVE_FAILED',
  });
}
