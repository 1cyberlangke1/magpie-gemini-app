/** Single-source native Gemini App (Nano Banana) image generation & editing runner.
 * Used by both Gateway POST /v1/images/generations (+ /mcp) and standalone mcp-gemini-app.
 * Uses temporaryChat: true (zero leftover conversation history), strict origin allowlist,
 * redirect: 'error' (never leaks OAuth Bearer token), separated generation vs download
 * retry boundaries, and bounded magic-byte validation.
 */
import { parse } from '../../native-wire/protobuf.ts';
import {
  decodeClientGenerateResponseFields,
  decodeGeneratedImagesDetailed,
} from '../../native-wire/robin-current.ts';
import { fault } from './oauth-client-defaults.ts';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.ts';
import { uploadNativeImages as defaultUploadNativeImages, resolveNativeImageAttachments } from './image-upload.ts';
import {
  consumeNativeMediaTurn,
  DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
  DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
} from './native-media-turn.ts';
import { sanitizeUpstreamMessage } from './native-evidence.ts';
import type { GeneratedImage } from '../../native-wire/robin-current.ts';
import type { MediaDiagnostics } from './native-media-turn.ts';
import type { ImageBlobCache, ImageBlobCacheEntry } from './image-upload.ts';
import { downloadGeneratedImage, MAX_GENERATED_IMAGE_BYTES, DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS } from './native-image-download.ts';
import type { DownloadedGeneratedImage } from './native-image-download.ts';
import { ensureCommittedError, errorField, reject } from './native-image-errors.ts';
import type { ImageGenerationError } from './native-image-errors.ts';
import type { NormalizedImageGenerationRequest } from './native-image-request.ts';
import { bestEffort } from '../best-effort.ts';
type ProtoFieldList = ReturnType<typeof parse>;
export { MAX_IMAGE_GEN_PROMPT_BYTES, MAX_IMAGE_GEN_REFERENCE_IMAGES, IMAGE_GEN_ASPECT_RATIOS, OPENAI_IMAGE_SIZE_TO_ASPECT, IMAGE_GEN_MODEL_SPECS, SUPPORTED_IMAGE_GEN_MODELS, resolveImageGenModelSpec, buildImageGenerationPrompt, normalizeImageGenerationRequest } from './native-image-request.ts';
export type { ImageGenModelSpec, NormalizedImageGenerationRequest, NormalizeImageGenerationRequestOptions } from './native-image-request.ts';
export { normalizeReferenceImages } from './native-image-reference.ts';
export type { NormalizedReferenceImage } from './native-image-reference.ts';
export { MAX_GENERATED_IMAGE_BYTES, DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS, validateGeneratedImageUrl, downloadGeneratedImage } from './native-image-download.ts';
export type { DownloadedGeneratedImage, DownloadGeneratedImageOptions } from './native-image-download.ts';

export const MAX_HTTP_MCP_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 180_000;

const IMAGE_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/(?:generated_image_content|image_generation_content)\/[^\s]+/gi;

const STALE_BLOB_REJECTION_CODES = new Set([
  'NATIVE_HTTP_REJECTED',
  'NATIVE_INVALID_STATUS',
  'NATIVE_PRECONDITION_REQUIRED',
  'NATIVE_TURN_FAILED',
]);

/** 输入：终态事件与信号/标签；输出：错误或 null；行为：200/0 不算错误。 */
export function classifyNativeTurnEnd(endEvent: { httpStatus?: number | null | undefined; grpcStatus?: number | null | undefined; [key: string]: unknown } | null | undefined, { signal, mediaLabel = 'image' }: { signal?: AbortSignal | null | undefined; mediaLabel?: string | undefined } = {}): ImageGenerationError | null {
  const labelCap = mediaLabel.charAt(0).toUpperCase() + mediaLabel.slice(1);
  if (signal?.aborted) {
    const err = fault('REQUEST_CANCELLED', 499) as ImageGenerationError;
    err.publicMessage = `${labelCap} generation request was cancelled.`;
    return err;
  }
  if (!endEvent) {
    const err = fault('NATIVE_TURN_FAILED', 502) as ImageGenerationError;
    err.publicMessage = `Upstream Gemini ${mediaLabel} generation stream ended without a terminal status.`;
    return err;
  }
  const { httpStatus, grpcStatus } = endEvent;
  if (httpStatus === 200 && grpcStatus === 0) return null;

  if (httpStatus === 429 || grpcStatus === 8) {
    const err = fault('NATIVE_QUOTA_EXHAUSTED', 429) as ImageGenerationError;
    err.publicMessage = `Google Gemini ${mediaLabel} generation quota is temporarily exhausted.`;
    return err;
  }
  if (httpStatus === 401 || httpStatus === 403 || grpcStatus === 7 || grpcStatus === 16) {
    const err = fault('NATIVE_PERMISSION_OR_AUTH', 403) as ImageGenerationError;
    err.publicMessage = `Google rejected OAuth authorization for ${mediaLabel} generation.`;
    return err;
  }
  if (grpcStatus === 9) {
    const err = fault('NATIVE_PRECONDITION_REQUIRED', 400) as ImageGenerationError;
    err.publicMessage = 'Google returned a precondition failure (FAILED_PRECONDITION).';
    return err;
  }
  if (grpcStatus === 4) {
    const err = fault('NATIVE_TURN_TIMEOUT', 504) as ImageGenerationError;
    err.publicMessage = `Upstream Gemini ${mediaLabel} generation timed out (DEADLINE_EXCEEDED).`;
    return err;
  }
  if (grpcStatus === 1) {
    const err = fault('REQUEST_CANCELLED', 499) as ImageGenerationError;
    err.publicMessage = `Upstream Gemini ${mediaLabel} generation was cancelled.`;
    return err;
  }
  if (httpStatus === 503 || grpcStatus === 14) {
    const err = fault('NATIVE_UPSTREAM_UNAVAILABLE', 503) as ImageGenerationError;
    err.publicMessage = 'Upstream Google Gemini service is temporarily unavailable.';
    return err;
  }
  const err = fault('NATIVE_TURN_FAILED', 502) as ImageGenerationError;
  err.publicMessage = `Upstream Gemini ${mediaLabel} generation turn failed (HTTP ${String(httpStatus ?? 'unknown')}, gRPC ${String(grpcStatus ?? 'unknown')}).`;
  return err;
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
  const ext1003 = outer.find(f => f.number === 1003 && f.wire === 2);
  if (!ext1003 || !ext1003.payload.length) return { status: 'absent', payload: null };
  let wrapper!: ProtoFieldList;
  try {
    wrapper = parse(ext1003.payload);
  } catch {
    return { status: 'malformed', payload: null };
  }
  const inner = wrapper.find(f => f.number === 1 && f.wire === 2);
  if (!inner || !inner.payload.length) return { status: 'absent', payload: null };
  return { status: 'present', payload: inner.payload };
}

export function extractModelDisplayName(fields: readonly ProtoFieldList[number][]): string | null {
  const f = fields.find(item => item.number === 52 && item.wire === 2);
  if (!f || !f.payload.length) return null;
  try {
    return f.payload.toString('utf8');
  } catch {
    return null;
  }
}

/** Phase 1: Upload reference images (if any) and run the native ProcessQuery image-generation turn.
 * Once this resolves, upstream generation is committed and MUST NOT be replayed on download errors.
 */
/** 输入：令牌与规范化请求；输出：已生成资产；行为：生成提交后不重放。 */
export interface GenerateNativeImageAssetOptions {
  signal?: AbortSignal | null | undefined;
  deadlineAt?: number | null | undefined;
  timeoutMs?: number | undefined;
  accountId?: string | null | undefined;
  blobCache?: ImageBlobCache | null | undefined;
  postCompleteGraceMs?: number | null | undefined;
  postAssetIdleMs?: number | null | undefined;
  uploadImages?: typeof defaultUploadNativeImages | undefined;
  openTurn?: typeof defaultOpenDirectTurn | undefined;
  onGenerationCommitted?: (() => void) | undefined;
  diagnostics?: MediaDiagnostics | null | undefined;
  now?: (() => number) | undefined;
}
export interface GeneratedNativeImageAsset {
  created: number;
  model: string;
  attribution: string | null;
  modelDisplayName: string | null;
  assets: GeneratedImage[];
  exitReason: string;
  wireEnded: boolean;
}
export async function generateNativeImageAsset(
  accessToken: unknown,
  normalizedRequest: NormalizedImageGenerationRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_IMAGE_GEN_TIMEOUT_MS,
    accountId = null,
    blobCache = null,
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    onGenerationCommitted,
    diagnostics,
    now = Date.now,
  }: GenerateNativeImageAssetOptions = {},
): Promise<GeneratedNativeImageAsset> {
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    reject('NATIVE_CREDENTIAL_REQUIRED', 'Missing OAuth access token.', 503);
  }
  if (signal?.aborted) {
    reject('REQUEST_CANCELLED', 'Image generation was cancelled.', 499);
  }
  const effectiveDeadlineAt = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const remainingMs = (): number => Math.floor(effectiveDeadlineAt - now());
  if (remainingMs() <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Image generation deadline expired before starting.', 504);
  }

  let uploadedImages: ImageBlobCacheEntry[] = [];
  let usedCachedKeys: string[] = [];
  if (Array.isArray(normalizedRequest.images) && normalizedRequest.images.length > 0) {
    diagnostics?.startUpload();
    const uploadTimeoutMs = Math.max(1, Math.min(remainingMs(), 60_000));
    const resolved = await resolveNativeImageAttachments(accessToken, normalizedRequest.images, {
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
    diagnostics?.finishUpload();
  }

  const turnRemaining = remainingMs();
  if (turnRemaining <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Image generation deadline expired after uploading reference images.', 504);
  }

  diagnostics?.setPhase('open');
  const { modeCategory, thinkingLevel, smartModelSelection } = normalizedRequest.modelSpec;
  const turn = openTurn(accessToken, {
    messages: [{ role: 'user', content: normalizedRequest.effectivePrompt }],
    images: uploadedImages,
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat: true,
    allowNativeTools: true,
    nativeToolMode: 'image_generation',
    timeoutMs: Math.max(1, Math.min(turnRemaining, 600_000)),
    signal,
    onHeaders: () => diagnostics?.recordHeaders(),
  });

  let latestImages: GeneratedImage[] = [];
  let latestText = '';
  let attribution: string | null = null;
  let modelDisplayName: string | null = null;
  let hadMalformedFrame = false;
  let observedFrames = 0;
  let committed = false;
  const isCommitted = (): boolean => committed;
  const hasMalformed = (): boolean => hadMalformedFrame;
  const getDisplayName = (): string | null => modelDisplayName;
  const getAttribution = (): string | null => attribution;
  const evictStaleCachedBlobs = (err: unknown): void => {
    const errCode = errorField(err, 'code');
    if (
      blobCache &&
      usedCachedKeys.length > 0 &&
      !isCommitted() &&
      observedFrames === 0 &&
      typeof errCode === 'string' &&
      STALE_BLOB_REJECTION_CODES.has(errCode)
    ) {
      for (const key of usedCachedKeys) {
        bestEffort(() => { blobCache.delete(key); });
      }
    }
  };
  const markCommitted = (): void => {
    if (committed) return;
    committed = true;
    if (typeof onGenerationCommitted === 'function') {
      bestEffort(() => { onGenerationCommitted(); });
    }
  };

  let turnResult!: Awaited<ReturnType<typeof consumeNativeMediaTurn>>;
  try {
    turnResult = await consumeNativeMediaTurn(turn, {
      signal,
      deadlineAt: effectiveDeadlineAt,
      now,
      mediaLabel: 'image',
      postCompleteGraceMs,
      postAssetIdleMs,
      diagnostics,
      onCommit: markCommitted,
      onFrame: (frameBytes) => {
        observedFrames++;
        const extracted = extractClientGeneratePayload(frameBytes);
        if (extracted.status === 'malformed') {
          hadMalformedFrame = true;
          return { malformed: true };
        }
        if (extracted.status !== 'present') return {};
        let fields!: ProtoFieldList;
        try {
          fields = parse(extracted.payload as Buffer);
        } catch {
          hadMalformedFrame = true;
          return { malformed: true };
        }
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
        const detailed = decodeGeneratedImagesDetailed(fields);
        if (detailed.malformed) hadMalformedFrame = true;
        if (detailed.images.length > 0) {
          latestImages = detailed.images;
        }
        const cleanedText = latestText.replace(IMAGE_PLACEHOLDER_RE, '').trim();
        const assetSignature = latestImages.length > 0
          ? latestImages.map((img) => `${img.url}|${img.imageId || ''}|${String(img.width || 0)}x${String(img.height || 0)}`).join('\n')
          : null;
        return {
          hasAsset: latestImages.length > 0,
          assetSignature,
          ...(sawTextField ? { hasTerminalText: cleanedText.length > 0 } : {}),
          hasEvidence: detailed.hasGeneratedImageEvidence,
          modelCompleted,
          malformed: hadMalformedFrame,
        };
      },
    });
  } catch (err) {
    evictStaleCachedBlobs(err);
    if (isCommitted() || latestImages.length > 0) {
      throw ensureCommittedError(err);
    }
    throw err;
  }

  if (turnResult.exitReason === 'wire_end') {
    const terminalError = classifyNativeTurnEnd(turnResult.endEvent, { signal });
    if (terminalError) {
      evictStaleCachedBlobs(terminalError);
      if (isCommitted() || latestImages.length > 0) {
        throw ensureCommittedError(terminalError);
      }
      throw terminalError;
    }
  } else if (signal?.aborted) {
    const cancelErr = fault('REQUEST_CANCELLED', 499) as ImageGenerationError;
    cancelErr.publicMessage = 'Image generation request was cancelled.';
    throw isCommitted() || latestImages.length > 0 ? ensureCommittedError(cancelErr) : cancelErr;
  }

  if (!latestImages.length) {
    if (hasMalformed()) {
      reject(
        'NATIVE_IMAGE_RESPONSE_INVALID',
        'Upstream Gemini response contained a malformed image-generation protobuf payload.',
        502,
        isCommitted() ? { generationCommitted: true } : null,
      );
    }
    const cleanedText = sanitizeUpstreamMessage(
      latestText.replace(IMAGE_PLACEHOLDER_RE, '').trim(),
    );
    const reason = cleanedText
      ? `Gemini did not produce an image: ${cleanedText}`
      : 'Gemini completed the turn without producing a generated image.';
    reject(
      'IMAGE_GENERATION_NO_IMAGE',
      reason,
      cleanedText ? 422 : 502,
      isCommitted() ? { generationCommitted: true } : null,
    );
  }

  const displayName = getDisplayName();
  const attributionValue = getAttribution();
  return {
    created: Math.floor(now() / 1000),
    model: normalizedRequest.model,
    attribution: attributionValue || (displayName ? `Used ${displayName} model` : null),
    modelDisplayName: displayName || null,
    assets: latestImages,
    exitReason: turnResult.exitReason,
    wireEnded: turnResult.wireEnded,
  };
}

/** Orchestrates Phase 1 (generation) and Phase 2 (same-account download with optional
 * download-only OAuth refresh retry so a committed generation is never replayed).
 */
/** 输入：令牌与规范化请求；输出：已下载图片；行为：下载鉴权失败仅刷新令牌重试。 */
export interface RunNativeImageGenerationOptions {
  signal?: AbortSignal | null | undefined;
  deadlineAt?: number | null | undefined;
  timeoutMs?: number | undefined;
  downloadTimeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  accountId?: string | null | undefined;
  blobCache?: ImageBlobCache | null | undefined;
  postCompleteGraceMs?: number | null | undefined;
  postAssetIdleMs?: number | null | undefined;
  refreshAccessToken?: (() => Promise<string> | string) | undefined;
  uploadImages?: typeof defaultUploadNativeImages | undefined;
  openTurn?: typeof defaultOpenDirectTurn | undefined;
  downloadImage?: typeof downloadGeneratedImage | undefined;
  onGenerationCommitted?: (() => void) | undefined;
  diagnostics?: MediaDiagnostics | null | undefined;
  now?: (() => number) | undefined;
}
export interface RunNativeImageGenerationResult {
  created: number;
  model: string;
  attribution: string | null;
  modelDisplayName: string | null;
  images: Array<{ data: Buffer; mimeType: string; width: number; height: number; imageId?: string; generator?: string }>;
}
export async function runNativeImageGeneration(
  accessToken: unknown,
  normalizedRequest: NormalizedImageGenerationRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_IMAGE_GEN_TIMEOUT_MS,
    downloadTimeoutMs = DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_IMAGE_BYTES,
    accountId = null,
    blobCache = null,
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
    refreshAccessToken,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    downloadImage = downloadGeneratedImage,
    onGenerationCommitted,
    diagnostics,
    now = Date.now,
  }: RunNativeImageGenerationOptions = {},
): Promise<RunNativeImageGenerationResult> {
  const effectiveDeadlineAt = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const generated = await generateNativeImageAsset(accessToken, normalizedRequest, {
    signal,
    deadlineAt: effectiveDeadlineAt,
    timeoutMs,
    accountId,
    blobCache,
    postCompleteGraceMs,
    postAssetIdleMs,
    uploadImages,
    openTurn,
    onGenerationCommitted,
    diagnostics,
    now,
  });

  // Phase 2 is strictly post-commit: once Phase 1 resolved, NO error may ever escape
  // without `generationCommitted: true`.
  try {
    const selected = generated.assets[0] as GeneratedImage;
    const computeDownloadBudget = (): number => {
      const left = Math.floor(effectiveDeadlineAt - now());
      if (left <= 0) {
        reject('GENERATED_IMAGE_DOWNLOAD_TIMEOUT', 'Image generation deadline expired before download completed.', 504, {
          generationCommitted: true,
        });
      }
      return Math.max(1, Math.min(left, downloadTimeoutMs));
    };

    diagnostics?.setPhase('download');
    let downloaded!: DownloadedGeneratedImage;
    try {
      downloaded = await downloadImage(selected.url, accessToken, {
        signal,
        timeoutMs: computeDownloadBudget(),
        maxBytes,
      });
    } catch (err) {
      const isDownloadAuth =
        errorField(err, 'code') === 'GENERATED_IMAGE_DOWNLOAD_AUTH' ||
        (errorField(err, 'code') === 'NATIVE_PERMISSION_OR_AUTH' && errorField(err, 'generationCommitted') === true);
      if (isDownloadAuth && typeof refreshAccessToken === 'function' && !signal?.aborted) {
        diagnostics?.setPhase('download_auth_refresh');
        let freshToken: string;
        try {
          freshToken = await refreshAccessToken();
        } catch (refreshErr) {
          if (signal?.aborted || errorField(refreshErr, 'code') === 'NATIVE_TURN_TIMEOUT' || errorField(refreshErr, 'code') === 'REQUEST_CANCELLED') {
            throw ensureCommittedError(refreshErr);
          }
          reject(
            'GENERATED_IMAGE_DOWNLOAD_FAILED',
            'Image was generated, but refreshing OAuth authorization for download failed.',
            502,
            { generationCommitted: true },
          );
        }
        diagnostics?.setPhase('download');
        try {
          downloaded = await downloadImage(selected.url, freshToken, {
            signal,
            timeoutMs: computeDownloadBudget(),
            maxBytes,
          });
        } catch (retryErr) {
          if (errorField(retryErr, 'code') === 'GENERATED_IMAGE_DOWNLOAD_AUTH') {
            reject(
              'GENERATED_IMAGE_DOWNLOAD_FAILED',
              'Image was generated, but Google rejected OAuth authorization on download retry.',
              502,
              { generationCommitted: true },
            );
          }
          throw ensureCommittedError(retryErr);
        }
      } else if (isDownloadAuth) {
        reject(
          'GENERATED_IMAGE_DOWNLOAD_FAILED',
          'Image was generated, but Google rejected OAuth authorization while downloading the image.',
          502,
          { generationCommitted: true },
        );
      } else {
        throw ensureCommittedError(err);
      }
    }

    return {
      created: generated.created,
      model: generated.model,
      attribution: generated.attribution,
      modelDisplayName: generated.modelDisplayName,
      images: [
        {
          data: downloaded.data,
          mimeType: downloaded.mimeType,
          width: downloaded.width,
          height: downloaded.height,
          ...(selected.imageId ? { imageId: selected.imageId } : {}),
          ...(selected.generator ? { generator: selected.generator } : {}),
        },
      ],
    };
  } catch (err) {
    throw ensureCommittedError(err);
  }
}
