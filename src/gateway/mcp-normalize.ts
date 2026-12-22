// MCP tool argument normalization (input: raw tool args; output: gateway-ready bodies or coded errors).
import { MODEL_SPECS, canonicalModel, ignoresThinkingInput, isNativeYoutubeModeAllowed, isSynchronousThinkingLevel, extractPublicYouTubeVideoId } from '../openai-contract.ts';
import { MAX_IMAGE_GEN_REFERENCE_IMAGES, normalizeImageGenerationRequest } from './native-image-generation.ts';
import { normalizeMusicGenerationRequest } from './native-music-generation.ts';
import { MAX_VIDEO_GEN_REFERENCE_IMAGES, normalizeVideoGenerationRequest } from './native-video-generation.ts';
import { MAX_MCP_TOOL_IMAGES, MCP_THINKING_LEVELS } from './mcp-tool-definitions.ts';

function codedError(message: string, code: string, extra?: Record<string, unknown>): Error & { code: string } {
  return Object.assign(new Error(message), { code, ...extra });
}

function assertArgsObject(args: unknown): void {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw codedError('Invalid arguments object', 'INVALID_ARGUMENTS');
  }
}

function parseRequiredString(raw: unknown, fieldName: string): string {
  const value = typeof raw === 'string' ? raw : '';
  if (!value.trim()) {
    throw codedError(`\`${fieldName}\` must be a non-empty string`, 'INVALID_ARGUMENTS');
  }
  return value;
}

function parseOptionalString(raw: unknown, fieldName: string): string {
  if (raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  throw codedError(`\`${fieldName}\` must be a string`, 'INVALID_ARGUMENTS');
}

function parseModelArg(raw: unknown, defaultModel: string): { rawModel: string; model: string } {
  const rawModel = raw === undefined ? defaultModel : raw;
  if (typeof rawModel !== 'string') {
    throw codedError('`model` must be a string', 'UNSUPPORTED_MODEL');
  }
  return { rawModel, model: canonicalModel(rawModel.trim()) };
}

function buildUserMessages(system: string, userContent: McpMessage['content']): McpMessage[] {
  const messages: McpMessage[] = [];
  if (system.trim()) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: userContent });
  return messages;
}

function parseOptionalOutputPath(raw: unknown, fieldName: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  throw codedError(`\`${fieldName}\` must be a non-empty string`, 'INVALID_ARGUMENTS');
}

function assertModelArgAllowed(body: Record<string, unknown>, allowModel: boolean): void {
  if (!allowModel && Object.hasOwn(body, 'model')) {
    throw codedError('Unsupported argument "model"', 'INVALID_ARGUMENTS');
  }
}

function resolveEffectiveMaxRefs(requested: number | undefined, hardMax: number): number {
  return Number.isSafeInteger(requested) && (requested as number) > 0
    ? Math.min(requested as number, hardMax)
    : hardMax;
}

function normalizeReferenceImageList(
  raw: unknown,
  maxRefs: number,
  loadReferenceImages?: ((images: unknown) => string[]),
): string[] {
  if (!Array.isArray(raw)) {
    throw codedError('`images` must be an array', 'INVALID_ARGUMENTS');
  }
  if (raw.length > maxRefs) {
    throw codedError(`Too many reference images (max ${String(maxRefs)})`, 'IMAGE_COUNT_EXCEEDED');
  }
  return loadReferenceImages ? loadReferenceImages(raw) : [];
}

function reconcileSupplementalOutputFlag(
  body: Record<string, unknown>,
  outputPath: string | null,
  pathField: string,
  includeField: string,
): void {
  if (!outputPath) return;
  if (body[includeField] === false) {
    throw codedError(`Cannot specify \`${pathField}\` when \`${includeField}\` is false.`, 'INVALID_ARGUMENTS');
  }
  if (body[includeField] === undefined || body[includeField] === null) {
    body[includeField] = true;
  }
}

export function normalizeMcpThinkingLevel(raw: unknown): number {
  if (raw === undefined || raw === null) return 2;
  if (typeof raw === 'number' && isSynchronousThinkingLevel(raw)) return raw;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(MCP_THINKING_LEVELS, key)) return MCP_THINKING_LEVELS[key] as number;
    // Magpie CLI 把命令行数字参数作为字符串传入，这里兼容 "0"/"1"/"2"/"4"。
    if (key === '0' || key === '1' || key === '2' || key === '4') return Number(key);
  }
  throw codedError(
    `Invalid \`thinking_level\`: expected 0, 1, 2, 4 or one of ${Object.keys(MCP_THINKING_LEVELS).join(', ')}`,
    'INVALID_THINKING_LEVEL',
  );
}

export interface McpMessage {
  role: string;
  content: string | Array<Record<string, unknown>>;
}

export type McpAttachmentPart = Record<string, unknown>;

export type AskGeminiArgsResult = {
  model: string;
  messages: McpMessage[];
  thinking_level?: unknown;
}

export function applyAskGeminiThinking(
  payload: Record<string, unknown>,
  effectiveModel: string,
  { nativeTool = false }: { nativeTool?: boolean | undefined } = {},
): Record<string, unknown> {
  if (ignoresThinkingInput(effectiveModel, { nativeTool })) {
    if (!['thinking_level', 'reasoning_effort', 'reasoning'].some((key) => Object.hasOwn(payload, key))) {
      return payload;
    }
    const next: Record<string, unknown> = { ...payload };
    delete next.thinking_level;
    delete next.reasoning_effort;
    delete next.reasoning;
    return next;
  }
  const raw = Object.hasOwn(payload, 'thinking_level') ? payload.thinking_level : undefined;
  const level = normalizeMcpThinkingLevel(raw);
  return payload.thinking_level === level ? payload : { ...payload, thinking_level: level };
}

export function normalizeAskGeminiArgs(
  args: Record<string, unknown>,
  { allowedModels = Object.keys(MODEL_SPECS), loadImages, loadDocuments, deferThinking = false }: {
    allowedModels?: readonly string[] | undefined;
    loadImages?: ((images: unknown) => McpAttachmentPart[]) | undefined;
    loadDocuments?: ((documents: unknown) => McpAttachmentPart[]) | undefined;
    deferThinking?: boolean | undefined;
  } = {},
): AskGeminiArgsResult {
  assertArgsObject(args);
  const prompt = parseRequiredString(args.prompt, 'prompt');
  const system = parseOptionalString(args.system, 'system');
  const { rawModel, model } = parseModelArg(args.model, 'gemini-neon');
  if (!allowedModels.includes(model)) {
    throw codedError(`Unsupported model "${rawModel}". Supported: ${allowedModels.join(', ')}`, 'UNSUPPORTED_MODEL');
  }
  const ignoreThinking = ignoresThinkingInput(model);
  const deferThinkingNow = deferThinking && !ignoreThinking;
  const thinkingLevel = ignoreThinking || deferThinkingNow ? null : normalizeMcpThinkingLevel(args.thinking_level);
  const assertAttachmentCount = (count: number): void => {
    if (count > MAX_MCP_TOOL_IMAGES) {
      throw codedError(
        `Too many attachments (max ${String(MAX_MCP_TOOL_IMAGES)} combined images and PDF documents)`,
        'IMAGE_COUNT_EXCEEDED',
      );
    }
  };
  if (Array.isArray(args.images) && Array.isArray(args.documents)) {
    assertAttachmentCount(args.images.length + args.documents.length);
  }
  const imageParts = loadImages ? loadImages(args.images) : [];
  const documentParts = loadDocuments ? loadDocuments(args.documents) : [];
  const attachments = [...imageParts, ...documentParts];
  assertAttachmentCount(attachments.length);
  const messages = buildUserMessages(
    system,
    attachments.length ? [{ type: 'text', text: prompt }, ...attachments] : prompt,
);
  return {
    model,
    messages,
    ...(ignoreThinking
      ? {}
      : deferThinkingNow
        ? (args.thinking_level !== undefined ? { thinking_level: args.thinking_level } : {})
        : { thinking_level: thinkingLevel }),
  };
}

export type GeminiSearchArgsResult = {
  model: string;
  native_search: boolean;
  messages: McpMessage[];
}

export function normalizeGeminiSearchArgs(args: Record<string, unknown>): GeminiSearchArgsResult {
  assertArgsObject(args);
  const query = parseRequiredString(args.query, 'query');
  const system = parseOptionalString(args.system, 'system');
  return {
    model: 'gemini-auto',
    native_search: true,
    messages: buildUserMessages(system, query),
  };
}

export type GeminiYoutubeArgsResult = {
  model: string;
  thinking_level: number;
  native_youtube: boolean;
  messages: McpMessage[];
}

export function normalizeGeminiYoutubeArgs(args: Record<string, unknown>): GeminiYoutubeArgsResult {
  assertArgsObject(args);
  const videoId = extractPublicYouTubeVideoId(args.url);
  if (!videoId) {
    throw codedError(
      'Invalid `url` (INVALID_YOUTUBE_URL): expected a public YouTube video URL (youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/..., or youtube.com/live/...).',
      'INVALID_YOUTUBE_URL',
      { status: 400 },
  );
  }
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const rawPrompt = parseOptionalString(args.prompt, 'prompt').trim();
  const system = parseOptionalString(args.system, 'system');
  const { model } = parseModelArg(args.model, 'gemini-helium');
  const defaultThinking = model === 'gemini-helium' ? 1 : 2;
  const thinkingLevel = args.thinking_level === undefined || args.thinking_level === null
    ? defaultThinking
    : normalizeMcpThinkingLevel(args.thinking_level);
  if (!isNativeYoutubeModeAllowed(model, thinkingLevel)) {
    throw codedError(
      `Unsupported model/thinking_level for gemini_youtube (${model}, level ${String(thinkingLevel)}). Supported: gemini-helium (0..2) or gemini-neon (2).`,
      'UNSUPPORTED_NATIVE_YOUTUBE_MODE',
  );
  }
  const userText = rawPrompt
    ? `Analyze this YouTube video (${canonicalUrl}): ${rawPrompt}`
    : `Watch and summarize this YouTube video (${canonicalUrl}) with key takeaways and timestamps.`;
  return {
    model,
    thinking_level: thinkingLevel,
    native_youtube: true,
    messages: buildUserMessages(system.trim(), userText),
  };
}

export function normalizeGeminiGenerateImageArgs(
  args: Record<string, unknown>,
  {
    allowAutoModel = false,
    maxPromptBytes,
    maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES,
    defaultModel = 'nano-banana',
    loadReferenceImages,
  }: {
    allowAutoModel?: boolean | undefined;
    maxPromptBytes?: number | undefined;
    maxReferenceImages?: number | undefined;
    defaultModel?: string | undefined;
    loadReferenceImages?: ((images: unknown) => string[]) | undefined;
  } = {},
): Record<string, unknown> & { outputPath: string | null; model: string; modelSpec: { routingModel: string }; images?: unknown[] | undefined } {
  assertArgsObject(args);
  const outputPath = parseOptionalOutputPath(args.output_path, 'output_path');
  const effectiveMaxRefs = resolveEffectiveMaxRefs(maxReferenceImages, MAX_IMAGE_GEN_REFERENCE_IMAGES);
  const rawImages = args.images !== undefined
    ? normalizeReferenceImageList(args.images, effectiveMaxRefs, loadReferenceImages)
    : undefined;
  const normalized = normalizeImageGenerationRequest(
    {
      prompt: args.prompt,
      model: defaultModel,
      ...(args.aspect_ratio !== undefined ? { aspect_ratio: args.aspect_ratio } : {}),
      ...(rawImages !== undefined ? { images: rawImages } : {}),
    },
    {
      maxReferenceImages: effectiveMaxRefs,
      defaultModel,
      allowAutoModel,
      ...(maxPromptBytes !== undefined ? { maxPromptBytes } : {}),
    },
);
  return { ...normalized, outputPath };
}

function prepareSupplementalMediaArgs(
  args: Record<string, unknown>,
  allowModel: boolean,
  supplementalPathKey: string,
  supplementalFlagKey: string,
): { outputPath: string | null; supplementalPath: string | null; nativeBody: Record<string, unknown> } {
  assertArgsObject(args);
  const outputPath = parseOptionalOutputPath(args.output_path, 'output_path');
  const supplementalPath = parseOptionalOutputPath(args[supplementalPathKey], supplementalPathKey);
  const nativeBody: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k !== 'output_path' && k !== supplementalPathKey) nativeBody[k] = v;
  }
  assertModelArgAllowed(nativeBody, allowModel);
  reconcileSupplementalOutputFlag(nativeBody, supplementalPath, supplementalPathKey, supplementalFlagKey);
  return { outputPath, supplementalPath, nativeBody };
}

export function normalizeGeminiGenerateMusicArgs(
  args: Record<string, unknown>,
  {
    allowModel = false,
    allowAutoModel = false,
    maxPromptBytes,
    defaultModel = 'lyria',
  }: {
    allowModel?: boolean | undefined;
    allowAutoModel?: boolean | undefined;
    maxPromptBytes?: number | undefined;
    defaultModel?: string | undefined;
  } = {},
): Record<string, unknown> & { outputPath: string | null; coverOutputPath: string | null; model: string; modelSpec: { routingModel: string }; images?: unknown[] | undefined } {
  const { outputPath, supplementalPath: coverOutputPath, nativeBody } = prepareSupplementalMediaArgs(
    args,
    allowModel,
    'cover_output_path',
    'include_cover',
  );
  const normalized = normalizeMusicGenerationRequest(nativeBody, {
    defaultModel,
    allowAutoModel,
    ...(maxPromptBytes !== undefined ? { maxPromptBytes } : {}),
  });
  return { ...normalized, outputPath, coverOutputPath };
}

export function normalizeGeminiGenerateVideoArgs(
  args: Record<string, unknown>,
  {
    allowModel = false,
    maxPromptBytes,
    maxReferenceImages = MAX_VIDEO_GEN_REFERENCE_IMAGES,
    defaultModel = 'veo',
    loadReferenceImages,
  }: {
    allowModel?: boolean | undefined;
    maxPromptBytes?: number | undefined;
    maxReferenceImages?: number | undefined;
    defaultModel?: string | undefined;
    loadReferenceImages?: ((images: unknown) => string[]) | undefined;
  } = {},
): Record<string, unknown> & { outputPath: string | null; thumbnailOutputPath: string | null; model: string; modelSpec: { routingModel: string }; images?: unknown[] | undefined } {
  const { outputPath, supplementalPath: thumbnailOutputPath, nativeBody } = prepareSupplementalMediaArgs(
    args,
    allowModel,
    'thumbnail_output_path',
    'include_thumbnail',
  );
  const effectiveMaxRefs = resolveEffectiveMaxRefs(maxReferenceImages, MAX_VIDEO_GEN_REFERENCE_IMAGES);
  if (nativeBody.images !== undefined) {
    nativeBody.images = normalizeReferenceImageList(nativeBody.images, effectiveMaxRefs, loadReferenceImages);
  }
  const normalized = normalizeVideoGenerationRequest(nativeBody, {
    defaultModel,
    maxReferenceImages: effectiveMaxRefs,
    ...(maxPromptBytes !== undefined ? { maxPromptBytes } : {}),
  });
  return { ...normalized, outputPath, thumbnailOutputPath };
}

