/** Video-generation request normalization.
 * Split from native-video-generation.ts: model specs, aspect/format
 * normalization, filename sanitization and request validation.
 */
import { PROMPT_MAX_BYTES } from '../openai-contract.ts';
import { MAX_TOTAL_IMAGE_BYTES, VIDEO_MIME_ALIASES, decodeMediaBytes, decodeVideoDataUrl } from '../image-input.ts';
import { clampPositiveSafeInt, extractSafeMediaBasename, normalizeMediaEnum, parseOptionalMediaBoolean, rejectMediaError as reject, resolveMediaModelSpec, validateMediaPromptRequest, type MediaGenModelSpec } from './native-media-errors.ts';
import { normalizeReferenceImages } from './native-image-reference.ts';
import type { NormalizedReferenceImage } from './native-image-reference.ts';

export const MAX_VIDEO_GEN_PROMPT_BYTES = 32 * 1024;
export const MAX_VIDEO_GEN_REFERENCE_IMAGES = 5;
export const MAX_VIDEO_GEN_REFERENCE_VIDEOS = 1;
// Bounded Base64 JSON delivery ceiling for Gateway POST /v1/videos/generations (keeps peak
// JSON serialization memory bounded while fitting typical 10s 720p Veo clips ~4.5-10 MiB;
// standalone stdio MCP and CLI retain the full 100 MiB local-file cap).
// Sized so Base64 expansion (~4/3 = ~7.33 MiB) + JSON-RPC envelope stay under the
// 8 MiB `bin/gemini-gateway mcp` stdio bridge limit while fitting typical 10s 720p Veo MP4s (~4.5-5.5 MiB).
export const DEFAULT_VIDEO_GEN_TIMEOUT_MS = 300_000;

export const VIDEO_GEN_ASPECT_RATIOS: readonly string[] = Object.freeze(['16:9', '9:16']);
export const VIDEO_GEN_FORMATS: readonly string[] = Object.freeze(['mp4', 'gif']);

// All aliases map to the verified mobile Auto video-generation routing policy (modeCategory 6, thinkingLevel 1;
// Google upgraded this route from Veo 3 to Omni 1.2 supporting up to 5 reference images + 1 reference video).
export const VIDEO_GEN_MODEL_SPECS = Object.freeze({
  veo: Object.freeze({
    id: 'veo',
    routingModel: 'gemini-helium',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
  }),
  'veo-3': Object.freeze({
    id: 'veo-3',
    routingModel: 'gemini-helium',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
  }),
  omni: Object.freeze({
    id: 'omni',
    routingModel: 'gemini-helium',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
  }),
  'omni-1.2': Object.freeze({
    id: 'omni-1.2',
    routingModel: 'gemini-helium',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
  }),
});

export const SUPPORTED_VIDEO_GEN_MODELS = Object.freeze(Object.keys(VIDEO_GEN_MODEL_SPECS));
export type VideoGenModelSpec = MediaGenModelSpec<number>;

const SAFE_VIDEO_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

/** 输入：原始模型名；输出：模型规格；行为：不支持即抛错。 */
export function resolveVideoGenModelSpec(rawModel: unknown = 'veo'): VideoGenModelSpec {
  return resolveMediaModelSpec(VIDEO_GEN_MODEL_SPECS, SUPPORTED_VIDEO_GEN_MODELS, rawModel, 'video');
}

/** 输入：原始画幅比；输出：规范化画幅；行为：landscape/portrait 别名映射。 */
const VIDEO_ASPECT_ALIASES: Readonly<Record<string, string>> = { landscape: '16:9', portrait: '9:16' };

export function normalizeVideoAspectRatio(rawRatio: unknown = '16:9'): string {
  return normalizeMediaEnum(rawRatio, {
    defaultValue: '16:9',
    allowed: VIDEO_GEN_ASPECT_RATIOS,
    fieldName: 'aspect_ratio',
    errorCode: 'UNSUPPORTED_ASPECT_RATIO',
    aliases: VIDEO_ASPECT_ALIASES,
  });
}

/** 输入：原始格式；输出：规范化格式；行为：空值默认 mp4。 */
export function normalizeVideoFormat(rawFormat: unknown = 'mp4'): string {
  return normalizeMediaEnum(rawFormat, {
    defaultValue: 'mp4',
    allowed: VIDEO_GEN_FORMATS,
    fieldName: 'format',
    errorCode: 'UNSUPPORTED_VIDEO_FORMAT',
  });
}

export function sanitizeVideoFilename(rawName: unknown, format: string = 'mp4'): string {
  const ext = format === 'gif' ? '.gif' : '.mp4';
  const base = extractSafeMediaBasename(rawName, SAFE_VIDEO_FILENAME_RE);
  if (!base) return `gemini-video${ext}`;
  return `${base.replace(/\.(?:mp4|webm|mov|gif)$/i, '')}${ext}`;
}

export interface NormalizedReferenceVideo {
  data: Buffer;
  mimeType: string;
  [key: string]: unknown;
}

export function normalizeReferenceVideos(
  rawVideos: unknown,
  maxReferenceVideos: number = MAX_VIDEO_GEN_REFERENCE_VIDEOS,
  { mediaLabel = 'video generation' }: { mediaLabel?: string } = {},
): NormalizedReferenceVideo[] {
  if (rawVideos === undefined || rawVideos === null) return [];
  if (!Array.isArray(rawVideos)) {
    reject('INVALID_VIDEO_INPUT', '`videos` must be an array of reference videos.');
  }
  if (rawVideos.length > maxReferenceVideos) {
    reject(
      'VIDEO_COUNT_EXCEEDED',
      `At most ${String(maxReferenceVideos)} reference video${maxReferenceVideos === 1 ? ' is' : 's are'} supported for ${mediaLabel}.`,
      413,
    );
  }
  let totalBytes = 0;
  const decoded: NormalizedReferenceVideo[] = [];
  for (const item of rawVideos as unknown[]) {
    let vid: { data: Buffer; mimeType: string };
    if (typeof item === 'string') {
      vid = decodeVideoDataUrl(item.trim());
    } else if (item && typeof item === 'object' && !Array.isArray(item) && Buffer.isBuffer((item as { data?: unknown }).data) && typeof (item as { mimeType?: unknown }).mimeType === 'string') {
      const rec = item as { data: Buffer; mimeType: string };
      const rawMime = rec.mimeType.trim().toLowerCase();
      const canonicalMime = Object.hasOwn(VIDEO_MIME_ALIASES, rawMime) ? VIDEO_MIME_ALIASES[rawMime] : null;
      if (!canonicalMime) {
        reject('UNSUPPORTED_VIDEO_FORMAT', 'Unsupported reference video format; only MP4, WebM, MOV, and MPEG are supported.');
      }
      vid = decodeMediaBytes(rec.data, canonicalMime);
    } else if (item && typeof item === 'object' && !Array.isArray(item) && typeof (item as { url?: unknown }).url === 'string') {
      vid = decodeVideoDataUrl((item as { url: string }).url.trim());
    } else {
      reject('INVALID_VIDEO_INPUT', 'Each reference video must be a data:video/... URL or decoded video buffer.');
    }
    totalBytes += vid.data.length;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      reject('IMAGES_TOO_LARGE', 'Total reference media bytes exceed the request limit.', 413);
    }
    decoded.push({ data: vid.data, mimeType: vid.mimeType });
  }
  return decoded;
}

/** 输入：请求体；输出：规范化视频请求；行为：校验提示/模型/画幅/格式/参考图与参考视频。 */
export interface NormalizedVideoGenerationRequest {
  prompt: string;
  effectivePrompt: string;
  model: string;
  modelSpec: VideoGenModelSpec;
  aspectRatio: string;
  format: string;
  mimeType: string;
  includeThumbnail: boolean;
  images: NormalizedReferenceImage[];
  videos?: NormalizedReferenceVideo[] | undefined;
  [key: string]: unknown;
}
export interface NormalizeVideoGenerationRequestOptions {
  maxPromptBytes?: number | undefined;
  maxReferenceImages?: number | undefined;
  maxReferenceVideos?: number | undefined;
  maxTotalAttachments?: number | undefined;
  defaultModel?: string | undefined;
}
const VIDEO_REQUEST_ALLOWED_KEYS = new Set(['prompt', 'model', 'aspect_ratio', 'format', 'include_thumbnail', 'images', 'videos']);

export function normalizeVideoGenerationRequest(
  body: unknown,
  {
    maxPromptBytes = MAX_VIDEO_GEN_PROMPT_BYTES,
    maxReferenceImages = MAX_VIDEO_GEN_REFERENCE_IMAGES,
    maxReferenceVideos = MAX_VIDEO_GEN_REFERENCE_VIDEOS,
    maxTotalAttachments,
    defaultModel = 'veo',
  }: NormalizeVideoGenerationRequestOptions = {},
): NormalizedVideoGenerationRequest {
  const { body: validatedBody, prompt } = validateMediaPromptRequest(
    body,
    VIDEO_REQUEST_ALLOWED_KEYS,
    'video',
    'Video',
    maxPromptBytes,
    MAX_VIDEO_GEN_PROMPT_BYTES,
    PROMPT_MAX_BYTES,
  );

  const rawModel = validatedBody.model ?? defaultModel;
  const modelSpec = resolveVideoGenModelSpec(rawModel);
  const aspectRatio = normalizeVideoAspectRatio(validatedBody.aspect_ratio);
  const format = normalizeVideoFormat(validatedBody.format);
  const mimeType = format === 'gif' ? 'image/gif' : 'video/mp4';

  const includeThumbnail = parseOptionalMediaBoolean(validatedBody.include_thumbnail, 'include_thumbnail');

  const effectiveMaxRefs = clampPositiveSafeInt(maxReferenceImages, MAX_VIDEO_GEN_REFERENCE_IMAGES);
  const referenceImages = normalizeReferenceImages(validatedBody.images, effectiveMaxRefs, {
    mediaLabel: 'video generation',
  });
  const effectiveMaxRefVideos = clampPositiveSafeInt(maxReferenceVideos, MAX_VIDEO_GEN_REFERENCE_VIDEOS);
  const referenceVideos = normalizeReferenceVideos(validatedBody.videos, effectiveMaxRefVideos, {
    mediaLabel: 'video generation',
  });
  if (
    typeof maxTotalAttachments === 'number' &&
    Number.isSafeInteger(maxTotalAttachments) &&
    maxTotalAttachments > 0 &&
    referenceImages.length + referenceVideos.length > maxTotalAttachments
  ) {
    reject(
      'IMAGE_COUNT_EXCEEDED',
      `At most ${String(maxTotalAttachments)} combined reference attachment(s) are supported for video generation.`,
      413,
    );
  }
  let totalMediaBytes = 0;
  for (const img of referenceImages) totalMediaBytes += img.data.length;
  for (const vid of referenceVideos) totalMediaBytes += vid.data.length;
  if (totalMediaBytes > MAX_TOTAL_IMAGE_BYTES) {
    reject('IMAGES_TOO_LARGE', 'Total reference media bytes exceed the request limit.', 413);
  }

  // Deterministic framing ensures Auto mode invokes the video_generation tool reliably
  // without relying on localized keyword heuristics.
  const alreadyFramed = format === 'gif' ? /^generate (?:an animated )?gif\b/i.test(prompt) : /^generate a video\b/i.test(prompt);
  const targetLabel = format === 'gif' ? 'an animated GIF' : 'a video';
  const refClause =
    referenceImages.length > 0 && referenceVideos.length > 0
      ? ' based on the attached reference image(s) and reference video'
      : referenceVideos.length > 0
        ? ' based on the attached reference video'
        : referenceImages.length > 0
          ? ' based on the attached reference image(s)'
          : '';
  const effectivePrompt = alreadyFramed
    ? prompt
    : `Generate ${targetLabel}${refClause}: ${prompt}`;
  if (Buffer.byteLength(effectivePrompt, 'utf8') > PROMPT_MAX_BYTES) {
    reject('PROMPT_TOO_LARGE', 'Encoded video generation prompt exceeds native wire input budget.', 413);
  }

  return {
    prompt,
    effectivePrompt,
    model: modelSpec.id,
    modelSpec,
    aspectRatio,
    format,
    mimeType,
    includeThumbnail,
    images: referenceImages,
    videos: referenceVideos,
  };
}
