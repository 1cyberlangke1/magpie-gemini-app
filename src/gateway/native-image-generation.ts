/** Single-source native Gemini App (Nano Banana) image generation & editing runner. */
import { decodeGeneratedImagesDetailed } from '../../native-wire/robin-current.ts';
import type { GeneratedImage } from '../../native-wire/robin-current.ts';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.ts';
import { uploadNativeImages as defaultUploadNativeImages } from './image-upload.ts';
import type { ImageBlobCache } from './image-upload.ts';
import { DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS, DEFAULT_MEDIA_POST_ASSET_IDLE_MS } from './native-media-turn.ts';
import { downloadGeneratedImage, MAX_GENERATED_IMAGE_BYTES, DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS } from './native-image-download.ts';
import { ensureCommittedMediaError } from './native-media-errors.ts';
import type { NormalizedImageGenerationRequest } from './native-image-request.ts';
import {
  createSameAccountTokenRefresher,
  downloadCommittedMediaWithAuthRetry,
  initMediaGenerationBudget,
  prepareMediaReferenceImages,
  runDirectNativeMediaTurn,
} from './native-media-common.ts';

export { MAX_IMAGE_GEN_REFERENCE_IMAGES, IMAGE_GEN_ASPECT_RATIOS, normalizeImageGenerationRequest } from './native-image-request.ts';
export { validateGeneratedImageUrl, downloadGeneratedImage } from './native-image-download.ts';
export { classifyNativeTurnEnd } from './native-media-common.ts';

export const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 180_000;

const IMAGE_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/(?:generated_image_content|image_generation_content)\/[^\s]+/gi;
const ensureCommittedError = (err: unknown) =>
  ensureCommittedMediaError(err, 'NATIVE_TURN_FAILED', 'Image generation failed after commit.');

export interface RunNativeImageGenerationOptions {
  signal?: AbortSignal | null | undefined;
  deadlineAt?: number | null | undefined;
  timeoutMs?: number | undefined;
  downloadTimeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  accountId?: string | null | undefined;
  clientInstanceId?: string | null | undefined;
  blobCache?: ImageBlobCache | null | undefined;
  postCompleteGraceMs?: number | null | undefined;
  postAssetIdleMs?: number | null | undefined;
  refreshAccessToken?: (() => Promise<string> | string) | undefined;
  uploadImages?: typeof defaultUploadNativeImages | undefined;
  openTurn?: typeof defaultOpenDirectTurn | undefined;
  downloadImage?: typeof downloadGeneratedImage | undefined;
  onGenerationCommitted?: (() => void) | undefined;
  now?: (() => number) | undefined;
}
export interface RunNativeImageGenerationResult {
  created: number;
  model: string;
  attribution: string | null;
  modelDisplayName: string | null;
  images: Array<{ data: Buffer; mimeType: string; width: number; height: number; imageId?: string; generator?: string }>;
}

/** Phase 1 (generation) + Phase 2 (same-account download with download-only OAuth refresh retry). */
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
    clientInstanceId = null,
    blobCache = null,
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
    refreshAccessToken,
    uploadImages = defaultUploadNativeImages,
    openTurn = defaultOpenDirectTurn,
    downloadImage = downloadGeneratedImage,
    onGenerationCommitted,
    now = Date.now,
  }: RunNativeImageGenerationOptions = {},
): Promise<RunNativeImageGenerationResult> {
  const budget = initMediaGenerationBudget(accessToken, {
    signal,
    deadlineAt,
    timeoutMs,
    now,
    mediaLabel: 'image',
  });
  const { uploadedImages, turnRemaining, evictStaleCachedBlobs } = await prepareMediaReferenceImages(
    budget,
    normalizedRequest.images,
    { accountId, blobCache, uploadImages, signal, now, mediaTitle: 'Image' },
  );
  const generated = await runDirectNativeMediaTurn<GeneratedImage>({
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
    ...(clientInstanceId ? { clientInstanceId } : {}),
    postCompleteGraceMs,
    postAssetIdleMs,
    openTurn,
    onGenerationCommitted,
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

  // Phase 2 is strictly post-commit: once Phase 1 resolved, NO error may ever escape without generationCommitted: true.
  try {
    const selected = generated.assets[0] as GeneratedImage;
    const tokenRefresher = createSameAccountTokenRefresher({
      initialToken: budget.accessToken,
      refreshAccessToken,
      signal,
      remainingMs: budget.remainingMs,
      ensureCommittedError,
    });
    const downloaded = await downloadCommittedMediaWithAuthRetry({
      mediaLabel: 'image',
      effectiveDeadlineAt: budget.effectiveDeadlineAt,
      downloadTimeoutMs,
      now,
      signal,
      tokenRefresher,
      download: (token, budgetMs) => downloadImage(selected.url, token, { asset: selected, quality: normalizedRequest.quality ?? 'auto', signal, timeoutMs: budgetMs, maxBytes }),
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
          ...(downloaded.downloadSource ? { downloadSource: downloaded.downloadSource } : {}),
          ...(selected.imageId ? { imageId: selected.imageId } : {}),
          ...(selected.generator ? { generator: selected.generator } : {}),
        },
      ],
    };
  } catch (err) {
    throw ensureCommittedError(err);
  }
}
