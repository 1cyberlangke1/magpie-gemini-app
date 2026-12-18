/** Reference-image normalization for native image generation.
 * Split from native-image-generation.ts: this module decodes inline data
 * URLs and already-decoded buffers into bounded reference images.
 */
import {
  decodeImageBytes,
  decodeImageDataUrl,
  MAX_TOTAL_IMAGE_BYTES,
} from '../image-input.ts';
import type { DecodedImageBytes } from '../image-input.ts';
import { rejectMediaError as reject } from './native-media-errors.ts';
import { isPlainObject } from './native-media-errors.ts';

export { isPlainObject };
export const MAX_IMAGE_GEN_REFERENCE_IMAGES = 4;
export interface NormalizedReferenceImage {
  data: Buffer;
  mimeType: string;
  width: number;
  height: number;
  [key: string]: unknown;
}
/** 输入：原始参考图数组；输出：已解码图片；行为：总量超限即失败。 */
export function normalizeReferenceImages(rawImages: unknown, maxReferenceImages: number, { mediaLabel = 'image editing' }: { mediaLabel?: string | undefined } = {}): NormalizedReferenceImage[] {
  if (rawImages === undefined || rawImages === null) return [];
  if (!Array.isArray(rawImages)) {
    reject('INVALID_IMAGE_INPUT', '`images` must be an array of reference images.');
  }
  const effectiveMax =
    Number.isSafeInteger(maxReferenceImages) && maxReferenceImages >= 0
      ? maxReferenceImages
      : MAX_IMAGE_GEN_REFERENCE_IMAGES;
  if (rawImages.length > effectiveMax) {
    reject('IMAGE_COUNT_EXCEEDED', `At most ${String(effectiveMax)} reference images are supported for ${mediaLabel}.`, 413);
  }
  let totalBytes = 0;
  const decoded: NormalizedReferenceImage[] = [];
  for (const item of rawImages as unknown[]) {
    let img!: DecodedImageBytes;
    if (typeof item === 'string') {
      img = decodeImageDataUrl(item.trim());
    } else if (isPlainObject(item) && Buffer.isBuffer(item.data) && typeof item.mimeType === 'string') {
      img = decodeImageBytes(item.data, item.mimeType);
    } else if (isPlainObject(item) && typeof item.url === 'string') {
      img = decodeImageDataUrl(item.url.trim());
    } else {
      reject('INVALID_IMAGE_INPUT', 'Each reference image must be a data:image/... URL or decoded image buffer.');
    }
    totalBytes += img.data.length;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      reject('IMAGES_TOO_LARGE', 'Total reference image bytes exceed the request limit.', 413);
    }
    decoded.push({ data: img.data, mimeType: img.mimeType, width: img.width, height: img.height });
  }
  return decoded;
}
