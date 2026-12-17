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
  decodeDataUrl: (url: string) => { url: string };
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

// 输入：上游实现；输出：本地类型视图；预期：运行时函数不变，仅收紧签名并隔离 src 类型演进。
const decodeImageDataUrl = decodeImageDataUrlImpl as (url: string) => { data: Buffer; url: string };
const decodeDocumentDataUrl = decodeDocumentDataUrlImpl as (url: string, cache?: unknown) => { data: Buffer; url: string };
const decodeImageBytes = decodeImageBytesImpl as (bytes: Buffer, mimeType: string) => unknown;
const decodeMediaBytes = decodeMediaBytesImpl as (bytes: Buffer, mimeType: string) => unknown;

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

// 输入：本地路径与字节预算；输出：文件字节；预期：拒绝符号链接/非普通文件并有界读取。
export function readLocalImageBounded(filePath: string, byteBudget: AttachmentByteBudget | null = null): Buffer {
  const resolved = path.resolve(filePath);
  rejectSymlinkPath(filePath, resolved);
  // Use O_NONBLOCK alongside O_NOFOLLOW so a FIFO path cannot stall the event loop before fstatSync rejects it.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd: number;
  try {
    fd = fs.openSync(resolved, flags);
  } catch (err) {
    throw Object.assign(new Error(`Image file not found or symlink refused: ${filePath}`), {
      code: 'INVALID_IMAGE_PATH',
      cause: err,
    });
  }
  try {
    const stat = fs.fstatSync(fd);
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
    if (byteBudget && byteBudget.usedBytes + stat.size > byteBudget.maxTotalBytes) {
      throw Object.assign(
        new Error(`Total attachments size exceeds maximum budget (${String(byteBudget.maxTotalBytes)} bytes)`),
        { code: 'IMAGES_TOO_LARGE', status: 413 },
      );
    }
    // Bounded read directly from the validated fd to prevent TOCTOU swaps/growth.
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error(`Image file exceeds maximum size (${String(MAX_IMAGE_BYTES)} bytes)`), {
          code: 'IMAGE_TOO_LARGE',
        });
      }
      if (byteBudget && byteBudget.usedBytes + total > byteBudget.maxTotalBytes) {
        throw Object.assign(
          new Error(`Total attachments size exceeds maximum budget (${String(byteBudget.maxTotalBytes)} bytes)`),
          { code: 'IMAGES_TOO_LARGE', status: 413 },
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (total === 0) {
      throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
    }
    return Buffer.concat(chunks, total);
  } finally {
    bestEffort(() => { fs.closeSync(fd); });
  }
}

// 输入：本地路径与字节预算；输出：文件字节；预期：异步版本语义与同步版一致。
export async function readLocalImageBoundedAsync(filePath: string, byteBudget: AttachmentByteBudget | null = null): Promise<Buffer> {
  const resolved = path.resolve(filePath);
  rejectSymlinkPath(filePath, resolved);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(resolved, flags);
  } catch (err) {
    throw Object.assign(new Error(`Image file not found or symlink refused: ${filePath}`), {
      code: 'INVALID_IMAGE_PATH',
      cause: err,
    });
  }
  try {
    const stat = await handle.stat();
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
    if (byteBudget && byteBudget.usedBytes + stat.size > byteBudget.maxTotalBytes) {
      throw Object.assign(
        new Error(`Total attachments size exceeds maximum budget (${String(byteBudget.maxTotalBytes)} bytes)`),
        { code: 'IMAGES_TOO_LARGE', status: 413 },
      );
    }
    // Bounded read directly from the validated FileHandle to prevent TOCTOU swaps/growth.
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error(`Image file exceeds maximum size (${String(MAX_IMAGE_BYTES)} bytes)`), {
          code: 'IMAGE_TOO_LARGE',
        });
      }
      if (byteBudget && byteBudget.usedBytes + total > byteBudget.maxTotalBytes) {
        throw Object.assign(
          new Error(`Total attachments size exceeds maximum budget (${String(byteBudget.maxTotalBytes)} bytes)`),
          { code: 'IMAGES_TOO_LARGE', status: 413 },
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    if (total === 0) {
      throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// 输入：未知 images 值；输出：条目数组或 null；预期：undefined 返回 null、超量抛错。
function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

export function validateImageEntryList(images: unknown, { maxImages = MAX_MCP_TOOL_IMAGES }: { maxImages?: number | undefined } = {}): unknown[] | null {
  if (images === undefined) return null;
  if (!isUnknownArray(images)) {
    throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (images.length > maxImages) {
    throw Object.assign(new Error(`Too many images (max ${String(maxImages)})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  return images;
}

// 输入：单个图片条目；输出：kind 与trim 后的值；预期：path/url 恰有其一。
export function parseImageEntry(item: unknown): MediaEntryKind {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw Object.assign(new Error('Each image entry must be an object with `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  const rec = item as Record<string, unknown>;
  const pathVal: unknown = rec.path;
  const urlVal: unknown = rec.url;
  const hasPath = typeof pathVal === 'string' && pathVal.trim().length > 0;
  const hasUrl = typeof urlVal === 'string' && urlVal.trim().length > 0;
  if (hasPath === hasUrl) {
    throw Object.assign(new Error('Each image entry must specify exactly one of `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  if (hasUrl) return { kind: 'url', value: typeof urlVal === 'string' ? urlVal.trim() : '' };
  return { kind: 'path', value: typeof pathVal === 'string' ? pathVal.trim() : '' };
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

// 输入：图片条目与缓存/预算；输出：Chat 图片部件；预期：内联与本地路径统一转 data URL/缓存 URL。
export function loadLocalOrInlineImageParts(
  images: unknown,
  { imageCache, byteBudget }: { imageCache?: ValidatedImageCache | null | undefined; byteBudget?: AttachmentByteBudget | null | undefined } = {},
): McpContentPart[] {
  const list = validateImageEntryList(images);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts: McpContentPart[] = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeImageDataUrl(entry.value);
      consumeAttachmentBytes(budget, decoded.data.length);
      const url = imageCache ? imageCache.decodeDataUrl(decoded.url).url : decoded.url;
      parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
      continue;
    }
    const bytes = readLocalImageBounded(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const mimeType = detectImageMime(bytes, entry.value);
    const url = imageCache
      ? imageCache.encodeBytes(bytes, mimeType).url
      : (decodeImageBytes(bytes, mimeType), `data:${mimeType};base64,${bytes.toString('base64')}`);
    parts.push({
      type: 'image_url',
      image_url: { url, detail: 'auto' },
    });
  }
  return parts;
}

// 输入：图片条目与缓存/预算；输出：Chat 图片部件；预期：异步版本语义与同步版一致。
export async function loadLocalOrInlineImagePartsAsync(
  images: unknown,
  { imageCache, byteBudget }: { imageCache?: ValidatedImageCache | null | undefined; byteBudget?: AttachmentByteBudget | null | undefined } = {},
): Promise<McpContentPart[]> {
  const list = validateImageEntryList(images);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts: McpContentPart[] = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeImageDataUrl(entry.value);
      consumeAttachmentBytes(budget, decoded.data.length);
      const url = imageCache ? imageCache.decodeDataUrl(decoded.url).url : decoded.url;
      parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
      continue;
    }
    const bytes = await readLocalImageBoundedAsync(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const mimeType = detectImageMime(bytes, entry.value);
    const url = imageCache
      ? imageCache.encodeBytes(bytes, mimeType).url
      : (decodeImageBytes(bytes, mimeType), `data:${mimeType};base64,${bytes.toString('base64')}`);
    parts.push({
      type: 'image_url',
      image_url: { url, detail: 'auto' },
    });
  }
  return parts;
}

// 输入：未知 documents 值；输出：条目数组或 null；预期：undefined 返回 null、超量抛错。
export function validateDocumentEntryList(documents: unknown, { maxDocuments = MAX_MCP_TOOL_IMAGES }: { maxDocuments?: number | undefined } = {}): unknown[] | null {
  if (documents === undefined) return null;
  if (!isUnknownArray(documents)) {
    throw Object.assign(new Error('`documents` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (documents.length > maxDocuments) {
    throw Object.assign(new Error(`Too many documents (max ${String(maxDocuments)})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  return documents;
}

// 输入：单个文档条目；输出：kind 与 trim 后的值；预期：path/url 恰有其一。
export function parseDocumentEntry(item: unknown): MediaEntryKind {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw Object.assign(new Error('Each document entry must be an object with `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  const rec = item as Record<string, unknown>;
  const pathVal: unknown = rec.path;
  const urlVal: unknown = rec.url;
  const hasPath = typeof pathVal === 'string' && pathVal.trim().length > 0;
  const hasUrl = typeof urlVal === 'string' && urlVal.trim().length > 0;
  if (hasPath === hasUrl) {
    throw Object.assign(new Error('Each document entry must specify exactly one of `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  if (hasUrl) return { kind: 'url', value: typeof urlVal === 'string' ? urlVal.trim() : '' };
  return { kind: 'path', value: typeof pathVal === 'string' ? pathVal.trim() : '' };
}

// 输入：文档条目与缓存/预算；输出：Chat 文件部件；预期：PDF 内联与本地路径统一处理。
export function loadLocalOrInlineDocumentParts(
  documents: unknown,
  { imageCache, byteBudget }: { imageCache?: ValidatedImageCache | null | undefined; byteBudget?: AttachmentByteBudget | null | undefined } = {},
): McpContentPart[] {
  const list = validateDocumentEntryList(documents);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts: McpContentPart[] = [];
  for (const item of list) {
    const entry = parseDocumentEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeDocumentDataUrl(entry.value, imageCache);
      consumeAttachmentBytes(budget, decoded.data.length);
      parts.push({ type: 'file', file: { file_data: decoded.url } });
      continue;
    }
    const bytes = readLocalImageBounded(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const url = imageCache
      ? imageCache.encodeDocumentBytes(bytes, 'application/pdf').url
      : (decodeMediaBytes(bytes, 'application/pdf'), `data:application/pdf;base64,${bytes.toString('base64')}`);
    parts.push({ type: 'file', file: { file_data: url } });
  }
  return parts;
}

// 输入：文档条目与缓存/预算；输出：Chat 文件部件；预期：异步版本语义与同步版一致。
export async function loadLocalOrInlineDocumentPartsAsync(
  documents: unknown,
  { imageCache, byteBudget }: { imageCache?: ValidatedImageCache | null | undefined; byteBudget?: AttachmentByteBudget | null | undefined } = {},
): Promise<McpContentPart[]> {
  const list = validateDocumentEntryList(documents);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts: McpContentPart[] = [];
  for (const item of list) {
    const entry = parseDocumentEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeDocumentDataUrl(entry.value, imageCache);
      consumeAttachmentBytes(budget, decoded.data.length);
      parts.push({ type: 'file', file: { file_data: decoded.url } });
      continue;
    }
    const bytes = await readLocalImageBoundedAsync(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const url = imageCache
      ? imageCache.encodeDocumentBytes(bytes, 'application/pdf').url
      : (decodeMediaBytes(bytes, 'application/pdf'), `data:application/pdf;base64,${bytes.toString('base64')}`);
    parts.push({ type: 'file', file: { file_data: url } });
  }
  return parts;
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
  const ext = NATIVE_ATTACHMENT_EXTENSIONS[mimeType] || 'bin';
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
