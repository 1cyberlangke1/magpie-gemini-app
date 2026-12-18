import os from 'node:os';
import path from 'node:path';
import { NativeDirectProvider } from '../../src/native-provider.ts';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.ts';
import { runNativeToolTurn } from '../../src/gateway/native-search-diagnostic.ts';
import {
  runNativeImageGeneration,
  downloadGeneratedImage as defaultDownloadGeneratedImage,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
} from '../../src/gateway/native-image-generation.ts';
import {
  runNativeMusicGeneration,
  downloadGeneratedMusic as defaultDownloadGeneratedMusic,
} from '../../src/gateway/native-music-generation.ts';
import {
  runNativeVideoGeneration,
  pollNativeVideoTurn as defaultPollVideoTurn,
  downloadGeneratedVideo as defaultDownloadGeneratedVideo,
  DEFAULT_VIDEO_GEN_TIMEOUT_MS,
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
} from '../../src/gateway/native-video-generation.ts';
import { createValidatedImageCache } from '../../src/image-input.ts';
import { createImageBlobCache } from '../../src/gateway/image-upload.ts';
import { MODEL_SPECS } from '../../src/openai-contract.ts';
import { isModelExcludedForTier } from '../../src/gateway/subscription.ts';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.ts';
import {
  buildMcpToolDefinitions,
  MAX_MCP_TOOL_IMAGES,
  type McpToolDefinition,
} from '../../src/gateway/mcp-tool-definitions.ts';
import {
  normalizeAskGeminiArgs,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
  normalizeGeminiGenerateImageArgs,
  normalizeGeminiGenerateMusicArgs,
  normalizeGeminiGenerateVideoArgs,
} from '../../src/gateway/mcp-normalize.ts';

export type { McpToolDefinition };

const ALLOWED_DIRECT_MODELS = Object.freeze(Object.keys(MODEL_SPECS));

export function buildMagpieToolDefinitions({ includeYoutube = false }: { includeYoutube?: boolean | undefined } = {}): ReadonlyArray<McpToolDefinition> {
  return Object.freeze(
    buildMcpToolDefinitions({
      includeYoutube,
      models: ALLOWED_DIRECT_MODELS,
    }),
  );
}

function formatMcpCitationsMarkdown(annotations: unknown): string {
  if (!Array.isArray(annotations) || !annotations.length) return '';
  const items: unknown[] = annotations;
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of items) {
    const itemRecord = item !== null && typeof item === 'object' ? item as Record<string, unknown> : null;
    if (!itemRecord) continue;
    const rawCitation = itemRecord.url_citation;
    const citation = rawCitation !== null && typeof rawCitation === 'object' ? rawCitation as Record<string, unknown> : itemRecord;
    const url = typeof citation.url === 'string' ? citation.url.trim() : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = (typeof citation.title === 'string' ? citation.title.trim() : '') || url;
    lines.push(`- [${title}](${url})`);
  }
  return lines.length ? `\n\n### Sources\n${lines.join('\n')}` : '';
}
import type { McpCredential } from './tool-types.ts';
import {
  MAX_INLINE_MCP_IMAGE_BYTES,
  createAttachmentByteBudget,
  loadLocalOrInlineDocumentPartsAsync,
  loadLocalOrInlineImagePartsAsync,
  loadReferenceImagesAsync,
  preflightGeneratedImageOutputPath,
  saveGeneratedMediaFile,
  validateDocumentEntryList,
  validateImageEntryList,
} from './media-attachments.ts';
import type { ValidatedImageCache } from './media-attachments.ts';

// 输入：MCP 工具参数；输出：记录视图；预期：未知字段保留给 normalize 层校验。
export type McpToolArgs = Record<string, unknown>;

// 输入：工具处理器需要的认证能力；输出：Magpie/测试适配器可满足的窄接口；预期：仅 getValidCredential 必填。
export interface McpToolAuthManager {
  getValidCredential: (options?: {
    signal?: AbortSignal | undefined;
    forceRefresh?: boolean | undefined;
    expectedAccountEpoch?: number | undefined;
  }) => Promise<McpCredential>;
  dispose?: (() => void) | undefined;
}

// 输入：透传依赖函数；输出：可注入任意签名实现；预期：仅转发给上游生成/轮次函数。
export type PassThroughFunction = (...args: never[]) => Promise<unknown>;

// 输入：工具调用结果；输出：插件与测试消费视图；预期：错误时 isError=true。
export interface McpToolResult {
  content: McpContentItem[];
  isError?: boolean | undefined;
  structuredContent?: unknown;
  _meta?: Record<string, unknown> | undefined;
  [key: string]: unknown;
}
export type McpContentItem =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: string; text?: string | undefined; data?: string | undefined; mimeType?: string | undefined; [key: string]: unknown };

interface DirectNativeResult {
  content: string;
  toolCalls: unknown[];
  model: string;
  annotations: unknown[];
  nativeYoutube?: { conversationCleanedUp?: boolean | null | undefined; [key: string]: unknown } | undefined;
  usage: unknown;
  incomplete: boolean;
  incompleteReason: unknown;
}

const DEFAULT_TIMEOUT_MS = 180_000;

const RETRYABLE_DIRECT_AUTH_CODES = new Set([
  'NATIVE_PERMISSION_OR_AUTH',
  'NATIVE_AUTH_REJECTED',
  'NATIVE_PERMISSION_REJECTED',
]);
const FRIENDLY_AUTH_ERROR_CODES = new Set([
  ...RETRYABLE_DIRECT_AUTH_CODES,
  'OAUTH_REFRESH_FAILED',
  'QUOTA_AUTH_REJECTED',
]);

function formatUnknownText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Error) return value.message;
  return '';
}

function formatErrorMessage(err: unknown): string {
  const view = err as { message?: unknown } | null;
  return formatUnknownText(view?.message) || formatUnknownText(err) || 'Unknown error';
}

// 输入：任意错误与登录命令；输出：用户可读的错误文本；预期：认证/配额类错误给出可执行下一步。
function formatFriendlyMcpError(err: unknown, loginCommand: string = 'magpie plugin login gemini-app'): string {
  const view = err as { code?: unknown; message?: unknown; publicMessage?: unknown } | null;
  const code: string = typeof view?.code === 'string' ? view.code : '';
  if (code === 'MCP_AUTH_REQUIRED') {
    return `[MCP_AUTH_REQUIRED] ${formatUnknownText(view?.message)}`;
  }
  if (FRIENDLY_AUTH_ERROR_CODES.has(code)) {
    return `Google authentication failed (${code}). Run \`${loginCommand}\` to sign in again.`;
  }
  if (code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'QUOTA_RATE_LIMITED') {
    return `Google Gemini quota exhausted or rate-limited (${code}). Try \`gemini-hydrogen\` or wait for quota reset.`;
  }
  const upstreamMessage = extractSafeUpstreamMessage(err, { singleLine: true });
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    const detail = upstreamMessage ? ` (upstream: ${upstreamMessage})` : '';
    return `Google rejected the request (${code})${detail}. Check account/model eligibility, or if native Gemini Terms of Service have not been accepted yet, enable "Accept terms after sign-in" in the Gemini App settings page and sign in again with \`${loginCommand}\`.`;
  }
  const msg: string =
    (typeof view?.publicMessage === 'string' && view.publicMessage) ||
    (typeof view?.message === 'string' && view.message) ||
    formatUnknownText(err) || 'Unknown error';
  const base = code && !msg.includes(code) ? `[${code}] ${msg}` : msg;
  return upstreamMessage ? `${base} (upstream: ${upstreamMessage})` : base;
}

function resolveConfirmedTier(cred: McpCredential): string {
  return cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
}

function formatDirectTurnResult(
  result: DirectNativeResult,
  {
    text = result.content || '(empty response)',
    incompleteMeta = {},
    completeMeta = {},
  }: {
    text?: string | undefined;
    incompleteMeta?: Record<string, unknown> | undefined;
    completeMeta?: Record<string, unknown> | undefined;
  } = {},
): McpToolResult {
  if (result.incomplete) {
    const reason = result.incompleteReason ? `: ${formatUnknownText(result.incompleteReason)}` : '';
    return {
      isError: true,
      content: [{ type: 'text', text: `[INCOMPLETE${reason}] ${text}` }],
      _meta: { model: result.model, incomplete: true, ...incompleteMeta },
    };
  }
  return {
    content: [{ type: 'text', text }],
    _meta: {
      model: result.model,
      ...completeMeta,
      ...(result.usage ? { usage: result.usage } : {}),
    },
  };
}

function assertMcpArgsObject(args: unknown): asserts args is McpToolArgs {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
}

function preflightOptionalOutputPath(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim()
    ? preflightGeneratedImageOutputPath(raw.trim())
    : null;
}

function preflightDistinctOutputPaths(primaryRaw: unknown, secondaryRaw: unknown, secondaryFieldName: string): void {
  const primary = preflightOptionalOutputPath(primaryRaw);
  const secondary = preflightOptionalOutputPath(secondaryRaw);
  if (primary && secondary && primary === secondary) {
    throw Object.assign(new Error(`\`output_path\` and \`${secondaryFieldName}\` must be distinct paths.`), {
      code: 'INVALID_OUTPUT_PATH',
    });
  }
}

function assertNotAbortedBeforeSave(signal: AbortSignal | undefined, mediaTitle: string): void {
  if (signal?.aborted) {
    throw Object.assign(new Error(`${mediaTitle} generation was cancelled before saving file.`), {
      code: 'REQUEST_CANCELLED',
      status: 499,
      generationCommitted: true,
    });
  }
}

async function saveCommittedMediaFile(saveFn: () => Promise<string>): Promise<string> {
  try {
    return await saveFn();
  } catch (saveErr) {
    if (saveErr && typeof saveErr === 'object') {
      (saveErr as { generationCommitted?: boolean }).generationCommitted = true;
    }
    throw saveErr;
  }
}

async function saveOptionalSupplementalImage(
  asset: { data: Buffer; mimeType: string } | undefined,
  shouldSave: boolean,
  explicitPath: string | null | undefined,
  defaultDir: string,
  options: { filenamePrefix: string; mediaLabel: string; warningLabel: string },
): Promise<{ path: string | null; warning: string | null }> {
  if (!asset || !shouldSave) return { path: null, warning: null };
  try {
    const savedPath = await saveGeneratedMediaFile(
      asset.data,
      asset.mimeType,
      explicitPath,
      defaultDir,
      { filenamePrefix: options.filenamePrefix, mediaLabel: options.mediaLabel, saveErrorCode: 'IMAGE_SAVE_FAILED' },
    );
    return { path: savedPath, warning: null };
  } catch (err) {
    // Supplemental asset save failure must never discard or obscure the saved primary media.
    return { path: null, warning: `Failed to save optional ${options.warningLabel}: ${formatErrorMessage(err)}` };
  }
}

function buildMediaToolContent(
  lines: string[],
  inlineImage?: { data: Buffer; mimeType: string } | null,
): McpContentItem[] {
  const content: McpContentItem[] = [{ type: 'text', text: lines.join('\n') }];
  if (inlineImage && inlineImage.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
    content.push({
      type: 'image',
      data: inlineImage.data.toString('base64'),
      mimeType: inlineImage.mimeType,
    });
  }
  return content;
}

function formatDurationSec(durationMs?: number): string | null {
  return durationMs ? `${(durationMs / 1000).toFixed(1)}s` : null;
}

// 输入：工具处理器依赖；输出：工厂参数视图；预期：authManager 必填，其余可注入测试替身。
export interface McpToolHandlersDeps {
  authManager: McpToolAuthManager;
  clientLabel?: string | undefined;
  loginCommand?: string | undefined;
  openTurn?: PassThroughFunction | undefined;
  uploadImages?: PassThroughFunction | undefined;
  downloadGeneratedImage?: PassThroughFunction | undefined;
  downloadGeneratedMusic?: PassThroughFunction | undefined;
  downloadGeneratedVideo?: PassThroughFunction | undefined;
  pollVideoTurn?: PassThroughFunction | undefined;
  videoPollIntervalMs?: number | undefined;
  defaultOutputDir?: string | undefined;
  defaultMusicOutputDir?: string | undefined;
  defaultVideoOutputDir?: string | undefined;
  deleteConversation?: PassThroughFunction | undefined;
  timeoutMs?: number | undefined;
  defaultModel?: string | undefined;
  enableYoutube?: boolean | undefined;
}

// 输入：工具处理器依赖；输出：MCP 工具处理器集合；预期：authManager 必填，youtube 是否定义由 enableYoutube 控制。
export function createMcpToolHandlers({
  authManager,
  clientLabel = 'magpie-gemini-app',
  loginCommand = 'magpie plugin login gemini-app',
  openTurn = defaultOpenDirectTurn as unknown as PassThroughFunction,
  uploadImages,
  downloadGeneratedImage = defaultDownloadGeneratedImage,
  downloadGeneratedMusic = defaultDownloadGeneratedMusic,
  downloadGeneratedVideo = defaultDownloadGeneratedVideo,
  pollVideoTurn = defaultPollVideoTurn,
  videoPollIntervalMs,
  defaultOutputDir = path.join(os.tmpdir(), 'gemini-app-images'),
  defaultMusicOutputDir = path.join(os.tmpdir(), 'gemini-app-music'),
  defaultVideoOutputDir = path.join(os.tmpdir(), 'gemini-app-videos'),
  deleteConversation,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  defaultModel,
  enableYoutube = false,
}: McpToolHandlersDeps = {} as McpToolHandlersDeps) {
  const youtubeEnabled = enableYoutube;
  const imageBlobCache = createImageBlobCache();
  const allTools = buildMagpieToolDefinitions({ includeYoutube: youtubeEnabled });
  const getTools = () => allTools;

  // Pin retry strictly to the original request's account epoch so switching accounts
  // between attempt 1 and retry can never send Account A's prompt/images to Account B.
  async function refreshSameAccountAccess(cred: McpCredential, signal?: AbortSignal): Promise<string> {
    const refreshed = await authManager.getValidCredential({
      signal,
      forceRefresh: true,
      expectedAccountEpoch: cred.accountEpoch,
    });
    return refreshed.access;
  }

  async function runMediaGenerationWithAuthRetry<TResult>(
    cred: McpCredential,
    { signal, deadlineAt }: { signal?: AbortSignal | undefined; deadlineAt: number },
    runOnce: (accessToken: string, helpers: {
      refreshAccessToken?: (() => Promise<string>) | undefined;
      remainingTimeoutMs: () => number;
    }) => Promise<TResult>,
  ): Promise<TResult> {
    const refreshAccessToken = () => refreshSameAccountAccess(cred, signal);
    const remainingTimeoutMs = () => Math.max(1, deadlineAt - Date.now());
    try {
      return await runOnce(cred.access, { refreshAccessToken, remainingTimeoutMs });
    } catch (err) {
      // Only retry full generation on pre-commit auth failures; never replay a committed generation.
      if (
        !(err as { generationCommitted?: unknown } | null)?.generationCommitted &&
        (err as { code?: unknown } | null)?.code === 'NATIVE_PERMISSION_OR_AUTH' &&
        !signal?.aborted &&
        Date.now() < deadlineAt
      ) {
        const freshAccess = await refreshAccessToken();
        return await runOnce(freshAccess, { remainingTimeoutMs });
      }
      throw err;
    }
  }

  // 输入：Chat 载荷与超时选项；输出：direct 结果视图；预期：账号 epoch 固定后才允许权限重试。
  async function callDirectNative(
    payload: Record<string, unknown>,
    { signal, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true }: {
      signal?: AbortSignal | undefined;
      timeoutMs?: number | undefined;
      imageCache?: ValidatedImageCache | null | undefined;
      modelExplicit?: boolean | undefined;
    } = {},
  ): Promise<DirectNativeResult> {
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = resolveConfirmedTier(cred);
    const baseModel =
      !modelExplicit && defaultModel && defaultModel !== 'auto' ? defaultModel : payload.model;
    const effectiveModel = !payload.native_search && !payload.native_youtube
      ? confirmedTier === 'free'
        ? 'gemini-auto'
        : !modelExplicit && isModelExcludedForTier(baseModel, confirmedTier)
          ? 'gemini-hydrogen'
          : baseModel
      : payload.model;
    const effectivePayload: Record<string, unknown> = { ...payload, model: effectiveModel };
    if (effectiveModel === 'gemini-auto') delete effectivePayload.thinking_level;
    const effectiveTimeout = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = effectiveTimeout > 0 ? Date.now() + effectiveTimeout : null;
    const remainingTimeoutMs = () => {
      if (deadlineAt === null) return effectiveTimeout;
      const left = deadlineAt - Date.now();
      if (left <= 0) {
        throw Object.assign(new Error('Direct Gemini request timed out'), { code: 'REQUEST_TIMEOUT' });
      }
      return Math.max(1, left);
    };

    const invoke = async (accessToken: string): Promise<DirectNativeResult> => {
      const attemptTimeout = remainingTimeoutMs();
      const provider = new NativeDirectProvider(
        { getValidAccessToken: () => Promise.resolve(accessToken) },
        {
          openTurn: openTurn as never,
          ...(uploadImages ? { uploadImages: uploadImages as never } : {}),
          ...(deleteConversation ? { deleteConversation } : {}),
          nativeToolRunner: runNativeToolTurn as never,
          blobCache: imageBlobCache,
          modelAlias: effectiveModel as string,
          allowAutoModel: effectiveModel === 'gemini-auto',
          timeoutMs: attemptTimeout,
        },
      );
      const turnResult = await provider.runTurn(clientLabel, effectivePayload, () => {}, {
        incrementalOutput: false,
        ...(imageCache?.size ? { imageCache: imageCache as never } : {}),
        signal,
        timeoutMs: attemptTimeout,
      });
      const tr = turnResult as {
        content?: unknown;
        calls?: unknown[];
        model?: string;
        annotations?: unknown[];
        nativeYoutube?: { conversationCleanedUp?: boolean | null | undefined; [key: string]: unknown };
        usage?: unknown;
        incomplete?: unknown;
        outputError?: { code?: unknown };
        incompleteDetails?: { reason?: string };
      };
      return {
        content: typeof tr.content === 'string' ? tr.content : '',
        toolCalls: Array.isArray(tr.calls) ? tr.calls : [],
        model: tr.model || (effectiveModel as string),
        annotations: Array.isArray(tr.annotations) ? tr.annotations : [],
        ...(tr.nativeYoutube ? { nativeYoutube: tr.nativeYoutube } : {}),
        usage: tr.usage ?? null,
        incomplete: Boolean(tr.incomplete),
        incompleteReason: tr.outputError?.code || tr.incompleteDetails?.reason || null,
      };
    };

    try {
      return await invoke(cred.access);
    } catch (err) {
      const errCode = (err as { code?: unknown } | null)?.code;
      if (typeof errCode === 'string' && RETRYABLE_DIRECT_AUTH_CODES.has(errCode) && !signal?.aborted) {
        const freshAccess = await refreshSameAccountAccess(cred, signal);
        return await invoke(freshAccess);
      }
      throw err;
    }
  }

  async function runAskGemini(
    args: McpToolArgs,
    { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {},
  ): Promise<DirectNativeResult> {
    // Validate non-attachment args synchronously first so argument/model errors precede filesystem reads.
    let payload = normalizeAskGeminiArgs(args, {
      allowedModels: ALLOWED_DIRECT_MODELS,
      loadImages: () => [],
      loadDocuments: () => [],
    });
    let imageCache: ValidatedImageCache | undefined;
    if (args.images !== undefined || args.documents !== undefined) {
      const imgList = validateImageEntryList(args.images);
      const docList = validateDocumentEntryList(args.documents);
      if ((imgList?.length ?? 0) + (docList?.length ?? 0) > MAX_MCP_TOOL_IMAGES) {
        throw Object.assign(
          new Error(`Too many attachments (max ${String(MAX_MCP_TOOL_IMAGES)} combined images and PDF documents)`),
          { code: 'IMAGE_COUNT_EXCEEDED' },
        );
      }
      imageCache = createValidatedImageCache();
      const byteBudget = createAttachmentByteBudget();
      const preloadedImages = imgList
        ? await loadLocalOrInlineImagePartsAsync(imgList, { imageCache, byteBudget })
        : [];
      const preloadedDocuments = docList
        ? await loadLocalOrInlineDocumentPartsAsync(docList, { imageCache, byteBudget })
        : [];
      if (preloadedImages.length > 0 || preloadedDocuments.length > 0) {
        payload = normalizeAskGeminiArgs(args, {
          allowedModels: ALLOWED_DIRECT_MODELS,
          loadImages: () => preloadedImages,
          loadDocuments: () => preloadedDocuments,
        });
      }
    }
    return callDirectNative(payload, { signal, timeoutMs: reqTimeoutMs, imageCache, modelExplicit: args.model !== undefined });
  }

  async function handleAskGemini(args: McpToolArgs, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<McpToolResult> {
    const result = await runAskGemini(args, { signal });
    return formatDirectTurnResult(result, {
      incompleteMeta: result.usage ? { usage: result.usage } : {},
    });
  }

  async function handleGeminiSearch(args: McpToolArgs, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<McpToolResult> {
    const result = await callDirectNative(normalizeGeminiSearchArgs(args), { signal });
    const sourcesMd = formatMcpCitationsMarkdown(result.annotations);
    return formatDirectTurnResult(result, {
      text: (result.content || '(empty response)') + sourcesMd,
      incompleteMeta: { citations: result.annotations.length },
      completeMeta: { citations: result.annotations.length },
    });
  }

  async function handleGeminiYoutube(args: McpToolArgs, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<McpToolResult> {
    const result = await callDirectNative(normalizeGeminiYoutubeArgs(args), { signal });
    return formatDirectTurnResult(result, {
      completeMeta: result.nativeYoutube
        ? { conversationCleanedUp: result.nativeYoutube.conversationCleanedUp }
        : {},
    });
  }

  async function handleGeminiGenerateImage(
    args: McpToolArgs,
    { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {},
  ): Promise<McpToolResult> {
    assertMcpArgsObject(args);
    preflightOptionalOutputPath(args.output_path);
    if (signal?.aborted) {
      throw Object.assign(new Error('Image generation was cancelled.'), { code: 'REQUEST_CANCELLED', status: 499 });
    }
    const deadlineAt = Date.now() + (reqTimeoutMs ?? timeoutMs);
    const loadedImages = await loadReferenceImagesAsync(args.images, MAX_IMAGE_GEN_REFERENCE_IMAGES);
    const cred = await authManager.getValidCredential({ signal });
    const defaultGenModel = resolveConfirmedTier(cred) === 'free' ? 'gemini-auto' : 'nano-banana';
    const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : defaultGenModel;
    const normalized = normalizeGeminiGenerateImageArgs(
      { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
      { allowAutoModel: true, defaultModel: requestedModel, loadReferenceImages: (items) => items as never },
    );

    const result = await runMediaGenerationWithAuthRetry(cred, { signal, deadlineAt }, (accessToken, { refreshAccessToken, remainingTimeoutMs }) =>
      runNativeImageGeneration(accessToken, normalized as never, {
        signal,
        deadlineAt,
        timeoutMs: remainingTimeoutMs(),
        accountId: cred.accountKey || cred.accountId || 'mcp',
        blobCache: imageBlobCache,
        ...(refreshAccessToken ? { refreshAccessToken } : {}),
        ...(uploadImages ? { uploadImages: uploadImages as never } : {}),
        openTurn: openTurn as never,
        downloadImage: downloadGeneratedImage as never,
      }),
    );

    const first = result.images[0];
    if (!first) throw Object.assign(new Error('No generated image returned'), { code: 'NATIVE_TURN_FAILED' });
    assertNotAbortedBeforeSave(signal, 'Image');
    const savedPath = await saveCommittedMediaFile(() =>
      saveGeneratedMediaFile(first.data, first.mimeType, normalized.outputPath, defaultOutputDir, { filenamePrefix: 'gemini-img', createDefaultDirMode: 0o700, mediaLabel: 'image', saveErrorCode: 'IMAGE_SAVE_FAILED' }),
    );
    const lines = [
      `Generated image saved to: ${savedPath}`,
      `Dimensions: ${String(first.width)}x${String(first.height)} (${first.mimeType}, ${String(first.data.length)} bytes)`,
      ...(result.attribution ? [`Model: ${result.attribution}`] : []),
    ];
    return {
      content: buildMediaToolContent(lines, first),
      _meta: {
        path: savedPath,
        mimeType: first.mimeType,
        width: first.width,
        height: first.height,
        bytes: first.data.length,
        model: result.model,
        ...(result.attribution ? { attribution: result.attribution } : {}),
      },
    };
  }

  async function handleGeminiGenerateMusic(
    args: McpToolArgs,
    { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {},
  ): Promise<McpToolResult> {
    assertMcpArgsObject(args);
    preflightDistinctOutputPaths(args.output_path, args.cover_output_path, 'cover_output_path');
    const deadlineAt = Date.now() + (reqTimeoutMs ?? timeoutMs);
    const cred = await authManager.getValidCredential({ signal });
    const defaultGenModel = resolveConfirmedTier(cred) === 'free' ? 'gemini-auto' : 'lyria';
    const normalized = normalizeGeminiGenerateMusicArgs(args, {
      allowModel: false,
      allowAutoModel: true,
      defaultModel: defaultGenModel,
    });

    const result = await runMediaGenerationWithAuthRetry(cred, { signal, deadlineAt }, (accessToken, { refreshAccessToken, remainingTimeoutMs }) =>
      runNativeMusicGeneration(accessToken, normalized as never, {
        signal,
        deadlineAt,
        timeoutMs: remainingTimeoutMs(),
        ...(refreshAccessToken ? { refreshAccessToken } : {}),
        openTurn: openTurn as never,
        downloadMusic: downloadGeneratedMusic as never,
        downloadCover: downloadGeneratedImage as never,
      }),
    );

    const first = result.tracks[0];
    if (!first) throw Object.assign(new Error('No generated music track returned'), { code: 'NATIVE_TURN_FAILED' });
    assertNotAbortedBeforeSave(signal, 'Music');
    const savedPath = await saveCommittedMediaFile(() =>
      saveGeneratedMediaFile(
        first.data,
        first.mimeType,
        normalized.outputPath,
        defaultMusicOutputDir,
        { filenamePrefix: 'gemini-music', mediaLabel: 'music', saveErrorCode: 'MUSIC_SAVE_FAILED' },
      ),
    );
    const { path: savedCoverPath, warning: coverWarning } = await saveOptionalSupplementalImage(
      first.cover,
      Boolean(normalized.coverOutputPath || args.include_cover === true),
      normalized.coverOutputPath,
      defaultMusicOutputDir,
      { filenamePrefix: 'gemini-music-cover', mediaLabel: 'cover art', warningLabel: 'cover art' },
    );
    const durSec = formatDurationSec(first.durationMs);
    const lines = [
      `Generated music track saved to: ${savedPath}`,
      `Track: ${first.filename} (${first.mimeType}, ${String(first.data.length)} bytes${durSec ? `, ${durSec}` : ''})`,
      ...(savedCoverPath ? [`Cover art saved to: ${savedCoverPath} (${String(first.cover?.width)}x${String(first.cover?.height)})`] : []),
      ...(coverWarning ? [`Warning: ${coverWarning}`] : []),
      ...(result.attribution ? [`Model: ${result.attribution}`] : []),
    ];
    return {
      content: buildMediaToolContent(lines, first.cover),
      _meta: {
        path: savedPath,
        ...(savedCoverPath ? { coverPath: savedCoverPath } : {}),
        ...(coverWarning ? { coverWarning } : {}),
        format: first.format,
        mimeType: first.mimeType,
        filename: first.filename,
        bytes: first.data.length,
        ...(first.durationMs ? { durationMs: first.durationMs } : {}),
        model: result.model,
        ...(result.attribution ? { attribution: result.attribution } : {}),
      },
    };
  }

  async function handleGeminiGenerateVideo(
    args: McpToolArgs,
    { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {},
  ): Promise<McpToolResult> {
    assertMcpArgsObject(args);
    preflightDistinctOutputPaths(args.output_path, args.thumbnail_output_path, 'thumbnail_output_path');
    if (signal?.aborted) {
      throw Object.assign(new Error('Video generation was cancelled.'), { code: 'REQUEST_CANCELLED', status: 499 });
    }
    const deadlineAt = Date.now() + (reqTimeoutMs ?? Math.max(timeoutMs, DEFAULT_VIDEO_GEN_TIMEOUT_MS));
    const loadedImages = await loadReferenceImagesAsync(args.images, MAX_VIDEO_GEN_REFERENCE_IMAGES);
    const cred = await authManager.getValidCredential({ signal });
    const normalized = normalizeGeminiGenerateVideoArgs(
      { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
      { allowModel: false, defaultModel: 'veo', loadReferenceImages: (items) => items as never },
    );

    const result = await runMediaGenerationWithAuthRetry(cred, { signal, deadlineAt }, (accessToken, { refreshAccessToken, remainingTimeoutMs }) =>
      runNativeVideoGeneration(accessToken, normalized as never, {
        signal,
        deadlineAt,
        timeoutMs: remainingTimeoutMs(),
        accountId: cred.accountKey || cred.accountId || 'mcp',
        blobCache: imageBlobCache,
        ...(videoPollIntervalMs !== undefined ? { pollIntervalMs: videoPollIntervalMs } : {}),
        ...(refreshAccessToken ? { refreshAccessToken } : {}),
        ...(uploadImages ? { uploadImages: uploadImages as never } : {}),
        openTurn: openTurn as never,
        pollTurn: pollVideoTurn as never,
        downloadVideo: downloadGeneratedVideo as never,
        downloadThumbnail: downloadGeneratedImage as never,
        ...(deleteConversation ? { deleteConversation: deleteConversation as never } : {}),
      }),
    );

    const first = result.videos[0];
    if (!first) throw Object.assign(new Error('No generated video returned'), { code: 'NATIVE_TURN_FAILED' });
    assertNotAbortedBeforeSave(signal, 'Video');
    const isGif = first.format === 'gif';
    const savedPath = await saveCommittedMediaFile(() =>
      saveGeneratedMediaFile(
        first.data,
        first.mimeType,
        normalized.outputPath,
        defaultVideoOutputDir,
        { filenamePrefix: isGif ? 'gemini-gif' : 'gemini-video', mediaLabel: isGif ? 'GIF' : 'video', saveErrorCode: 'VIDEO_SAVE_FAILED' },
      ),
    );
    const { path: savedThumbnailPath, warning: thumbnailWarning } = await saveOptionalSupplementalImage(
      first.thumbnail,
      Boolean(normalized.thumbnailOutputPath || args.include_thumbnail === true),
      normalized.thumbnailOutputPath,
      defaultVideoOutputDir,
      { filenamePrefix: 'gemini-video-thumb', mediaLabel: 'thumbnail', warningLabel: 'thumbnail' },
    );
    const durSec = formatDurationSec(first.durationMs);
    const dims = first.width && first.height ? `${String(first.width)}x${String(first.height)}` : null;
    const lines = [
      `Generated video saved to: ${savedPath}`,
      `Video: ${first.filename} (${first.mimeType}, ${String(first.data.length)} bytes${dims ? `, ${dims}` : ''}${durSec ? `, ${durSec}` : ''})`,
      ...(savedThumbnailPath ? [`Thumbnail saved to: ${savedThumbnailPath} (${String(first.thumbnail?.width)}x${String(first.thumbnail?.height)})`] : []),
      ...(thumbnailWarning ? [`Warning: ${thumbnailWarning}`] : []),
      ...(result.attribution ? [`Model: ${result.attribution}`] : []),
    ];
    const inlinePreview = isGif && first.data.length <= MAX_INLINE_MCP_IMAGE_BYTES ? first : first.thumbnail;
    return {
      content: buildMediaToolContent(lines, inlinePreview),
      _meta: {
        path: savedPath,
        ...(savedThumbnailPath ? { thumbnailPath: savedThumbnailPath } : {}),
        ...(thumbnailWarning ? { thumbnailWarning } : {}),
        format: first.format,
        mimeType: first.mimeType,
        filename: first.filename,
        bytes: first.data.length,
        ...(first.width ? { width: first.width } : {}),
        ...(first.height ? { height: first.height } : {}),
        ...(first.durationMs ? { durationMs: first.durationMs } : {}),
        model: result.model,
        ...(result.attribution ? { attribution: result.attribution } : {}),
        ...(result.conversationCleanedUp !== null
          ? { conversationCleanedUp: result.conversationCleanedUp }
          : {}),
      },
    };
  }

  const toolHandlers: Record<
    string,
    (args: McpToolArgs, options: { signal?: AbortSignal | undefined }) => Promise<McpToolResult>
  > = {
    ask_gemini: handleAskGemini,
    gemini_search: handleGeminiSearch,
    gemini_youtube: handleGeminiYoutube,
    gemini_generate_image: handleGeminiGenerateImage,
    gemini_generate_music: handleGeminiGenerateMusic,
    gemini_generate_video: handleGeminiGenerateVideo,
  };

  async function callTool(
    name: string,
    args: McpToolArgs,
    { signal }: { signal?: AbortSignal | undefined } = {},
  ): Promise<McpToolResult> {
    try {
      if (name === 'gemini_youtube' && !youtubeEnabled) {
        return {
          isError: true,
          content: [{ type: 'text', text: '[FEATURE_DISABLED] (NATIVE_YOUTUBE_DISABLED) YouTube Summary is not enabled for this tool handler.' }],
        };
      }
      const handler = Object.hasOwn(toolHandlers, name) ? toolHandlers[name] : undefined;
      if (handler) return await handler(args, { signal });
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      };
    } catch (err) {
      const committed = (err as { generationCommitted?: unknown } | null)?.generationCommitted === true;
      const baseText = formatFriendlyMcpError(err, loginCommand);
      const text = committed
        ? `${baseText} (Generation already committed upstream; do not blindly retry.)`
        : baseText;
      return {
        isError: true,
        content: [{ type: 'text', text }],
        ...(committed ? { _meta: { retryable: false, generationCommitted: true } } : {}),
      };
    }
  }

  function dispose() {
    if (typeof authManager.dispose === 'function') authManager.dispose();
  }

  return {
    get tools() {
      return getTools();
    },
    getTools,
    callTool,
    dispose,
    runAskGemini,
    loadLocalOrInlineImagePartsAsync,
    createImageCache: createValidatedImageCache,
  };
}
