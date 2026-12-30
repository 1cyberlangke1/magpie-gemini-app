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
import type { parse } from '../../native-wire/protobuf.ts';
import {
  decodeClientGenerateResponseFields,
  inspectNativeToolReports,
  parseMessageStrict,
} from '../../native-wire/robin-current.ts';
import {
  decodeGeneratedVideosDetailed,
} from '../../native-wire/robin-video.ts';
import type { DecodedGeneratedVideos, GeneratedGif, GeneratedVideo, PendingVideo, VideoGenerationError as VideoGenerationErrorInfo } from '../../native-wire/robin-video.ts';
import { fault } from './oauth-client-defaults.ts';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.ts';
import type { NativeTransportEvent } from './native-transport.ts';
import { uploadNativeImages as defaultUploadNativeImages } from './image-upload.ts';
import type { ImageBlobCache } from './image-upload.ts';
import { sanitizeUpstreamMessage } from './native-evidence.ts';
import {
  deleteNativeConversation as defaultDeleteNativeConversation,
  isValidConversationId,
} from './native-conversation-cleanup.ts';
import { downloadGeneratedImage } from './native-image-download.ts';
import {
  classifyNativeTurnEnd,
  createSameAccountTokenRefresher,
  downloadCommittedMediaWithAuthRetry,
  downloadSupplementalImageBestEffort,
  formatMediaAttribution,
  extractModelDisplayName,
  initMediaGenerationBudget,
  parseClientGenerateFields,
  prepareMediaReferenceImages,
  resolveMediaDeadlineAt,
} from './native-media-common.ts';
import { errorField, rejectMediaError as reject, type MediaGenerationError } from './native-media-errors.ts';

interface VideoGenerationError extends MediaGenerationError {
  cause?: unknown;
  conversationId?: string;
}
import { DEFAULT_VIDEO_GEN_TIMEOUT_MS } from './native-video-request.ts';
import type { NormalizedVideoGenerationRequest } from './native-video-request.ts';
import { downloadGeneratedVideo, downloadGeneratedGif, ensureCommittedVideoError as ensureCommittedError, validateGeneratedGifUrl, validateGeneratedVideoUrl, DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS, MAX_SUPPLEMENTAL_THUMBNAIL_TIMEOUT_MS } from './native-video-download.ts';
import type { DownloadedGeneratedGif } from './native-video-download.ts';
import { pollNativeVideoTurn, DEFAULT_VIDEO_POLL_INTERVAL_MS } from './native-video-poll.ts';
import { bestEffort } from '../best-effort.ts';
export { MAX_VIDEO_GEN_REFERENCE_IMAGES, DEFAULT_VIDEO_GEN_TIMEOUT_MS, VIDEO_GEN_ASPECT_RATIOS, VIDEO_GEN_FORMATS, normalizeVideoGenerationRequest } from './native-video-request.ts';
export { downloadGeneratedGif, downloadGeneratedVideo } from './native-video-download.ts';
export { pollNativeVideoTurn } from './native-video-poll.ts';

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

type ProtoFieldList = ReturnType<typeof parse>;

function decodeStrictUtf8(buf: Buffer | null | undefined): string | null {
  if (!buf || !buf.length) return null;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return null;
  try {
    return strictUtf8.decode(buf);
  } catch {
    return null;
  }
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
function decodeValidId(field: ProtoFieldList[number] | undefined): string | null {
  if (!field || field.payload.length === 0 || field.payload.length > 256) return null;
  const decoded = decodeStrictUtf8(field.payload);
  return decoded && isValidConversationId(decoded) ? decoded : null;
}

function extractTurnIdentifiersStrict(fields: ProtoFieldList): TurnIdentifiers {
  let conversationId: string | null = null;
  let requestId: string | null = null;
  let responseId: string | null = null;
  let invalidConversationId = false;

  const idsField = fields.find((f) => f.number === 2 && f.wire === 2);
  if (idsField && idsField.payload.length > 0 && idsField.payload.length <= 1024) {
    const idsParsed = parseMessageStrict(idsField.payload);
    if (!idsParsed.malformed) {
      const convField = idsParsed.fields.find((f) => f.number === 1 && f.wire === 2);
      if (convField && convField.payload.length > 0) {
        const decoded = decodeValidId(convField);
        if (decoded) conversationId = decoded;
        else invalidConversationId = true;
      }
      requestId = decodeValidId(idsParsed.fields.find((f) => f.number === 2 && f.wire === 2));
    }
  }

  for (const modelField of fields) {
    if (modelField.number !== 1 || modelField.wire !== 2) continue;
    const modelParsed = parseMessageStrict(modelField.payload);
    if (modelParsed.malformed) continue;
    const decodedResp = decodeValidId(modelParsed.fields.find((f) => f.number === 1 && f.wire === 2));
    if (decodedResp) {
      responseId = decodedResp;
      break;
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
  if (firstError) {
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
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  const makeCancelErr = (): VideoGenerationError => Object.assign(fault('REQUEST_CANCELLED', 499) as VideoGenerationError, {
    publicMessage: 'Video generation was cancelled while waiting for completion.',
    generationCommitted: true,
  });
  return new Promise<void>((resolve, rejectPromise) => {
    if (signal?.aborted) { rejectPromise(makeCancelErr()); return; }
    const onAbort = (): void => { clearTimeout(timer); rejectPromise(makeCancelErr()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function throwVideoBlockError(
  videoErr: VideoGenerationErrorInfo | null | undefined,
  { committed = true }: { committed?: boolean } = {},
): never {
  const errName = videoErr?.errorName || 'UNSPECIFIED';
  const cleaned = videoErr?.userMessage ? sanitizeUpstreamMessage(videoErr.userMessage) : '';
  const extra = { generationCommitted: committed };
  if (errName === 'OUT_OF_QUOTA') {
    reject(
      'NATIVE_QUOTA_EXHAUSTED',
      cleaned || 'Google Gemini video generation quota is temporarily exhausted.',
      429,
      extra,
    );
  }
  if (errName === 'UNSAFE_QUERY_FOR_VIDEO_GEN' || errName === 'UNSAFE_VIDEO_GENERATED') {
    reject(
      'VIDEO_GENERATION_REJECTED',
      cleaned || `Google rejected the video generation request (${errName}).`,
      422,
      extra,
    );
  }
  if (errName === 'GENERATION_CANCELED') {
    reject(
      'REQUEST_CANCELLED',
      cleaned || 'Video generation was cancelled by upstream.',
      499,
      extra,
    );
  }
  return reject(
    'VIDEO_GENERATION_FAILED',
    cleaned || `Upstream video generation failed (${errName}).`,
    502,
    extra,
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
  accountId?: string | null | undefined;
  clientInstanceId?: string | null | undefined;
  blobCache?: ImageBlobCache | null | undefined;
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
  hadMalformedFrame: boolean;
  sawTerminalVideoEvidence: boolean;
}
export async function startNativeVideoGeneration(
  accessToken: unknown,
  normalizedRequest: NormalizedVideoGenerationRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_VIDEO_GEN_TIMEOUT_MS,
    accountId = null,
    clientInstanceId = null,
    blobCache = null,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    onGenerationCommitted,
    now = Date.now,
  }: StartNativeVideoGenerationOptions = {},
): Promise<StartedNativeVideoGeneration> {
  const budget = initMediaGenerationBudget(accessToken, {
    signal,
    deadlineAt,
    timeoutMs,
    defaultTimeoutMs: DEFAULT_VIDEO_GEN_TIMEOUT_MS,
    now,
    mediaLabel: 'video',
  });
  const targetFormat = normalizedRequest.format === 'gif' ? 'gif' : 'mp4';

  const referenceAttachments = [
    ...(Array.isArray(normalizedRequest.images) ? normalizedRequest.images : []),
    ...(Array.isArray(normalizedRequest.videos) ? normalizedRequest.videos : []),
  ];
  const { uploadedImages, turnRemaining, evictStaleCachedBlobs: evictStaleBlobs } = await prepareMediaReferenceImages(
    budget,
    referenceAttachments,
    { accountId, blobCache, uploadImages, signal, now, mediaTitle: 'Video' },
  );

  const { modeCategory, thinkingLevel, smartModelSelection } = normalizedRequest.modelSpec;
  const turn = openTurn(budget.accessToken, {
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
    ...(clientInstanceId ? { clientInstanceId } : {}),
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
  let unexpectedToolSeen = false;
  let endEvent: NativeTransportEvent | null = null;
  let hadMalformedFrame = false;
  let sawTurnIds = false;
  let sawTerminalVideoEvidence = false;
  let observedFrames = 0;
  let committed = false;
  const isCommitted = (): boolean => committed;

  const evictStaleCachedBlobs = (err: unknown): void => {
    evictStaleBlobs(err, { committed: isCommitted(), observedFrames });
  };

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
        observedFrames++;
        const parsed = parseClientGenerateFields(ev.bytes);
        if (parsed.status === 'malformed') {
          hadMalformedFrame = true;
          continue;
        }
        if (parsed.status !== 'present') continue;
        const { fields } = parsed;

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

        // Record once upstream assigned a conversation + request ID for this Veo turn.
        // We defer marking committed until non-quota video evidence or abnormal termination
        // so a clean Phase-1 OUT_OF_QUOTA refusal (zero video started) can fail over in pools.
        if (conversationId && requestId) {
          sawTurnIds = true;
        }

        // 2. Typed native-tool isolation: fail closed if upstream reported a foreign tool.
        let frameUnexpectedTool = false;
        try {
          if (fields.some((f) => f.number === 7) || inspectNativeToolReports(fields, 'video_generation').unexpected > 0) {
            frameUnexpectedTool = true;
          }
        } catch {
          frameUnexpectedTool = true;
        }
        if (frameUnexpectedTool) {
          unexpectedToolSeen = true;
          markCommitted();
        }

        // 3. Best-effort attribution & model display metadata (skip display text decoding
        //    so unrelated non-UTF-8 display chunks never poison video malformed state).
        try {
          const decoded = decodeClientGenerateResponseFields(fields, { includeModels: false });
          if (decoded.attribution) attribution = decoded.attribution;
        } catch {
          hadMalformedFrame = true;
        }
        const displayName = extractModelDisplayName(fields);
        if (displayName) modelDisplayName = displayName;

        // 4. Decode VideoGenerationBlock (field 38) / GIF ImageGenerationBlock (field 21) and update monotonic state.
        const detailed = decodeGeneratedVideosDetailed(fields);
        if (detailed.malformed) hadMalformedFrame = true;
        if (detailed.hasTerminalVideoEvidence || detailed.malformed) {
          sawTerminalVideoEvidence = true;
        }
        if (detailed.hasCommittedVideoEvidence || detailed.malformed) {
          markCommitted();
        }
        blockState = applyVideoBlockState(blockState, detailed, targetFormat);
      } else if (ev.type === 'end') {
        endEvent = ev;
      }
    }
  } catch (err) {
    if (sawTurnIds) markCommitted();
    evictStaleCachedBlobs(err);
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
    if (sawTurnIds) markCommitted();
    evictStaleCachedBlobs(terminalError);
    const terminalErrorWithId = terminalError as VideoGenerationError;
    if (cid) terminalErrorWithId.conversationId = cid;
    if (isCommitted()) terminalErrorWithId.generationCommitted = true;
    throw terminalErrorWithId;
  }

  if (unexpectedToolSeen) {
    if (sawTurnIds) markCommitted();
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
    if (sawTurnIds) markCommitted();
    reject(
      'NATIVE_VIDEO_RESPONSE_INVALID',
      'Upstream returned conflicting or invalid conversation identifiers during video generation.',
      502,
      { ...(isCommitted() ? { generationCommitted: true } : {}) },
    );
  }

  if (blockState.kind === 'error') {
    const isUnburnedQuotaRefusal = !hadMalformedFrame && !sawTerminalVideoEvidence && blockState.error?.errorName === 'OUT_OF_QUOTA';
    if (!isUnburnedQuotaRefusal && sawTurnIds) markCommitted();
    try {
      throwVideoBlockError(blockState.error, { committed: !isUnburnedQuotaRefusal });
    } catch (err) {
      if (cid && err && typeof err === 'object') (err as VideoGenerationError).conversationId = cid;
      throw err;
    }
  }

  if (blockState.kind !== 'available' && blockState.kind !== 'pending') {
    if (sawTurnIds) markCommitted();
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

  markCommitted();

  return {
    created: Math.floor(now() / 1000),
    model: normalizedRequest.model,
    attribution: formatMediaAttribution(attribution, modelDisplayName),
    modelDisplayName: modelDisplayName || null,
    conversationId: cid,
    requestId,
    responseId,
    videos: blockState.kind === 'available' ? blockState.videos : [],
    pending: blockState.kind === 'pending' ? blockState.pending : [],
    hadMalformedFrame,
    sawTerminalVideoEvidence,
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
  accountId?: string | null | undefined;
  clientInstanceId?: string | null | undefined;
  blobCache?: ImageBlobCache | null | undefined;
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
    accountId = null,
    clientInstanceId = null,
    blobCache = null,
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
  const effectiveDeadlineAt = resolveMediaDeadlineAt(deadlineAt, timeoutMs, now, DEFAULT_VIDEO_GEN_TIMEOUT_MS);
  const remainingMs = (): number => Math.floor(effectiveDeadlineAt - now());
  const effectiveClientInstanceId =
    typeof clientInstanceId === 'string' && clientInstanceId.trim()
      ? clientInstanceId.trim()
      : crypto.randomUUID();
  const tokenRefresher = createSameAccountTokenRefresher({
    initialToken: accessToken,
    refreshAccessToken,
    signal,
    remainingMs,
    ensureCommittedError,
  });
  let createdConversationId: string | null = null;
  const isRetryableCleanupFailure = (code: unknown): boolean =>
    code === 'CLEANUP_TIMEOUT' ||
    code === 'CLEANUP_CONNECTION_FAILED' ||
    code === 'CLEANUP_STREAM_RESET' ||
    code === 'CLEANUP_STREAM_FAILED' ||
    code === 'CLEANUP_CLOSED_EARLY';

  const runCleanupOnce = async (overrideId?: unknown): Promise<boolean | null> => {
    const targetId = overrideId ?? createdConversationId;
    if (!targetId || typeof deleteConversation !== 'function') return null;
    if (overrideId === undefined) createdConversationId = null;
    const callDelete = async (tok: unknown): Promise<{ ok: boolean; code?: string | undefined }> => {
      try {
        const res = await deleteConversation(tok, targetId, { timeoutMs: 10_000 });
        return res;
      } catch {
        return { ok: false, code: 'CLEANUP_THREW' };
      }
    };
    const firstRes = await callDelete(tokenRefresher.getToken());
    if (firstRes.ok) return true;
    if (firstRes.code === 'CLEANUP_AUTH_REJECTED' && tokenRefresher.canRefresh()) {
      try {
        const freshToken = await tokenRefresher.refreshOnce();
        if (freshToken) {
          const retried = await callDelete(freshToken);
          return retried.ok;
        }
      } catch {
        return false;
      }
      return false;
    }
    if (isRetryableCleanupFailure(firstRes.code)) {
      const retried = await callDelete(tokenRefresher.getToken());
      return retried.ok;
    }
    return false;
  };

  let started!: StartedNativeVideoGeneration;
  try {
    started = await startNativeVideoGeneration(tokenRefresher.getToken(), normalizedRequest, {
      signal,
      deadlineAt: effectiveDeadlineAt,
      timeoutMs,
      accountId,
      clientInstanceId: effectiveClientInstanceId,
      blobCache,
      uploadImages,
      openTurn,
      onGenerationCommitted,
      now,
    });
    createdConversationId = started.conversationId || null;
  } catch (err) {
    const failedConvId = errorField(err, 'conversationId');
    if (failedConvId) await runCleanupOnce(failedConvId);
    throw err;
  }

  let conversationCleanedUp: boolean | null;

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
      const pollClientInstanceId = effectiveClientInstanceId;
      let consecutiveTransient = 0;
      let pollAttempts = 0;
      let quotaFailoverBlocked = started.hadMalformedFrame || started.sawTerminalVideoEvidence;
      const effectivePollInterval =
        typeof pollIntervalMs === 'number' && Number.isFinite(pollIntervalMs) && pollIntervalMs >= 0
          ? Math.floor(pollIntervalMs)
          : DEFAULT_VIDEO_POLL_INTERVAL_MS;
      let skipNextSleep = false;

      const throwPollTimeout = (): never => reject(
        'NATIVE_TURN_TIMEOUT',
        'Timed out waiting for Google Veo video generation to finish.',
        504,
        { generationCommitted: true },
      );

      while (blockState.kind === 'pending') {
        if (signal?.aborted) {
          reject('REQUEST_CANCELLED', 'Video generation was cancelled while waiting for completion.', 499, {
            generationCommitted: true,
          });
        }
        const remBeforeSleep = remainingMs();
        if (!Number.isFinite(remBeforeSleep) || remBeforeSleep <= 0) throwPollTimeout();

        if (!skipNextSleep && effectivePollInterval > 0) {
          const cappedToDeadline = effectivePollInterval >= remBeforeSleep;
          await sleepAbortable(Math.min(effectivePollInterval, remBeforeSleep), signal);
          if (cappedToDeadline) throwPollTimeout();
        }
        skipNextSleep = false;

        const rem = remainingMs();
        if (!Number.isFinite(rem) || rem <= 0) throwPollTimeout();

        let polled!: Awaited<ReturnType<typeof pollNativeVideoTurn>>;
        pollAttempts++;
        try {
          polled = await pollTurn(
            tokenRefresher.getToken(),
            {
              conversationId: started.conversationId,
              requestId: started.requestId,
              responseId: started.responseId,
              clientInstanceId: pollClientInstanceId,
            },
            {
              signal,
              timeoutMs: Math.min(30_000, rem),
            },
          );
          consecutiveTransient = 0;
        } catch (pollErr) {
          const pollCode = errorField(pollErr, 'code');
          if (signal?.aborted || pollCode === 'REQUEST_CANCELLED') {
            throw ensureCommittedError(pollErr);
          }
          // Auth expiry during a long Veo render: refresh once and re-enter the main bounded
          // poll loop so deadline & transient retry rules apply uniformly.
          if (pollCode === 'NATIVE_PERMISSION_OR_AUTH' && tokenRefresher.canRefresh()) {
            const freshToken = await tokenRefresher.refreshOnce();
            if (freshToken) {
              skipNextSleep = true;
              continue;
            }
            throw ensureCommittedError(pollErr);
          }
          // Allow up to 3 consecutive transient network/single-poll-timeout blips during long Veo renders
          // as long as overall deadline still has remaining time.
          const isTransient = pollCode === 'NATIVE_UPSTREAM_UNAVAILABLE' || pollCode === 'NATIVE_TURN_TIMEOUT';
          const remForTransient = remainingMs();
          if (isTransient && consecutiveTransient < 3 && Number.isFinite(remForTransient) && remForTransient > 0) {
            consecutiveTransient++;
            continue;
          }
          throw ensureCommittedError(pollErr);
        }

        if (polled.unexpectedTool) {
          reject('NATIVE_VIDEO_UNEXPECTED_TOOL', 'Unexpected tool in video polling response.', 502, { generationCommitted: true });
        }
        if (polled.attribution) attribution = polled.attribution;
        if (polled.modelDisplayName) modelDisplayName = polled.modelDisplayName;

        if (polled.malformed || polled.hasTerminalVideoEvidence) {
          quotaFailoverBlocked = true;
        }
        blockState = applyVideoBlockState(blockState, polled, targetFormat);
        if (blockState.kind === 'error') {
          const isUnburnedPollQuota =
            pollAttempts === 1 &&
            !quotaFailoverBlocked &&
            blockState.error?.errorName === 'OUT_OF_QUOTA';
          throwVideoBlockError(blockState.error, { committed: !isUnburnedPollQuota });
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

    const downloaded = await downloadCommittedMediaWithAuthRetry<DownloadedGeneratedGif>({
      mediaLabel: 'video',
      effectiveDeadlineAt,
      downloadTimeoutMs,
      now,
      signal,
      tokenRefresher,
      download: (token, budgetMs) => {
        const opts = { signal, timeoutMs: budgetMs, ...(maxBytes !== undefined ? { maxBytes } : {}) };
        if (targetFormat === 'gif') {
          if (typeof downloadGif === 'function') {
            return downloadGif(selected.url, token, { ...opts, filename: selected.filename });
          }
          return downloadGeneratedGif(selected.url, token, { ...opts, filename: selected.filename, downloadImage: downloadThumbnail });
        }
        return downloadVideo(selected.url, token, opts);
      },
      authErrorCode: 'GENERATED_VIDEO_DOWNLOAD_AUTH',
      rethrowAuthWhenAborted: true,
      timeoutErrorCode: 'GENERATED_VIDEO_DOWNLOAD_TIMEOUT',
      timeoutMessage: `Video generation deadline expired before downloading ${targetFormat.toUpperCase()}.`,
      failedErrorCode: 'GENERATED_VIDEO_DOWNLOAD_FAILED',
      authUnavailableMessage: `Video was generated, but OAuth authorization failed while downloading the ${targetFormat.toUpperCase()}.`,
      ensureCommittedError,
    });

    // Optional thumbnail uses a strictly bounded supplemental budget recomputed from remainingMs()
    // so slow thumbnail downloads never exceed the deadline or discard an already-downloaded video.
    const thumbnail = await downloadSupplementalImageBestEffort({
      url: selected.thumbnailUrl,
      enabled: normalizedRequest.includeThumbnail,
      maxTimeoutMs: thumbnailTimeoutMs,
      remainingMs,
      signal,
      tokenRefresher,
      downloadImage: downloadThumbnail,
      allowGgPath: true,
    });

    // Run cleanup before returning so callers can observe `conversationCleanedUp: true | false | null`
    // without ever discarding a successfully downloaded MP4.
    conversationCleanedUp = await runCleanupOnce();
    const resolvedWidth = downloaded.width || selected.width;
    const resolvedHeight = downloaded.height || selected.height;
    const resolvedDurationMs = selected.durationMs;

    return {
      created: started.created,
      model: started.model,
      attribution: formatMediaAttribution(attribution, modelDisplayName),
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
    if (
      err &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === 'NATIVE_QUOTA_EXHAUSTED' &&
      (err as { generationCommitted?: unknown }).generationCommitted === false
    ) {
      throw err;
    }
    throw ensureCommittedError(err);
  } finally {
    if (createdConversationId) {
      await runCleanupOnce();
    }
  }
}
