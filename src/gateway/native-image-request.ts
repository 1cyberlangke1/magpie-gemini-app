/** Image-generation request normalization.
 * Split from native-image-generation.ts: this module owns model specs,
 * aspect-ratio/size mapping, prompt building and request validation.
 */
import { PROMPT_MAX_BYTES } from '../openai-contract.ts';
import { reject } from './native-image-errors.ts';
import {
  isPlainObject,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
  normalizeReferenceImages,
} from './native-image-reference.ts';
import type { NormalizedReferenceImage } from './native-image-reference.ts';

export const MAX_IMAGE_GEN_PROMPT_BYTES = 32 * 1024;
export { MAX_IMAGE_GEN_REFERENCE_IMAGES };

export const IMAGE_GEN_ASPECT_RATIOS: readonly string[] = Object.freeze([
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '3:2',
  '2:3',
  '4:5',
  '5:4',
  '21:9',
]);

export const OPENAI_IMAGE_SIZE_TO_ASPECT = Object.freeze({
  '1024x1024': '1:1',
  '1536x1024': '3:2',
  '1024x1536': '2:3',
  '1792x1024': '16:9',
  '1024x1792': '9:16',
  auto: null,
});

export const IMAGE_GEN_MODEL_SPECS = Object.freeze({
  'nano-banana': Object.freeze({
    id: 'nano-banana',
    routingModel: 'gemini-hydrogen',
    modeCategory: 1,
    thinkingLevel: 0,
    smartModelSelection: false,
  }),
  'nano-banana-3': Object.freeze({
    id: 'nano-banana-3',
    routingModel: 'gemini-hydrogen',
    modeCategory: 1,
    thinkingLevel: 0,
    smartModelSelection: false,
  }),
  'gemini-hydrogen': Object.freeze({
    id: 'gemini-hydrogen',
    routingModel: 'gemini-hydrogen',
    modeCategory: 1,
    thinkingLevel: 0,
    smartModelSelection: false,
  }),
  'gemini-neon': Object.freeze({
    id: 'gemini-neon',
    routingModel: 'gemini-neon',
    modeCategory: 3,
    thinkingLevel: 2,
    smartModelSelection: false,
  }),
  'gemini-auto': Object.freeze({
    id: 'gemini-auto',
    routingModel: 'gemini-auto',
    modeCategory: null,
    thinkingLevel: null,
    smartModelSelection: true,
  }),
});

export const SUPPORTED_IMAGE_GEN_MODELS = Object.freeze(Object.keys(IMAGE_GEN_MODEL_SPECS));

export interface ImageGenModelSpec {
  id: string;
  routingModel: string;
  modeCategory: number | null;
  thinkingLevel: number | null;
  smartModelSelection: boolean;
}

/** 输入：原始模型名；输出：模型规格；行为：不支持即抛错。 */
export function resolveImageGenModelSpec(rawModel: unknown = 'nano-banana', { allowAutoModel = false }: { allowAutoModel?: boolean | undefined } = {}): ImageGenModelSpec {
  const supported = allowAutoModel
    ? SUPPORTED_IMAGE_GEN_MODELS
    : SUPPORTED_IMAGE_GEN_MODELS.filter((id) => id !== 'gemini-auto');
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    reject('UNSUPPORTED_MODEL', `Unsupported image generation model. Supported: ${supported.join(', ')}`);
  }
  const key = rawModel.trim().toLowerCase();
  if (!Object.hasOwn(IMAGE_GEN_MODEL_SPECS, key) || (key === 'gemini-auto' && !allowAutoModel)) {
    reject('UNSUPPORTED_MODEL', `Unsupported image generation model "${rawModel}". Supported: ${supported.join(', ')}`);
  }
  return IMAGE_GEN_MODEL_SPECS[key as keyof typeof IMAGE_GEN_MODEL_SPECS];
}

export function buildImageGenerationPrompt(prompt: string, { aspectRatio = null, hasReferenceImages = false }: { aspectRatio?: string | null | undefined; hasReferenceImages?: boolean | undefined } = {}): string {
  const lead = hasReferenceImages
    ? 'Generate a new edited image based on the attached reference image(s) and this instruction:'
    : 'Generate an image matching this description:';
  const ratioLine = aspectRatio ? `\n\nAspect ratio: ${aspectRatio}.` : '';
  return `${lead}\n\n${prompt}${ratioLine}`;
}

/** 输入：请求体；输出：规范化图片请求；行为：校验提示/模型/尺寸/参考图。 */
export interface NormalizedImageGenerationRequest {
  prompt: string;
  effectivePrompt: string;
  model: string;
  modelSpec: ImageGenModelSpec;
  aspectRatio: string | null;
  n: number;
  responseFormat: string;
  images: NormalizedReferenceImage[];
  [key: string]: unknown;
}
export interface NormalizeImageGenerationRequestOptions {
  maxReferenceImages?: number | undefined;
  maxPromptBytes?: number | undefined;
  defaultModel?: string | undefined;
  allowAutoModel?: boolean | undefined;
}
export function normalizeImageGenerationRequest(
  body: unknown,
  {
    maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES,
    maxPromptBytes = MAX_IMAGE_GEN_PROMPT_BYTES,
    defaultModel = 'nano-banana',
    allowAutoModel = false,
  }: NormalizeImageGenerationRequestOptions = {},
): NormalizedImageGenerationRequest {
  if (!isPlainObject(body)) {
    reject('INVALID_REQUEST_BODY', 'Request body must be a JSON object.');
  }
  const effectivePromptLimit =
    Number.isSafeInteger(maxPromptBytes) && maxPromptBytes > 0
      ? Math.min(maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
      : MAX_IMAGE_GEN_PROMPT_BYTES;
  const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!rawPrompt) {
    reject('INVALID_PROMPT', '`prompt` must be a non-empty string.');
  }
  if (!rawPrompt.isWellFormed() || Buffer.byteLength(rawPrompt, 'utf8') > effectivePromptLimit) {
    reject('PROMPT_TOO_LARGE', `\`prompt\` must be valid UTF-8 and at most ${String(effectivePromptLimit)} bytes.`, 413);
  }

  const modelSpec = resolveImageGenModelSpec(body.model === undefined ? defaultModel : body.model, { allowAutoModel });

  if (body.n !== undefined && body.n !== null) {
    if (typeof body.n !== 'number' || !Number.isInteger(body.n) || body.n !== 1) {
      reject('UNSUPPORTED_IMAGE_COUNT', 'Only `n: 1` is supported per image generation request.');
    }
  }

  const responseFormat = body.response_format === undefined || body.response_format === null
    ? 'b64_json'
    : body.response_format;
  if (typeof responseFormat !== 'string') {
    reject('INVALID_RESPONSE_FORMAT', '`response_format` must be "b64_json".');
  }
  if (responseFormat === 'url') {
    reject(
      'UNSUPPORTED_RESPONSE_FORMAT',
      'Only `response_format: "b64_json"` is supported because upstream Google image URLs require OAuth authentication and expire.',
    );
  }
  if (responseFormat !== 'b64_json') {
    reject('INVALID_RESPONSE_FORMAT', 'Unsupported `response_format`; expected "b64_json".');
  }

  let sizeAspect: string | null = null;
  let sizeLabel = '';
  if (body.size !== undefined && body.size !== null && body.size !== '') {
    const sizeValue = body.size;
    const normalizedSize = typeof sizeValue === 'string' ? sizeValue.trim().toLowerCase() : '';
    if (!normalizedSize || !Object.hasOwn(OPENAI_IMAGE_SIZE_TO_ASPECT, normalizedSize)) {
      reject(
        'INVALID_IMAGE_SIZE',
        `Unsupported \`size\`. Supported: ${Object.keys(OPENAI_IMAGE_SIZE_TO_ASPECT).join(', ')} (or use \`aspect_ratio\`).`,
      );
    }
    sizeLabel = typeof sizeValue === 'string' ? sizeValue : '';
    sizeAspect = OPENAI_IMAGE_SIZE_TO_ASPECT[normalizedSize as keyof typeof OPENAI_IMAGE_SIZE_TO_ASPECT];
  }

  let explicitAspect: string | null = null;
  if (body.aspect_ratio !== undefined && body.aspect_ratio !== null && body.aspect_ratio !== '') {
    const aspectValue = body.aspect_ratio;
    if (typeof aspectValue !== 'string' || !IMAGE_GEN_ASPECT_RATIOS.includes(aspectValue.trim())) {
      reject(
        'INVALID_ASPECT_RATIO',
        `Unsupported \`aspect_ratio\`. Supported: ${IMAGE_GEN_ASPECT_RATIOS.join(', ')}.`,
      );
    }
    explicitAspect = aspectValue.trim();
  }

  if (sizeAspect && explicitAspect && sizeAspect !== explicitAspect) {
    reject('CONFLICTING_ASPECT_RATIO', `\`size\` (${sizeLabel}) conflicts with \`aspect_ratio\` (${explicitAspect}).`);
  }

  const aspectRatio = explicitAspect || sizeAspect || null;
  const effectiveMaxReferenceImages =
    Number.isSafeInteger(maxReferenceImages) && maxReferenceImages > 0
      ? Math.min(maxReferenceImages, MAX_IMAGE_GEN_REFERENCE_IMAGES)
      : MAX_IMAGE_GEN_REFERENCE_IMAGES;
  const referenceImages = normalizeReferenceImages(body.images, effectiveMaxReferenceImages);
  const effectivePrompt = buildImageGenerationPrompt(rawPrompt, {
    aspectRatio,
    hasReferenceImages: referenceImages.length > 0,
  });
  if (Buffer.byteLength(effectivePrompt, 'utf8') > PROMPT_MAX_BYTES) {
    reject('PROMPT_TOO_LARGE', 'Encoded image generation prompt exceeds native wire input budget.', 413);
  }

  return {
    prompt: rawPrompt,
    effectivePrompt,
    model: modelSpec.id,
    modelSpec,
    aspectRatio,
    n: 1,
    responseFormat: 'b64_json',
    images: referenceImages,
  };
}
