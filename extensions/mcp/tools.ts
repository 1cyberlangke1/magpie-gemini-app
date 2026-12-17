import os from 'node:os';
import path from 'node:path';
import { NativeDirectProvider as NativeDirectProviderImpl } from '../../src/native-provider.ts';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.ts';
import { runNativeToolTurn } from '../../src/gateway/native-search-diagnostic.ts';
import {
  runNativeImageGeneration as runNativeImageGenerationImpl,
  downloadGeneratedImage as defaultDownloadGeneratedImage,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
} from '../../src/gateway/native-image-generation.ts';
import {
  runNativeMusicGeneration as runNativeMusicGenerationImpl,
  downloadGeneratedMusic as defaultDownloadGeneratedMusic,
} from '../../src/gateway/native-music-generation.ts';
import {
  runNativeVideoGeneration as runNativeVideoGenerationImpl,
  pollNativeVideoTurn as defaultPollVideoTurn,
  downloadGeneratedVideo as defaultDownloadGeneratedVideo,
  DEFAULT_VIDEO_GEN_TIMEOUT_MS,
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
} from '../../src/gateway/native-video-generation.ts';
import { automaticRecoveryKind as defaultAutomaticRecoveryKind } from '../../src/gateway/automatic-recovery.ts';
import {
  createValidatedImageCache as createValidatedImageCacheImpl,
} from '../../src/image-input.ts';
import { createImageBlobCache } from '../../src/gateway/image-upload.ts';
import { isModelExcludedForTier } from '../../src/gateway/subscription.ts';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.ts';
import {
  normalizeAskGeminiArgs as normalizeAskGeminiArgsImpl,
  normalizeGeminiSearchArgs as normalizeGeminiSearchArgsImpl,
  normalizeGeminiYoutubeArgs as normalizeGeminiYoutubeArgsImpl,
  normalizeGeminiGenerateImageArgs as normalizeGeminiGenerateImageArgsImpl,
  normalizeGeminiGenerateMusicArgs as normalizeGeminiGenerateMusicArgsImpl,
  normalizeGeminiGenerateVideoArgs as normalizeGeminiGenerateVideoArgsImpl,
  formatMcpCitationsMarkdown as formatMcpCitationsMarkdownImpl,
  MAX_MCP_TOOL_IMAGES,
} from '../../src/gateway/mcp-core.ts';
import { ALLOWED_DIRECT_MODELS, buildMagpieToolDefinitions } from './tool-definitions.ts';
export { MCP_TOOL_DEFINITIONS } from './tool-definitions.ts';
import type { McpCredential } from './tool-types.ts';
import { MAX_INLINE_MCP_IMAGE_BYTES, createAttachmentByteBudget, loadLocalOrInlineDocumentParts, loadLocalOrInlineDocumentPartsAsync, loadLocalOrInlineImageParts, loadLocalOrInlineImagePartsAsync, loadReferenceImagesAsync, preflightGeneratedImageOutputPath, saveGeneratedImageFile, saveGeneratedMediaFile, validateDocumentEntryList, validateImageEntryList } from './media-attachments.ts';
export { preflightGeneratedImageOutputPath, saveGeneratedImageFile, saveGeneratedMediaFile } from './media-attachments.ts';
import type { ValidatedImageCache } from './media-attachments.ts';

// 输入：MCP 工具参数；输出：记录视图；预期：未知字段保留给 normalize 层校验。
export type McpToolArgs = Record<string, unknown>;

// 输入：透传依赖函数；输出：可注入任意签名实现；预期：仅转发给上游生成/轮次函数。
// 输入：工具处理器需要的认证能力；输出：Magpie/测试适配器可满足的窄接口；预期：仅 getValidCredential 必填。
export interface McpToolAuthManager {
  getValidCredential: (options?: {
    signal?: AbortSignal | undefined;
    forceRefresh?: boolean | undefined;
    expectedAccountEpoch?: number | undefined;
  }) => Promise<McpCredential>;
  dispose?: (() => void) | undefined;
}

export type PassThroughFunction = (...args: never[]) => Promise<unknown>;

// 输入：Chat 载荷；输出：provider 消费视图；预期：未知扩展字段原样保留。
export type ChatPayloadRecord = Record<string, unknown>;

// 输入：工具调用结果；输出：dispatcher 与 CLI 消费视图；预期：错误时 isError=true。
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

// 输入：直接轮次增量；输出：转发视图；预期：content/call 可缺失。
export interface ToolsDirectDelta {
  content?: string | undefined;
  call?: unknown;
  reset?: boolean | undefined;
  [key: string]: unknown;
}
export interface ToolsNativeYoutube {
  conversationCleanedUp?: boolean | null | undefined;
  [key: string]: unknown;
}
export interface ToolsTurnResult {
  content?: unknown;
  calls?: unknown[] | undefined;
  annotations?: unknown[] | undefined;
  model?: string | undefined;
  incomplete?: unknown;
  nativeYoutube?: ToolsNativeYoutube | undefined;
  usage?: unknown;
  outputError?: { code?: unknown } | undefined;
  incompleteDetails?: { reason?: string | undefined } | undefined;
}
export interface DirectNativeResult {
  content: string;
  toolCalls: unknown[];
  model: string;
  annotations: unknown[];
  nativeYoutube?: ToolsNativeYoutube | undefined;
  usage: unknown;
  incomplete: boolean;
  incompleteReason: unknown;
  streamed: boolean;
}

// 输入：生成结果的媒体条目；输出：handler 落盘视图；预期：data 为原始字节。
export interface GeneratedImageItem {
  data: Buffer;
  mimeType: string;
  width: number;
  height: number;
  imageId?: string | undefined;
  generator?: string | undefined;
  conversationCleanedUp?: boolean | null | undefined;
  [key: string]: unknown;
}
export interface GeneratedImageResult {
  images: GeneratedImageItem[];
  model: string;
  attribution: string | null;
  [key: string]: unknown;
}
export interface GeneratedMusicCover {
  data: Buffer;
  mimeType: string;
  width: number;
  height: number;
  [key: string]: unknown;
}
export interface GeneratedMusicTrack {
  data: Buffer;
  format: string;
  mimeType: string;
  filename: string;
  durationMs?: number | undefined;
  cover?: GeneratedMusicCover | undefined;
  [key: string]: unknown;
}
export interface GeneratedMusicResult {
  tracks: GeneratedMusicTrack[];
  model: string;
  attribution: string | null;
  conversationCleanedUp?: boolean | null | undefined;
  [key: string]: unknown;
}
export interface GeneratedVideoThumbnail {
  data: Buffer;
  mimeType: string;
  width: number;
  height: number;
  [key: string]: unknown;
}
export interface GeneratedVideoItem {
  data: Buffer;
  format: string;
  aspectRatio?: string | undefined;
  mimeType: string;
  filename: string;
  width?: number | undefined;
  height?: number | undefined;
  durationMs?: number | undefined;
  thumbnail?: GeneratedVideoThumbnail | undefined;
  [key: string]: unknown;
}
export interface GeneratedVideoResult {
  videos: GeneratedVideoItem[];
  model: string;
  attribution: string | null;
  conversationCleanedUp?: boolean | null | undefined;
  [key: string]: unknown;
}

// 输入：上游实现；输出：本地类型视图；预期：运行时函数不变，仅收紧签名并隔离 src 类型演进。
const NativeDirectProvider = NativeDirectProviderImpl as unknown as new (
  authManager: { getValidAccessToken: () => Promise<string> },
  options: {
    openTurn?: PassThroughFunction | undefined;
    uploadImages?: PassThroughFunction | undefined;
    deleteConversation?: PassThroughFunction | undefined;
    nativeToolRunner?: unknown;
    blobCache?: unknown;
    modelAlias: string;
    allowAutoModel: boolean;
    timeoutMs: number;
  },
) => {
  runTurn: (
    accountId: string,
    payload: ChatPayloadRecord,
    onDelta: (ev: ToolsDirectDelta) => void,
    context: {
      incrementalOutput: boolean;
      getOutputCommitState?: (() => { publishedBytes: number; toolCallCount: number }) | undefined;
      recoveryCode?: string | undefined;
      recoveryReason?: unknown;
      imageCache?: ValidatedImageCache | undefined;
      signal?: AbortSignal | undefined;
      timeoutMs: number;
    },
  ) => Promise<ToolsTurnResult>;
};
const automaticRecoveryKind = defaultAutomaticRecoveryKind as (
  error: unknown,
  model: string,
  options: { allowAutoModel: boolean },
) => string | null;
const createValidatedImageCache: () => ValidatedImageCache = createValidatedImageCacheImpl;
const formatMcpCitationsMarkdown = formatMcpCitationsMarkdownImpl as (annotations: unknown[]) => string;
const normalizeAskGeminiArgs = normalizeAskGeminiArgsImpl as (
  args: unknown,
  options: { allowedModels: readonly string[]; loadImages: () => unknown[]; loadDocuments: () => unknown[] },
) => ChatPayloadRecord;
const normalizeGeminiSearchArgs = normalizeGeminiSearchArgsImpl as (args: unknown) => ChatPayloadRecord;
const normalizeGeminiYoutubeArgs = normalizeGeminiYoutubeArgsImpl as (args: unknown) => ChatPayloadRecord;
interface NormalizedImageGenArgs { outputPath?: string | null | undefined; [key: string]: unknown }
interface NormalizedMusicGenArgs { outputPath?: string | null | undefined; coverOutputPath?: string | null | undefined; [key: string]: unknown }
interface NormalizedVideoGenArgs { outputPath?: string | null | undefined; thumbnailOutputPath?: string | null | undefined; aspectRatio?: string | undefined; [key: string]: unknown }
const normalizeGeminiGenerateImageArgs = normalizeGeminiGenerateImageArgsImpl as (
  args: unknown,
  options: { allowOutputPath?: boolean | undefined; allowAutoModel?: boolean | undefined; defaultModel?: string | undefined; loadReferenceImages?: ((items: unknown) => unknown) | undefined },
) => NormalizedImageGenArgs;
const normalizeGeminiGenerateMusicArgs = normalizeGeminiGenerateMusicArgsImpl as (
  args: unknown,
  options: { allowOutputPath?: boolean | undefined; allowModel?: boolean | undefined; allowAutoModel?: boolean | undefined; defaultModel?: string | undefined },
) => NormalizedMusicGenArgs;
const normalizeGeminiGenerateVideoArgs = normalizeGeminiGenerateVideoArgsImpl as (
  args: unknown,
  options: { allowOutputPath?: boolean | undefined; allowModel?: boolean | undefined; defaultModel?: string | undefined; loadReferenceImages?: ((items: unknown) => unknown) | undefined },
) => NormalizedVideoGenArgs;
const runNativeImageGeneration = runNativeImageGenerationImpl as unknown as (
  accessToken: string,
  normalized: NormalizedImageGenArgs,
  options: Record<string, unknown>,
) => Promise<GeneratedImageResult>;
const runNativeMusicGeneration = runNativeMusicGenerationImpl as unknown as (
  accessToken: string,
  normalized: NormalizedMusicGenArgs,
  options: Record<string, unknown>,
) => Promise<GeneratedMusicResult>;
const runNativeVideoGeneration = runNativeVideoGenerationImpl as unknown as (
  accessToken: string,
  normalized: NormalizedVideoGenArgs,
  options: Record<string, unknown>,
) => Promise<GeneratedVideoResult>;

const DEFAULT_TIMEOUT_MS = 180_000;
const STREAM_PREFIX_BYTES = 2048;

// 输入：任意文本或标量值；输出：安全字符串；预期：避免把对象直接模板化为 [object Object]。
function formatUnknownText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Error) return value.message;
  return '';
}

// 输入：任意错误；输出：可读错误消息；预期：优先使用 message 字段，否则退回安全标量文本。
function formatErrorMessage(err: unknown): string {
  const view = err as { message?: unknown } | null;
  return formatUnknownText(view?.message) || formatUnknownText(err) || 'Unknown error';
}



// 输入：字符串；输出：完整码点前缀与尾随半代理对；预期：不把代理对拆开。
function splitCompleteCodePoints(str: string): { ready: string; trailing: string } {
  // isWellFormed/toWellFormed are ES2024 runtime APIs (Node 24) not in the ES2023 lib types.
  const fix = (s: string): string => s.isWellFormed() ? s : s.toWellFormed();
  if (!str) return { ready: '', trailing: '' };
  const last = str.charCodeAt(str.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    const head = str.slice(0, -1);
    return {
      ready: fix(head),
      trailing: str.slice(-1),
    };
  }
  return {
    ready: fix(str),
    trailing: '',
  };
}


// 输入：任意错误与登录命令；输出：用户可读的错误文本；预期：认证/配额类错误给出可执行下一步。
function formatFriendlyMcpError(err: unknown, loginCommand: string = 'npx mcp-gemini-app login'): string {
  const view = err as { code?: unknown; message?: unknown; publicMessage?: unknown } | null;
  const code: string = typeof view?.code === 'string' ? view.code : '';
  if (code === 'MCP_AUTH_REQUIRED') {
    return `[MCP_AUTH_REQUIRED] ${formatUnknownText(view?.message)}`;
  }
  if (
    code === 'NATIVE_PERMISSION_OR_AUTH' ||
    code === 'NATIVE_AUTH_REJECTED' ||
    code === 'NATIVE_PERMISSION_REJECTED' ||
    code === 'OAUTH_REFRESH_FAILED' ||
    code === 'QUOTA_AUTH_REJECTED'
  ) {
    return `Google authentication failed (${code}). Run \`${loginCommand}\` to sign in again.`;
  }
  if (code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'QUOTA_RATE_LIMITED') {
    return `Google Gemini quota exhausted or rate-limited (${code}). Try \`gemini-hydrogen\` or wait for quota reset.`;
  }
  const upstreamMessage = extractSafeUpstreamMessage(err, { singleLine: true });
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    const detail = upstreamMessage ? ` (upstream: ${upstreamMessage})` : '';
    return `Google rejected the request (${code})${detail}. Check account/model eligibility, or if native Gemini Terms of Service have not been accepted yet, open "Troubleshooting & Gemini Terms" in the Gemini App panel or reconnect with \`${loginCommand} --accept-terms\`.`;
  }
  const msg: string =
    (typeof view?.publicMessage === 'string' && view.publicMessage) ||
    (typeof view?.message === 'string' && view.message) ||
    formatUnknownText(err) || 'Unknown error';
  const base = code && !msg.includes(code) ? `[${code}] ${msg}` : msg;
  return upstreamMessage ? `${base} (upstream: ${upstreamMessage})` : base;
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
  clientLabel = 'mcp-gemini-app',
  loginCommand = 'npx mcp-gemini-app login',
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
  const allTools = buildMagpieToolDefinitions({
    includeYoutube: youtubeEnabled,
  });
  function getTools() {
    return allTools;
  }

  // 输入：Chat 载荷与流式/超时选项；输出：direct 结果视图；预期：账号 epoch 固定后才允许权限重试。
  async function callDirectNative(
    payload: ChatPayloadRecord,
    { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true }: {
      signal?: AbortSignal | undefined;
      onTextDelta?: ((text: string) => void) | undefined;
      timeoutMs?: number | undefined;
      imageCache?: ValidatedImageCache | null | undefined;
      modelExplicit?: boolean | undefined;
    } = {},
  ): Promise<DirectNativeResult> {
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const baseModel =
      !modelExplicit && defaultModel && defaultModel !== 'auto' ? defaultModel : payload.model;
    const effectiveModel = !payload.native_search && !payload.native_youtube
      ? confirmedTier === 'free'
        ? 'gemini-auto'
        : !modelExplicit && isModelExcludedForTier(baseModel, confirmedTier)
          ? 'gemini-hydrogen'
          : baseModel
      : payload.model;
    const effectivePayload: ChatPayloadRecord = {
      ...payload,
      model: effectiveModel,
    };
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
    const hasTools = Array.isArray(effectivePayload.tools) && effectivePayload.tools.length > 0;
    const wantStream =
      typeof onTextDelta === 'function' &&
      !effectivePayload.native_search &&
      !effectivePayload.native_youtube &&
      !effectivePayload.response_format &&
      !hasTools;
    let publishedToCallback = false;
    const hasPublishedToCallback = (): boolean => publishedToCallback;

    const invoke = async (accessToken: string, { recoveryCode, recoveryReason }: { recoveryCode?: string | undefined; recoveryReason?: unknown } = {}): Promise<DirectNativeResult> => {
      const attemptTimeout = remainingTimeoutMs();
      let textBuffer = '';
      let pendingSurrogate = '';
      let committed = false;
      const isCommitted = (): boolean => committed;
      let publishedBytes = 0;

      const emitReady = (delta: string) => {
        if (!delta) return;
        const { ready, trailing } = splitCompleteCodePoints(pendingSurrogate + delta);
        pendingSurrogate = trailing;
        if (ready) {
          onTextDelta?.(ready);
          publishedBytes += Buffer.byteLength(ready, 'utf8');
          publishedToCallback = true;
        }
      };

      const onDelta = wantStream
        ? (event: unknown) => {
            if (!event || typeof event !== 'object') return;
            const delta = event as ToolsDirectDelta;
            if (delta.reset) {
              if (!isCommitted()) {
                textBuffer = '';
                pendingSurrogate = '';
                return;
              }
              throw Object.assign(
                new Error('Upstream stream reset after output already started'),
                { code: 'NON_MONOTONIC_NATIVE_RESPONSE' },
              );
            }
            if (typeof delta.content === 'string' && delta.content.length > 0) {
              if (isCommitted()) {
                emitReady(delta.content);
              } else {
                textBuffer += delta.content;
                const { ready } = splitCompleteCodePoints(textBuffer);
                if (Buffer.byteLength(ready, 'utf8') >= STREAM_PREFIX_BYTES) {
                  committed = true;
                  const toFlush = textBuffer;
                  textBuffer = '';
                  emitReady(toFlush);
                }
              }
            }
          }
        : () => {};

      const provider = new NativeDirectProvider(
        { getValidAccessToken: () => Promise.resolve(accessToken) },
        {
          openTurn,
          ...(uploadImages ? { uploadImages } : {}),
          ...(deleteConversation ? { deleteConversation } : {}),
          nativeToolRunner: runNativeToolTurn,
          blobCache: imageBlobCache,
          modelAlias: effectiveModel as string,
          allowAutoModel: effectiveModel === 'gemini-auto',
          timeoutMs: attemptTimeout,
        },
      );
      const turnResult = await provider.runTurn(clientLabel, effectivePayload, onDelta, {
        incrementalOutput: wantStream,
        ...(wantStream
          ? {
              getOutputCommitState: () => ({
                publishedBytes: committed ? publishedBytes : 0,
                toolCallCount: 0,
              }),
            }
          : {}),
        ...(recoveryCode ? { recoveryCode, recoveryReason } : {}),
        ...(imageCache?.size ? { imageCache } : {}),
        signal,
        timeoutMs: attemptTimeout,
      });
      const content = typeof turnResult.content === 'string' ? turnResult.content : '';
      const toolCalls = Array.isArray(turnResult.calls) ? turnResult.calls : [];
      const incomplete = Boolean(turnResult.incomplete);
      if (wantStream && !incomplete) {
        if (textBuffer.length > 0) {
          committed = true;
          const toFlush = textBuffer;
          textBuffer = '';
          emitReady(toFlush);
        } else if (!isCommitted() && !hasPublishedToCallback() && content.length > 0) {
          committed = true;
          emitReady(content);
        }
        if (pendingSurrogate) {
          onTextDelta('\uFFFD');
          publishedBytes += Buffer.byteLength('\uFFFD', 'utf8');
          publishedToCallback = true;
          pendingSurrogate = '';
        }
      }
      return {
        content,
        toolCalls,
        model: turnResult.model || (effectiveModel as string),
        annotations: Array.isArray(turnResult.annotations) ? turnResult.annotations : [],
        ...(turnResult.nativeYoutube ? { nativeYoutube: turnResult.nativeYoutube } : {}),
        usage: turnResult.usage ?? null,
        incomplete,
        incompleteReason: turnResult.outputError?.code || turnResult.incompleteDetails?.reason || null,
        streamed: hasPublishedToCallback(),
      };
    };

    const canRecoverProtocol = hasTools || Boolean(effectivePayload.response_format);
    const invokeWithRecovery = async (accessToken: string): Promise<DirectNativeResult> => {
      try {
        return await invoke(accessToken);
      } catch (err) {
        const errView = err as { code?: unknown; toolProtocolReason?: unknown; nativeEvidence?: { toolProtocolReason?: unknown } | null } | null;
        const kind = canRecoverProtocol && !hasPublishedToCallback() && !signal?.aborted
          ? automaticRecoveryKind(err, effectiveModel as string, { allowAutoModel: effectiveModel === 'gemini-auto' })
          : null;
        if (kind === 'structured_output' || kind === 'tool_protocol') {
          return await invoke(accessToken, {
            recoveryCode: errView?.code as string,
            recoveryReason: errView?.toolProtocolReason ?? errView?.nativeEvidence?.toolProtocolReason ?? null,
          });
        }
        throw err;
      }
    };

    try {
      return await invokeWithRecovery(cred.access);
    } catch (err) {
      const errCode = (err as { code?: unknown } | null)?.code;
      if (
        !hasPublishedToCallback() &&
        (errCode === 'NATIVE_PERMISSION_OR_AUTH' ||
          errCode === 'NATIVE_AUTH_REJECTED' ||
          errCode === 'NATIVE_PERMISSION_REJECTED') &&
        !signal?.aborted
      ) {
        // Pin retry strictly to the original request's account epoch so switching accounts
        // between attempt 1 and retry can never send Account A's prompt/images to Account B.
        const refreshed = await authManager.getValidCredential({
          signal,
          forceRefresh: true,
          expectedAccountEpoch: cred.accountEpoch,
        });
        return await invokeWithRecovery(refreshed.access);
      }
      throw err;
    }
  }

  async function runAskGemini(
    args: McpToolArgs,
    { signal, onTextDelta, timeoutMs: reqTimeoutMs, responseFormat }: {
      signal?: AbortSignal | undefined;
      onTextDelta?: ((text: string) => void) | undefined;
      timeoutMs?: number | undefined;
      responseFormat?: unknown;
    } = {},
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
    if (responseFormat) payload.response_format = responseFormat;
    const modelExplicit = args.model !== undefined;
    return callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit });
  }

  async function runChatTurn(
    payload: ChatPayloadRecord,
    { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit = true }: {
      signal?: AbortSignal | undefined;
      onTextDelta?: ((text: string) => void) | undefined;
      timeoutMs?: number | undefined;
      imageCache?: ValidatedImageCache | null | undefined;
      modelExplicit?: boolean | undefined;
    } = {},
  ): Promise<DirectNativeResult> {
    return callDirectNative(payload, { signal, onTextDelta, timeoutMs: reqTimeoutMs, imageCache, modelExplicit });
  }

  async function runGeminiSearch(args: McpToolArgs, { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {}): Promise<DirectNativeResult> {
    const payload = normalizeGeminiSearchArgs(args);
    return callDirectNative(payload, { signal, timeoutMs: reqTimeoutMs });
  }

  async function runGeminiYoutube(args: McpToolArgs, { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {}): Promise<DirectNativeResult> {
    const payload = normalizeGeminiYoutubeArgs(args);
    return callDirectNative(payload, { signal, timeoutMs: reqTimeoutMs });
  }

  async function handleAskGemini(args: McpToolArgs, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<McpToolResult> {
    const result = await runAskGemini(args, { signal });
    const text = result.content || '(empty response)';
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${formatUnknownText(result.incompleteReason)}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true, ...(result.usage ? { usage: result.usage } : {}) },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  async function handleGeminiSearch(args: McpToolArgs, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<McpToolResult> {
    const result = await runGeminiSearch(args, { signal });
    const sourcesMd = formatMcpCitationsMarkdown(result.annotations);
    const text = (result.content || '(empty response)') + sourcesMd;
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${formatUnknownText(result.incompleteReason)}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true, citations: result.annotations.length },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        citations: result.annotations.length,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  async function handleGeminiYoutube(args: McpToolArgs, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<McpToolResult> {
    const result = await runGeminiYoutube(args, { signal });
    const text = result.content || '(empty response)';
    if (result.incomplete) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[INCOMPLETE${result.incompleteReason ? `: ${formatUnknownText(result.incompleteReason)}` : ''}] ${text}` }],
        _meta: { model: result.model, incomplete: true },
      };
    }
    return {
      content: [{ type: 'text', text }],
      _meta: {
        model: result.model,
        ...(result.nativeYoutube ? { conversationCleanedUp: result.nativeYoutube.conversationCleanedUp } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  }

  // 输入：生成管线中间结果；输出：落盘 handler 视图；预期：conversationCleanedUp 可缺失。
  interface GeneratedImageFileData {
    data: Buffer; mimeType: string; width: number; height: number;
    model: string; attribution: string | null; outputPath?: string | null | undefined;
    imageId?: string | undefined; generator?: string | undefined; conversationCleanedUp?: boolean | null | undefined;
  }
  interface GeneratedMusicFileData {
    data: Buffer; format: string; mimeType: string; filename: string; durationMs?: number | undefined;
    cover?: GeneratedMusicCover | undefined; model: string; attribution: string | null;
    outputPath?: string | null | undefined; coverOutputPath?: string | null | undefined;
    conversationCleanedUp?: boolean | null | undefined;
  }
  interface GeneratedVideoFileData {
    data: Buffer; format: string; aspectRatio: string | undefined; mimeType: string; filename: string;
    width?: number | undefined; height?: number | undefined; durationMs?: number | undefined;
    thumbnail?: GeneratedVideoThumbnail | undefined; model: string; attribution: string | null;
    conversationCleanedUp: boolean | null; outputPath?: string | null | undefined; thumbnailOutputPath?: string | null | undefined;
  }

  async function runGeminiGenerateImage(args: McpToolArgs, { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {}): Promise<GeneratedImageFileData> {
    if (signal?.aborted) {
      throw Object.assign(new Error('Image generation was cancelled.'), { code: 'REQUEST_CANCELLED', status: 499 });
    }
    const effectiveTimeout = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = Date.now() + effectiveTimeout;
    const loadedImages = await loadReferenceImagesAsync(args.images, MAX_IMAGE_GEN_REFERENCE_IMAGES);
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const defaultModel = confirmedTier === 'free' ? 'gemini-auto' : 'nano-banana';
    const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : defaultModel;
    const normalized = normalizeGeminiGenerateImageArgs(
      { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
      {
        allowOutputPath: true,
        allowAutoModel: true,
        defaultModel: requestedModel,
        loadReferenceImages: (items) => items,
      },
    );

    const refreshSameAccount = async () => {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      return refreshed.access;
    };

    const runOnce = (accessToken: string, allowDownloadRefresh: boolean) =>
      runNativeImageGeneration(accessToken, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        accountId: cred.accountKey || 'mcp',
        blobCache: imageBlobCache,
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshSameAccount } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        openTurn,
        downloadImage: downloadGeneratedImage,
      });

    let result;
    try {
      result = await runOnce(cred.access, true);
    } catch (err) {
      // Only retry full generation on pre-generation auth failures; never replay a committed generation.
      if (!(err as { generationCommitted?: unknown } | null)?.generationCommitted && (err as { code?: unknown } | null)?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const freshAccess = await refreshSameAccount();
        result = await runOnce(freshAccess, false);
      } else {
        throw err;
      }
    }

    const first = result.images[0] as GeneratedImageItem;
    return {
      data: first.data,
      mimeType: first.mimeType,
      width: first.width,
      height: first.height,
      model: result.model,
      attribution: result.attribution,
      outputPath: normalized.outputPath,
      ...(first.imageId ? { imageId: first.imageId } : {}),
      ...(first.generator ? { generator: first.generator } : {}),
    };
  }

  async function handleGeminiGenerateImage(args: McpToolArgs, { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {}): Promise<McpToolResult> {
    if (typeof args.output_path === 'string' && args.output_path.trim()) {
      preflightGeneratedImageOutputPath(args.output_path.trim());
    }
    const generated = await runGeminiGenerateImage(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Image generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        generationCommitted: true,
      });
    }

    let savedPath;
    try {
      savedPath = await saveGeneratedImageFile(
        generated.data,
        generated.mimeType,
        generated.outputPath,
        defaultOutputDir,
      );
    } catch (saveErr) {
      if (saveErr && typeof saveErr === 'object') (saveErr as { generationCommitted?: boolean }).generationCommitted = true;
      throw saveErr;
    }
    const lines = [
      `Generated image saved to: ${savedPath}`,
      `Dimensions: ${String(generated.width)}x${String(generated.height)} (${generated.mimeType}, ${String(generated.data.length)} bytes)`,
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content: McpContentItem[] = [{ type: 'text', text: lines.join('\n') }];
    if (generated.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.data.toString('base64'),
        mimeType: generated.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        mimeType: generated.mimeType,
        width: generated.width,
        height: generated.height,
        bytes: generated.data.length,
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  async function runGeminiGenerateMusic(args: McpToolArgs, { signal, timeoutMs: reqTimeoutMs, allowModel = false }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined; allowModel?: boolean | undefined } = {}): Promise<GeneratedMusicFileData> {
    const effectiveTimeoutMs = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = Date.now() + effectiveTimeoutMs;
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const defaultModel = confirmedTier === 'free' ? 'gemini-auto' : 'lyria';
    const normalized = normalizeGeminiGenerateMusicArgs(
      args,
      {
        allowOutputPath: true,
        allowModel,
        allowAutoModel: true,
        defaultModel,
      },
    );

    const refreshSameAccount = async () => {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      return refreshed.access;
    };

    const runOnce = (accessToken: string, allowDownloadRefresh: boolean) =>
      runNativeMusicGeneration(accessToken, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshSameAccount } : {}),
        openTurn,
        downloadMusic: downloadGeneratedMusic,
        downloadCover: downloadGeneratedImage,
      });

    let result;
    try {
      result = await runOnce(cred.access, true);
    } catch (err) {
      // Only retry full generation on pre-generation auth failures; never replay a committed generation.
      if (!(err as { generationCommitted?: unknown } | null)?.generationCommitted && (err as { code?: unknown } | null)?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const freshAccess = await refreshSameAccount();
        result = await runOnce(freshAccess, false);
      } else {
        throw err;
      }
    }

    const first = result.tracks[0] as GeneratedMusicTrack;
    return {
      data: first.data,
      format: first.format,
      mimeType: first.mimeType,
      filename: first.filename,
      ...(first.durationMs ? { durationMs: first.durationMs } : {}),
      ...(first.cover ? { cover: first.cover } : {}),
      model: result.model,
      attribution: result.attribution,
      outputPath: normalized.outputPath,
      coverOutputPath: normalized.coverOutputPath,
    };
  }

  async function handleGeminiGenerateMusic(args: McpToolArgs, { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {}): Promise<McpToolResult> {
    const preflightOut = typeof args.output_path === 'string' && args.output_path.trim()
      ? preflightGeneratedImageOutputPath(args.output_path.trim())
      : null;
    const preflightCover = typeof args.cover_output_path === 'string' && args.cover_output_path.trim()
      ? preflightGeneratedImageOutputPath(args.cover_output_path.trim())
      : null;
    if (preflightOut && preflightCover && preflightOut === preflightCover) {
      throw Object.assign(new Error('`output_path` and `cover_output_path` must be distinct paths.'), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    const generated = await runGeminiGenerateMusic(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Music generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        generationCommitted: true,
      });
    }

    let savedPath;
    try {
      savedPath = await saveGeneratedMediaFile(
        generated.data,
        generated.mimeType,
        generated.outputPath,
        defaultMusicOutputDir,
        { filenamePrefix: 'gemini-music', mediaLabel: 'music', saveErrorCode: 'MUSIC_SAVE_FAILED' },
      );
    } catch (saveErr) {
      if (saveErr && typeof saveErr === 'object') (saveErr as { generationCommitted?: boolean }).generationCommitted = true;
      throw saveErr;
    }
    let savedCoverPath = null;
    let coverWarning = null;
    if (generated.cover && (generated.coverOutputPath || args.include_cover === true)) {
      try {
        savedCoverPath = await saveGeneratedMediaFile(
          generated.cover.data,
          generated.cover.mimeType,
          generated.coverOutputPath,
          defaultMusicOutputDir,
          { filenamePrefix: 'gemini-music-cover', mediaLabel: 'cover art', saveErrorCode: 'IMAGE_SAVE_FAILED' },
        );
      } catch (coverSaveErr) {
        // Supplemental cover save failure must never discard or obscure the saved primary track.
        coverWarning = `Failed to save optional cover art: ${formatErrorMessage(coverSaveErr)}`;
      }
    }
    const durSec = generated.durationMs ? `${(generated.durationMs / 1000).toFixed(1)}s` : null;
    const lines = [
      `Generated music track saved to: ${savedPath}`,
      `Track: ${generated.filename} (${generated.mimeType}, ${String(generated.data.length)} bytes${durSec ? `, ${durSec}` : ''})`,
      ...(savedCoverPath ? [`Cover art saved to: ${savedCoverPath} (${String(generated.cover?.width)}x${String(generated.cover?.height)})`] : []),
      ...(coverWarning ? [`Warning: ${coverWarning}`] : []),
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content: McpContentItem[] = [{ type: 'text', text: lines.join('\n') }];
    if (generated.cover && generated.cover.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.cover.data.toString('base64'),
        mimeType: generated.cover.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        ...(savedCoverPath ? { coverPath: savedCoverPath } : {}),
        ...(coverWarning ? { coverWarning } : {}),
        format: generated.format,
        mimeType: generated.mimeType,
        filename: generated.filename,
        bytes: generated.data.length,
        ...(generated.durationMs ? { durationMs: generated.durationMs } : {}),
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  async function runGeminiGenerateVideo(args: McpToolArgs, { signal, timeoutMs: reqTimeoutMs, allowModel = false }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined; allowModel?: boolean | undefined } = {}): Promise<GeneratedVideoFileData> {
    if (signal?.aborted) {
      throw Object.assign(new Error('Video generation was cancelled.'), { code: 'REQUEST_CANCELLED', status: 499 });
    }
    const effectiveTimeoutMs = reqTimeoutMs ?? Math.max(timeoutMs, DEFAULT_VIDEO_GEN_TIMEOUT_MS);
    const deadlineAt = Date.now() + effectiveTimeoutMs;
    const loadedImages = await loadReferenceImagesAsync(args.images, MAX_VIDEO_GEN_REFERENCE_IMAGES);
    const cred = await authManager.getValidCredential({ signal });
    const normalized = normalizeGeminiGenerateVideoArgs(
      { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
      {
        allowOutputPath: true,
        allowModel,
        defaultModel: 'veo',
        loadReferenceImages: (items) => items,
      },
    );

    const refreshSameAccount = async () => {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      return refreshed.access;
    };

    const runOnce = (accessToken: string, allowDownloadRefresh: boolean) =>
      runNativeVideoGeneration(accessToken, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        ...(videoPollIntervalMs !== undefined ? { pollIntervalMs: videoPollIntervalMs } : {}),
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshSameAccount } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        openTurn,
        pollTurn: pollVideoTurn,
        downloadVideo: downloadGeneratedVideo,
        downloadThumbnail: downloadGeneratedImage,
        ...(deleteConversation ? { deleteConversation } : {}),
      });

    let result;
    try {
      result = await runOnce(cred.access, true);
    } catch (err) {
      // Only retry full generation on pre-commit auth failures; never replay a committed Veo job.
      if (!(err as { generationCommitted?: unknown } | null)?.generationCommitted && (err as { code?: unknown } | null)?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const freshAccess = await refreshSameAccount();
        result = await runOnce(freshAccess, false);
      } else {
        throw err;
      }
    }

    const first = result.videos[0] as GeneratedVideoItem;
    return {
      data: first.data,
      format: first.format,
      aspectRatio: first.aspectRatio || normalized.aspectRatio,
      mimeType: first.mimeType,
      filename: first.filename,
      ...(first.width ? { width: first.width } : {}),
      ...(first.height ? { height: first.height } : {}),
      ...(first.durationMs ? { durationMs: first.durationMs } : {}),
      ...(first.thumbnail ? { thumbnail: first.thumbnail } : {}),
      model: result.model,
      attribution: result.attribution,
      conversationCleanedUp: result.conversationCleanedUp ?? null,
      outputPath: normalized.outputPath,
      thumbnailOutputPath: normalized.thumbnailOutputPath,
    };
  }

  async function handleGeminiGenerateVideo(args: McpToolArgs, { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {}): Promise<McpToolResult> {
    const preflightOut = typeof args.output_path === 'string' && args.output_path.trim()
      ? preflightGeneratedImageOutputPath(args.output_path.trim())
      : null;
    const preflightThumb = typeof args.thumbnail_output_path === 'string' && args.thumbnail_output_path.trim()
      ? preflightGeneratedImageOutputPath(args.thumbnail_output_path.trim())
      : null;
    if (preflightOut && preflightThumb && preflightOut === preflightThumb) {
      throw Object.assign(new Error('`output_path` and `thumbnail_output_path` must be distinct paths.'), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    const generated = await runGeminiGenerateVideo(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Video generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        generationCommitted: true,
      });
    }

    let savedPath;
    const isGif = generated.format === 'gif';
    try {
      savedPath = await saveGeneratedMediaFile(
        generated.data,
        generated.mimeType,
        generated.outputPath,
        defaultVideoOutputDir,
        { filenamePrefix: isGif ? 'gemini-gif' : 'gemini-video', mediaLabel: isGif ? 'GIF' : 'video', saveErrorCode: 'VIDEO_SAVE_FAILED' },
      );
    } catch (saveErr) {
      if (saveErr && typeof saveErr === 'object') (saveErr as { generationCommitted?: boolean }).generationCommitted = true;
      throw saveErr;
    }
    let savedThumbnailPath = null;
    let thumbnailWarning = null;
    if (generated.thumbnail && (generated.thumbnailOutputPath || args.include_thumbnail === true)) {
      try {
        savedThumbnailPath = await saveGeneratedMediaFile(
          generated.thumbnail.data,
          generated.thumbnail.mimeType,
          generated.thumbnailOutputPath,
          defaultVideoOutputDir,
          { filenamePrefix: 'gemini-video-thumb', mediaLabel: 'thumbnail', saveErrorCode: 'IMAGE_SAVE_FAILED' },
        );
      } catch (thumbSaveErr) {
        thumbnailWarning = `Failed to save optional thumbnail: ${formatErrorMessage(thumbSaveErr)}`;
      }
    }
    const durSec = generated.durationMs ? `${(generated.durationMs / 1000).toFixed(1)}s` : null;
    const dims = generated.width && generated.height ? `${String(generated.width)}x${String(generated.height)}` : null;
    const lines = [
      `Generated video saved to: ${savedPath}`,
      `Video: ${generated.filename} (${generated.mimeType}, ${String(generated.data.length)} bytes${dims ? `, ${dims}` : ''}${durSec ? `, ${durSec}` : ''})`,
      ...(savedThumbnailPath ? [`Thumbnail saved to: ${savedThumbnailPath} (${String(generated.thumbnail?.width)}x${String(generated.thumbnail?.height)})`] : []),
      ...(thumbnailWarning ? [`Warning: ${thumbnailWarning}`] : []),
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content: McpContentItem[] = [{ type: 'text', text: lines.join('\n') }];
    if (isGif && generated.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.data.toString('base64'),
        mimeType: generated.mimeType,
      });
    } else if (generated.thumbnail && generated.thumbnail.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.thumbnail.data.toString('base64'),
        mimeType: generated.thumbnail.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        ...(savedThumbnailPath ? { thumbnailPath: savedThumbnailPath } : {}),
        ...(thumbnailWarning ? { thumbnailWarning } : {}),
        format: generated.format,
        mimeType: generated.mimeType,
        filename: generated.filename,
        bytes: generated.data.length,
        ...(generated.width ? { width: generated.width } : {}),
        ...(generated.height ? { height: generated.height } : {}),
        ...(generated.durationMs ? { durationMs: generated.durationMs } : {}),
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  function featureDisabledResult(toolName: string): McpToolResult | null {
    if (toolName === 'gemini_youtube' && !youtubeEnabled) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: '[FEATURE_DISABLED] (NATIVE_YOUTUBE_DISABLED) YouTube Summary is disabled. Enable the native_youtube provider option.',
          },
        ],
      };
    }
    return null;
  }

  async function callTool(
    name: string,
    args: McpToolArgs,
    { signal }: { signal?: AbortSignal | undefined } = {},
  ): Promise<McpToolResult> {
    try {
      const disabled = featureDisabledResult(name);
      if (disabled) return disabled;
      if (name === 'ask_gemini') return await handleAskGemini(args, { signal });
      if (name === 'gemini_search') return await handleGeminiSearch(args, { signal });
      if (name === 'gemini_youtube') return await handleGeminiYoutube(args, { signal });
      if (name === 'gemini_generate_image') return await handleGeminiGenerateImage(args, { signal });
      if (name === 'gemini_generate_music') return await handleGeminiGenerateMusic(args, { signal });
      if (name === 'gemini_generate_video') return await handleGeminiGenerateVideo(args, { signal });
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
    runChatTurn,
    runGeminiSearch,
    runGeminiYoutube,
    runGeminiGenerateImage,
    runGeminiGenerateMusic,
    runGeminiGenerateVideo,
    handleAskGemini,
    handleGeminiSearch,
    handleGeminiYoutube,
    handleGeminiGenerateImage,
    handleGeminiGenerateMusic,
    handleGeminiGenerateVideo,
    loadLocalOrInlineImageParts,
    loadLocalOrInlineImagePartsAsync,
    loadLocalOrInlineDocumentParts,
    loadLocalOrInlineDocumentPartsAsync,
    createAttachmentByteBudget,
    createImageCache: createValidatedImageCache,
    formatError: (err: unknown) => formatFriendlyMcpError(err, loginCommand),
  };
}
