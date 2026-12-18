/** Music-generation request normalization.
 * Split from native-music-generation.ts: model specs, format/filename
 * normalization and request validation.
 */
import { PROMPT_MAX_BYTES } from '../openai-contract.ts';
import { reject } from './native-music-errors.ts';
import { resolveMediaModelSpec, validateMediaPromptRequest } from './native-media-errors.ts';

export const MAX_MUSIC_GEN_PROMPT_BYTES = 32 * 1024;
// Sized so Base64 expansion (~4/3) + JSON-RPC envelope + optional cover stay under the
// 8 MiB `bin/gemini-gateway mcp` stdio bridge response limit.
export const MAX_HTTP_MCP_INLINE_MUSIC_BYTES = 5 * 1024 * 1024;
export const MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES = 8 * 1024 * 1024 - 64 * 1024;
export const DEFAULT_MUSIC_GEN_TIMEOUT_MS = 180_000;

export const MUSIC_GEN_FORMATS: readonly string[] = Object.freeze(['mp3', 'mp4']);
export const MUSIC_GEN_FORMAT_TO_MIME = Object.freeze({
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
});

export const MUSIC_GEN_MODEL_SPECS = Object.freeze({
  lyria: Object.freeze({
    id: 'lyria',
    routingModel: 'gemini-hydrogen',
    modeCategory: 1,
    thinkingLevel: 0,
    smartModelSelection: false,
  }),
  'lyria-3.5': Object.freeze({
    id: 'lyria-3.5',
    routingModel: 'gemini-hydrogen',
    modeCategory: 1,
    thinkingLevel: 0,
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

export const SUPPORTED_MUSIC_GEN_MODELS = Object.freeze(Object.keys(MUSIC_GEN_MODEL_SPECS));
export interface MusicGenModelSpec {
  id: string;
  routingModel: string;
  modeCategory: number | null;
  thinkingLevel: number | null;
  smartModelSelection: boolean;
}

const SAFE_MUSIC_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** 输入：原始模型名；输出：模型规格；行为：不支持即抛错。 */
export function resolveMusicGenModelSpec(rawModel: unknown = 'lyria', { allowAutoModel = false }: { allowAutoModel?: boolean | undefined } = {}): MusicGenModelSpec {
  return resolveMediaModelSpec(MUSIC_GEN_MODEL_SPECS, SUPPORTED_MUSIC_GEN_MODELS, rawModel, 'music', { allowAutoModel });
}

/** 输入：原始格式；输出：规范化格式；行为：空值默认 mp3。 */
export function normalizeMusicGenFormat(rawFormat: unknown = 'mp3'): string {
  if (rawFormat === undefined || rawFormat === null || rawFormat === '') return 'mp3';
  if (typeof rawFormat !== 'string') {
    reject('UNSUPPORTED_MUSIC_FORMAT', `\`format\` must be one of: ${MUSIC_GEN_FORMATS.join(', ')}.`);
  }
  const normalized = rawFormat.trim().toLowerCase();
  if (!MUSIC_GEN_FORMATS.includes(normalized)) {
    reject('UNSUPPORTED_MUSIC_FORMAT', `Unsupported \`format\` "${rawFormat.trim()}". Supported: ${MUSIC_GEN_FORMATS.join(', ')}.`);
  }
  return normalized;
}

export function sanitizeMusicFilename(rawName: unknown, format: string = 'mp3'): string {
  const ext = format === 'mp4' ? 'mp4' : 'mp3';
  if (typeof rawName !== 'string' || !rawName.trim()) return `gemini-music.${ext}`;
  const base = rawName.trim().replace(/^.*[\\/]/, '');
  if (!SAFE_MUSIC_FILENAME_RE.test(base) || base.includes('..')) {
    return `gemini-music.${ext}`;
  }
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

/** 输入：请求体；输出：规范化音乐请求；行为：校验提示/模型/格式/封面开关。 */
export interface NormalizedMusicGenerationRequest {
  prompt: string;
  model: string;
  modelSpec: MusicGenModelSpec;
  format: string;
  mimeType: string;
  includeCover: boolean;
  [key: string]: unknown;
}
export interface NormalizeMusicGenerationRequestOptions {
  maxPromptBytes?: number | undefined;
  defaultModel?: string | undefined;
  allowAutoModel?: boolean | undefined;
}
export function normalizeMusicGenerationRequest(
  body: unknown,
  {
    maxPromptBytes = MAX_MUSIC_GEN_PROMPT_BYTES,
    defaultModel = 'lyria',
    allowAutoModel = false,
  }: NormalizeMusicGenerationRequestOptions = {},
): NormalizedMusicGenerationRequest {
  const { body: validatedBody, prompt } = validateMediaPromptRequest(
    body,
    new Set(['prompt', 'model', 'format', 'include_cover']),
    'music',
    'Music',
    maxPromptBytes,
    MAX_MUSIC_GEN_PROMPT_BYTES,
    PROMPT_MAX_BYTES,
  );

  const rawModel = validatedBody.model === undefined || validatedBody.model === null ? defaultModel : validatedBody.model;
  const modelSpec = resolveMusicGenModelSpec(rawModel, { allowAutoModel });
  const format = normalizeMusicGenFormat(validatedBody.format);
  let includeCover = false;
  if (validatedBody.include_cover !== undefined && validatedBody.include_cover !== null) {
    if (typeof validatedBody.include_cover !== 'boolean') {
      reject('INVALID_REQUEST', '`include_cover` must be a boolean.');
    }
    includeCover = validatedBody.include_cover;
  }

  return {
    prompt,
    model: modelSpec.id,
    modelSpec,
    format,
    mimeType: MUSIC_GEN_FORMAT_TO_MIME[format as keyof typeof MUSIC_GEN_FORMAT_TO_MIME],
    includeCover,
  };
}
