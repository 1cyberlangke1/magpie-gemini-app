import zlib from 'node:zlib';
import { protocolError } from './tool-protocol.ts';

function fail(code: string, status: number = 400): never {
  throw protocolError(code, status);
}
export const MAX_GIF_BLOCKS = 16384;
export const MAX_GIF_SUBBLOCKS = 262144;
const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const OOXML_DOCUMENT_MIME_SET = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);
const TEXT_DOCUMENT_MIME_SET = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'application/json', 'text/html', 'application/xml', 'text/xml',
]);
const ZIP_EOCD_SIG = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
let crcTable: Uint32Array | null = null;
export function jsCrc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = Uint32Array.from({ length: 256 }, (_: unknown, value: number): number => {
      let v = value;
      for (let i = 0; i < 8; i++) v = v & 1 ? (v >>> 1) ^ 0xedb88320 : v >>> 1;
      return v >>> 0;
    });
  }
  let value = 0xffffffff;
  const table = crcTable;
  for (const byte of bytes) value = (table[(value ^ byte) & 255] ?? 0) ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
// Node 22 added zlib.crc32() in 22.2.0 while package.json supports >=22.0.0;
// feature-detect once and keep the standard JS implementation as fallback.
export function createCrc32(zlibModule: { crc32?: unknown } = zlib): (bytes: Uint8Array) => number {
  return typeof zlibModule.crc32 === 'function'
    ? (bytes: Uint8Array): number => (zlibModule.crc32 as (b: Uint8Array) => number)(bytes) >>> 0
    : jsCrc32;
}
const crc32 = createCrc32();
function base64Sextet(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;       // A-Z
  if (code >= 97 && code <= 122) return code - 71;      // a-z
  if (code >= 48 && code <= 57) return code + 4;        // 0-9
  if (code === 43) return 62;                           // +
  if (code === 47) return 63;                           // /
  return -1;
}
export function hasCanonicalBase64Tail(b64: string): boolean {
  const len = b64.length;
  if (!len || (len & 3)) return false;
  if (b64.charCodeAt(len - 1) !== 61) return true;
  if (b64.charCodeAt(len - 2) === 61) {
    const sextet = base64Sextet(b64.charCodeAt(len - 3));
    return sextet >= 0 && (sextet & 0x0f) === 0;
  }
  const sextet = base64Sextet(b64.charCodeAt(len - 2));
  return sextet >= 0 && (sextet & 0x03) === 0;
}
// Structural checks only: the gateway never decompresses or renders caller images.
// Returns [width, height, canonicalEnd] so harmless vendor metadata trailing a
// valid PNG/JPEG/WebP container can be stripped cleanly before canonicalization.
export function imageDimensions(bytes: Buffer, mimeType: string): [number, number, number] {
  const byte = (index: number): number => bytes[index] ?? 0;
  if (mimeType === 'image/png') {
    if (bytes.length < 57 || !bytes.subarray(0, 8).equals(pngMagic) || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') fail('INVALID_IMAGE_BYTES');
    let offset = 8, ended = false, chunks = 0, hasData = false;
    while (offset + 12 <= bytes.length) {
      if (++chunks > 2048) fail('INVALID_IMAGE_BYTES');
      const length = bytes.readUInt32BE(offset), type = bytes.toString('latin1', offset + 4, offset + 8);
      if (!/^[A-Za-z]{4}$/.test(type) || length > bytes.length - offset - 12) fail('INVALID_IMAGE_BYTES');
      if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') fail('UNSUPPORTED_ANIMATED_IMAGE');
      if ((type === 'IHDR' && offset !== 8) || bytes.readUInt32BE(offset + 8 + length) !== crc32(bytes.subarray(offset + 4, offset + 8 + length))) fail('INVALID_IMAGE_BYTES');
      if (type === 'IDAT' && length) hasData = true;
      offset += length + 12;
      if (type === 'IEND') { if (length || !hasData) fail('INVALID_IMAGE_BYTES'); ended = true; break; }
    }
    if (!ended) fail('INVALID_IMAGE_BYTES');
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20), offset];
  }
  if (mimeType === 'image/jpeg') {
    if (bytes.length < 12 || byte(0) !== 255 || byte(1) !== 216) fail('INVALID_IMAGE_BYTES');
    let offset = 2, result: [number, number] | null = null, hasScan = false, segments = 0;
    while (offset + 2 <= bytes.length) {
      if (++segments > 4096) fail('INVALID_IMAGE_BYTES');
      if (byte(offset++) !== 255) fail('INVALID_IMAGE_BYTES');
      while (offset < bytes.length && byte(offset) === 255) offset++;
      if (offset >= bytes.length) fail('INVALID_IMAGE_BYTES');
      const marker = byte(offset++);
      if (marker === 217) {
        if (!result || !hasScan) fail('INVALID_IMAGE_BYTES');
        return [result[0], result[1], offset];
      }
      if (marker === 0 || marker === 216) fail('INVALID_IMAGE_BYTES');
      if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
      if (offset + 2 > bytes.length) fail('INVALID_IMAGE_BYTES');
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || length > bytes.length - offset) fail('INVALID_IMAGE_BYTES');
      if (marker === 218) {
        if (!result || length < 6) fail('INVALID_IMAGE_BYTES');
        offset += length;
        hasScan = true;
        let scanBytes = 0, foundMarker = false;
        while (offset < bytes.length) {
          const idx = bytes.indexOf(255, offset);
          if (idx < 0 || idx + 1 >= bytes.length) fail('INVALID_IMAGE_BYTES');
          scanBytes += idx - offset;
          if (byte(idx + 1) === 0) {
            scanBytes += 2;
            offset = idx + 2;
            continue;
          }
          let next = idx + 1;
          while (next < bytes.length && byte(next) === 255) next++;
          if (next >= bytes.length) fail('INVALID_IMAGE_BYTES');
          const b = byte(next);
          if (b === 0) fail('INVALID_IMAGE_BYTES');
          if (b >= 208 && b <= 215) {
            offset = next + 1;
            continue;
          }
          offset = next - 1;
          foundMarker = true;
          break;
        }
        if (!foundMarker || !scanBytes) fail('INVALID_IMAGE_BYTES');
        continue;
      }
      if (marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204) {
        if (result || length < 8 || !byte(offset + 7) || length !== 8 + 3 * byte(offset + 7)) fail('INVALID_IMAGE_BYTES');
        result = [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
      }
      offset += length;
    }
    fail('INVALID_IMAGE_BYTES');
  }
  if (mimeType === 'image/webp') {
    if (bytes.length < 26 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') fail('INVALID_IMAGE_BYTES');
    const riffEnd = bytes.readUInt32LE(4) + 8;
    if (riffEnd < 26 || riffEnd > bytes.length) fail('INVALID_IMAGE_BYTES');
    let offset = 12, chunks = 0, canvas: [number, number] | undefined, pixels: [number, number] | undefined;
    while (offset + 8 <= riffEnd) {
      if (++chunks > 2048) fail('INVALID_IMAGE_BYTES');
      const kind = bytes.toString('latin1', offset, offset + 4), size = bytes.readUInt32LE(offset + 4), start = offset + 8;
      const next = start + size + (size & 1);
      if (size > riffEnd - start || next > riffEnd) fail('INVALID_IMAGE_BYTES');
      if (kind === 'ANIM' || kind === 'ANMF') fail('UNSUPPORTED_ANIMATED_IMAGE');
      if (kind === 'VP8X') {
        if (offset !== 12 || size !== 10) fail('INVALID_IMAGE_BYTES');
        if (byte(start) & 2) fail('UNSUPPORTED_ANIMATED_IMAGE');
        canvas = [bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1];
      } else if (kind === 'VP8 ' || kind === 'VP8L') {
        if (pixels || (!canvas && offset !== 12)) fail('INVALID_IMAGE_BYTES');
        if (kind === 'VP8 ' && size >= 10 && !(byte(start) & 1) && byte(start + 3) === 157 && byte(start + 4) === 1 && byte(start + 5) === 42) pixels = [bytes.readUInt16LE(start + 6) & 16383, bytes.readUInt16LE(start + 8) & 16383];
        else if (kind === 'VP8L' && size >= 5 && byte(start) === 47) pixels = [1 + byte(start + 1) + ((byte(start + 2) & 63) << 8), 1 + (byte(start + 2) >> 6) + (byte(start + 3) << 2) + ((byte(start + 4) & 15) << 10)];
        else fail('INVALID_IMAGE_BYTES');
      }
      offset = next;
    }
    if (offset !== riffEnd || !pixels || (canvas && (canvas[0] !== pixels[0] || canvas[1] !== pixels[1]))) fail('INVALID_IMAGE_BYTES');
    return [pixels[0], pixels[1], riffEnd];
  }
  if (mimeType === 'image/gif') {
    if (bytes.length < 26) fail('INVALID_IMAGE_BYTES');
    const header = bytes.toString('latin1', 0, 6);
    if (header !== 'GIF87a' && header !== 'GIF89a') fail('INVALID_IMAGE_BYTES');
    const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8), packed = byte(10);
    if (!width || !height) fail('INVALID_IMAGE_BYTES');
    let offset = 13 + ((packed & 0x80) ? 3 * (1 << ((packed & 0x07) + 1)) : 0);
    if (offset >= bytes.length) fail('INVALID_IMAGE_BYTES');
    let blocks = 0, subBlocks = 0, frameCount = 0, ended = false;
    const skipSubBlocks = (requireNonEmpty: boolean): void => {
      let hasData = false;
      while (offset < bytes.length) {
        if (++subBlocks > MAX_GIF_SUBBLOCKS) fail('INVALID_IMAGE_BYTES');
        const subLen = byte(offset++);
        if (subLen === 0) {
          if (requireNonEmpty && !hasData) fail('INVALID_IMAGE_BYTES');
          return;
        }
        if (offset + subLen > bytes.length) fail('INVALID_IMAGE_BYTES');
        hasData = true;
        offset += subLen;
      }
      fail('INVALID_IMAGE_BYTES');
    };
    while (offset < bytes.length) {
      if (++blocks > MAX_GIF_BLOCKS) fail('INVALID_IMAGE_BYTES');
      const introducer = byte(offset++);
      if (introducer === 0x3b) {
        if (!frameCount || offset !== bytes.length) fail('INVALID_IMAGE_BYTES');
        ended = true;
        break;
      }
      if (introducer === 0x2c) {
        if (offset + 9 > bytes.length) fail('INVALID_IMAGE_BYTES');
        const left = bytes.readUInt16LE(offset), top = bytes.readUInt16LE(offset + 2);
        const imgW = bytes.readUInt16LE(offset + 4), imgH = bytes.readUInt16LE(offset + 6), imgPacked = byte(offset + 8);
        offset += 9;
        if (!imgW || !imgH || left + imgW > width || top + imgH > height) fail('INVALID_IMAGE_BYTES');
        if (imgPacked & 0x80) offset += 3 * (1 << ((imgPacked & 0x07) + 1));
        if (offset >= bytes.length) fail('INVALID_IMAGE_BYTES');
        const minCodeSize = byte(offset++);
        if (minCodeSize < 2 || minCodeSize > 8) fail('INVALID_IMAGE_BYTES');
        skipSubBlocks(true);
        frameCount++;
        continue;
      }
      if (introducer === 0x21) {
        if (offset >= bytes.length) fail('INVALID_IMAGE_BYTES');
        const label = byte(offset++);
        if (label === 0xf9) {
          if (offset + 6 > bytes.length || byte(offset) !== 4 || byte(offset + 5) !== 0) fail('INVALID_IMAGE_BYTES');
          offset += 6;
          continue;
        }
        skipSubBlocks(false);
        continue;
      }
      fail('INVALID_IMAGE_BYTES');
    }
    if (!ended) fail('INVALID_IMAGE_BYTES');
    return [width, height, bytes.length];
  }
  fail('UNSUPPORTED_IMAGE_FORMAT');
}
const QUICKTIME_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);
// Lightweight, bounded binary container/magic-byte verification for audio and video.
// Never decompresses, transcodes, or executes caller media.
export function validateMediaContainer(bytes: Buffer, mimeType: string): void {
  const byte = (index: number): number => bytes[index] ?? 0;
  if (!Buffer.isBuffer(bytes) || !bytes.length) fail('INVALID_MEDIA_BYTES');
  if (mimeType === 'audio/wav') {
    if (bytes.length < 44 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') fail('INVALID_MEDIA_BYTES');
    if (bytes.readUInt32LE(4) < 36) fail('INVALID_MEDIA_BYTES');
    let offset = 12, chunks = 0, hasFmt = false, hasData = false;
    while (offset + 8 <= bytes.length && ++chunks <= 256) {
      const id = bytes.toString('latin1', offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      const next = offset + 8 + size + (size & 1);
      if (offset + 8 + size > bytes.length || next <= offset) break;
      if (id === 'fmt ' && size >= 16) hasFmt = true;
      else if (id === 'data' && size > 0) hasData = true;
      if (hasFmt && hasData) return;
      offset = next;
    }
    fail('INVALID_MEDIA_BYTES');
  }
  if (mimeType === 'audio/flac') {
    if (bytes.length < 42 || bytes.toString('latin1', 0, 4) !== 'fLaC') fail('INVALID_MEDIA_BYTES');
    const blockType = byte(4) & 0x7f;
    const blockLen = (byte(5) << 16) | (byte(6) << 8) | byte(7);
    if (blockType !== 0 || blockLen !== 34) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'audio/ogg') {
    if (bytes.length < 27 || bytes.toString('latin1', 0, 4) !== 'OggS' || byte(4) !== 0 || 27 + byte(26) > bytes.length) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'audio/webm' || mimeType === 'video/webm') {
    if (bytes.length < 16 || byte(0) !== 0x1a || byte(1) !== 0x45 || byte(2) !== 0xdf || byte(3) !== 0xa3) fail('INVALID_MEDIA_BYTES');
    return;
  }
  const validateIsoBoxSize = (minSize: number, minLargeSize: number, allowZero: boolean): number => {
    const boxSize = bytes.readUInt32BE(0);
    if (boxSize === 1) {
      if (bytes.length < minLargeSize) fail('INVALID_MEDIA_BYTES');
      const largeSize = bytes.readBigUInt64BE(8);
      if (largeSize < BigInt(minLargeSize) || largeSize > BigInt(bytes.length)) fail('INVALID_MEDIA_BYTES');
      return 16;
    }
    if ((allowZero && boxSize === 0) || (boxSize >= minSize && boxSize <= bytes.length)) return 8;
    fail('INVALID_MEDIA_BYTES');
  };
  if (mimeType === 'audio/mp4' || mimeType === 'video/mp4') {
    if (bytes.length < 16 || bytes.toString('latin1', 4, 8) !== 'ftyp') fail('INVALID_MEDIA_BYTES');
    const brandOffset = validateIsoBoxSize(16, 24, false);
    if (mimeType === 'video/mp4') {
      const majorBrand = bytes.toString('latin1', brandOffset, brandOffset + 4);
      if (majorBrand === 'M4A ' || majorBrand === 'M4B ' || majorBrand === 'M4P ') fail('INVALID_MEDIA_BYTES');
    }
    return;
  }
  if (mimeType === 'video/quicktime') {
    if (bytes.length < 12 || !QUICKTIME_ATOMS.has(bytes.toString('latin1', 4, 8))) fail('INVALID_MEDIA_BYTES');
    validateIsoBoxSize(8, 16, true);
    return;
  }
  if (mimeType === 'audio/mpeg') {
    if (bytes.length < 4) fail('INVALID_MEDIA_BYTES');
    const hasMpegSync = (off: number): boolean => off + 3 <= bytes.length &&
      byte(off) === 0xff && (byte(off + 1) & 0xe0) === 0xe0 &&
      (byte(off + 1) & 0x18) !== 0x08 && (byte(off + 1) & 0x06) !== 0x00 &&
      (byte(off + 2) & 0xf0) !== 0xf0 && (byte(off + 2) & 0x0c) !== 0x0c;
    if (byte(0) === 0x49 && byte(1) === 0x44 && byte(2) === 0x33) {
      if (bytes.length < 10 || byte(3) > 4 || byte(4) === 0xff || byte(5) === 0xff || (byte(6) | byte(7) | byte(8) | byte(9)) & 0x80) fail('INVALID_MEDIA_BYTES');
      const tagSize = (byte(6) << 21) | (byte(7) << 14) | (byte(8) << 7) | byte(9);
      let off = 10 + tagSize + ((byte(5) & 0x10) ? 10 : 0);
      if (off + 3 > bytes.length) fail('INVALID_MEDIA_BYTES');
      const limit = Math.min(bytes.length - 3, off + 4096);
      while (off < limit && byte(off) === 0) off++;
      if (!hasMpegSync(off)) fail('INVALID_MEDIA_BYTES');
      return;
    }
    if (!hasMpegSync(0)) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'audio/aac') {
    if (bytes.length < 7) fail('INVALID_MEDIA_BYTES');
    const isAdts = byte(0) === 0xff && (byte(1) & 0xf6) === 0xf0 && ((byte(2) >> 2) & 0x0f) < 13;
    const isAdif = bytes.toString('latin1', 0, 4) === 'ADIF';
    if (!isAdts && !isAdif) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'video/mpeg') {
    if (bytes.length < 16) fail('INVALID_MEDIA_BYTES');
    const isPs = byte(0) === 0x00 && byte(1) === 0x00 && byte(2) === 0x01 && (byte(3) === 0xba || byte(3) === 0xb3 || byte(3) === 0xbb);
    const isTs = bytes.length >= 192 && byte(0) === 0x47 && byte(188) === 0x47;
    if (!isPs && !isTs) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'application/pdf') {
    if (bytes.length < 24) fail('INVALID_MEDIA_BYTES');
    const headLen = Math.min(bytes.length, 1024);
    const head = bytes.toString('latin1', 0, headLen);
    const headMatch = /%PDF-[12]\.[0-7]/.exec(head);
    if (!headMatch) fail('INVALID_MEDIA_BYTES');
    const tailStart = Math.max(0, bytes.length - 4096);
    const tail = bytes.toString('latin1', tailStart);
    const eofIdx = tail.lastIndexOf('%%EOF');
    if (eofIdx < 0 || tailStart + eofIdx <= headMatch.index + headMatch[0].length) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (OOXML_DOCUMENT_MIME_SET.has(mimeType)) {
    // Require ZIP local file header at offset 0 and a >=22-byte EOCD within trailing 65557 bytes (reject bare empty ZIP).
    if (bytes.length < 30 || bytes.readUInt32LE(0) !== 0x04034b50) fail('INVALID_MEDIA_BYTES');
    const tailStart = Math.max(4, bytes.length - 65557);
    const eocdRel = bytes.subarray(tailStart).lastIndexOf(ZIP_EOCD_SIG);
    if (eocdRel < 0 || bytes.length - (tailStart + eocdRel) < 22) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (TEXT_DOCUMENT_MIME_SET.has(mimeType)) {
    if (bytes.includes(0)) fail('INVALID_MEDIA_BYTES');
    try { strictUtf8Decoder.decode(bytes); } catch { fail('INVALID_MEDIA_BYTES'); }
    return;
  }
  fail('UNSUPPORTED_MEDIA_FORMAT');
}
