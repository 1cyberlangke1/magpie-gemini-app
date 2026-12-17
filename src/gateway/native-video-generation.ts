/** Single-source native Gemini App (Veo) video generation runner.
 * Used by Gateway POST /v1/videos/generations (+ /mcp), standalone mcp-gemini-app,
 * and gemini-app-cli. Uses verified mobile Veo wire format (MediaGenContext video_gen
 * + field 11=3, Auto mode_category=6 / thinking_level=1, companion 16/17 for 16:9/9:16),
 * polls /assistant.mobile.robin.RobinService/GetConversationTurn until video_available,
 * enforces strict origin allowlist (contribution.usercontent.google.com/download +
 * lh3.googleusercontent.com/gg|gg-dl for thumbnails), redirect: 'error', strict HTTP 200
 * + MP4 container validation, typed native-tool isolation, irreversible generationCommitted
 * boundaries, pinned conversation identity tracking, and best-effort DeleteConversation
 * cleanup in finally (temporaryChat must be false so GetConversationTurn can poll).
 */
import crypto from 'node:crypto';
import { parse } from '../../native-wire/protobuf.ts';
import {
  decodeClientGenerateResponseFields,
} from '../../native-wire/robin-current.ts';
import {
  decodeGeneratedVideosDetailed,
} from '../../native-wire/robin-video.ts';
import type { DecodedGeneratedVideos, GeneratedGif, GeneratedVideo, PendingVideo, VideoGenerationError as VideoGenerationErrorInfo } from '../../native-wire/robin-video.ts';
import { fault } from './oauth-client-defaults.ts';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.ts';
import type { NativeTransportEvent } from './native-transport.ts';
import { uploadNativeImages as defaultUploadNativeImages } from './image-upload.ts';
import type { ImageBlobCacheEntry } from './image-upload.ts';
import { sanitizeUpstreamMessage } from './native-evidence.ts';
import {
  deleteNativeConversation as defaultDeleteNativeConversation,
  isValidConversationId,
} from './native-conversation-cleanup.ts';
import {
  classifyNativeTurnEnd,
  downloadGeneratedImage,
  extractClientGeneratePayload,
  extractModelDisplayName,
} from './native-image-generation.ts';
import { ensureCommittedError, errorField, reject } from './native-video-errors.ts';
import type { VideoGenerationError } from './native-video-errors.ts';
import { DEFAULT_VIDEO_GEN_TIMEOUT_MS } from './native-video-request.ts';
import type { NormalizedVideoGenerationRequest } from './native-video-request.ts';
import { downloadGeneratedVideo, downloadGeneratedGif, validateGeneratedGifUrl, validateGeneratedVideoUrl, DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS, MAX_SUPPLEMENTAL_THUMBNAIL_TIMEOUT_MS } from './native-video-download.ts';
import type { DownloadedGeneratedGif } from './native-video-download.ts';
import { pollNativeVideoTurn, DEFAULT_VIDEO_POLL_INTERVAL_MS } from './native-video-poll.ts';
import { bestEffort, bestEffortValue } from '../best-effort.ts';
import { hasNonWhitespaceControlChars } from '../text-guards.ts';
export { MAX_VIDEO_GEN_PROMPT_BYTES, MAX_VIDEO_GEN_REFERENCE_IMAGES, MAX_HTTP_JSON_VIDEO_BYTES, MAX_HTTP_MCP_INLINE_VIDEO_BYTES, MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES, DEFAULT_VIDEO_GEN_TIMEOUT_MS, VIDEO_GEN_ASPECT_RATIOS, VIDEO_GEN_FORMATS, VIDEO_GEN_MODEL_SPECS, SUPPORTED_VIDEO_GEN_MODELS, resolveVideoGenModelSpec, normalizeVideoAspectRatio, normalizeVideoFormat, sanitizeVideoFilename, normalizeVideoGenerationRequest } from './native-video-request.ts';
export type { VideoGenModelSpec, NormalizedVideoGenerationRequest, NormalizeVideoGenerationRequestOptions } from './native-video-request.ts';
export { MAX_GENERATED_VIDEO_BYTES, DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS, MAX_SUPPLEMENTAL_THUMBNAIL_TIMEOUT_MS, validateGeneratedVideoUrl, validateGeneratedGifUrl, downloadGeneratedGif, downloadGeneratedVideo } from './native-video-download.ts';
export type { DownloadedGeneratedGif, DownloadedGeneratedVideo, DownloadGeneratedGifOptions, DownloadGeneratedVideoOptions } from './native-video-download.ts';
export { MAX_VIDEO_POLL_RESPONSE_BYTES, DEFAULT_VIDEO_POLL_INTERVAL_MS, pollNativeVideoTurn } from './native-video-poll.ts';
export type { PollNativeVideoTurnIdentifiers, PollNativeVideoTurnOptions } from './native-video-poll.ts';

const ALLOWED_VIDEO_TOOL_IDS = new Set(['video_generation', 'veo', 'veo_tool', 'generate_video']);
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

type ProtoFieldList = ReturnType<typeof parse>;
function parseStrict(bytes: Buffer | null | undefined): { fields: ProtoFieldList; malformed: boolean } {
  if (!bytes || !bytes.length) return { fields: [], malformed: false };
  try {
    return { fields: parse(bytes), malformed: false };
  } catch {
    return { fields: [], malformed: true };
  }
}

function decodeStrictUtf8(buf: Buffer | null | undefined): string | null {
  if (!buf || !buf.length) return null;
  try {
    const decoded = strictUtf8.decode(buf);
    if (!Buffer.from(decoded, 'utf8').equals(buf)) return null;
    return decoded;
  } catch {
    return null;
  }
}

const MAX_THOUGHT_SUMMARY_BYTES = 16384;
function isThoughtSummaryStatus(statusFields: ProtoFieldList): boolean {
  if (statusFields.length !== 2) return false;
  const label = statusFields.find((field) => field.number === 1 && field.wire === 2);
  const wrapper = statusFields.find((field) => field.number === 6 && field.wire === 2);
  if (
    !label ||
    !wrapper ||
    label.payload.length === 0 ||
    label.payload.length > MAX_THOUGHT_SUMMARY_BYTES ||
    wrapper.payload.length > label.payload.length + 16
  ) {
    return false;
  }
  const text = decodeStrictUtf8(label.payload);
  if (
    !text ||
    !text.trim() ||
    hasNonWhitespaceControlChars(text) ||
    !/[^\s\p{Cf}]/u.test(text)
  ) {
    return false;
  }
  const wrapped = parseStrict(wrapper.payload);
  const wrappedField = wrapped.fields[0];
  return (
    !wrapped.malformed &&
    wrapped.fields.length === 1 &&
    wrappedField !== undefined &&
    wrappedField.number === 1 &&
    wrappedField.wire === 2 &&
    wrappedField.payload.equals(label.payload)
  );
}

/** Inspect ClientGenerateResponse typed native-tool status fields (6 = statusUpdate,
 * 8 = finalToolInvocations) to fail closed if upstream invoked a foreign native tool
 * (e.g. Workspace / Gmail / Drive / Google Search / YouTube) during a Veo turn.
 */
export interface UnexpectedVideoToolCheck {
  unexpected: boolean;
  malformed: boolean;
  toolId: string | null;
}
function inspectUnexpectedVideoTools(fields: ProtoFieldList): UnexpectedVideoToolCheck {
  let count = 0;
  for (const status of fields) {
    if (status.number !== 6 && status.number !== 8) continue;
    if (status.wire !== 2 || ++count > 256) {
      return { unexpected: true, malformed: true, toolId: null };
    }
    const parsed = parseStrict(status.payload);
    if (parsed.malformed) {
      return { unexpected: true, malformed: true, toolId: null };
    }
    const processing = parsed.fields.find((f) => f.number === 2);
    if (!processing) {
      if (status.number === 8 && !isThoughtSummaryStatus(parsed.fields)) {
        return { unexpected: true, malformed: false, toolId: 'unknown' };
      }
      continue;
    }
    if (processing.wire !== 2) {
      return { unexpected: true, malformed: true, toolId: null };
    }
    const toolParsed = parseStrict(processing.payload);
    if (toolParsed.malformed) {
      return { unexpected: true, malformed: true, toolId: null };
    }
    const idField = toolParsed.fields.find((f) => f.number === 1 && f.wire === 2);
    if (!idField || idField.payload.length > 128) {
      return { unexpected: true, malformed: true, toolId: null };
    }
    const toolId = decodeStrictUtf8(idField.payload);
    if (!toolId || !ALLOWED_VIDEO_TOOL_IDS.has(toolId)) {
      return { unexpected: true, malformed: false, toolId: toolId || 'unknown' };
    }
  }
  return { unexpected: false, malformed: false, toolId: null };
}

/** Independently parse ClientGenerateResponse turn identifiers (field 2 -> 1: convId, 2: reqId)
 * and ModelResponse responseId (field 1 -> 1: respId) so malformed unrelated model display fields
 * can never suppress conversation identity tracking or DeleteConversation cleanup.
 */
export interface TurnIdentifiers {
  conversationId: string | null;
  requestId: string | null;
  responseId: string | null;
  invalidConversationId: boolean;
}
function extractTurnIdentifiersStrict(fields: ProtoFieldList): TurnIdentifiers {
  let conversationId: string | null = null;
  let requestId: string | null = null;
  let responseId: string | null = null;
  let invalidConversationId = false;

  const idsField = fields.find((f) => f.number === 2 && f.wire === 2);
  if (idsField && idsField.payload.length > 0 && idsField.payload.length <= 1024) {
    const idsParsed = parseStrict(idsField.payload);
    if (!idsParsed.malformed) {
      const convField = idsParsed.fields.find((f) => f.number === 1 && f.wire === 2);
      if (convField && convField.payload.length > 0) {
        if (convField.payload.length > 256) {
          invalidConversationId = true;
        } else {
          const decoded = decodeStrictUtf8(convField.payload);
          if (!decoded || !isValidConversationId(decoded)) {
            invalidConversationId = true;
          } else {
            conversationId = decoded;
          }
        }
      }
      const reqField = idsParsed.fields.find((f) => f.number === 2 && f.wire === 2);
      if (reqField && reqField.payload.length > 0 && reqField.payload.length <= 256) {
        const decodedReq = decodeStrictUtf8(reqField.payload);
        if (decodedReq && isValidConversationId(decodedReq)) {
          requestId = decodedReq;
        }
      }
    }
  }

  for (const modelField of fields) {
    if (modelField.number !== 1 || modelField.wire !== 2) continue;
    const modelParsed = parseStrict(modelField.payload);
    if (modelParsed.malformed) continue;
    const respField = modelParsed.fields.find((f) => f.number === 1 && f.wire === 2);
    if (respField && respField.payload.length > 0 && respField.payload.length <= 256) {
      const decodedResp = decodeStrictUtf8(respField.payload);
      if (decodedResp && isValidConversationId(decodedResp)) {
        responseId = decodedResp;
        break;
      }
    }
  }

  return { conversationId, requestId, responseId, invalidConversationId };
}

/** Monotonic block state transition: a newer frame/poll's block replaces earlier block state,
 * and any video_error in a frame/poll takes precedence over video_available in that same frame/poll
 * (so a later terminal safety/quota error can never be masked by a stale available block).
 */
export interface VideoBlockState {
  kind: string;
  videos: Array<GeneratedVideo | GeneratedGif>;
  pending: PendingVideo[];
  error: VideoGenerationErrorInfo | null;
}
function applyVideoBlockState(currentState: VideoBlockState, detailed: DecodedGeneratedVideos, format: string = 'mp4'): VideoBlockState {
  const firstError = detailed.errors[0];
  if (detailed.errors.length > 0 && firstError) {
    return { kind: 'error', videos: [], pending: [], error: firstError };
  }
  const available = format === 'gif' ? detailed.gifs : detailed.videos;
  if (available.length > 0) {
    return { kind: 'available', videos: available, pending: [], error: null };
  }
  if (detailed.pending.length > 0) {
    return { kind: 'pending', videos: [], pending: detailed.pending, error: null };
  }
  return currentState;
}

function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, rejectPromise) => {
    if (signal?.aborted) {
      const err = fault('REQUEST_CANCELLED', 499) as VideoGenerationError;
      err.publicMessage = 'Video generation was cancelled while waiting for completion.';
      err.generationCommitted = true;
      rejectPromise(err);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      const err = fault('REQUEST_CANCELLED', 499) as VideoGenerationError;
      err.publicMessage = 'Video generation was cancelled while waiting for completion.';
      err.generationCommitted = true;
      rejectPromise(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function throwVideoBlockError(videoErr: VideoGenerationErrorInfo | null | undefined): never {
  const errName = videoErr?.errorName || 'UNSPECIFIED';
  const cleaned = videoErr?.userMessage ? sanitizeUpstreamMessage(videoErr.userMessage) : '';
  if (errName === 'OUT_OF_QUOTA') {
    reject(
      'NATIVE_QUOTA_EXHAUSTED',
      cleaned || 'Google Gemini video generation quota is temporarily exhausted.',
      429,
      { generationCommitted: true },
    );
  }
  if (errName === 'UNSAFE_QUERY_FOR_VIDEO_GEN' || errName === 'UNSAFE_VIDEO_GENERATED') {
    reject(
      'VIDEO_GENERATION_REJECTED',
      cleaned || `Google rejected the video generation request (${errName}).`,
      422,
      { generationCommitted: true },
    );
  }
  if (errName === 'GENERATION_CANCELED') {
    reject(
      'REQUEST_CANCELLED',
      cleaned || 'Video generation was cancelled by upstream.',
      499,
      { generationCommitted: true },
    );
  }
  return reject(
    'VIDEO_GENERATION_FAILED',
    cleaned || `Upstream video generation failed (${errName}).`,
    502,
    { generationCommitted: true },
  );
}

/** Phase 1: Submit the native ProcessQuery Veo video-generation turn.
 * Returns either immediate `videos` or `pending` + pinned turn identifiers for polling.
 */
/** 输入：令牌与规范化请求；输出：即时视频或待轮询标识；行为：提交后不重放。 */
export interface StartNativeVideoGenerationOptions {
  signal?: AbortSignal | null | undefined;
  deadlineAt?: number | null | undefined;
  timeoutMs?: number | undefined;
  uploadImages?: typeof defaultUploadNativeImages | undefined;
  openTurn?: typeof defaultOpenDirectTurn | undefined;
  onGenerationCommitted?: (() => void) | undefined;
  now?: (() => number) | undefined;
}
export interface StartedNativeVideoGeneration {
  created: number;
  model: string;
  attribution: string | null;
  modelDisplayName: string | null;
  conversationId: string | null;
  requestId: string | null;
  responseId: string | null;
  videos: Array<GeneratedVideo | GeneratedGif>;
  pending: PendingVideo[];
}
export async function startNativeVideoGeneration(
  accessToken: unknown,
  normalizedRequest: NormalizedVideoGenerationRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_VIDEO_GEN_TIMEOUT_MS,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    onGenerationCommitted,
    now = Date.now,
  }: StartNativeVideoGenerationOptions = {},
): Promise<StartedNativeVideoGeneration> {
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    reject('NATIVE_CREDENTIAL_REQUIRED', 'Missing OAuth access token.', 503);
  }
  if (signal?.aborted) {
    reject('REQUEST_CANCELLED', 'Video generation was cancelled.', 499);
  }
  const targetFormat = normalizedRequest.format === 'gif' ? 'gif' : 'mp4';
  const effectiveDeadlineAt = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const remainingMs = (): number => Math.floor(effectiveDeadlineAt - now());
  if (remainingMs() <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Video generation deadline expired before starting.', 504);
  }

  let uploadedImages: ImageBlobCacheEntry[] = [];
  if (Array.isArray(normalizedRequest.images) && normalizedRequest.images.length > 0) {
    const uploadTimeoutMs = Math.max(1, Math.min(remainingMs(), 60_000));
    uploadedImages = await uploadImages(accessToken, normalizedRequest.images, {
      ...(signal ? { signal } : {}),
      timeoutMs: uploadTimeoutMs,
    });
  }

  const turnRemaining = remainingMs();
  if (turnRemaining <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Video generation deadline expired after uploading reference images.', 504);
  }

  const { modeCategory, thinkingLevel, smartModelSelection } = normalizedRequest.modelSpec;
  const turn = openTurn(accessToken, {
    messages: [{ role: 'user', content: normalizedRequest.effectivePrompt }],
    images: uploadedImages,
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat: false,
    allowNativeTools: true,
    nativeToolMode: 'video_generation',
    videoAspectRatio: normalizedRequest.aspectRatio,
    videoFormat: targetFormat,
    timeoutMs: Math.max(1, Math.min(turnRemaining, 600_000)),
    signal,
  });

  let blockState: VideoBlockState = { kind: 'none', videos: [], pending: [], error: null };
  let attribution: string | null = null;
  let modelDisplayName: string | null = null;
  let conversationId: string | null = null;
  let requestId: string | null = null;
  let responseId: string | null = null;
  let conversationIdAmbiguous = false;
  let unexpectedToolSeen: UnexpectedVideoToolCheck | null = null;
  let endEvent: NativeTransportEvent | null = null;
  let hadMalformedFrame = false;
  let committed = false;
  const isCommitted = (): boolean => committed;

  const markCommitted = (): void => {
    if (isCommitted()) return;
    committed = true;
    if (typeof onGenerationCommitted === 'function') {
      bestEffort(() => { onGenerationCommitted(); });
    }
  };
  const safeCleanupId = (): string | null => (!conversationIdAmbiguous && conversationId ? conversationId : null);

  try {
    for await (const ev of turn.events) {
      if (ev.type === 'frame') {
        const extracted = extractClientGeneratePayload(ev.bytes);
        if (extracted.status === 'malformed') {
          hadMalformedFrame = true;
          continue;
        }
        if (extracted.status !== 'present') continue;
        let fields!: ProtoFieldList;
        try {
          fields = parse(extracted.payload as Buffer);
        } catch {
          hadMalformedFrame = true;
          continue;
        }

        // 1. Independently extract & pin conversation/request/response IDs before any
        //    unrelated display-text decoding so malformed display blocks never drop cleanup IDs.
        const ids = extractTurnIdentifiersStrict(fields);
        if (ids.invalidConversationId) {
          conversationIdAmbiguous = true;
          hadMalformedFrame = true;
        } else if (ids.conversationId) {
          if (conversationId === null) {
            conversationId = ids.conversationId;
          } else if (conversationId !== ids.conversationId) {
            conversationIdAmbiguous = true;
            hadMalformedFrame = true;
          }
        }
        if (ids.requestId) {
          if (requestId === null) requestId = ids.requestId;
          else if (requestId !== ids.requestId) conversationIdAmbiguous = true;
        }
        if (ids.responseId && responseId === null) {
          responseId = ids.responseId;
        }

        // Once upstream assigned a conversation + request ID for this Veo turn, treat it as
        // committed so transient transport failures never replay ProcessQuery on another account.
        if (conversationId && requestId) {
          markCommitted();
        }

        // 2. Typed native-tool isolation: fail closed if upstream reported a foreign tool.
        const toolCheck = inspectUnexpectedVideoTools(fields);
        if (toolCheck.unexpected) {
          unexpectedToolSeen = toolCheck;
          hadMalformedFrame = hadMalformedFrame || toolCheck.malformed;
        }

        // 3. Best-effort attribution & model display metadata.
        try {
          const decoded = decodeClientGenerateResponseFields(fields);
          if (decoded.attribution) attribution = decoded.attribution;
        } catch {
          hadMalformedFrame = true;
        }
        const displayName = extractModelDisplayName(fields);
        if (displayName) modelDisplayName = displayName;

        // 4. Decode VideoGenerationBlock (field 38) / GIF ImageGenerationBlock (field 21) and update monotonic state.
        const detailed = decodeGeneratedVideosDetailed(fields);
        if (detailed.malformed) hadMalformedFrame = true;
        if (
          detailed.sawVideoBlock ||
          detailed.hasGeneratedVideoEvidence ||
          detailed.videos.length > 0 ||
          detailed.gifs.length > 0 ||
          detailed.pending.length > 0 ||
          detailed.errors.length > 0
        ) {
          markCommitted();
        }
        blockState = applyVideoBlockState(blockState, detailed, targetFormat);
      } else if (ev.type === 'end') {
        endEvent = ev;
      }
    }
  } catch (err) {
    const cid = safeCleanupId();
    const outErr = isCommitted() ? ensureCommittedError(err) : err;
    if (outErr && typeof outErr === 'object' && cid) {
      (outErr as VideoGenerationError).conversationId = cid;
    }
    throw outErr;
  } finally {
    bestEffort(() => { turn.cancel(); });
  }

  const cid = safeCleanupId();
  const terminalError = classifyNativeTurnEnd(endEvent, { signal, mediaLabel: 'video' });
  if (terminalError) {
    const terminalErrorWithId = terminalError as VideoGenerationError;
    if (cid) terminalErrorWithId.conversationId = cid;
    if (isCommitted()) terminalErrorWithId.generationCommitted = true;
    throw terminalErrorWithId;
  }

  if (unexpectedToolSeen) {
    reject(
      'NATIVE_VIDEO_UNEXPECTED_TOOL',
      'Upstream reported an unexpected non-video native tool invocation; response withheld for safety.',
      502,
      {
        ...(isCommitted() ? { generationCommitted: true } : {}),
        ...(cid ? { conversationId: cid } : {}),
      },
    );
  }

  if (conversationIdAmbiguous) {
    reject(
      'NATIVE_VIDEO_RESPONSE_INVALID',
      'Upstream returned conflicting or invalid conversation identifiers during video generation.',
      502,
      { ...(isCommitted() ? { generationCommitted: true } : {}) },
    );
  }

  if (blockState.kind === 'error') {
    try {
      throwVideoBlockError(blockState.error);
    } catch (err) {
      if (cid && err && typeof err === 'object') (err as VideoGenerationError).conversationId = cid;
      throw err;
    }
  }

  if (blockState.kind !== 'available' && blockState.kind !== 'pending') {
    const errExtra = {
      ...(isCommitted() ? { generationCommitted: true } : {}),
      ...(cid ? { conversationId: cid } : {}),
    };
    if (hadMalformedFrame) {
      reject(
        'NATIVE_VIDEO_RESPONSE_INVALID',
        'Upstream Gemini response contained a malformed video-generation protobuf payload.',
        502,
        errExtra,
      );
    }
    // Intentionally do not echo arbitrary unverified model chat text into public Veo errors.
    reject(
      'VIDEO_GENERATION_NO_VIDEO',
      'Gemini completed the turn without producing or starting a generated video.',
      502,
      errExtra,
    );
  }

  return {
    created: Math.floor(now() / 1000),
    model: normalizedRequest.model,
    attribution: attribution || (modelDisplayName ? `Used ${modelDisplayName} model` : null),
    modelDisplayName: modelDisplayName || null,
    conversationId: cid,
    requestId,
    responseId,
    videos: blockState.kind === 'available' ? blockState.videos : [],
    pending: blockState.kind === 'pending' ? blockState.pending : [],
  };
}

/** End-to-end Veo orchestrator:
 * Phase 1 (ProcessQuery) -> Phase 1b (GetConversationTurn polling if pending) ->
 * Phase 2 (same-account MP4 download + optional thumbnail) -> finally (best-effort DeleteConversation).
 */
/** 输入：令牌与规范化请求；输出：已下载视频；行为：轮询与下载失败不重放生成。 */
export interface RunNativeVideoGenerationOptions {
  signal?: AbortSignal | null | undefined;
  deadlineAt?: number | null | undefined;
  timeoutMs?: number | undefined;
  pollIntervalMs?: number | undefined;
  downloadTimeoutMs?: number | undefined;
  thumbnailTimeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  refreshAccessToken?: (() => Promise<string> | string) | undefined;
  uploadImages?: typeof defaultUploadNativeImages | undefined;
  openTurn?: typeof defaultOpenDirectTurn | undefined;
  pollTurn?: typeof pollNativeVideoTurn | undefined;
  downloadVideo?: typeof downloadGeneratedVideo | undefined;
  downloadGif?: typeof downloadGeneratedGif | undefined;
  downloadThumbnail?: typeof downloadGeneratedImage | undefined;
  deleteConversation?: typeof defaultDeleteNativeConversation | undefined;
  onGenerationCommitted?: (() => void) | undefined;
  now?: (() => number) | undefined;
}
export interface RunNativeVideoGenerationResult {
  created: number;
  model: string;
  attribution: string | null;
  modelDisplayName: string | null;
  conversationCleanedUp: boolean | null;
  videos: Array<{
    data: Buffer;
    format: string;
    aspectRatio: string;
    mimeType: string;
    filename: string;
    width?: number;
    height?: number;
    durationMs?: number;
    thumbnail?: { data: Buffer; mimeType: string; width: number; height: number };
  }>;
}
export async function runNativeVideoGeneration(
  accessToken: unknown,
  normalizedRequest: NormalizedVideoGenerationRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_VIDEO_GEN_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_VIDEO_POLL_INTERVAL_MS,
    downloadTimeoutMs = DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
    thumbnailTimeoutMs = MAX_SUPPLEMENTAL_THUMBNAIL_TIMEOUT_MS,
    maxBytes,
    refreshAccessToken,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    pollTurn = pollNativeVideoTurn,
    downloadVideo = downloadGeneratedVideo,
    downloadGif,
    downloadThumbnail = downloadGeneratedImage,
    deleteConversation = defaultDeleteNativeConversation,
    onGenerationCommitted,
    now = Date.now,
  }: RunNativeVideoGenerationOptions = {},
): Promise<RunNativeVideoGenerationResult> {
  const targetFormat = normalizedRequest.format === 'gif' ? 'gif' : 'mp4';
  const effectiveDeadlineAt = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const remainingMs = (): number => Math.floor(effectiveDeadlineAt - now());
  let activeToken: unknown = accessToken;
  let createdConversationId: string | null = null;

  let started!: StartedNativeVideoGeneration;
  try {
    started = await startNativeVideoGeneration(activeToken, normalizedRequest, {
      signal,
      deadlineAt: effectiveDeadlineAt,
      timeoutMs,
      uploadImages,
      openTurn,
      onGenerationCommitted,
      now,
    });
    createdConversationId = started.conversationId || null;
  } catch (err) {
    if (errorField(err, 'conversationId') && typeof deleteConversation === 'function') {
      const cleanupOutcome = bestEffortValue(() => deleteConversation(activeToken, errorField(err, 'conversationId'), { timeoutMs: 10_000 }));
      await (cleanupOutcome ?? Promise.resolve()).catch(() => undefined);
    }
    throw err;
  }

  let refreshedOnce = false;
  const isRefreshed = (): boolean => refreshedOnce;
  const refreshSameAccountTokenOnce = async (): Promise<string | null> => {
    if (isRefreshed() || typeof refreshAccessToken !== 'function' || signal?.aborted || remainingMs() <= 0) {
      return null;
    }
    refreshedOnce = true;
    try {
      const fresh = await refreshAccessToken();
      if (typeof fresh === 'string' && fresh && !/\s/.test(fresh)) {
        activeToken = fresh;
        return fresh;
      }
      return null;
    } catch {
      return null;
    }
  };

  let conversationCleanedUp: boolean | null;
  const runCleanupOnce = async (): Promise<boolean | null> => {
    if (!createdConversationId || typeof deleteConversation !== 'function') return null;
    const targetId = createdConversationId;
    createdConversationId = null;
    try {
      const res = await deleteConversation(activeToken, targetId, { timeoutMs: 10_000 });
      return res.ok;
    } catch {
      return false;
    }
  };

  // Once Phase 1 returned video or pending, generation is irrevocably committed.
  // Wrap both Phase 1b (polling) and Phase 2 (download) in one committed boundary
  // and run best-effort DeleteConversation cleanup in `finally`.
  try {
    let blockState: VideoBlockState = started.videos.length
      ? { kind: 'available', videos: started.videos, pending: [], error: null }
      : { kind: 'pending', videos: [], pending: started.pending, error: null };
    let attribution: string | null = started.attribution;
    let modelDisplayName: string | null = started.modelDisplayName;

    if (blockState.kind === 'pending') {
      if (!started.conversationId || !started.requestId) {
        reject(
          'NATIVE_VIDEO_POLL_IDENTIFIERS_MISSING',
          'Upstream returned a pending video without conversation/request identifiers for polling.',
          502,
          { generationCommitted: true },
        );
      }
      const clientInstanceId = crypto.randomUUID();
      let consecutiveTransient = 0;
      const effectivePollInterval = Math.max(0, Number.isFinite(pollIntervalMs) ? Math.floor(pollIntervalMs) : DEFAULT_VIDEO_POLL_INTERVAL_MS);
      let skipNextSleep = false;

      while (blockState.kind === 'pending') {
        if (signal?.aborted) {
          reject('REQUEST_CANCELLED', 'Video generation was cancelled while waiting for completion.', 499, {
            generationCommitted: true,
          });
        }
        const remBeforeSleep = remainingMs();
        if (remBeforeSleep <= 0) {
          reject('NATIVE_TURN_TIMEOUT', 'Timed out waiting for Google Veo video generation to finish.', 504, {
            generationCommitted: true,
          });
        }

        if (!skipNextSleep && effectivePollInterval > 0) {
          await sleepAbortable(Math.min(effectivePollInterval, remBeforeSleep), signal);
        }
        skipNextSleep = false;

        const rem = remainingMs();
        if (rem <= 0) {
          reject('NATIVE_TURN_TIMEOUT', 'Timed out waiting for Google Veo video generation to finish.', 504, {
            generationCommitted: true,
          });
        }

        let polled!: Awaited<ReturnType<typeof pollNativeVideoTurn>>;
        try {
          polled = await pollTurn(
            activeToken,
            {
              conversationId: started.conversationId,
              requestId: started.requestId,
              responseId: started.responseId,
              clientInstanceId,
            },
            {
              signal,
              timeoutMs: Math.min(30_000, rem),
            },
          );
          consecutiveTransient = 0;
        } catch (pollErr) {
          if (signal?.aborted || errorField(pollErr, 'code') === 'REQUEST_CANCELLED') {
            throw ensureCommittedError(pollErr);
          }
          // Auth expiry during a long Veo render: refresh once and re-enter the main bounded
          // poll loop so deadline & transient retry rules apply uniformly.
          if (errorField(pollErr, 'code') === 'NATIVE_PERMISSION_OR_AUTH' && !isRefreshed()) {
            const freshToken = await refreshSameAccountTokenOnce();
            if (freshToken) {
              if (remainingMs() <= 0) {
                reject('NATIVE_TURN_TIMEOUT', 'Timed out waiting for Google Veo video generation to finish.', 504, {
                  generationCommitted: true,
                });
              }
              skipNextSleep = true;
              continue;
            }
            throw ensureCommittedError(pollErr);
          }
          // Allow up to 3 consecutive transient network/single-poll-timeout blips during long Veo renders
          // as long as overall deadline still has remaining time.
          const isTransient =
            errorField(pollErr, 'code') === 'NATIVE_UPSTREAM_UNAVAILABLE' ||
            errorField(pollErr, 'code') === 'NATIVE_TURN_TIMEOUT';
          if (isTransient && consecutiveTransient < 3 && remainingMs() > 0) {
            consecutiveTransient++;
            continue;
          }
          throw ensureCommittedError(pollErr);
        }

        if (polled.attribution) attribution = polled.attribution;
        if (polled.modelDisplayName) modelDisplayName = polled.modelDisplayName;

        blockState = applyVideoBlockState(blockState, polled, targetFormat);
        if (blockState.kind === 'error') {
          throwVideoBlockError(blockState.error);
        }
        if (blockState.kind === 'available') {
          break;
        }
        if (polled.pending.length > 0) {
          continue;
        }
        if (polled.malformed) {
          reject(
            'NATIVE_VIDEO_RESPONSE_INVALID',
            'Upstream returned a malformed GetConversationTurn video payload.',
            502,
            { generationCommitted: true },
          );
        }
        // Neither video, pending, nor error — fail closed so we don't spin until timeout.
        reject(
          'VIDEO_GENERATION_NO_VIDEO',
          'Upstream conversation turn finished without a generated video.',
          502,
          { generationCommitted: true },
        );
      }
    }

    const selected = blockState.videos[0] as GeneratedVideo & GeneratedGif;
    if (targetFormat === 'gif') {
      validateGeneratedGifUrl(selected.url);
    } else {
      validateGeneratedVideoUrl(selected.url);
    }

    const computeDownloadBudget = (): number => {
      const rem = remainingMs();
      if (rem <= 0) {
        reject('GENERATED_VIDEO_DOWNLOAD_TIMEOUT', `Video generation deadline expired before downloading ${targetFormat.toUpperCase()}.`, 504, {
          generationCommitted: true,
        });
      }
      return Math.max(1, Math.min(downloadTimeoutMs, rem));
    };

    const runPrimaryDownload = (token: unknown): Promise<DownloadedGeneratedGif> => {
      const opts = {
        signal,
        timeoutMs: computeDownloadBudget(),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      };
      if (targetFormat === 'gif') {
        if (typeof downloadGif === 'function') {
          return downloadGif(selected.url, token, { ...opts, filename: selected.filename });
        }
        return downloadGeneratedGif(selected.url, token, {
          ...opts,
          filename: selected.filename,
          downloadImage: downloadThumbnail,
        });
      }
      return downloadVideo(selected.url, token, opts);
    };

    let downloaded!: DownloadedGeneratedGif;
    try {
      downloaded = await runPrimaryDownload(activeToken);
    } catch (err) {
      if (errorField(err, 'code') === 'GENERATED_VIDEO_DOWNLOAD_AUTH' && !signal?.aborted) {
        const freshToken = await refreshSameAccountTokenOnce();
        if (!freshToken) {
          reject(
            'GENERATED_VIDEO_DOWNLOAD_FAILED',
            `Video was generated, but OAuth authorization failed while downloading the ${targetFormat.toUpperCase()}.`,
            502,
            { generationCommitted: true },
          );
        }
        try {
          downloaded = await runPrimaryDownload(freshToken);
        } catch (retryErr) {
          if (errorField(retryErr, 'code') === 'GENERATED_VIDEO_DOWNLOAD_AUTH') {
            reject(
              'GENERATED_VIDEO_DOWNLOAD_FAILED',
              'Video was generated, but Google rejected OAuth authorization on download retry.',
              502,
              { generationCommitted: true },
            );
          }
          throw ensureCommittedError(retryErr);
        }
      } else {
        throw ensureCommittedError(err);
      }
    }

    // Optional thumbnail uses a strictly bounded supplemental budget recomputed from remainingMs()
    // so slow thumbnail downloads never exceed the deadline or discard an already-downloaded video.
    let thumbnail: Awaited<ReturnType<typeof downloadGeneratedImage>> | null = null;
    if (normalizedRequest.includeThumbnail && selected.thumbnailUrl && !signal?.aborted && remainingMs() > 500) {
      const attemptThumb = async (token: unknown): Promise<Awaited<ReturnType<typeof downloadGeneratedImage>> | null> => {
        const rem = remainingMs();
        if (rem <= 500) return null;
        const supplementalBudget = Math.max(500, Math.min(thumbnailTimeoutMs, Math.floor(rem / 2)));
        const thumbAbort = new AbortController();
        const thumbTimer = setTimeout(() => { thumbAbort.abort(); }, supplementalBudget);
        thumbTimer.unref();
        const onParentAbort = (): void => { thumbAbort.abort(); };
        if (signal) {
          if (signal.aborted) thumbAbort.abort();
          else signal.addEventListener('abort', onParentAbort, { once: true });
        }
        try {
          return await downloadThumbnail(selected.thumbnailUrl, token, {
            signal: thumbAbort.signal,
            timeoutMs: supplementalBudget,
            allowGgPath: true,
          });
        } finally {
          clearTimeout(thumbTimer);
          signal?.removeEventListener('abort', onParentAbort);
        }
      };
      try {
        thumbnail = await attemptThumb(activeToken);
      } catch (thumbErr) {
        const isThumbAuth =
          errorField(thumbErr, 'code') === 'GENERATED_IMAGE_DOWNLOAD_AUTH' ||
          (errorField(thumbErr, 'code') === 'NATIVE_PERMISSION_OR_AUTH' && errorField(thumbErr, 'generationCommitted') === true);
        if (isThumbAuth && !signal?.aborted && remainingMs() > 500) {
          const freshToken = await refreshSameAccountTokenOnce();
          if (freshToken && !signal?.aborted && remainingMs() > 500) {
            try {
              thumbnail = await attemptThumb(freshToken);
            } catch {
              thumbnail = null;
            }
          }
        }
      }
    }

    // Run cleanup before returning so callers can observe `conversationCleanedUp: true | false | null`
    // without ever discarding a successfully downloaded MP4.
    conversationCleanedUp = await runCleanupOnce();
    const resolvedWidth = downloaded.width || selected.width;
    const resolvedHeight = downloaded.height || selected.height;
    const resolvedDurationMs = selected.durationMs;

    return {
      created: started.created,
      model: started.model,
      attribution: attribution || (modelDisplayName ? `Used ${modelDisplayName} model` : null),
      modelDisplayName: modelDisplayName || null,
      conversationCleanedUp,
      videos: [
        {
          data: downloaded.data,
          format: targetFormat,
          aspectRatio: normalizedRequest.aspectRatio,
          mimeType: downloaded.mimeType,
          filename: downloaded.filename,
          ...(typeof resolvedWidth === 'number' && Number.isSafeInteger(resolvedWidth) && resolvedWidth > 0
            ? { width: resolvedWidth }
            : {}),
          ...(typeof resolvedHeight === 'number' && Number.isSafeInteger(resolvedHeight) && resolvedHeight > 0
            ? { height: resolvedHeight }
            : {}),
          ...(typeof resolvedDurationMs === 'number' && Number.isSafeInteger(resolvedDurationMs) && resolvedDurationMs > 0 ? { durationMs: resolvedDurationMs } : {}),
          ...(thumbnail
            ? {
                thumbnail: {
                  data: thumbnail.data,
                  mimeType: thumbnail.mimeType,
                  width: thumbnail.width,
                  height: thumbnail.height,
                },
              }
            : {}),
        },
      ],
    };
  } catch (err) {
    throw ensureCommittedError(err);
  } finally {
    if (createdConversationId) {
      await runCleanupOnce();
    }
  }
}
