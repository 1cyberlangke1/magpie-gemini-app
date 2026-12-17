/** Single-source native Gemini App (Lyria 3.5 / KALLO) music generation runner.
 * Used by Gateway POST /v1/music/generations (+ /mcp), standalone mcp-gemini-app,
 * and gemini-app-cli. Uses temporaryChat: true (zero leftover conversation history),
 * strict origin allowlist (contribution.usercontent.google.com/download +
 * lh3.googleusercontent.com/gg-dl/ for cover art), redirect: 'error' (never leaks
 * OAuth Bearer token), separated generation vs download retry boundaries
 * (`generationCommitted`), and bounded media-container magic-byte validation.
 */
import { decodeGeneratedMusicDetailed } from '../../native-wire/robin-current.ts';
import type { GeneratedMusicTrack } from '../../native-wire/robin-current.ts';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.ts';
import { downloadGeneratedImage } from './native-image-download.ts';
import {
  DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
  DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
} from './native-media-turn.ts';
import type { MediaDiagnostics } from './native-media-turn.ts';
import { downloadGeneratedMusic, DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS, MAX_SUPPLEMENTAL_COVER_TIMEOUT_MS } from './native-music-download.ts';
import { ensureCommittedError, reject } from './native-music-errors.ts';
import { DEFAULT_MUSIC_GEN_TIMEOUT_MS, sanitizeMusicFilename } from './native-music-request.ts';
import type { NormalizedMusicGenerationRequest } from './native-music-request.ts';
import {
  createSameAccountTokenRefresher,
  downloadCommittedMediaWithAuthRetry,
  downloadSupplementalImageBestEffort,
  initMediaGenerationBudget,
  resolveMediaDeadlineAt,
  runDirectNativeMediaTurn,
} from './native-media-common.ts';

export { MAX_MUSIC_GEN_PROMPT_BYTES, MAX_HTTP_MCP_INLINE_MUSIC_BYTES, MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES, DEFAULT_MUSIC_GEN_TIMEOUT_MS, MUSIC_GEN_FORMATS, MUSIC_GEN_FORMAT_TO_MIME, MUSIC_GEN_MODEL_SPECS, SUPPORTED_MUSIC_GEN_MODELS, resolveMusicGenModelSpec, normalizeMusicGenFormat, sanitizeMusicFilename, normalizeMusicGenerationRequest } from './native-music-request.ts';
export type { MusicGenModelSpec, NormalizedMusicGenerationRequest, NormalizeMusicGenerationRequestOptions } from './native-music-request.ts';
export { MAX_GENERATED_MUSIC_AUDIO_BYTES, MAX_GENERATED_MUSIC_VIDEO_BYTES, DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS, MAX_SUPPLEMENTAL_COVER_TIMEOUT_MS, validateGeneratedMusicUrl, downloadGeneratedMusic } from './native-music-download.ts';
export type { DownloadedGeneratedMusic, DownloadGeneratedMusicOptions } from './native-music-download.ts';

const MUSIC_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/(?:generated_music_content|music_generation_content)\/[^\s]+/gi;

/** Phase 1: Run the native ProcessQuery Lyria music-generation turn.
 * Once track evidence appears, upstream generation is committed and MUST NOT be replayed.
 */
/** 输入：令牌与规范化请求；输出：生成资产；行为：提交后不重放生成。 */
export interface GenerateNativeMusicAssetOptions {
  signal?: AbortSignal | null | undefined;
  deadlineAt?: number | null | undefined;
  timeoutMs?: number | undefined;
  postCompleteGraceMs?: number | null | undefined;
  postAssetIdleMs?: number | null | undefined;
  openTurn?: typeof defaultOpenDirectTurn | undefined;
  onGenerationCommitted?: (() => void) | undefined;
  diagnostics?: MediaDiagnostics | null | undefined;
  now?: (() => number) | undefined;
}
export interface GeneratedNativeMusicAsset {
  created: number;
  model: string;
  attribution: string | null;
  modelDisplayName: string | null;
  tracks: GeneratedMusicTrack[];
  exitReason: string;
  wireEnded: boolean;
}
export async function generateNativeMusicAsset(
  accessToken: unknown,
  normalizedRequest: NormalizedMusicGenerationRequest,
  {
    signal,
    deadlineAt,
    timeoutMs = DEFAULT_MUSIC_GEN_TIMEOUT_MS,
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
    openTurn = defaultOpenDirectTurn,
    onGenerationCommitted,
    diagnostics,
    now = Date.now,
  }: GenerateNativeMusicAssetOptions = {},
): Promise<GeneratedNativeMusicAsset> {
  const budget = initMediaGenerationBudget(accessToken, {
    signal,
    deadlineAt,
    timeoutMs,
    now,
    mediaLabel: 'music',
  });
  const requestedFormat = normalizedRequest.format;

  const result = await runDirectNativeMediaTurn<GeneratedMusicTrack>({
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
    diagnostics,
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

  return {
    created: result.created,
    model: result.model,
    attribution: result.attribution,
    modelDisplayName: result.modelDisplayName,
    tracks: result.assets,
    exitReason: result.exitReason,
    wireEnded: result.wireEnded,
  };
}

/** Orchestrates Phase 1 (generation) and Phase 2 (same-account download with optional
 * download-only OAuth refresh retry so a committed generation is never replayed).
 */
/** 输入：令牌与规范化请求；输出：已下载音乐；行为：下载失败不重放已提交生成。 */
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
  diagnostics?: MediaDiagnostics | null | undefined;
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
    diagnostics,
    now = Date.now,
  }: RunNativeMusicGenerationOptions = {},
): Promise<RunNativeMusicGenerationResult> {
  const effectiveDeadlineAt = resolveMediaDeadlineAt(deadlineAt, timeoutMs, now);
  const generated = await generateNativeMusicAsset(accessToken, normalizedRequest, {
    signal,
    deadlineAt: effectiveDeadlineAt,
    timeoutMs,
    postCompleteGraceMs,
    postAssetIdleMs,
    openTurn,
    onGenerationCommitted,
    diagnostics,
    now,
  });

  // Phase 2 is strictly post-commit: once Phase 1 resolved, NO error may ever escape
  // without `generationCommitted: true`.
  try {
    const format = normalizedRequest.format;
    const selected = generated.tracks.find((track) => (format === 'mp4' ? Boolean(track.videoUrl) : Boolean(track.audioUrl)));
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
      diagnostics,
      ensureCommittedError,
    });

    const downloaded = await downloadCommittedMediaWithAuthRetry({
      mediaLabel: 'music',
      effectiveDeadlineAt,
      downloadTimeoutMs,
      now,
      signal,
      diagnostics,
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

    // Optional cover art uses a strictly bounded supplemental budget recomputed from remaining deadline
    // so slow cover downloads never consume the full deadline or discard an already-downloaded music track.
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
          filename: sanitizeMusicFilename(rawFilename, downloaded.format),
          ...(Number.isSafeInteger(selected.durationMs) && (selected.durationMs as number) > 0
            ? { durationMs: selected.durationMs as number }
            : {}),
          ...(cover
            ? {
                cover: {
                  data: cover.data,
                  mimeType: cover.mimeType,
                  width: cover.width,
                  height: cover.height,
                },
              }
            : {}),
        },
      ],
    };
  } catch (err) {
    throw ensureCommittedError(err);
  }
}
