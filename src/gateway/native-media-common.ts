/** Shared orchestration helpers for native Gemini App media generation runners
 * (image, music, and video): pre-flight budget initialization, single-use same-account
 * OAuth refresh + committed Phase-2 download retry, best-effort supplemental image
 * downloads (cover art / video thumbnail), and the direct-turn ProcessQuery runner.
 */
import { parse } from '../../native-wire/protobuf.ts';
import { decodeClientGenerateResponseFields } from '../../native-wire/robin-current.ts';
import { fault } from './oauth-client-defaults.ts';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.ts';
import {
  checkMediaTools,
  consumeNativeMediaTurn,
  DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
  DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
} from './native-media-turn.ts';
import { sanitizeUpstreamMessage } from './native-evidence.ts';
import type { ImageBlobCacheEntry } from './image-upload.ts';
import type { downloadGeneratedImage, DownloadedGeneratedImage } from './native-image-download.ts';
import { assertAccessToken, clampPositiveInt, errorField, isValidAccessToken, rejectMediaError } from './native-media-errors.ts';
import type { MediaGenerationError } from './native-media-errors.ts';
import { bestEffort } from '../best-effort.ts';
import { resolveNativeImageAttachments } from './image-upload.ts';
import type { ImageBlobCache, uploadNativeImages } from './image-upload.ts';
import type { NormalizedReferenceImage } from './native-image-reference.ts';

type ProtoFieldList = ReturnType<typeof parse>;
type MediaLabel = 'image' | 'music' | 'video';

const capitalize = (label: string): string => label.charAt(0).toUpperCase() + label.slice(1);

const DEFAULT_MEDIA_DEADLINE_TIMEOUT_MS = 180_000;

export function resolveMediaDeadlineAt(
  deadlineAt: number | null | undefined,
  timeoutMs: number,
  now: () => number = Date.now,
  defaultTimeoutMs: number = DEFAULT_MEDIA_DEADLINE_TIMEOUT_MS,
): number {
  if (typeof deadlineAt === 'number' && Number.isFinite(deadlineAt)) {
    return deadlineAt;
  }
  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : defaultTimeoutMs;
  if (typeof effectiveTimeoutMs !== 'number' || !Number.isFinite(effectiveTimeoutMs) || effectiveTimeoutMs <= 0) {
    throw new RangeError('Invalid timeoutMs: expected a finite positive number');
  }
  const baseNow = now();
  if (typeof baseNow !== 'number' || !Number.isFinite(baseNow)) {
    throw new RangeError('Invalid clock timestamp: expected a finite number');
  }
  return baseNow + effectiveTimeoutMs;
}

export interface MediaGenerationBudget {
  accessToken: string;
  effectiveDeadlineAt: number;
  remainingMs: () => number;
}

export function initMediaGenerationBudget(
  accessToken: unknown,
  opts: {
    signal?: AbortSignal | null | undefined;
    deadlineAt?: number | null | undefined;
    timeoutMs: number;
    defaultTimeoutMs?: number | undefined;
    now?: (() => number) | undefined;
    mediaLabel: MediaLabel;
  },
): MediaGenerationBudget {
  assertAccessToken(accessToken);
  const labelCap = capitalize(opts.mediaLabel);
  if (opts.signal?.aborted) {
    rejectMediaError('REQUEST_CANCELLED', `${labelCap} generation was cancelled.`, 499);
  }
  const now = opts.now ?? Date.now;
  const effectiveDeadlineAt = resolveMediaDeadlineAt(opts.deadlineAt, opts.timeoutMs, now, opts.defaultTimeoutMs);
  const remainingMs = (): number => Math.floor(effectiveDeadlineAt - now());
  const initialRem = remainingMs();
  if (!Number.isFinite(initialRem) || initialRem <= 0) {
    rejectMediaError('NATIVE_TURN_TIMEOUT', `${labelCap} generation deadline expired before starting.`, 504);
  }
  return { accessToken, effectiveDeadlineAt, remainingMs };
}

/** 输入：终态事件与信号/标签；输出：错误或 null；行为：200/0 不算错误。 */
export function classifyNativeTurnEnd(
  endEvent: { httpStatus?: number | null | undefined; grpcStatus?: number | null | undefined; [key: string]: unknown } | null | undefined,
  { signal, mediaLabel = 'image' }: { signal?: AbortSignal | null | undefined; mediaLabel?: string | undefined } = {},
): MediaGenerationError | null {
  const labelCap = capitalize(mediaLabel);
  const makeErr = (code: string, status: number, message: string): MediaGenerationError => {
    const err = fault(code, status) as MediaGenerationError;
    err.publicMessage = message;
    return err;
  };
  if (signal?.aborted) return makeErr('REQUEST_CANCELLED', 499, `${labelCap} generation request was cancelled.`);
  if (!endEvent) return makeErr('NATIVE_TURN_FAILED', 502, `Upstream Gemini ${mediaLabel} generation stream ended without a terminal status.`);
  const { httpStatus, grpcStatus } = endEvent;
  if (httpStatus === 200 && grpcStatus === 0) return null;
  if (httpStatus === 429 || grpcStatus === 8) return makeErr('NATIVE_QUOTA_EXHAUSTED', 429, `Google Gemini ${mediaLabel} generation quota is temporarily exhausted.`);
  if (httpStatus === 401 || httpStatus === 403 || grpcStatus === 7 || grpcStatus === 16) return makeErr('NATIVE_PERMISSION_OR_AUTH', 403, `Google rejected OAuth authorization for ${mediaLabel} generation.`);
  if (grpcStatus === 9) return makeErr('NATIVE_PRECONDITION_REQUIRED', 400, 'Google returned a precondition failure (FAILED_PRECONDITION).');
  if (grpcStatus === 4) return makeErr('NATIVE_TURN_TIMEOUT', 504, `Upstream Gemini ${mediaLabel} generation timed out (DEADLINE_EXCEEDED).`);
  if (grpcStatus === 1) return makeErr('REQUEST_CANCELLED', 499, `Upstream Gemini ${mediaLabel} generation was cancelled.`);
  if (httpStatus === 503 || grpcStatus === 14) return makeErr('NATIVE_UPSTREAM_UNAVAILABLE', 503, 'Upstream Google Gemini service is temporarily unavailable.');
  return makeErr('NATIVE_TURN_FAILED', 502, `Upstream Gemini ${mediaLabel} generation turn failed (HTTP ${String(httpStatus ?? 'unknown')}, gRPC ${String(grpcStatus ?? 'unknown')}).`);
}

/** 输入：帧字节；输出：内层载荷状态；行为：解析失败标记 malformed。 */
export interface ExtractedClientGeneratePayload {
  status: 'malformed' | 'absent' | 'present';
  payload: Buffer | null;
}

export function extractClientGeneratePayload(frameBytes: Buffer): ExtractedClientGeneratePayload {
  let outer!: ProtoFieldList;
  try {
    outer = parse(frameBytes);
  } catch {
    return { status: 'malformed', payload: null };
  }
  const ext1003 = outer.find((f) => f.number === 1003 && f.wire === 2);
  if (!ext1003 || !ext1003.payload.length) return { status: 'absent', payload: null };
  let wrapper!: ProtoFieldList;
  try {
    wrapper = parse(ext1003.payload);
  } catch {
    return { status: 'malformed', payload: null };
  }
  const inner = wrapper.find((f) => f.number === 1 && f.wire === 2);
  if (!inner || !inner.payload.length) return { status: 'absent', payload: null };
  return { status: 'present', payload: inner.payload };
}

export type ParsedClientGenerateFields =
  | { status: 'malformed' }
  | { status: 'absent' }
  | { status: 'present'; fields: ProtoFieldList };

export function parseClientGenerateFields(frameBytes: Buffer): ParsedClientGenerateFields {
  const extracted = extractClientGeneratePayload(frameBytes);
  if (extracted.status !== 'present' || !extracted.payload) {
    return { status: extracted.status === 'malformed' ? 'malformed' : 'absent' };
  }
  try {
    return { status: 'present', fields: parse(extracted.payload) };
  } catch {
    return { status: 'malformed' };
  }
}

export function extractModelDisplayName(fields: readonly ProtoFieldList[number][]): string | null {
  const f = fields.find((item) => item.number === 52 && item.wire === 2);
  if (!f || !f.payload.length) return null;
  try {
    return f.payload.toString('utf8');
  } catch {
    return null;
  }
}

export interface SameAccountTokenRefresher {
  getToken: () => unknown;
  isRefreshed: () => boolean;
  canRefresh: () => boolean;
  refreshOnce: () => Promise<string | null>;
}

export function createSameAccountTokenRefresher(opts: {
  initialToken: unknown;
  refreshAccessToken?: (() => Promise<string> | string) | undefined;
  signal?: AbortSignal | null | undefined;
  remainingMs?: (() => number) | undefined;
  ensureCommittedError: (err: unknown) => MediaGenerationError;
}): SameAccountTokenRefresher {
  let activeToken: unknown = opts.initialToken;
  let refreshedOnce = false;
  const canRefresh = (): boolean =>
    !refreshedOnce &&
    typeof opts.refreshAccessToken === 'function' &&
    !opts.signal?.aborted &&
    (!opts.remainingMs || opts.remainingMs() > 0);
  return {
    getToken: () => activeToken,
    isRefreshed: () => refreshedOnce,
    canRefresh,
    refreshOnce: async (): Promise<string | null> => {
      if (!canRefresh()) return null;
      refreshedOnce = true;
      try {
        const fresh = await (opts.refreshAccessToken as () => Promise<string> | string)();
        if (isValidAccessToken(fresh)) {
          activeToken = fresh;
          return fresh;
        }
        return null;
      } catch (refreshErr) {
        if (
          opts.signal?.aborted ||
          errorField(refreshErr, 'code') === 'NATIVE_TURN_TIMEOUT' ||
          errorField(refreshErr, 'code') === 'REQUEST_CANCELLED'
        ) {
          throw opts.ensureCommittedError(refreshErr);
        }
        return null;
      }
    },
  };
}

export async function downloadCommittedMediaWithAuthRetry<T>(opts: {
  mediaLabel: MediaLabel;
  effectiveDeadlineAt: number;
  downloadTimeoutMs: number;
  now?: (() => number) | undefined;
  signal?: AbortSignal | null | undefined;
  tokenRefresher: SameAccountTokenRefresher;
  download: (token: unknown, timeoutMs: number) => Promise<T>;
  authErrorCode: string;
  acceptCommittedPermissionAuth?: boolean | undefined;
  rethrowAuthWhenAborted?: boolean | undefined;
  timeoutErrorCode: string;
  timeoutMessage?: string | undefined;
  failedErrorCode: string;
  authUnavailableMessage: string;
  refreshFailedMessage?: string | undefined;
  ensureCommittedError: (err: unknown) => MediaGenerationError;
}): Promise<T> {
  const now = opts.now ?? Date.now;
  const labelCap = capitalize(opts.mediaLabel);
  const computeDownloadBudget = (): number => {
    const left = Math.floor(opts.effectiveDeadlineAt - now());
    if (!Number.isFinite(left) || left <= 0) {
      rejectMediaError(
        opts.timeoutErrorCode,
        opts.timeoutMessage ?? `${labelCap} generation deadline expired before download completed.`,
        504,
        { generationCommitted: true },
      );
    }
    const maxDownloadMs = clampPositiveInt(opts.downloadTimeoutMs, left);
    return Math.max(1, Math.min(left, maxDownloadMs));
  };

  const isDownloadAuthError = (err: unknown): boolean => {
    const code = errorField(err, 'code');
    return (
      code === opts.authErrorCode ||
      (opts.acceptCommittedPermissionAuth === true &&
        code === 'NATIVE_PERMISSION_OR_AUTH' &&
        errorField(err, 'generationCommitted') === true)
    );
  };

  try {
    return await opts.download(opts.tokenRefresher.getToken(), computeDownloadBudget());
  } catch (err) {
    if (!isDownloadAuthError(err) || (opts.rethrowAuthWhenAborted === true && opts.signal?.aborted)) {
      throw opts.ensureCommittedError(err);
    }
    // Check deadline before burning an OAuth refresh or misclassifying expiry as 502.
    computeDownloadBudget();
    const couldRefresh = opts.tokenRefresher.canRefresh();
    const freshToken = couldRefresh ? await opts.tokenRefresher.refreshOnce() : null;
    if (!freshToken) {
      rejectMediaError(
        opts.failedErrorCode,
        couldRefresh && opts.refreshFailedMessage ? opts.refreshFailedMessage : opts.authUnavailableMessage,
        502,
        { generationCommitted: true },
      );
    }
      try {
      return await opts.download(freshToken, computeDownloadBudget());
    } catch (retryErr) {
      if (isDownloadAuthError(retryErr)) {
        rejectMediaError(
          opts.failedErrorCode,
          `${labelCap} was generated, but Google rejected OAuth authorization on download retry.`,
          502,
          { generationCommitted: true },
        );
      }
      throw opts.ensureCommittedError(retryErr);
    }
  }
}

export async function downloadSupplementalImageBestEffort(opts: {
  url: string | null | undefined;
  enabled: boolean;
  maxTimeoutMs: number;
  remainingMs: () => number;
  signal?: AbortSignal | null | undefined;
  tokenRefresher: SameAccountTokenRefresher;
  downloadImage: typeof downloadGeneratedImage;
  allowGgPath?: boolean | undefined;
}): Promise<DownloadedGeneratedImage | null> {
  const initialRem = opts.remainingMs();
  if (!opts.enabled || !opts.url || opts.signal?.aborted || !Number.isFinite(initialRem) || !(initialRem > 500)) {
    return null;
  }
  const url = opts.url;
  const attempt = async (token: unknown): Promise<DownloadedGeneratedImage | null> => {
    const rem = opts.remainingMs();
    if (!Number.isFinite(rem) || !(rem > 500)) return null;
    const halfRem = Math.floor(rem / 2);
    const maxBudget = clampPositiveInt(opts.maxTimeoutMs, halfRem);
    const supplementalBudget = Math.max(500, Math.min(maxBudget, halfRem));
    const subAbort = new AbortController();
    const timer = setTimeout(() => { subAbort.abort(); }, supplementalBudget);
    const onParentAbort = (): void => { subAbort.abort(); };
    if (opts.signal) {
      if (opts.signal.aborted) subAbort.abort();
      else opts.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    try {
      return await opts.downloadImage(url, token, {
        signal: subAbort.signal,
        timeoutMs: supplementalBudget,
        ...(opts.allowGgPath ? { allowGgPath: true } : {}),
      });
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onParentAbort);
    }
  };
  try {
    return await attempt(opts.tokenRefresher.getToken());
  } catch (err) {
    const isAuth =
      errorField(err, 'code') === 'GENERATED_IMAGE_DOWNLOAD_AUTH' ||
      (errorField(err, 'code') === 'NATIVE_PERMISSION_OR_AUTH' && errorField(err, 'generationCommitted') === true);
    if (isAuth && !opts.signal?.aborted && opts.remainingMs() > 500) {
      let freshToken: string | null;
      try {
        freshToken = await opts.tokenRefresher.refreshOnce();
      } catch {
        freshToken = null;
      }
      if (freshToken && !opts.signal?.aborted && opts.remainingMs() > 500) {
        try {
          return await attempt(freshToken);
        } catch {
          return null;
        }
      }
    }
    return null;
  }
}

export interface DirectMediaFrameDecodeResult<TAsset> {
  assets: TAsset[];
  hasAsset: boolean;
  assetSignature: string | null;
  hasEvidence: boolean;
  malformed: boolean;
}

export interface DirectNativeMediaTurnResult<TAsset> {
  created: number;
  model: string;
  attribution: string | null;
  modelDisplayName: string | null;
  assets: TAsset[];
}

export async function runDirectNativeMediaTurn<TAsset>(opts: {
  accessToken: string;
  effectiveDeadlineAt: number;
  turnTimeoutMs: number;
  prompt: string;
  model: string;
  modelSpec: {
    modeCategory?: number | null | undefined;
    thinkingLevel?: number | null | undefined;
    smartModelSelection?: boolean | undefined;
  };
  nativeToolMode: 'image_generation' | 'music_generation';
  mediaLabel: 'image' | 'music';
  images?: ImageBlobCacheEntry[] | undefined;
  signal?: AbortSignal | null | undefined;
  clientInstanceId?: string | null | undefined;
  postCompleteGraceMs?: number | null | undefined;
  postAssetIdleMs?: number | null | undefined;
  openTurn?: typeof defaultOpenDirectTurn | undefined;
  onGenerationCommitted?: (() => void) | undefined;
  now?: (() => number) | undefined;
  placeholderRe: RegExp;
  decodeAssets: (fields: ProtoFieldList, previousAssets: TAsset[]) => DirectMediaFrameDecodeResult<TAsset>;
  ensureCommittedError: (err: unknown) => MediaGenerationError;
  onPreCommitError?: ((err: unknown, state: { committed: boolean; observedFrames: number }) => void) | undefined;
  treatAssetsAsCommitted?: boolean | undefined;
  malformedErrorCode: string;
  noAssetErrorCode: string;
  noAssetRefusalPrefix: string;
  noAssetEmptyMessage: string;
}): Promise<DirectNativeMediaTurnResult<TAsset>> {
  const now = opts.now ?? Date.now;
  const openTurn = opts.openTurn ?? defaultOpenDirectTurn;
  const { modeCategory, thinkingLevel, smartModelSelection } = opts.modelSpec;
  const turn = openTurn(opts.accessToken, {
    messages: [{ role: 'user', content: opts.prompt }],
    ...(opts.images !== undefined ? { images: opts.images } : {}),
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat: true,
    allowNativeTools: true,
    nativeToolMode: opts.nativeToolMode,
    timeoutMs: Math.max(1, Math.min(opts.turnTimeoutMs, 600_000)),
    signal: opts.signal,
    ...(opts.clientInstanceId ? { clientInstanceId: opts.clientInstanceId } : {}),
  });

  let latestAssets: TAsset[] = [];
  let requiresImage = false;
  let latestText = '';
  let attribution: string | null = null;
  let modelDisplayName: string | null = null;
  let hadMalformedFrame = false;
  let observedFrames = 0;
  let committed = false;
  const isCommitted = (): boolean => committed;
  const hasRequiredImage = (): boolean => requiresImage;
  const hasMalformed = (): boolean => hadMalformedFrame;
  const getDisplayName = (): string | null => modelDisplayName;
  const getAttribution = (): string | null => attribution;
  const shouldMarkCommitted = (): boolean =>
    isCommitted() || (opts.treatAssetsAsCommitted === true && latestAssets.length > 0);
  const markCommitted = (): void => {
    if (committed) return;
    committed = true;
    if (typeof opts.onGenerationCommitted === 'function') {
      bestEffort(() => { opts.onGenerationCommitted?.(); });
    }
  };

  let turnResult!: Awaited<ReturnType<typeof consumeNativeMediaTurn>>;
  try {
    turnResult = await consumeNativeMediaTurn(turn, {
      signal: opts.signal,
      deadlineAt: opts.effectiveDeadlineAt,
      now,
      mediaLabel: opts.mediaLabel,
      postCompleteGraceMs: opts.postCompleteGraceMs === undefined ? DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS : opts.postCompleteGraceMs,
      postAssetIdleMs: opts.postAssetIdleMs === undefined ? DEFAULT_MEDIA_POST_ASSET_IDLE_MS : opts.postAssetIdleMs,
      onCommit: markCommitted,
      onFrame: (frameBytes) => {
        observedFrames++;
        const parsed = parseClientGenerateFields(frameBytes);
        if (parsed.status === 'malformed') {
          hadMalformedFrame = true;
          return { malformed: true };
        }
        if (parsed.status !== 'present') return {};
        const { fields } = parsed;
        let modelCompleted = false;
        let sawTextField = false;
        try {
          const decoded = decodeClientGenerateResponseFields(fields);
          if (decoded.attribution) attribution = decoded.attribution;
          const text = decoded.models[0]?.text;
          if (typeof text === 'string') {
            latestText = text;
            sawTextField = true;
          }
          if (decoded.completed) modelCompleted = true;
        } catch {
          hadMalformedFrame = true;
        }
        const displayName = extractModelDisplayName(fields);
        if (displayName) modelDisplayName = displayName;
        const decodedAssets = opts.decodeAssets(fields, latestAssets);
        if (checkMediaTools(fields, opts.nativeToolMode, markCommitted, opts.nativeToolMode === 'image_generation' && decodedAssets.hasAsset)) {
          requiresImage = true;
        }
        if (decodedAssets.malformed) hadMalformedFrame = true;
        latestAssets = decodedAssets.assets;
        const cleanedText = latestText.replace(opts.placeholderRe, '').trim();
        return {
          hasAsset: decodedAssets.hasAsset,
          assetSignature: decodedAssets.assetSignature,
          ...(sawTextField ? { hasTerminalText: cleanedText.length > 0 } : {}),
          hasEvidence: requiresImage || decodedAssets.hasEvidence,
          modelCompleted,
          malformed: hadMalformedFrame,
        };
      },
    });
  } catch (err) {
    opts.onPreCommitError?.(err, { committed: isCommitted(), observedFrames });
    throw shouldMarkCommitted() ? opts.ensureCommittedError(err) : err;
  }

  if (turnResult.exitReason === 'wire_end') {
    const terminalError = classifyNativeTurnEnd(turnResult.endEvent, { signal: opts.signal, mediaLabel: opts.mediaLabel });
    if (terminalError) {
      opts.onPreCommitError?.(terminalError, { committed: isCommitted(), observedFrames });
      throw shouldMarkCommitted() ? opts.ensureCommittedError(terminalError) : terminalError;
    }
  } else if (opts.signal?.aborted) {
    const cancelErr = fault('REQUEST_CANCELLED', 499) as MediaGenerationError;
    cancelErr.publicMessage = `${capitalize(opts.mediaLabel)} generation request was cancelled.`;
    throw shouldMarkCommitted() ? opts.ensureCommittedError(cancelErr) : cancelErr;
  }

  if (!latestAssets.length) {
    if (hasRequiredImage()) {
      throw opts.ensureCommittedError(Object.assign(fault('UNSUPPORTED_NATIVE_TOOL_REPORT', 502), { nativeToolTurn: true }));
    }
    if (hasMalformed()) {
      rejectMediaError(
        opts.malformedErrorCode,
        `Upstream Gemini response contained a malformed ${opts.mediaLabel}-generation protobuf payload.`,
        502,
        isCommitted() ? { generationCommitted: true } : null,
      );
    }
    const cleanedText = sanitizeUpstreamMessage(latestText.replace(opts.placeholderRe, '').trim());
    const reason = cleanedText ? `${opts.noAssetRefusalPrefix}: ${cleanedText}` : opts.noAssetEmptyMessage;
    rejectMediaError(
      opts.noAssetErrorCode,
      reason,
      cleanedText ? 422 : 502,
      isCommitted() ? { generationCommitted: true } : null,
    );
  }

  const displayName = getDisplayName();
  const attributionValue = getAttribution();
  return {
    created: Math.floor(now() / 1000),
    model: opts.model,
    attribution: formatMediaAttribution(attributionValue, displayName),
    modelDisplayName: displayName || null,
    assets: latestAssets,
  };
}

const STALE_BLOB_REJECTION_CODES = new Set([
  'NATIVE_HTTP_REJECTED',
  'NATIVE_INVALID_STATUS',
  'NATIVE_PRECONDITION_REQUIRED',
  'NATIVE_TURN_FAILED',
]);

/** Upload reference images (if any) and return a pre-commit stale-blob eviction helper. */
export async function prepareMediaReferenceImages(
  budget: MediaGenerationBudget,
  images: readonly NormalizedReferenceImage[] | null | undefined,
  {
    accountId = null,
    blobCache = null,
    uploadImages,
    signal,
    now = Date.now,
    mediaTitle,
  }: {
    accountId?: string | null | undefined;
    blobCache?: ImageBlobCache | null | undefined;
    uploadImages: typeof uploadNativeImages;
    signal?: AbortSignal | null | undefined;
      now?: (() => number) | undefined;
    mediaTitle: string;
  },
): Promise<{
  uploadedImages: ImageBlobCacheEntry[];
  turnRemaining: number;
  evictStaleCachedBlobs: (err: unknown, state: { committed: boolean; observedFrames: number }) => void;
}> {
  let uploadedImages: ImageBlobCacheEntry[] = [];
  let usedCachedKeys: string[] = [];
  if (images && images.length > 0) {
    const uploadTimeoutMs = Math.max(1, Math.min(budget.remainingMs(), 60_000));
    const resolved = await resolveNativeImageAttachments(budget.accessToken, [...images], {
      accountId,
      blobCache,
      uploadImages,
      ...(signal ? { signal } : {}),
      timeoutMs: uploadTimeoutMs,
      maxUploadTimeoutMs: 60_000,
      now,
    });
    uploadedImages = resolved.attachments;
    usedCachedKeys = resolved.usedCachedKeys;
  }
  const turnRemaining = budget.remainingMs();
  if (!Number.isFinite(turnRemaining) || turnRemaining <= 0) {
    rejectMediaError('NATIVE_TURN_TIMEOUT', `${mediaTitle} generation deadline expired after uploading reference images.`, 504);
  }
  const evictStaleCachedBlobs = (err: unknown, state: { committed: boolean; observedFrames: number }): void => {
    const errCode = errorField(err, 'code');
    if (
      blobCache &&
      usedCachedKeys.length > 0 &&
      !state.committed &&
      state.observedFrames === 0 &&
      typeof errCode === 'string' &&
      STALE_BLOB_REJECTION_CODES.has(errCode)
    ) {
      for (const key of usedCachedKeys) bestEffort(() => { blobCache.delete(key); });
    }
  };
  return { uploadedImages, turnRemaining, evictStaleCachedBlobs };
}

export function formatMediaAttribution(attribution: string | null | undefined, modelDisplayName: string | null | undefined): string | null {
  return attribution || (modelDisplayName ? `Used ${modelDisplayName} model` : null);
}
