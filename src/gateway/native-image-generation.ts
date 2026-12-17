/** Single-source native Gemini App (Nano Banana) image generation & editing runner.
 * Used by both Gateway POST /v1/images/generations (+ /mcp) and standalone mcp-gemini-app.
 * Uses temporaryChat: true (zero leftover conversation history), strict origin allowlist,
 * redirect: 'error' (never leaks OAuth Bearer token), separated generation vs download
 * retry boundaries, and bounded magic-byte validation.
 */
import { decodeGeneratedImagesDetailed } from '../../native-wire/robin-current.ts';
import type { GeneratedImage } from '../../native-wire/robin-current.ts';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.ts';
import { uploadNativeImages as defaultUploadNativeImages, resolveNativeImageAttachments } from './image-upload.ts';
import type { ImageBlobCache, ImageBlobCacheEntry } from './image-upload.ts';
import {
  DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
  DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
} from './native-media-turn.ts';
import type { MediaDiagnostics } from './native-media-turn.ts';
import { downloadGeneratedImage, MAX_GENERATED_IMAGE_BYTES, DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS } from './native-image-download.ts';
import { ensureCommittedError, errorField, reject } from './native-image-errors.ts';
import type { NormalizedImageGenerationRequest } from './native-image-request.ts';
import {
  createSameAccountTokenRefresher,
  downloadCommittedMediaWithAuthRetry,
  initMediaGenerationBudget,
  resolveMediaDeadlineAt,
  runDirectNativeMediaTurn,
} from './native-media-common.ts';
import { bestEffort } from '../best-effort.ts';

export { MAX_IMAGE_GEN_PROMPT_BYTES, MAX_IMAGE_GEN_REFERENCE_IMAGES, IMAGE_GEN_ASPECT_RATIOS, OPENAI_IMAGE_SIZE_TO_ASPECT, IMAGE_GEN_MODEL_SPECS, SUPPORTED_IMAGE_GEN_MODELS, resolveImageGenModelSpec, buildImageGenerationPrompt, normalizeImageGenerationRequest } from './native-image-request.ts';
export type { ImageGenModelSpec, NormalizedImageGenerationRequest, NormalizeImageGenerationRequestOptions } from './native-image-request.ts';
export { normalizeReferenceImages } from './native-image-reference.ts';
export type { NormalizedReferenceImage } from './native-image-reference.ts';
export { MAX_GENERATED_IMAGE_BYTES, DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS, validateGeneratedImageUrl, downloadGeneratedImage } from './native-image-download.ts';
export type { DownloadedGeneratedImage, DownloadGeneratedImageOptions } from './native-image-download.ts';
export { classifyNativeTurnEnd, extractClientGeneratePayload, extractModelDisplayName } from './native-media-common.ts';
export type { ExtractedClientGeneratePayload } from './native-media-common.ts';

export const MAX_HTTP_MCP_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 180_000;

const IMAGE_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/(?:generated_image_content|image_generation_content)\/[^\s]+/gi;

const STALE_BLOB_REJECTION_CODES = new Set([
  'NATIVE_HTTP_REJECTED',
  'NATIVE_INVALID_STATUS',
  'NATIVE_PRECONDITION_REQUIRED',
  'NATIVE_TURN_FAILED',
]);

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
  const budget = initMediaGenerationBudget(accessToken, {
    signal,
    deadlineAt,
    timeoutMs,
    now,
    mediaLabel: 'image',
  });

  let uploadedImages: ImageBlobCacheEntry[] = [];
  let usedCachedKeys: string[] = [];
  if (Array.isArray(normalizedRequest.images) && normalizedRequest.images.length > 0) {
    diagnostics?.startUpload();
    const uploadTimeoutMs = Math.max(1, Math.min(budget.remainingMs(), 60_000));
    const resolved = await resolveNativeImageAttachments(budget.accessToken, normalizedRequest.images, {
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

  const turnRemaining = budget.remainingMs();
  if (turnRemaining <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Image generation deadline expired after uploading reference images.', 504);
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
      for (const key of usedCachedKeys) {
        bestEffort(() => { blobCache.delete(key); });
      }
    }
  };

  return runDirectNativeMediaTurn<GeneratedImage>({
    accessToken: budget.accessToken,
    effectiveDeadlineAt: budget.effectiveDeadlineAt,
    turnTimeoutMs: turnRemaining,
    prompt: normalizedRequest.effectivePrompt,
    model: normalizedRequest.model,
    modelSpec: normalizedRequest.modelSpec,
    nativeToolMode: 'image_generation',
    mediaLabel: 'image',
    images: uploadedImages,
    signal,
    postCompleteGraceMs,
    postAssetIdleMs,
    openTurn,
    onGenerationCommitted,
    diagnostics,
    now,
    placeholderRe: IMAGE_PLACEHOLDER_RE,
    decodeAssets: (fields, previousImages) => {
      const detailed = decodeGeneratedImagesDetailed(fields);
      const nextImages = detailed.images.length > 0 ? detailed.images : previousImages;
      const assetSignature = nextImages.length > 0
        ? nextImages.map((img) => `${img.url}|${img.imageId || ''}|${String(img.width || 0)}x${String(img.height || 0)}`).join('\n')
        : null;
      return {
        assets: nextImages,
        hasAsset: nextImages.length > 0,
        assetSignature,
        hasEvidence: detailed.hasGeneratedImageEvidence,
        malformed: detailed.malformed,
      };
    },
    ensureCommittedError,
    onPreCommitError: evictStaleCachedBlobs,
    treatAssetsAsCommitted: true,
    malformedErrorCode: 'NATIVE_IMAGE_RESPONSE_INVALID',
    noAssetErrorCode: 'IMAGE_GENERATION_NO_IMAGE',
    noAssetRefusalPrefix: 'Gemini did not produce an image',
    noAssetEmptyMessage: 'Gemini completed the turn without producing a generated image.',
  });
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
  const effectiveDeadlineAt = resolveMediaDeadlineAt(deadlineAt, timeoutMs, now);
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
    const tokenRefresher = createSameAccountTokenRefresher({
      initialToken: accessToken,
      refreshAccessToken,
      signal,
      diagnostics,
      ensureCommittedError,
    });
    const downloaded = await downloadCommittedMediaWithAuthRetry({
      mediaLabel: 'image',
      effectiveDeadlineAt,
      downloadTimeoutMs,
      now,
      signal,
      diagnostics,
      tokenRefresher,
      download: (token, budgetMs) => downloadImage(selected.url, token, { signal, timeoutMs: budgetMs, maxBytes }),
      authErrorCode: 'GENERATED_IMAGE_DOWNLOAD_AUTH',
      acceptCommittedPermissionAuth: true,
      timeoutErrorCode: 'GENERATED_IMAGE_DOWNLOAD_TIMEOUT',
      failedErrorCode: 'GENERATED_IMAGE_DOWNLOAD_FAILED',
      authUnavailableMessage: 'Image was generated, but Google rejected OAuth authorization while downloading the image.',
      refreshFailedMessage: 'Image was generated, but refreshing OAuth authorization for download failed.',
      ensureCommittedError,
    });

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
