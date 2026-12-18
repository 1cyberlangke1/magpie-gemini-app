/** Video-generation request normalization.
 * Split from native-video-generation.ts: model specs, aspect/format
 * normalization, filename sanitization and request validation.
 */
import { PROMPT_MAX_BYTES } from '../openai-contract.ts';
import { isPlainObject, reject } from './native-video-errors.ts';
import { normalizeReferenceImages } from './native-image-reference.ts';
import type { NormalizedReferenceImage } from './native-image-reference.ts';

export const MAX_VIDEO_GEN_PROMPT_BYTES = 32 * 1024;
export const MAX_VIDEO_GEN_REFERENCE_IMAGES = 3;
// Bounded Base64 JSON delivery ceiling for Gateway POST /v1/videos/generations (keeps peak
// JSON serialization memory bounded while fitting typical 10s 720p Veo clips ~4.5-10 MiB;
// standalone stdio MCP and CLI retain the full 100 MiB local-file cap).
export const MAX_HTTP_JSON_VIDEO_BYTES = 32 * 1024 * 1024;
// Sized so Base64 expansion (~4/3 = ~7.33 MiB) + JSON-RPC envelope stay under the
// 8 MiB `bin/gemini-gateway mcp` stdio bridge limit while fitting typical 10s 720p Veo MP4s (~4.5-5.5 MiB).
export const MAX_HTTP_MCP_INLINE_VIDEO_BYTES = Math.floor(5.5 * 1024 * 1024);
export const MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES = 8 * 1024 * 1024 - 64 * 1024;
export const DEFAULT_VIDEO_GEN_TIMEOUT_MS = 300_000;

export const VIDEO_GEN_ASPECT_RATIOS: readonly string[] = Object.freeze(['16:9', '9:16']);
export const VIDEO_GEN_FORMATS: readonly string[] = Object.freeze(['mp4', 'gif']);

// Both aliases map to the verified mobile Veo Auto routing policy (modeCategory 6, thinkingLevel 1).
export const VIDEO_GEN_MODEL_SPECS = Object.freeze({
  veo: Object.freeze({
    id: 'veo',
    routingModel: 'gemini-hydrogen',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
  }),
  'veo-3': Object.freeze({
    id: 'veo-3',
    routingModel: 'gemini-hydrogen',
    modeCategory: 6,
    thinkingLevel: 1,
    smartModelSelection: true,
  }),
});

export const SUPPORTED_VIDEO_GEN_MODELS = Object.freeze(Object.keys(VIDEO_GEN_MODEL_SPECS));
export interface VideoGenModelSpec {
  id: string;
  routingModel: string;
  modeCategory: number;
  thinkingLevel: number;
  smartModelSelection: boolean;
}

const SAFE_VIDEO_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

/** 输入：原始模型名；输出：模型规格；行为：不支持即抛错。 */
export function resolveVideoGenModelSpec(rawModel: unknown = 'veo'): VideoGenModelSpec {
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    reject('UNSUPPORTED_MODEL', `Unsupported video generation model. Supported: ${SUPPORTED_VIDEO_GEN_MODELS.join(', ')}`);
  }
  const key = rawModel.trim().toLowerCase();
  if (!Object.hasOwn(VIDEO_GEN_MODEL_SPECS, key)) {
    reject('UNSUPPORTED_MODEL', `Unsupported video generation model "${rawModel.trim()}". Supported: ${SUPPORTED_VIDEO_GEN_MODELS.join(', ')}`);
  }
  return VIDEO_GEN_MODEL_SPECS[key as keyof typeof VIDEO_GEN_MODEL_SPECS];
}

/** 输入：原始画幅比；输出：规范化画幅；行为：landscape/portrait 别名映射。 */
export function normalizeVideoAspectRatio(rawRatio: unknown = '16:9'): string {
  if (rawRatio === undefined || rawRatio === null || rawRatio === '') return '16:9';
  if (typeof rawRatio !== 'string') {
    reject('UNSUPPORTED_ASPECT_RATIO', `\`aspect_ratio\` must be one of: ${VIDEO_GEN_ASPECT_RATIOS.join(', ')}.`);
  }
  const trimmed = rawRatio.trim().toLowerCase();
  const alias = trimmed === 'landscape' ? '16:9' : trimmed === 'portrait' ? '9:16' : trimmed;
  if (!VIDEO_GEN_ASPECT_RATIOS.includes(alias)) {
    reject('UNSUPPORTED_ASPECT_RATIO', `Unsupported \`aspect_ratio\` "${rawRatio.trim()}". Supported: ${VIDEO_GEN_ASPECT_RATIOS.join(', ')}.`);
  }
  return alias;
}

/** 输入：原始格式；输出：规范化格式；行为：空值默认 mp4。 */
export function normalizeVideoFormat(rawFormat: unknown = 'mp4'): string {
  if (rawFormat === undefined || rawFormat === null || rawFormat === '') return 'mp4';
  if (typeof rawFormat !== 'string') {
    reject('UNSUPPORTED_VIDEO_FORMAT', `\`format\` must be one of: ${VIDEO_GEN_FORMATS.join(', ')}.`);
  }
  const normalized = rawFormat.trim().toLowerCase();
  if (!VIDEO_GEN_FORMATS.includes(normalized)) {
    reject('UNSUPPORTED_VIDEO_FORMAT', `Unsupported \`format\` "${rawFormat.trim()}". Supported: ${VIDEO_GEN_FORMATS.join(', ')}.`);
  }
  return normalized;
}

export function sanitizeVideoFilename(rawName: unknown, format: string = 'mp4'): string {
  const isGif = format === 'gif';
  const ext = isGif ? '.gif' : '.mp4';
  const fallback = isGif ? 'gemini-video.gif' : 'gemini-video.mp4';
  if (typeof rawName !== 'string' || !rawName.trim()) return fallback;
  const base = rawName.trim().replace(/^.*[\\/]/, '');
  if (!SAFE_VIDEO_FILENAME_RE.test(base) || base.includes('..')) {
    return fallback;
  }
  const stem = base.replace(/\.(?:mp4|webm|mov|gif)$/i, '') || (isGif ? 'gemini-video' : 'gemini-video');
  return `${stem}${ext}`;
}

/** 输入：请求体；输出：规范化视频请求；行为：校验提示/模型/画幅/格式/参考图。 */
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
  [key: string]: unknown;
}
export interface NormalizeVideoGenerationRequestOptions {
  maxPromptBytes?: number | undefined;
  maxReferenceImages?: number | undefined;
  defaultModel?: string | undefined;
}
export function normalizeVideoGenerationRequest(
  body: unknown,
  {
    maxPromptBytes = MAX_VIDEO_GEN_PROMPT_BYTES,
    maxReferenceImages = MAX_VIDEO_GEN_REFERENCE_IMAGES,
    defaultModel = 'veo',
  }: NormalizeVideoGenerationRequestOptions = {},
): NormalizedVideoGenerationRequest {
  if (!isPlainObject(body)) {
    reject('INVALID_REQUEST', 'Request body must be a JSON object.');
  }
  const allowedKeys = new Set(['prompt', 'model', 'aspect_ratio', 'format', 'include_thumbnail', 'images']);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      reject('UNSUPPORTED_PARAMETER', `Unsupported parameter "${key}" for video generation.`);
    }
  }
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    reject('INVALID_PROMPT', '`prompt` must be a non-empty string.');
  }
  const prompt = body.prompt.trim();
  if (!prompt.isWellFormed()) {
    reject('INVALID_PROMPT', '`prompt` contains invalid unpaired UTF-16 surrogates.');
  }
  const effectiveMaxPromptBytes =
    Number.isSafeInteger(maxPromptBytes) && maxPromptBytes > 0
      ? Math.min(maxPromptBytes, PROMPT_MAX_BYTES)
      : MAX_VIDEO_GEN_PROMPT_BYTES;
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  if (promptBytes > effectiveMaxPromptBytes) {
    reject(
      'PROMPT_TOO_LARGE',
      `Video generation prompt (${String(promptBytes)} bytes) exceeds maximum (${String(effectiveMaxPromptBytes)} bytes).`,
      413,
    );
  }

  const rawModel = body.model === undefined || body.model === null ? defaultModel : body.model;
  const modelSpec = resolveVideoGenModelSpec(rawModel);
  const aspectRatio = normalizeVideoAspectRatio(body.aspect_ratio);
  const format = normalizeVideoFormat(body.format);
  const mimeType = format === 'gif' ? 'image/gif' : 'video/mp4';

  let includeThumbnail = false;
  if (body.include_thumbnail !== undefined && body.include_thumbnail !== null) {
    if (typeof body.include_thumbnail !== 'boolean') {
      reject('INVALID_REQUEST', '`include_thumbnail` must be a boolean.');
    }
    includeThumbnail = body.include_thumbnail;
  }

  const effectiveMaxRefs =
    Number.isSafeInteger(maxReferenceImages) && maxReferenceImages > 0
      ? Math.min(maxReferenceImages, MAX_VIDEO_GEN_REFERENCE_IMAGES)
      : MAX_VIDEO_GEN_REFERENCE_IMAGES;
  const referenceImages = normalizeReferenceImages(body.images, effectiveMaxRefs, {
    mediaLabel: 'video generation',
  });

  // Deterministic framing ensures Auto mode invokes the video_generation tool reliably
  // without relying on localized keyword heuristics.
  const effectivePrompt = format === 'gif'
    ? (/^generate (?:an animated )?gif\b/i.test(prompt)
      ? prompt
      : referenceImages.length > 0
        ? `Generate an animated GIF based on the attached reference image(s): ${prompt}`
        : `Generate an animated GIF: ${prompt}`)
    : (/^generate a video\b/i.test(prompt)
      ? prompt
      : referenceImages.length > 0
        ? `Generate a video based on the attached reference image(s): ${prompt}`
        : `Generate a video: ${prompt}`);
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
  };
}
