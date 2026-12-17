// MCP tool argument normalization (input: raw tool args; output: gateway-ready bodies or coded errors).
import { MODEL_SPECS, canonicalModel, isNativeYoutubeModeAllowed, extractPublicYouTubeVideoId } from '../openai-contract.ts';
import { decodeDocumentDataUrl, decodeImageDataUrl } from '../image-input.ts';
import { MAX_IMAGE_GEN_REFERENCE_IMAGES, normalizeImageGenerationRequest } from './native-image-generation.ts';
import { normalizeMusicGenerationRequest } from './native-music-generation.ts';
import { MAX_VIDEO_GEN_REFERENCE_IMAGES, normalizeVideoGenerationRequest } from './native-video-generation.ts';
import { MAX_MCP_TOOL_IMAGES, MCP_THINKING_LEVEL_MAP, MCP_THINKING_LEVELS } from './mcp-tool-definitions.ts';

export function normalizeMcpThinkingLevel(raw: unknown): number {
  if (raw === undefined || raw === null) return 2;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 2) return raw;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(MCP_THINKING_LEVEL_MAP, key)) return MCP_THINKING_LEVELS[key] as number;
    // Magpie CLI 把命令行数字参数作为字符串传入，这里兼容 "0"/"1"/"2"。
    if (key === '0' || key === '1' || key === '2') return Number(key);
  }
  throw Object.assign(
    new Error('Invalid `thinking_level`: expected 0..2 or one of off, none, minimal, low, medium, high, xhigh'),
    { code: 'INVALID_THINKING_LEVEL' },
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
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const prompt = typeof args.prompt === 'string' ? args.prompt : '';
  if (!prompt.trim()) {
    throw Object.assign(new Error('`prompt` must be a non-empty string'), { code: 'INVALID_ARGUMENTS' });
  }
  const system = args.system === undefined ? '' : typeof args.system === 'string' ? args.system : null;
  if (system === null) {
    throw Object.assign(new Error('`system` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const rawModel = args.model === undefined ? 'gemini-neon' : args.model;
  if (typeof rawModel !== 'string') {
    throw Object.assign(new Error('`model` must be a string'), { code: 'UNSUPPORTED_MODEL' });
  }
  const model = canonicalModel(rawModel.trim());
  if (!allowedModels.includes(model)) {
    throw Object.assign(new Error(`Unsupported model "${rawModel}". Supported: ${allowedModels.join(', ')}`), {
      code: 'UNSUPPORTED_MODEL',
    });
  }
  const thinkingLevel = normalizeMcpThinkingLevel(args.thinking_level);
  if (
    Array.isArray(args.images) &&
    Array.isArray(args.documents) &&
    args.images.length + args.documents.length > MAX_MCP_TOOL_IMAGES
  ) {
    throw Object.assign(
      new Error(`Too many attachments (max ${String(MAX_MCP_TOOL_IMAGES)} combined images and PDF documents)`),
      { code: 'IMAGE_COUNT_EXCEEDED' },
    );
  }
  const imageParts = loadImages ? loadImages(args.images) : loadInlineOnlyImageParts(args.images, { validate: !deferInlineDecode });
  const documentParts = loadDocuments ? loadDocuments(args.documents) : loadInlineOnlyDocumentParts(args.documents, { validate: !deferInlineDecode });
  const attachments = [...imageParts, ...documentParts];
  if (attachments.length > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(
      new Error(`Too many attachments (max ${String(MAX_MCP_TOOL_IMAGES)} combined images and PDF documents)`),
      { code: 'IMAGE_COUNT_EXCEEDED' },
    );
  }
  const messages: McpMessage[] = [];
  if (system.trim()) messages.push({ role: 'system', content: system });
  messages.push({
    role: 'user',
    content: attachments.length ? [{ type: 'text', text: prompt }, ...attachments] : prompt,
  });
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
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const query = typeof args.query === 'string' ? args.query : '';
  if (!query.trim()) {
    throw Object.assign(new Error('`query` must be a non-empty string'), { code: 'INVALID_ARGUMENTS' });
  }
  const system = args.system === undefined ? '' : typeof args.system === 'string' ? args.system : null;
  if (system === null) {
    throw Object.assign(new Error('`system` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const messages: McpMessage[] = [];
  if (system.trim()) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: query });
  return {
    model: 'gemini-hydrogen',
    thinking_level: 1,
    native_search: true,
    messages,
  };
}

export type GeminiYoutubeArgsResult = {
  model: string;
  thinking_level: number;
  native_youtube: boolean;
  messages: McpMessage[];
}

export function normalizeGeminiYoutubeArgs(args: Record<string, unknown>): GeminiYoutubeArgsResult {
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const videoId = extractPublicYouTubeVideoId(args.url);
  if (!videoId) {
    throw Object.assign(
      new Error('Invalid `url` (INVALID_YOUTUBE_URL): expected a public YouTube video URL (youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/..., or youtube.com/live/...).'),
      { code: 'INVALID_YOUTUBE_URL', status: 400 },
    );
  }
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const rawPrompt = args.prompt === undefined ? '' : typeof args.prompt === 'string' ? args.prompt.trim() : null;
  if (rawPrompt === null) {
    throw Object.assign(new Error('`prompt` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const system = args.system === undefined ? '' : typeof args.system === 'string' ? args.system : null;
  if (system === null) {
    throw Object.assign(new Error('`system` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const rawModel = args.model === undefined ? 'gemini-hydrogen' : args.model;
  if (typeof rawModel !== 'string') {
    throw Object.assign(new Error('`model` must be a string'), { code: 'UNSUPPORTED_MODEL' });
  }
  const model = canonicalModel(rawModel.trim());
  const defaultThinking = model === 'gemini-hydrogen' ? 1 : 2;
  const thinkingLevel = args.thinking_level === undefined || args.thinking_level === null
    ? defaultThinking
    : normalizeMcpThinkingLevel(args.thinking_level);
  if (!isNativeYoutubeModeAllowed(model, thinkingLevel)) {
    throw Object.assign(
      new Error(`Unsupported model/thinking_level for gemini_youtube (${model}, level ${String(thinkingLevel)}). Supported: gemini-hydrogen (0..2) or gemini-neon (2).`),
      { code: 'UNSUPPORTED_NATIVE_YOUTUBE_MODE' },
    );
  }
  const userText = rawPrompt
    ? `Analyze this YouTube video (${canonicalUrl}): ${rawPrompt}`
    : `Watch and summarize this YouTube video (${canonicalUrl}) with key takeaways and timestamps.`;
  const messages: McpMessage[] = [];
  if (system.trim()) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: userText });
  return {
    model,
    thinking_level: thinkingLevel,
    native_youtube: true,
    messages,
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
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const outputPath = args.output_path === undefined || args.output_path === null
    ? null
    : typeof args.output_path === 'string' && args.output_path.trim()
      ? args.output_path.trim()
      : (() => {
          throw Object.assign(new Error('`output_path` must be a non-empty string'), { code: 'INVALID_ARGUMENTS' });
        })();
  if (outputPath && !allowOutputPath) {
    throw Object.assign(
      new Error('`output_path` is only supported in local stdio MCP mode, not on HTTP /mcp.'),
      { code: 'OUTPUT_PATH_DISABLED' },
    );
  }
  const effectiveMaxRefs =
    Number.isSafeInteger(maxReferenceImages) && maxReferenceImages > 0
      ? Math.min(maxReferenceImages, MAX_IMAGE_GEN_REFERENCE_IMAGES)
      : MAX_IMAGE_GEN_REFERENCE_IMAGES;
  let rawImages;
  if (args.images !== undefined) {
    if (!Array.isArray(args.images)) {
      throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
    }
    if (args.images.length > effectiveMaxRefs) {
      throw Object.assign(
        new Error(`Too many reference images (max ${String(effectiveMaxRefs)})`),
        { code: 'IMAGE_COUNT_EXCEEDED' },
      );
    }
    rawImages = loadReferenceImages
      ? loadReferenceImages(args.images)
      : loadInlineOnlyImageParts(args.images, { validate: false }).map((part) => part.image_url.url);
  }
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
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const parseOptionalPath = (raw: unknown, fieldName: string): string | null => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    throw Object.assign(new Error(`\`${fieldName}\` must be a non-empty string`), { code: 'INVALID_ARGUMENTS' });
  };
  const outputPath = parseOptionalPath(args.output_path, 'output_path');
  const coverOutputPath = parseOptionalPath(args.cover_output_path, 'cover_output_path');
  if ((outputPath || coverOutputPath) && !allowOutputPath) {
    throw Object.assign(
      new Error('`output_path` and `cover_output_path` are only supported in local stdio MCP mode, not on HTTP /mcp.'),
      { code: 'OUTPUT_PATH_DISABLED' },
    );
  }
  const nativeBody = { ...args };
  delete nativeBody.output_path;
  delete nativeBody.cover_output_path;
  if (!allowModel && Object.hasOwn(nativeBody, 'model')) {
    throw Object.assign(new Error('Unsupported argument "model"'), { code: 'INVALID_ARGUMENTS' });
  }
  if (coverOutputPath) {
    if (nativeBody.include_cover === false) {
      throw Object.assign(
        new Error('Cannot specify `cover_output_path` when `include_cover` is false.'),
        { code: 'INVALID_ARGUMENTS' },
      );
    }
    if (nativeBody.include_cover === undefined || nativeBody.include_cover === null) {
      nativeBody.include_cover = true;
    }
  }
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
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const parseOptionalPath = (raw: unknown, fieldName: string): string | null => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    throw Object.assign(new Error(`\`${fieldName}\` must be a non-empty string`), { code: 'INVALID_ARGUMENTS' });
  };
  const outputPath = parseOptionalPath(args.output_path, 'output_path');
  const thumbnailOutputPath = parseOptionalPath(args.thumbnail_output_path, 'thumbnail_output_path');
  if ((outputPath || thumbnailOutputPath) && !allowOutputPath) {
    throw Object.assign(
      new Error('`output_path` and `thumbnail_output_path` are only supported in local stdio MCP mode, not on HTTP /mcp.'),
      { code: 'OUTPUT_PATH_DISABLED' },
    );
  }
  const effectiveMaxRefs =
    Number.isSafeInteger(maxReferenceImages) && maxReferenceImages > 0
      ? Math.min(maxReferenceImages, MAX_VIDEO_GEN_REFERENCE_IMAGES)
      : MAX_VIDEO_GEN_REFERENCE_IMAGES;
  const nativeBody = { ...args };
  delete nativeBody.output_path;
  delete nativeBody.thumbnail_output_path;
  if (!allowModel && Object.hasOwn(nativeBody, 'model')) {
    throw Object.assign(new Error('Unsupported argument "model"'), { code: 'INVALID_ARGUMENTS' });
  }
  if (nativeBody.images !== undefined) {
    if (!Array.isArray(nativeBody.images)) {
      throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
    }
    if (nativeBody.images.length > effectiveMaxRefs) {
      throw Object.assign(
        new Error(`Too many reference images (max ${String(effectiveMaxRefs)})`),
        { code: 'IMAGE_COUNT_EXCEEDED' },
      );
    }
    nativeBody.images = loadReferenceImages
      ? loadReferenceImages(nativeBody.images)
      : loadInlineOnlyImageParts(nativeBody.images, { validate: false }).map((part) => part.image_url.url);
  }
  if (thumbnailOutputPath) {
    if (nativeBody.include_thumbnail === false) {
      throw Object.assign(
        new Error('Cannot specify `thumbnail_output_path` when `include_thumbnail` is false.'),
        { code: 'INVALID_ARGUMENTS' },
      );
    }
    if (nativeBody.include_thumbnail === undefined || nativeBody.include_thumbnail === null) {
      nativeBody.include_thumbnail = true;
    }
  }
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

export function loadInlineOnlyImageParts(images: unknown, { validate = true }: { validate?: boolean | undefined } = {}): InlineImagePart[] {
  if (images === undefined) return [];
  if (!Array.isArray(images)) {
    throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (images.length > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(new Error(`Too many images (max ${String(MAX_MCP_TOOL_IMAGES)})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  const parts: InlineImagePart[] = [];
  for (const item of images as Array<Record<string, unknown> | null>) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error('Each image entry must be an object with `url`'), { code: 'INVALID_ARGUMENTS' });
    }
    if (item.path !== undefined) {
      throw Object.assign(
        new Error('Local filesystem `images[].path` is disabled on HTTP /mcp; pass inline `data:image/...` in `url` instead.'),
        { code: 'LOCAL_IMAGE_PATH_DISABLED' },
      );
    }
    if (typeof item.url !== 'string' || !item.url.trim()) {
      throw Object.assign(new Error('Each image entry must specify an inline `data:image/...` `url`'), {
        code: 'INVALID_ARGUMENTS',
      });
    }
    const rawUrl = item.url.trim();
    if (!validate && !rawUrl.startsWith('data:')) {
      throw Object.assign(new Error('Each image entry must specify an inline `data:image/...` `url`'), {
        code: 'UNSUPPORTED_IMAGE_URL',
      });
    }
    const url = validate ? decodeImageDataUrl(rawUrl).url : rawUrl;
    parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
  }
  return parts;
}

export type InlineDocumentPart = {
  type: string;
  file: { file_data: string };
};

export function loadInlineOnlyDocumentParts(documents: unknown, { validate = true }: { validate?: boolean | undefined } = {}): InlineDocumentPart[] {
  if (documents === undefined) return [];
  if (!Array.isArray(documents)) {
    throw Object.assign(new Error('`documents` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (documents.length > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(new Error(`Too many documents (max ${String(MAX_MCP_TOOL_IMAGES)})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  const parts: InlineDocumentPart[] = [];
  for (const item of documents as Array<Record<string, unknown> | null>) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error('Each document entry must be an object with `url`'), { code: 'INVALID_ARGUMENTS' });
    }
    if (item.path !== undefined) {
      throw Object.assign(
        new Error('Local filesystem `documents[].path` is disabled on HTTP /mcp; pass inline `data:application/pdf;base64,...` in `url` instead.'),
        { code: 'LOCAL_DOCUMENT_PATH_DISABLED' },
      );
    }
    if (typeof item.url !== 'string' || !item.url.trim()) {
      throw Object.assign(new Error('Each document entry must specify an inline `data:application/pdf;base64,...` `url`'), {
        code: 'INVALID_ARGUMENTS',
      });
    }
    const rawUrl = item.url.trim();
    if (!validate && !rawUrl.startsWith('data:')) {
      throw Object.assign(new Error('Each document entry must specify an inline `data:application/pdf;base64,...` `url`'), {
        code: 'UNSUPPORTED_DOCUMENT_URL',
      });
    }
    const url = validate ? decodeDocumentDataUrl(rawUrl).url : rawUrl;
    parts.push({ type: 'file', file: { file_data: url } });
  }
  return parts;
}
