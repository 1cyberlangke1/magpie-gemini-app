/** Single-source native Gemini App (Lyria 3.5 / KALLO) music generation & download runner. */
import { decodeGeneratedMusicDetailed } from '../../native-wire/robin-current.ts';
import type { GeneratedMusicTrack } from '../../native-wire/robin-current.ts';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.ts';
import { downloadGeneratedImage } from './native-image-download.ts';
import { downloadContributionMedia } from './contribution-media-download.ts';
import type { ProxyFetchImpl } from './outbound-proxy.ts';
import { DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS, DEFAULT_MEDIA_POST_ASSET_IDLE_MS } from './native-media-turn.ts';
import { ensureCommittedMediaError, rejectMediaError as reject } from './native-media-errors.ts';
import {
  DEFAULT_MUSIC_GEN_TIMEOUT_MS,
  MUSIC_GEN_FORMAT_TO_MIME,
  normalizeMusicGenFormat,
  sanitizeMusicFilename,
} from './native-music-request.ts';
import type { NormalizedMusicGenerationRequest } from './native-music-request.ts';
import {
  createSameAccountTokenRefresher,
  downloadCommittedMediaWithAuthRetry,
  downloadSupplementalImageBestEffort,
  initMediaGenerationBudget,
  resolveMediaDeadlineAt,
  runDirectNativeMediaTurn,
} from './native-media-common.ts';

export { DEFAULT_MUSIC_GEN_TIMEOUT_MS, MUSIC_GEN_FORMATS, normalizeMusicGenerationRequest } from './native-music-request.ts';

const MAX_GENERATED_MUSIC_AUDIO_BYTES = 30 * 1024 * 1024;
const MAX_GENERATED_MUSIC_VIDEO_BYTES = 50 * 1024 * 1024;
const DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_SUPPLEMENTAL_COVER_TIMEOUT_MS = 15_000;
const MUSIC_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/(?:generated_music_content|music_generation_content)\/[^\s]+/gi;
const ensureCommittedError = (err: unknown) =>
  ensureCommittedMediaError(err, 'GENERATED_MUSIC_DOWNLOAD_FAILED', 'Music was generated, but post-generation processing failed.');

export interface DownloadedGeneratedMusic {
  data: Buffer;
  format: string;
  mimeType: string;
}
export interface DownloadGeneratedMusicOptions {
  format?: string | undefined;
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  fetchImpl?: ProxyFetchImpl | undefined;
}
export async function downloadGeneratedMusic(
  rawUrl: unknown,
  accessToken: unknown,
  {
    format = 'mp3',
    signal,
    timeoutMs = DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS,
    maxBytes,
    fetchImpl = fetch,
  }: DownloadGeneratedMusicOptions = {},
): Promise<DownloadedGeneratedMusic> {
  const normalizedFormat = normalizeMusicGenFormat(format);
  const expectedMimeType = MUSIC_GEN_FORMAT_TO_MIME[normalizedFormat as keyof typeof MUSIC_GEN_FORMAT_TO_MIME];
  const effectiveMaxBytes = typeof maxBytes === 'number' && Number.isSafeInteger(maxBytes) && maxBytes > 0
    ? maxBytes
    : normalizedFormat === 'mp4'
      ? MAX_GENERATED_MUSIC_VIDEO_BYTES
      : MAX_GENERATED_MUSIC_AUDIO_BYTES;

  const { data, mimeType } = await downloadContributionMedia(rawUrl, accessToken, {
    expectedMimeType,
    maxBytes: effectiveMaxBytes,
    timeoutMs,
    signal,
    fetchImpl,
    mediaLabel: 'music',
    itemLabel: `${normalizedFormat} music track`,
    codes: {
      unsafeUrl: 'UNSAFE_GENERATED_MUSIC_URL',
      auth: 'GENERATED_MUSIC_DOWNLOAD_AUTH',
      failed: 'GENERATED_MUSIC_DOWNLOAD_FAILED',
      badMime: 'UNSUPPORTED_MUSIC_FORMAT',
      tooLarge: 'GENERATED_MUSIC_TOO_LARGE',
      invalidBytes: 'GENERATED_MUSIC_INVALID_BYTES',
      timeout: 'GENERATED_MUSIC_DOWNLOAD_TIMEOUT',
    },
  });
  return { data, format: normalizedFormat, mimeType };
}

export interface RunNativeMusicGenerationOptions {
  signal?: AbortSignal | null | undefined;
  deadlineAt?: number | null | undefined;
  timeoutMs?: number | undefined;
  downloadTimeoutMs?: number | undefined;
  coverTimeoutMs?: number | undefined;
  postCompleteGraceMs?: number | null | undefined;
  postAssetIdleMs?: number | null | undefined;
  maxBytes?: number | undefined;
  refreshAccessToken?: (() => Promise<string> | string) | undefined;
  openTurn?: typeof defaultOpenDirectTurn | undefined;
  downloadMusic?: typeof downloadGeneratedMusic | undefined;
  downloadCover?: typeof downloadGeneratedImage | undefined;
  onGenerationCommitted?: (() => void) | undefined;
  now?: (() => number) | undefined;
}
export interface RunNativeMusicGenerationResult {
  created: number;
  model: string;
  attribution: string | null;
  modelDisplayName: string | null;
  tracks: Array<{
    data: Buffer;
    format: string;
    mimeType: string;
    filename: string;
    durationMs?: number;
    cover?: { data: Buffer; mimeType: string; width: number; height: number };
  }>;
}

/** Phase 1 (generation) + Phase 2 (same-account download with download-only OAuth refresh retry). */
export async function runNativeMusicGeneration(
  accessToken: unknown,
  normalizedRequest: NormalizedMusicGenerationRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_MUSIC_GEN_TIMEOUT_MS,
    downloadTimeoutMs = DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS,
    coverTimeoutMs = MAX_SUPPLEMENTAL_COVER_TIMEOUT_MS,
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
    maxBytes,
    refreshAccessToken,
    openTurn = defaultOpenDirectTurn,
    downloadMusic = downloadGeneratedMusic,
    downloadCover = downloadGeneratedImage,
    onGenerationCommitted,
    now = Date.now,
  }: RunNativeMusicGenerationOptions = {},
): Promise<RunNativeMusicGenerationResult> {
  const effectiveDeadlineAt = resolveMediaDeadlineAt(deadlineAt, timeoutMs, now);
  const budget = initMediaGenerationBudget(accessToken, {
    signal,
    deadlineAt: effectiveDeadlineAt,
    timeoutMs,
    now,
    mediaLabel: 'music',
  });
  const requestedFormat = normalizedRequest.format;
  const generated = await runDirectNativeMediaTurn<GeneratedMusicTrack>({
    accessToken: budget.accessToken,
    effectiveDeadlineAt: budget.effectiveDeadlineAt,
    turnTimeoutMs: budget.remainingMs(),
    prompt: normalizedRequest.prompt,
    model: normalizedRequest.model,
    modelSpec: normalizedRequest.modelSpec,
    nativeToolMode: 'music_generation',
    mediaLabel: 'music',
    signal,
    postCompleteGraceMs,
    postAssetIdleMs,
    openTurn,
    onGenerationCommitted,
    now,
    placeholderRe: MUSIC_PLACEHOLDER_RE,
    decodeAssets: (fields, previousTracks) => {
      const detailed = decodeGeneratedMusicDetailed(fields);
      const nextTracks = detailed.tracks.length > 0 ? detailed.tracks : previousTracks;
      const hasRequestedTrack = nextTracks.some((t) =>
        requestedFormat === 'mp4' ? Boolean(t.videoUrl) : Boolean(t.audioUrl),
      );
      const assetSignature = hasRequestedTrack
        ? nextTracks.map((t) => `${t.audioUrl || ''}|${t.videoUrl || ''}|${t.coverUrl || ''}`).join('\n')
        : null;
      return {
        assets: nextTracks,
        hasAsset: hasRequestedTrack,
        assetSignature,
        hasEvidence: detailed.hasGeneratedTrackEvidence || detailed.tracks.length > 0,
        malformed: detailed.malformed,
      };
    },
    ensureCommittedError,
    malformedErrorCode: 'NATIVE_MUSIC_RESPONSE_INVALID',
    noAssetErrorCode: 'MUSIC_GENERATION_NO_TRACK',
    noAssetRefusalPrefix: 'Gemini did not produce music',
    noAssetEmptyMessage: 'Gemini completed the turn without producing a generated music track.',
  });

  // Phase 2 is strictly post-commit: once Phase 1 resolved, NO error may ever escape without generationCommitted: true.
  try {
    const format = normalizedRequest.format;
    const selected = generated.assets.find((track) => (format === 'mp4' ? Boolean(track.videoUrl) : Boolean(track.audioUrl)));
    if (!selected) {
      reject(
        'MUSIC_FORMAT_UNAVAILABLE',
        `Gemini generated a track, but did not return a downloadable ${format} stream.`,
        502,
        { generationCommitted: true },
      );
    }
    const mediaUrl = format === 'mp4' ? selected.videoUrl : selected.audioUrl;
    const rawFilename = format === 'mp4' ? selected.videoFilename : selected.audioFilename;
    const tokenRefresher = createSameAccountTokenRefresher({
      initialToken: accessToken,
      refreshAccessToken,
      signal,
      remainingMs: () => effectiveDeadlineAt - now(),
      ensureCommittedError,
    });
    const downloaded = await downloadCommittedMediaWithAuthRetry({
      mediaLabel: 'music',
      effectiveDeadlineAt,
      downloadTimeoutMs,
      now,
      signal,
      tokenRefresher,
      download: (token, budgetMs) =>
        downloadMusic(mediaUrl, token, { format, signal, timeoutMs: budgetMs, ...(maxBytes !== undefined ? { maxBytes } : {}) }),
      authErrorCode: 'GENERATED_MUSIC_DOWNLOAD_AUTH',
      acceptCommittedPermissionAuth: true,
      timeoutErrorCode: 'GENERATED_MUSIC_DOWNLOAD_TIMEOUT',
      failedErrorCode: 'GENERATED_MUSIC_DOWNLOAD_FAILED',
      authUnavailableMessage: 'Music was generated, but OAuth authorization for download failed.',
      ensureCommittedError,
    });
    const cover = await downloadSupplementalImageBestEffort({
      url: selected.coverUrl,
      enabled: normalizedRequest.includeCover,
      maxTimeoutMs: coverTimeoutMs,
      remainingMs: () => Math.floor(effectiveDeadlineAt - now()),
      signal,
      tokenRefresher,
      downloadImage: downloadCover,
    });
    return {
      created: generated.created,
      model: generated.model,
      attribution: generated.attribution,
      modelDisplayName: generated.modelDisplayName,
      tracks: [
        {
          data: downloaded.data,
          format: downloaded.format,
          mimeType: downloaded.mimeType,
          filename: sanitizeMusicFilename(rawFilename, format),
          ...(typeof selected.durationMs === 'number' ? { durationMs: selected.durationMs } : {}),
          ...(cover ? { cover } : {}),
        },
      ],
    };
  } catch (err) {
    throw ensureCommittedError(err);
  }
}
