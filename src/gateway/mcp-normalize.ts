// MCP tool argument normalization (input: raw tool args; output: gateway-ready bodies or coded errors).
import { MODEL_SPECS, canonicalModel, isNativeYoutubeModeAllowed, extractPublicYouTubeVideoId } from '../openai-contract.ts';
import { decodeDocumentDataUrl, decodeImageDataUrl } from '../image-input.ts';
import { MAX_IMAGE_GEN_REFERENCE_IMAGES, normalizeImageGenerationRequest } from './native-image-generation.ts';
import { normalizeMusicGenerationRequest } from './native-music-generation.ts';
import { MAX_VIDEO_GEN_REFERENCE_IMAGES, normalizeVideoGenerationRequest } from './native-video-generation.ts';
import { MAX_MCP_TOOL_IMAGES, MCP_THINKING_LEVEL_MAP, MCP_THINKING_LEVELS } from './mcp-tool-definitions.ts';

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

function assertOutputPathsAllowed(allowOutputPath: boolean, hasAnyPath: boolean, fieldNames: readonly string[]): void {
  if (!hasAnyPath || allowOutputPath) return;
  const formatted = fieldNames.map((name) => `\`${name}\``);
  const subject = formatted.length === 1
    ? `${formatted[0] as string} is`
    : `${formatted.join(' and ')} are`;
  throw codedError(`${subject} only supported in local stdio MCP mode, not on HTTP /mcp.`, 'OUTPUT_PATH_DISABLED');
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
  return loadReferenceImages
    ? loadReferenceImages(raw)
    : loadInlineOnlyImageParts(raw, { validate: false }).map((part) => part.image_url.url);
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
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 2) return raw;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(MCP_THINKING_LEVEL_MAP, key)) return MCP_THINKING_LEVELS[key] as number;
    // Magpie CLI 把命令行数字参数作为字符串传入，这里兼容 "0"/"1"/"2"。
    if (key === '0' || key === '1' || key === '2') return Number(key);
  }
  throw codedError(
    'Invalid `thinking_level`: expected 0..2 or one of off, none, minimal, low, medium, high, xhigh',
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
  thinking_level?: number | undefined;
}

export function normalizeAskGeminiArgs(
  args: Record<string, unknown>,
  { allowedModels = Object.keys(MODEL_SPECS), loadImages, loadDocuments, deferInlineDecode = false }: {
    allowedModels?: readonly string[] | undefined;
    loadImages?: ((images: unknown) => McpAttachmentPart[]) | undefined;
    loadDocuments?: ((documents: unknown) => McpAttachmentPart[]) | undefined;
    deferInlineDecode?: boolean | undefined;
  } = {},
): AskGeminiArgsResult {
  assertArgsObject(args);
  const prompt = parseRequiredString(args.prompt, 'prompt');
  const system = parseOptionalString(args.system, 'system');
  const { rawModel, model } = parseModelArg(args.model, 'gemini-neon');
  if (!allowedModels.includes(model)) {
    throw codedError(`Unsupported model "${rawModel}". Supported: ${allowedModels.join(', ')}`, 'UNSUPPORTED_MODEL');
  }
  const thinkingLevel = normalizeMcpThinkingLevel(args.thinking_level);
  if (
    Array.isArray(args.images) &&
    Array.isArray(args.documents) &&
    args.images.length + args.documents.length > MAX_MCP_TOOL_IMAGES
) {
    throw codedError(
      `Too many attachments (max ${String(MAX_MCP_TOOL_IMAGES)} combined images and PDF documents)`,
      'IMAGE_COUNT_EXCEEDED',
  );
  }
  const imageParts = loadImages ? loadImages(args.images) : loadInlineOnlyImageParts(args.images, { validate: !deferInlineDecode });
  const documentParts = loadDocuments ? loadDocuments(args.documents) : loadInlineOnlyDocumentParts(args.documents, { validate: !deferInlineDecode });
  const attachments = [...imageParts, ...documentParts];
  if (attachments.length > MAX_MCP_TOOL_IMAGES) {
    throw codedError(
      `Too many attachments (max ${String(MAX_MCP_TOOL_IMAGES)} combined images and PDF documents)`,
      'IMAGE_COUNT_EXCEEDED',
  );
  }
  const messages = buildUserMessages(
    system,
    attachments.length ? [{ type: 'text', text: prompt }, ...attachments] : prompt,
);
  return {
    model,
    messages,
    ...(model === 'gemini-auto' ? {} : { thinking_level: thinkingLevel }),
  };
}

export type GeminiSearchArgsResult = {
  model: string;
  thinking_level: number;
  native_search: boolean;
  messages: McpMessage[];
}

export function normalizeGeminiSearchArgs(args: Record<string, unknown>): GeminiSearchArgsResult {
  assertArgsObject(args);
  const query = parseRequiredString(args.query, 'query');
  const system = parseOptionalString(args.system, 'system');
  return {
    model: 'gemini-hydrogen',
    thinking_level: 1,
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
  const { model } = parseModelArg(args.model, 'gemini-hydrogen');
  const defaultThinking = model === 'gemini-hydrogen' ? 1 : 2;
  const thinkingLevel = args.thinking_level === undefined || args.thinking_level === null
    ? defaultThinking
    : normalizeMcpThinkingLevel(args.thinking_level);
  if (!isNativeYoutubeModeAllowed(model, thinkingLevel)) {
    throw codedError(
      `Unsupported model/thinking_level for gemini_youtube (${model}, level ${String(thinkingLevel)}). Supported: gemini-hydrogen (0..2) or gemini-neon (2).`,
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
    messages: buildUserMessages(system, userText),
  };
}

export function normalizeGeminiGenerateImageArgs(
  args: Record<string, unknown>,
  {
    allowOutputPath = false,
    allowAutoModel = false,
    maxPromptBytes,
    maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES,
    defaultModel = 'nano-banana',
    loadReferenceImages,
  }: {
    allowOutputPath?: boolean | undefined;
    allowAutoModel?: boolean | undefined;
    maxPromptBytes?: number | undefined;
    maxReferenceImages?: number | undefined;
    defaultModel?: string | undefined;
    loadReferenceImages?: ((images: unknown) => string[]) | undefined;
  } = {},
): Record<string, unknown> & { outputPath: string | null; model: string; modelSpec: { routingModel: string }; images?: unknown[] | undefined } {
  assertArgsObject(args);
  const outputPath = parseOptionalOutputPath(args.output_path, 'output_path');
  assertOutputPathsAllowed(allowOutputPath, Boolean(outputPath), ['output_path']);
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

export function normalizeGeminiGenerateMusicArgs(
  args: Record<string, unknown>,
  {
    allowOutputPath = false,
    allowModel = false,
    allowAutoModel = false,
    maxPromptBytes,
    defaultModel = 'lyria',
  }: {
    allowOutputPath?: boolean | undefined;
    allowModel?: boolean | undefined;
    allowAutoModel?: boolean | undefined;
    maxPromptBytes?: number | undefined;
    defaultModel?: string | undefined;
  } = {},
): Record<string, unknown> & { outputPath: string | null; coverOutputPath: string | null; model: string; modelSpec: { routingModel: string }; images?: unknown[] | undefined } {
  assertArgsObject(args);
  const outputPath = parseOptionalOutputPath(args.output_path, 'output_path');
  const coverOutputPath = parseOptionalOutputPath(args.cover_output_path, 'cover_output_path');
  assertOutputPathsAllowed(allowOutputPath, Boolean(outputPath || coverOutputPath), ['output_path', 'cover_output_path']);
  const nativeBody = { ...args };
  delete nativeBody.output_path;
  delete nativeBody.cover_output_path;
  assertModelArgAllowed(nativeBody, allowModel);
  reconcileSupplementalOutputFlag(nativeBody, coverOutputPath, 'cover_output_path', 'include_cover');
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
    allowOutputPath = false,
    allowModel = false,
    maxPromptBytes,
    maxReferenceImages = MAX_VIDEO_GEN_REFERENCE_IMAGES,
    defaultModel = 'veo',
    loadReferenceImages,
  }: {
    allowOutputPath?: boolean | undefined;
    allowModel?: boolean | undefined;
    maxPromptBytes?: number | undefined;
    maxReferenceImages?: number | undefined;
    defaultModel?: string | undefined;
    loadReferenceImages?: ((images: unknown) => string[]) | undefined;
  } = {},
): Record<string, unknown> & { outputPath: string | null; thumbnailOutputPath: string | null; model: string; modelSpec: { routingModel: string }; images?: unknown[] | undefined } {
  assertArgsObject(args);
  const outputPath = parseOptionalOutputPath(args.output_path, 'output_path');
  const thumbnailOutputPath = parseOptionalOutputPath(args.thumbnail_output_path, 'thumbnail_output_path');
  assertOutputPathsAllowed(allowOutputPath, Boolean(outputPath || thumbnailOutputPath), ['output_path', 'thumbnail_output_path']);
  const effectiveMaxRefs = resolveEffectiveMaxRefs(maxReferenceImages, MAX_VIDEO_GEN_REFERENCE_IMAGES);
  const nativeBody = { ...args };
  delete nativeBody.output_path;
  delete nativeBody.thumbnail_output_path;
  assertModelArgAllowed(nativeBody, allowModel);
  if (nativeBody.images !== undefined) {
    nativeBody.images = normalizeReferenceImageList(nativeBody.images, effectiveMaxRefs, loadReferenceImages);
  }
  reconcileSupplementalOutputFlag(nativeBody, thumbnailOutputPath, 'thumbnail_output_path', 'include_thumbnail');
  const normalized = normalizeVideoGenerationRequest(nativeBody, {
    defaultModel,
    maxReferenceImages: effectiveMaxRefs,
    ...(maxPromptBytes !== undefined ? { maxPromptBytes } : {}),
  });
  return { ...normalized, outputPath, thumbnailOutputPath };
}

export type InlineImagePart = {
  type: string;
  image_url: { url: string; detail: string };
};

export type InlineDocumentPart = {
  type: string;
  file: { file_data: string };
};

interface InlineAttachmentSpec<T> {
  fieldName: string;
  singular: string;
  dataUrlHint: string;
  localPathDisabledCode: string;
  unsupportedUrlCode: string;
  decode: (rawUrl: string) => { url: string };
  buildPart: (url: string) => T;
}

function loadInlineOnlyAttachmentParts<T>(
  raw: unknown,
  { validate = true }: { validate?: boolean | undefined },
  spec: InlineAttachmentSpec<T>,
): T[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw codedError(`\`${spec.fieldName}\` must be an array`, 'INVALID_ARGUMENTS');
  }
  if (raw.length > MAX_MCP_TOOL_IMAGES) {
    throw codedError(`Too many ${spec.fieldName} (max ${String(MAX_MCP_TOOL_IMAGES)})`, 'IMAGE_COUNT_EXCEEDED');
  }
  const parts: T[] = [];
  for (const item of raw as Array<Record<string, unknown> | null>) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw codedError(`Each ${spec.singular} entry must be an object with \`url\``, 'INVALID_ARGUMENTS');
    }
    if (item.path !== undefined) {
      throw codedError(
        `Local filesystem \`${spec.fieldName}[].path\` is disabled on HTTP /mcp; pass inline \`${spec.dataUrlHint}\` in \`url\` instead.`,
        spec.localPathDisabledCode,
    );
    }
    if (typeof item.url !== 'string' || !item.url.trim()) {
      throw codedError(`Each ${spec.singular} entry must specify an inline \`${spec.dataUrlHint}\` \`url\``, 'INVALID_ARGUMENTS');
    }
    const rawUrl = item.url.trim();
    if (!validate && !rawUrl.startsWith('data:')) {
      throw codedError(
        `Each ${spec.singular} entry must specify an inline \`${spec.dataUrlHint}\` \`url\``,
        spec.unsupportedUrlCode,
    );
    }
    const url = validate ? spec.decode(rawUrl).url : rawUrl;
    parts.push(spec.buildPart(url));
  }
  return parts;
}

const INLINE_IMAGE_SPEC: InlineAttachmentSpec<InlineImagePart> = {
  fieldName: 'images',
  singular: 'image',
  dataUrlHint: 'data:image/...',
  localPathDisabledCode: 'LOCAL_IMAGE_PATH_DISABLED',
  unsupportedUrlCode: 'UNSUPPORTED_IMAGE_URL',
  decode: decodeImageDataUrl,
  buildPart: (url) => ({ type: 'image_url', image_url: { url, detail: 'auto' } }),
};

const INLINE_DOCUMENT_SPEC: InlineAttachmentSpec<InlineDocumentPart> = {
  fieldName: 'documents',
  singular: 'document',
  dataUrlHint: 'data:application/pdf;base64,...',
  localPathDisabledCode: 'LOCAL_DOCUMENT_PATH_DISABLED',
  unsupportedUrlCode: 'UNSUPPORTED_DOCUMENT_URL',
  decode: decodeDocumentDataUrl,
  buildPart: (url) => ({ type: 'file', file: { file_data: url } }),
};

export function loadInlineOnlyImageParts(images: unknown, options: { validate?: boolean | undefined } = {}): InlineImagePart[] {
  return loadInlineOnlyAttachmentParts(images, options, INLINE_IMAGE_SPEC);
}

export function loadInlineOnlyDocumentParts(documents: unknown, options: { validate?: boolean | undefined } = {}): InlineDocumentPart[] {
  return loadInlineOnlyAttachmentParts(documents, options, INLINE_DOCUMENT_SPEC);
}
