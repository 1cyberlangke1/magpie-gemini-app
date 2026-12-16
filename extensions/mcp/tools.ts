import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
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
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.ts';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.ts';
import { decodeUsageInfo as defaultDecodeUsageInfo } from '../../src/gateway/quota.ts';
import {
  decodeSubscription as defaultDecodeSubscription,
  isModelExcludedForTier,
} from '../../src/gateway/subscription.ts';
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
import {
  ACCOUNT_APP_URI,
  ACCOUNT_APP_MIME_TYPE,
  ACCOUNT_APP_RESOURCE,
  renderAccountAppHtml,
} from './account-app.ts';
import {
  ALLOWED_WORKER_DEFAULT_MODELS,
  DEFAULT_WORKER_MODEL_AUTO,
  FEATURE_BY_TOOL,
  FEATURE_DEFINITIONS,
  createMcpFeatureSettingsStore,
  type FeatureId,
  type McpFeatureSettingsStore,
} from './settings.ts';
import type { McpAuthManager, LoginFlowSnapshot } from './auth.ts';
import { ALLOWED_DIRECT_MODELS, SUBSCRIPTION_LABELS, autoResolvedModelForTier, eligibleModelsForTier, formatQuotaDisplay, toStructuredQuotaRows } from './tools-quota.ts';
import type { DecodedUsageInfo } from './tools-quota.ts';
import { buildStandaloneToolDefinitions } from './tool-definitions.ts';
export { MCP_TOOL_DEFINITIONS, parseMcpNativeYoutubeEnv } from './tool-definitions.ts';
import { bestEffort } from '../../src/best-effort.ts';
import { MAX_INLINE_MCP_IMAGE_BYTES, createAttachmentByteBudget, loadLocalOrInlineDocumentParts, loadLocalOrInlineDocumentPartsAsync, loadLocalOrInlineImageParts, loadLocalOrInlineImagePartsAsync, loadReferenceImagesAsync, preflightGeneratedImageOutputPath, saveGeneratedImageFile, saveGeneratedMediaFile, validateDocumentEntryList, validateImageEntryList } from './media-attachments.ts';
export { preflightGeneratedImageOutputPath, saveGeneratedImageFile, saveGeneratedMediaFile } from './media-attachments.ts';
import type { ValidatedImageCache } from './media-attachments.ts';

// 输入：MCP 工具参数；输出：记录视图；预期：未知字段保留给 normalize 层校验。
export type McpToolArgs = Record<string, unknown>;

// 输入：透传依赖函数；输出：可注入任意签名实现；预期：仅转发给上游生成/轮次函数。
// 输入：工具处理器需要的认证能力；输出：Magpie 适配器与旧管理器都可满足的窄接口。
// 预期：仅 getValidCredential 必填，账号/登录能力按需存在。
export interface McpToolAuthManager {
  getValidCredential: McpAuthManager['getValidCredential'];
  recordVerifiedSubscription?: NonNullable<McpAuthManager['recordVerifiedSubscription']>;
  ensureAccountEmail?: NonNullable<McpAuthManager['ensureAccountEmail']>;
  status?: NonNullable<McpAuthManager['status']>;
  beginLogin?: NonNullable<McpAuthManager['beginLogin']>;
  cancelLogin?: NonNullable<McpAuthManager['cancelLogin']>;
  completeLoginCallback?: NonNullable<McpAuthManager['completeLoginCallback']>;
  acceptTermsNow?: NonNullable<McpAuthManager['acceptTermsNow']>;
  logout?: NonNullable<McpAuthManager['logout']>;
  dispose?: NonNullable<McpAuthManager['dispose']>;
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
const defaultFetchGoogleUsageInfoTyped =
  defaultFetchGoogleUsageInfo as (
    accessToken: string,
    options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined },
  ) => Promise<{ payload: Uint8Array }>;
const defaultFetchGoogleSubscriptionTyped =
  defaultFetchGoogleSubscription as (
    accessToken: string,
    options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined },
  ) => Promise<{ payload: Uint8Array }>;
const defaultDecodeUsageInfoTyped: (payload: Uint8Array) => DecodedUsageInfo =
  defaultDecodeUsageInfo;
const defaultDecodeSubscriptionTyped =
  defaultDecodeSubscription as (payload: Uint8Array) => { tier?: string | undefined };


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
  fetchGoogleUsageInfo?: ((accessToken: string, options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined }) => Promise<{ payload: Uint8Array }>) | undefined;
  fetchGoogleSubscription?: ((accessToken: string, options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined }) => Promise<{ payload: Uint8Array }>) | null | undefined;
  decodeUsageInfo?: ((payload: Uint8Array) => DecodedUsageInfo) | undefined;
  decodeSubscription?: ((payload: Uint8Array) => { tier?: string | undefined }) | undefined;
  timeoutMs?: number | undefined;
  enableYoutube?: boolean | undefined;
  featureSettings?: McpFeatureSettingsStore | undefined;
}

// 输入：工具处理器依赖；输出：MCP 工具处理器集合；预期：authManager 缺失时在使用时抛错。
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
  fetchGoogleUsageInfo,
  fetchGoogleSubscription,
  decodeUsageInfo = defaultDecodeUsageInfoTyped,
  decodeSubscription = defaultDecodeSubscriptionTyped,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  enableYoutube = false,
  featureSettings,
}: McpToolHandlersDeps = {} as McpToolHandlersDeps) {
  const youtubeEnabled = enableYoutube;
  const usageFetch = fetchGoogleUsageInfo || defaultFetchGoogleUsageInfoTyped;
  const subFetch: ((accessToken: string, options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined }) => Promise<{ payload: Uint8Array }>) | null =
    fetchGoogleSubscription || (fetchGoogleUsageInfo ? null : defaultFetchGoogleSubscriptionTyped);
  const serverInstanceId = crypto.randomBytes(8).toString('hex');
  let accountStateSeq = 0;
  const imageBlobCache = createImageBlobCache();
  const toolsChangedListeners = new Set<() => void>();
  const emitToolsChanged = () => {
    for (const listener of toolsChangedListeners) {
      bestEffort(() => { listener(); });
    }
  };
  const settingsStore = featureSettings ?? createMcpFeatureSettingsStore({
    persist: false,
    youtubeDefault: youtubeEnabled,
  });
  const allTools = buildStandaloneToolDefinitions({
    includeYoutube: true,
  });
  function getTools() {
    const state = settingsStore.readState();
    return allTools.filter((tool) => settingsStore.isToolEnabled(tool.name, state));
  }
  function enabledToolsSignature() {
    return getTools().map((tool) => tool.name).join(',');
  }
  function onToolsChanged(listener: () => void): () => void {
    if (typeof listener !== 'function') return () => {};
    toolsChangedListeners.add(listener);
    return () => {
      toolsChangedListeners.delete(listener);
    };
  }
  const resources = Object.freeze([ACCOUNT_APP_RESOURCE]);

  function readResource(uri: string): { contents: Array<{ uri: string; mimeType: string; text: string; _meta: unknown }> } | null {
    if (uri !== ACCOUNT_APP_URI) return null;
    return {
      contents: [
        {
          uri: ACCOUNT_APP_URI,
          mimeType: ACCOUNT_APP_MIME_TYPE,
          text: renderAccountAppHtml(),
          _meta: ACCOUNT_APP_RESOURCE._meta,
        },
      ],
    };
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
    const configuredDefault =
      !modelExplicit && typeof settingsStore.readState === 'function'
        ? settingsStore.readState().defaultModel
        : DEFAULT_WORKER_MODEL_AUTO;
    const baseModel =
      !modelExplicit && configuredDefault && configuredDefault !== DEFAULT_WORKER_MODEL_AUTO
        ? configuredDefault
        : payload.model;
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

  // 输入：signal 与超时；输出：实时配额快照；预期：认证失败时同账号强制刷新重试一次。
  interface LiveQuotaSnapshot {
    usageInfo: DecodedUsageInfo;
    subscriptionInfo: { tier?: string | undefined } | null;
    subAuthRejected: boolean;
    accountEpoch?: number | undefined;
  }
  // 输入：auth status 的宽松视图；输出：账号状态合并视图；预期：缺失字段按 undefined 处理。
  interface AccountStatusView {
    signedIn?: boolean | undefined;
    readOnlyExternal?: boolean | undefined;
    accountEpoch?: number | undefined;
    accountEmail?: string | null | undefined;
    termsAccepted?: boolean | undefined;
    termsVersion?: number | null | undefined;
    termsAcceptedAt?: string | null | undefined;
    subscriptionTier?: string | undefined;
    subscriptionRpc?: string | null | undefined;
    pendingLogin?: LoginFlowSnapshot | null | undefined;
    lastLoginOutcome?: LoginFlowSnapshot | null | undefined;
  }
  // 输入：结构化账号状态；输出：面板消费视图；预期：notice/errorMessage 仅在有值时出现。
  interface AccountStructuredState {
    stateSeq: number;
    serverInstanceId: string;
    signedIn: boolean;
    readOnlyExternal: boolean;
    accountEpoch: number;
    accountEmail: string | null;
    termsAccepted: boolean;
    termsVersion: number | null;
    termsAcceptedAt: string | null;
    subscriptionTier: string;
    tierLabel: string;
    tierConfirmed: boolean;
    availableModels: string[];
    eligibleModels: string[];
    autoResolvedModel: string | null;
    quotaIncluded: boolean;
    quotaRows: ReturnType<typeof toStructuredQuotaRows>;
    quotaError: string | null;
    quotaUpdatedAt: string | null;
    pendingLogin: LoginFlowSnapshot | null;
    lastLoginOutcome: LoginFlowSnapshot | null;
    features: ReturnType<McpFeatureSettingsStore['snapshotForUi']>;
    notice?: string | undefined;
    noticeKind?: string | undefined;
    errorMessage?: string | undefined;
  }

  async function fetchLiveQuotaSnapshot({ signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {}): Promise<LiveQuotaSnapshot> {
    const quotaTimeoutMs = reqTimeoutMs ?? 10_000;
    const cred = await authManager.getValidCredential({ signal });
    const fetchSubOnly = async (accessToken: string): Promise<{ subscriptionInfo: { tier?: string | undefined } | null; subAuthRejected: boolean }> => {
      if (!subFetch) return { subscriptionInfo: null, subAuthRejected: false };
      try {
        const res = await subFetch(accessToken, { signal, timeoutMs: quotaTimeoutMs });
        try {
          return { subscriptionInfo: decodeSubscription(res.payload), subAuthRejected: false };
        } catch {
          return { subscriptionInfo: null, subAuthRejected: false };
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        return { subscriptionInfo: null, subAuthRejected: (err as { code?: unknown } | null)?.code === 'SUBSCRIPTION_AUTH_REJECTED' };
      }
    };
    const fetchOnce = async (accessToken: string): Promise<LiveQuotaSnapshot> => {
      const [usageResult, subOutcome] = await Promise.all([
        usageFetch(accessToken, { signal, timeoutMs: quotaTimeoutMs }).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
        fetchSubOnly(accessToken),
      ]);
      if (!usageResult.ok) throw usageResult.error;
      const usageInfo = decodeUsageInfo(usageResult.value.payload);
      return { usageInfo, subscriptionInfo: subOutcome.subscriptionInfo, subAuthRejected: subOutcome.subAuthRejected };
    };
    let quota: LiveQuotaSnapshot;
    let refreshedOnce = false;
    try {
      quota = await fetchOnce(cred.access);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'QUOTA_AUTH_REJECTED' && !signal?.aborted) {
        refreshedOnce = true;
        const refreshed = await authManager.getValidCredential({
          signal,
          forceRefresh: true,
          expectedAccountEpoch: cred.accountEpoch,
        });
        quota = await fetchOnce(refreshed.access);
      } else {
        throw err;
      }
    }
    if (quota.subAuthRejected && !refreshedOnce && !signal?.aborted) {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      const retrySub = await fetchSubOnly(refreshed.access);
      quota = { ...quota, subscriptionInfo: retrySub.subscriptionInfo };
    }
    const liveTier = quota.subscriptionInfo?.tier;
    if (typeof liveTier === 'string' && liveTier && liveTier !== 'unknown') {
      if (typeof authManager.recordVerifiedSubscription === 'function') {
        authManager.recordVerifiedSubscription(liveTier, { expectedAccountEpoch: cred.accountEpoch });
      }
    }
    return { ...quota, accountEpoch: cred.accountEpoch };
  }

  function buildAccountStructuredState({
    quota = null,
    quotaError = null,
    quotaErrorEpoch,
    notice = null,
    noticeKind = 'info',
    errorMessage = null,
    includeLoginUrl = false,
  }: {
    quota?: LiveQuotaSnapshot | null | undefined;
    quotaError?: string | null | undefined;
    quotaErrorEpoch?: number | undefined;
    notice?: string | null | undefined;
    noticeKind?: string | undefined;
    errorMessage?: string | null | undefined;
    includeLoginUrl?: boolean | undefined;
  } = {}): AccountStructuredState {
    const st: AccountStatusView = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl }) : { signedIn: false };
    const quotaMatchesEpoch = Boolean(
      quota &&
      st.signedIn &&
      (st.accountEpoch === undefined || quota.accountEpoch === undefined || quota.accountEpoch === st.accountEpoch),
    );
    const matchedQuota = quotaMatchesEpoch ? quota : null;
    const quotaErrorMatchesEpoch = Boolean(
      quotaError &&
      st.signedIn &&
      (st.accountEpoch === undefined || quotaErrorEpoch === undefined || quotaErrorEpoch === st.accountEpoch),
    );
    const matchedQuotaError = quotaErrorMatchesEpoch ? quotaError : null;
    const quotaIncluded = Boolean(matchedQuota || matchedQuotaError);
    const tier = matchedQuota?.subscriptionInfo?.tier && matchedQuota.subscriptionInfo.tier !== 'unknown'
      ? matchedQuota.subscriptionInfo.tier
      : (st.subscriptionTier || 'unknown');
    const subRpc = matchedQuota?.subscriptionInfo?.tier && matchedQuota.subscriptionInfo.tier !== 'unknown'
      ? 'GetUserStatus'
      : (st.subscriptionRpc || null);
    const tierLabel = SUBSCRIPTION_LABELS[tier] || (tier === 'unknown' ? 'Unknown' : tier);
    const derivedError =
      errorMessage ||
      (!notice && !st.signedIn && !st.pendingLogin && st.lastLoginOutcome && (st.lastLoginOutcome.state === 'failed' || st.lastLoginOutcome.state === 'expired')
        ? st.lastLoginOutcome.errorMessage || 'Google OAuth sign-in did not complete.'
        : null);
    return {
      stateSeq: ++accountStateSeq,
      serverInstanceId,
      signedIn: Boolean(st.signedIn),
      readOnlyExternal: Boolean(st.readOnlyExternal),
      accountEpoch: typeof st.accountEpoch === 'number' ? st.accountEpoch : 0,
      accountEmail: st.signedIn && typeof st.accountEmail === 'string' && st.accountEmail ? st.accountEmail : null,
      termsAccepted: Boolean(st.signedIn && st.termsAccepted),
      termsVersion: st.signedIn && typeof st.termsVersion === 'number' ? st.termsVersion : null,
      termsAcceptedAt: st.signedIn && typeof st.termsAcceptedAt === 'string' ? st.termsAcceptedAt : null,
      subscriptionTier: tier,
      tierLabel,
      tierConfirmed: subRpc === 'GetUserStatus' && tier !== 'unknown',
      availableModels: [...ALLOWED_DIRECT_MODELS],
      eligibleModels: st.signedIn ? eligibleModelsForTier(tier, subRpc) : [],
      autoResolvedModel: st.signedIn ? autoResolvedModelForTier(tier, subRpc) : null,
      quotaIncluded,
      quotaRows: matchedQuota ? toStructuredQuotaRows(matchedQuota.usageInfo) : [],
      quotaError: matchedQuotaError || null,
      quotaUpdatedAt: matchedQuota ? new Date().toISOString() : null,
      pendingLogin: st.pendingLogin || null,
      lastLoginOutcome: st.lastLoginOutcome || null,
      features: settingsStore.snapshotForUi(),
      ...(notice ? { notice, noticeKind } : {}),
      ...(derivedError ? { errorMessage: derivedError } : {}),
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

  async function handleGeminiQuota(_args: McpToolArgs, { signal, timeoutMs: reqTimeoutMs }: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {}): Promise<McpToolResult> {
    const stBefore: AccountStatusView = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    const backfillEmail =
      stBefore.signedIn && !stBefore.accountEmail && typeof authManager.ensureAccountEmail === 'function'
        ? authManager.ensureAccountEmail({ signal }).catch(() => null)
        : Promise.resolve(null);
    const [quota] = await Promise.all([
      fetchLiveQuotaSnapshot({ signal, timeoutMs: reqTimeoutMs }),
      backfillEmail,
    ]);
    const tierLabel = SUBSCRIPTION_LABELS[quota.subscriptionInfo?.tier ?? ''] || quota.subscriptionInfo?.tier || 'Unknown';
    const structuredContent = buildAccountStructuredState({ quota, includeLoginUrl: false });
    if (
      stBefore.signedIn &&
      quota.accountEpoch !== undefined &&
      (!structuredContent.signedIn || structuredContent.accountEpoch !== quota.accountEpoch)
    ) {
      throw Object.assign(new Error('Google Gemini account changed while fetching quota; please retry.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
      });
    }
    const quotaText = formatQuotaDisplay(quota.usageInfo, quota.subscriptionInfo);
    const text = structuredContent.accountEmail ? `Account: ${structuredContent.accountEmail}\n${quotaText}` : quotaText;
    return {
      content: [{ type: 'text', text }],
      structuredContent,
      _meta: {
        subscriptionTier: quota.subscriptionInfo?.tier || 'unknown',
        tierLabel,
        ...(structuredContent.accountEmail ? { accountEmail: structuredContent.accountEmail } : {}),
      },
    };
  }

  async function runAccountLogin({ acceptTerms = false }: { acceptTerms?: boolean | undefined } = {}): Promise<McpToolResult> {
    if (typeof authManager.beginLogin !== 'function') {
      throw Object.assign(new Error(`Interactive OAuth login is unavailable. Run \`${loginCommand}\` in your terminal.`), {
        code: 'OAUTH_LOGIN_FAILED',
      });
    }
    const flow = (await authManager.beginLogin({ acceptTerms })) as LoginFlowSnapshot;
    const structuredContent = buildAccountStructuredState({
      notice: 'Google OAuth sign-in ready. Click "Open Google Sign-In" or "Copy Link" to continue in your browser.',
      noticeKind: 'info',
      includeLoginUrl: true,
    });
    structuredContent.pendingLogin = flow;
    return {
      content: [
        {
          type: 'text',
          text: `Google Gemini OAuth Sign-In started.\nOpen this URL in your browser to sign in:\n${flow.authorizationUrl ?? ''}\n\nFlow ID: ${flow.flowId}\n(For headless/SSH environments without a local browser, open the Gemini App UI panel to paste the redirect URL, or run \`${loginCommand} --remote\` in your terminal.)`,
        },
      ],
      structuredContent,
    };
  }

  async function handleGeminiAccount(args: McpToolArgs = {}, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<McpToolResult> {
    const action = typeof args.action === 'string' && args.action.trim() ? args.action.trim() : 'status';
    if (!['status', 'refresh_quota', 'login', 'cancel_login'].includes(action)) {
      throw Object.assign(new Error(`Invalid gemini_account action: ${action}`), { code: 'INVALID_ARGUMENTS' });
    }

    if (action === 'login') {
      // Model-visible login NEVER silently submits legal terms acceptance; terms opt-in is strictly UI/CLI only.
      return await runAccountLogin({ acceptTerms: false });
    }

    if (action === 'cancel_login') {
      const flowId = typeof args.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      if (typeof authManager.cancelLogin === 'function') authManager.cancelLogin(flowId);
      const structuredContent = buildAccountStructuredState({
        notice: 'Pending Google sign-in cancelled.',
        noticeKind: 'info',
      });
      return {
        content: [{ type: 'text', text: 'Pending Google Gemini sign-in cancelled.' }],
        structuredContent,
      };
    }

    const st: AccountStatusView = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    const wantQuota = st.signedIn && (action === 'refresh_quota' || args.refresh_quota === true || Object.keys(args).length === 0);
    const backfillEmail =
      st.signedIn && !st.accountEmail && typeof authManager.ensureAccountEmail === 'function'
        ? authManager.ensureAccountEmail({ signal, force: action === 'refresh_quota' }).catch(() => null)
        : Promise.resolve(null);
    let quota: LiveQuotaSnapshot | null = null;
    let quotaError: string | null = null;
    if (wantQuota) {
      const [quotaRes] = await Promise.all([
        fetchLiveQuotaSnapshot({ signal, timeoutMs: 10_000 }).then(
          (val) => ({ ok: true as const, val }),
          (err: unknown) => ({ ok: false as const, err }),
        ),
        backfillEmail,
      ]);
      if (quotaRes.ok) {
        quota = quotaRes.val;
      } else {
        if (signal?.aborted) throw quotaRes.err;
        quotaError = formatFriendlyMcpError(quotaRes.err, loginCommand);
      }
    } else {
      await backfillEmail;
    }
    const structuredContent = buildAccountStructuredState({
      quota,
      quotaError,
      quotaErrorEpoch: st.accountEpoch,
      includeLoginUrl: false,
    });
    const quotaMatched = Boolean(quota && structuredContent.quotaUpdatedAt);
    const emailPrefix = structuredContent.accountEmail ? `Account: ${structuredContent.accountEmail}\n` : '';
    const emailClause = structuredContent.accountEmail ? ` as ${structuredContent.accountEmail}` : '';
    const summaryText = structuredContent.pendingLogin?.state === 'pending'
      ? `Google Gemini sign-in is pending (flow ${structuredContent.pendingLogin.flowId}). Complete sign-in in your browser or open the Gemini App panel.`
      : structuredContent.signedIn
        ? quotaMatched
          ? `${emailPrefix}${formatQuotaDisplay((quota as LiveQuotaSnapshot).usageInfo, (quota as LiveQuotaSnapshot).subscriptionInfo)}`
          : `Signed in to Google Gemini${emailClause} (${structuredContent.tierLabel}).${structuredContent.eligibleModels.length ? ` Eligible models: ${structuredContent.eligibleModels.join(', ')}.` : ''}${quotaError ? `\nQuota refresh note: ${quotaError}` : ''}`
        : `Not signed in to Google Gemini. Open the Gemini App panel to click "Sign in with Google", call gemini_account with action="login" to get a browser sign-in link, or run \`${loginCommand}\`.`;
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent,
    };
  }

  async function handleGeminiAccountUiAction(args: McpToolArgs = {}, { signal }: { signal?: AbortSignal | undefined } = {}): Promise<McpToolResult> {
    const action = typeof args.action === 'string' && args.action.trim() ? args.action.trim() : '';
    if (!['poll', 'refresh_quota', 'login', 'complete_callback', 'cancel_login', 'logout', 'accept_terms', 'set_feature', 'set_default_model', 'reset_features'].includes(action)) {
      throw Object.assign(new Error(`Invalid gemini_account_ui_action: ${action}`), { code: 'INVALID_ARGUMENTS' });
    }
    if (action === 'set_default_model') {
      const modelId = typeof args.model === 'string' ? args.model.trim() : '';
      if (!modelId) {
        throw Object.assign(
          new Error(`Invalid default model. Supported values: ${ALLOWED_WORKER_DEFAULT_MODELS.join(', ')}`),
          { code: 'INVALID_MODEL' },
        );
      }
      const next = settingsStore.setDefaultModel(modelId);
      const label = next.defaultModel === DEFAULT_WORKER_MODEL_AUTO ? 'Auto (by plan)' : next.defaultModel;
      const structuredContent = buildAccountStructuredState({
        notice: `Worker default model set to ${label}.`,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: `Worker default model is now ${label}.` }],
        structuredContent,
      };
    }
    if (action === 'accept_terms') {
      if (args.confirmed !== true) {
        throw Object.assign(new Error('Explicit user confirmation (`confirmed: true`) is required to accept Gemini Terms of Service.'), {
          code: 'INVALID_TOS_CONSENT',
        });
      }
      const expectedAccountEpoch: unknown = args.expected_account_epoch;
      if (!Number.isSafeInteger(expectedAccountEpoch) || (expectedAccountEpoch as number) < 0) {
        throw Object.assign(new Error('Expected account snapshot (`expected_account_epoch`) is required to confirm Terms of Service acceptance.'), {
          code: 'INVALID_TOS_CONSENT',
        });
      }
      if (
        args.expected_server_instance_id !== undefined &&
        args.expected_server_instance_id !== serverInstanceId
      ) {
        const msg = 'MCP server reconnected since this panel loaded. Review the active account and confirm again if needed.';
        return {
          isError: true,
          content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      if (typeof authManager.acceptTermsNow !== 'function') {
        throw Object.assign(new Error('Gemini Terms of Service acceptance is unavailable.'), {
          code: 'TOS_COMPLETION_FAILED',
        });
      }
      let receipt: Awaited<ReturnType<McpAuthManager['acceptTermsNow']>>;
      try {
        receipt = await authManager.acceptTermsNow({ signal, expectedAccountEpoch: expectedAccountEpoch as number });
      } catch (err) {
        const errCode = (err as { code?: unknown } | null)?.code;
        if (errCode === 'OAUTH_ACCOUNT_CHANGED' || errCode === 'OAUTH_LOGGED_OUT') {
          const msg = 'Active Google account changed before Terms acceptance completed. Review the active account and confirm again if needed.';
          return {
            isError: true,
            content: [{ type: 'text', text: `[${errCode}] ${msg}` }],
            structuredContent: buildAccountStructuredState({ errorMessage: msg }),
          };
        }
        throw err;
      }
      const structuredContent = buildAccountStructuredState({
        notice: receipt.version
          ? `Gemini Terms of Service accepted (v${String(receipt.version)}).`
          : 'Gemini Terms of Service accepted.',
        noticeKind: 'ok',
      });
      return {
        content: [{ type: 'text', text: structuredContent.notice ?? '' }],
        structuredContent,
      };
    }
    if (action === 'set_feature') {
      const featureId = typeof args.feature === 'string' ? args.feature.trim() : '';
      const enabled = args.enabled;
      const beforeSig = enabledToolsSignature();
      const next = settingsStore.setFeature(featureId, enabled);
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      const def = FEATURE_DEFINITIONS.find((f) => f.id === featureId);
      const label = def ? def.label : featureId;
      const structuredContent = buildAccountStructuredState({
        notice: `${label} ${next.features[featureId as FeatureId] ? 'enabled' : 'disabled'}.`,
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: `${label} is now ${next.features[featureId as FeatureId] ? 'enabled' : 'disabled'}.` }],
        structuredContent,
      };
    }
    if (action === 'reset_features') {
      const beforeSig = enabledToolsSignature();
      settingsStore.resetFeatures();
      if (enabledToolsSignature() !== beforeSig) emitToolsChanged();
      const structuredContent = buildAccountStructuredState({
        notice: 'Feature settings reset to defaults.',
        noticeKind: 'ok',
        includeLoginUrl: true,
      });
      return {
        content: [{ type: 'text', text: 'Feature settings reset to defaults.' }],
        structuredContent,
      };
    }
    if (action === 'login') {
      return await runAccountLogin({ acceptTerms: args.accept_terms === true });
    }
    if (action === 'cancel_login') {
      const flowId = typeof args.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      if (typeof authManager.cancelLogin === 'function') authManager.cancelLogin(flowId);
      const structuredContent = buildAccountStructuredState({
        notice: 'Pending Google sign-in cancelled.',
        noticeKind: 'info',
      });
      return { content: [{ type: 'text', text: 'Pending Google Gemini sign-in cancelled.' }], structuredContent };
    }
    if (action === 'complete_callback') {
      if (typeof authManager.completeLoginCallback !== 'function') {
        throw Object.assign(new Error('Interactive OAuth callback completion is unavailable.'), {
          code: 'OAUTH_LOGIN_FAILED',
        });
      }
      const callbackUrl = typeof args.callback_url === 'string' ? args.callback_url.trim() : '';
      if (!callbackUrl) {
        throw Object.assign(new Error('Invalid localhost redirect URL.'), { code: 'INVALID_CALLBACK_URL' });
      }
      const flowId = typeof args.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      const flow = await authManager.completeLoginCallback(flowId, callbackUrl);
      if (flow?.state === 'failed' || flow?.state === 'expired' || flow?.state === 'cancelled') {
        const structuredContent = buildAccountStructuredState({
          errorMessage: flow.errorMessage || 'Google OAuth sign-in did not complete.',
        });
        return {
          isError: true,
          content: [{ type: 'text', text: structuredContent.errorMessage ?? 'Google OAuth sign-in did not complete.' }],
          structuredContent,
        };
      }
      let quota: LiveQuotaSnapshot | null = null;
      let quotaError: string | null = null;
      try {
        quota = await fetchLiveQuotaSnapshot({ signal, timeoutMs: 10_000 });
      } catch (err) {
        if (!signal?.aborted) quotaError = formatFriendlyMcpError(err, loginCommand);
      }
      const stAfterLogin: AccountStatusView = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : {};
      const signedInNotice = stAfterLogin.accountEmail
        ? `Signed in to Google Gemini as ${stAfterLogin.accountEmail}.`
        : 'Signed in to Google Gemini.';
      const structuredContent = buildAccountStructuredState({
        quota,
        quotaError,
        quotaErrorEpoch: stAfterLogin.accountEpoch,
        notice: signedInNotice,
        noticeKind: 'ok',
      });
      return {
        content: [{ type: 'text', text: `${signedInNotice} (${structuredContent.tierLabel}).` }],
        structuredContent,
      };
    }
    if (action === 'logout') {
      if (
        args.expected_server_instance_id !== undefined &&
        args.expected_server_instance_id !== serverInstanceId
      ) {
        const msg = 'MCP server reconnected since this panel loaded. Review the active account and confirm sign-out again if needed.';
        return {
          isError: true,
          content: [{ type: 'text', text: `[OAUTH_ACCOUNT_CHANGED] ${msg}` }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      const expectedAccountEpoch: unknown = args.expected_account_epoch;
      if (
        expectedAccountEpoch !== undefined &&
        (!Number.isSafeInteger(expectedAccountEpoch) || (expectedAccountEpoch as number) < 0)
      ) {
        throw Object.assign(new Error('Invalid expected account snapshot (`expected_account_epoch`) for sign-out.'), {
          code: 'INVALID_ACCOUNT_SNAPSHOT',
        });
      }
      const st: AccountStatusView = typeof authManager.status === 'function' ? authManager.status() : { signedIn: false };
      if (st.readOnlyExternal) {
        const msg = 'Cannot sign out of a read-only external auth file (GEMINI_MCP_AUTH_PATH).';
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent: buildAccountStructuredState({ errorMessage: msg }),
        };
      }
      try {
        if (typeof authManager.logout === 'function') {
          authManager.logout(
            expectedAccountEpoch !== undefined ? { expectedAccountEpoch: expectedAccountEpoch as number } : undefined,
          );
        }
      } catch (err) {
        const errCode = (err as { code?: unknown } | null)?.code;
        if (errCode === 'OAUTH_ACCOUNT_CHANGED' || errCode === 'OAUTH_LOGGED_OUT') {
          const msg =
            errCode === 'OAUTH_LOGGED_OUT'
              ? 'Google Gemini session was already signed out.'
              : 'Active Google account changed before sign-out completed. Review the active account and confirm again if needed.';
          return {
            isError: true,
            content: [{ type: 'text', text: `[${errCode}] ${msg}` }],
            structuredContent: buildAccountStructuredState({ errorMessage: msg }),
          };
        }
        throw err;
      }
      const structuredContent = buildAccountStructuredState({
        notice: 'Signed out of Google Gemini.',
        noticeKind: 'info',
      });
      return {
        content: [{ type: 'text', text: 'Signed out of Google Gemini.' }],
        structuredContent,
      };
    }
    if (action === 'refresh_quota') {
      return await handleGeminiAccount({ action: 'refresh_quota' }, { signal });
    }
    // action === 'poll'
    const structuredContent = buildAccountStructuredState({ includeLoginUrl: true });
    return {
      content: [{ type: 'text', text: structuredContent.signedIn ? 'Signed in.' : 'Not signed in.' }],
      structuredContent,
    };
  }

  function featureDisabledResult(toolName: string): McpToolResult | null {
    const def = FEATURE_BY_TOOL[toolName];
    if (!def) return null;
    if (settingsStore.isToolEnabled(toolName)) return null;
    if (toolName === 'gemini_youtube') {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: '[FEATURE_DISABLED] (NATIVE_YOUTUBE_DISABLED) YouTube Summary is disabled in Gemini App settings. Enable it in the Gemini App panel under Tool Routing (or set GEMINI_MCP_NATIVE_YOUTUBE=1 / --enable-youtube).',
          },
        ],
      };
    }
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `[FEATURE_DISABLED] ${def.label} is disabled in Gemini App settings. Enable it in the Gemini App panel under Tool Routing, or fall back to built-in tools.`,
        },
      ],
    };
  }

  async function callTool(
    name: string,
    args: McpToolArgs,
    { signal, clientSupportsMcpApps = false }: { signal?: AbortSignal | undefined; clientSupportsMcpApps?: boolean | undefined } = {},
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
      if (name === 'gemini_quota') return await handleGeminiQuota(args, { signal });
      if (name === 'gemini_account') return await handleGeminiAccount(args, { signal });
      if (name === 'gemini_account_ui_action') {
        if (!clientSupportsMcpApps) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Tool `gemini_account_ui_action` is only available from an interactive MCP App UI.' }],
          };
        }
        return await handleGeminiAccountUiAction(args, { signal });
      }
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
    onToolsChanged,
    featureSettings: settingsStore,
    resources,
    readResource,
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
    handleGeminiQuota,
    handleGeminiAccount,
    handleGeminiAccountUiAction,
    loadLocalOrInlineImageParts,
    loadLocalOrInlineImagePartsAsync,
    loadLocalOrInlineDocumentParts,
    loadLocalOrInlineDocumentPartsAsync,
    createAttachmentByteBudget,
    createImageCache: createValidatedImageCache,
    formatError: (err: unknown) => formatFriendlyMcpError(err, loginCommand),
  };
}
