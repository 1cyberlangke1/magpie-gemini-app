/** Single-source native Gemini App (Lyria 3.5 / KALLO) music generation runner.
 * Used by Gateway POST /v1/music/generations (+ /mcp), standalone mcp-gemini-app,
 * and gemini-app-cli. Uses temporaryChat: true (zero leftover conversation history),
 * strict origin allowlist (contribution.usercontent.google.com/download +
 * lh3.googleusercontent.com/gg-dl/ for cover art), redirect: 'error' (never leaks
 * OAuth Bearer token), separated generation vs download retry boundaries
 * (`generationCommitted`), and bounded media-container magic-byte validation.
 */
import { parse } from '../../native-wire/protobuf.ts';
import {
  decodeClientGenerateResponseFields,
  decodeGeneratedMusicDetailed,
} from '../../native-wire/robin-current.ts';
import { fault } from './oauth-client-defaults.ts';
import { openDirectTurn as defaultOpenDirectTurn } from './native-transport.ts';
import { sanitizeUpstreamMessage } from './native-evidence.ts';
import {
  classifyNativeTurnEnd,
  downloadGeneratedImage,
  extractClientGeneratePayload,
  extractModelDisplayName,
} from './native-image-generation.ts';
import {
  consumeNativeMediaTurn,
  DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
  DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
} from './native-media-turn.ts';
import type { MediaDiagnostics } from './native-media-turn.ts';
import type { GeneratedMusicTrack } from '../../native-wire/robin-current.ts';
import { downloadGeneratedMusic, DEFAULT_GENERATED_MUSIC_DOWNLOAD_TIMEOUT_MS, MAX_SUPPLEMENTAL_COVER_TIMEOUT_MS } from './native-music-download.ts';
import type { DownloadedGeneratedMusic } from './native-music-download.ts';
import { ensureCommittedError, errorField, reject } from './native-music-errors.ts';
import type { MusicGenerationError } from './native-music-errors.ts';
import { DEFAULT_MUSIC_GEN_TIMEOUT_MS, sanitizeMusicFilename } from './native-music-request.ts';
import type { NormalizedMusicGenerationRequest } from './native-music-request.ts';
import { bestEffort } from '../best-effort.ts';
type ProtoFieldList = ReturnType<typeof parse>;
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
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    reject('NATIVE_CREDENTIAL_REQUIRED', 'Missing OAuth access token.', 503);
  }
  if (signal?.aborted) {
    reject('REQUEST_CANCELLED', 'Music generation was cancelled.', 499);
  }
  const effectiveDeadlineAt = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
  const remainingMs = () => Math.floor(effectiveDeadlineAt - now());
  if (remainingMs() <= 0) {
    reject('NATIVE_TURN_TIMEOUT', 'Music generation deadline expired before starting.', 504);
  }

  diagnostics?.setPhase('open');
  const { modeCategory, thinkingLevel, smartModelSelection } = normalizedRequest.modelSpec;
  const turn = openTurn(accessToken, {
    messages: [{ role: 'user', content: normalizedRequest.prompt }],
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat: true,
    allowNativeTools: true,
    nativeToolMode: 'music_generation',
    timeoutMs: Math.max(1, Math.min(remainingMs(), 600_000)),
    signal,
    onHeaders: () => diagnostics?.recordHeaders(),
  });

  let latestTracks: GeneratedMusicTrack[] = [];
  let latestText = '';
  let attribution: string | null = null;
  let modelDisplayName: string | null = null;
  let hadMalformedFrame = false;
  let committed = false;
  const isCommitted = (): boolean => committed;
  const hasMalformed = (): boolean => hadMalformedFrame;
  const getDisplayName = (): string | null => modelDisplayName;
  const getAttribution = (): string | null => attribution;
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
      mediaLabel: 'music',
      postCompleteGraceMs,
      postAssetIdleMs,
      diagnostics,
      onCommit: markCommitted,
      onFrame: (frameBytes) => {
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
        const detailed = decodeGeneratedMusicDetailed(fields);
        if (detailed.malformed) hadMalformedFrame = true;
        if (detailed.tracks.length > 0) {
          latestTracks = detailed.tracks;
        }
        const requestedFormat = normalizedRequest.format;
        const hasRequestedTrack = latestTracks.some((t) =>
          requestedFormat === 'mp4' ? Boolean(t.videoUrl) : Boolean(t.audioUrl),
        );
        const cleanedText = latestText.replace(MUSIC_PLACEHOLDER_RE, '').trim();
        const assetSignature = hasRequestedTrack
          ? latestTracks.map((t) => `${t.audioUrl || ''}|${t.videoUrl || ''}|${t.coverUrl || ''}`).join('\n')
          : null;
        return {
          hasAsset: hasRequestedTrack,
          assetSignature,
          ...(sawTextField ? { hasTerminalText: cleanedText.length > 0 } : {}),
          hasEvidence: detailed.hasGeneratedTrackEvidence || detailed.tracks.length > 0,
          modelCompleted,
          malformed: hadMalformedFrame,
        };
      },
    });
  } catch (err) {
    if (isCommitted()) {
      throw ensureCommittedError(err);
    }
    throw err;
  }

  if (turnResult.exitReason === 'wire_end') {
    const terminalError = classifyNativeTurnEnd(turnResult.endEvent, { signal, mediaLabel: 'music' });
    if (terminalError) {
      if (isCommitted()) {
        terminalError.generationCommitted = true;
      }
      throw terminalError;
    }
  } else if (signal?.aborted) {
    const cancelErr = fault('REQUEST_CANCELLED', 499) as MusicGenerationError;
    cancelErr.publicMessage = 'Music generation request was cancelled.';
    throw isCommitted() ? ensureCommittedError(cancelErr) : cancelErr;
  }

  if (!latestTracks.length) {
    if (hasMalformed()) {
      reject(
        'NATIVE_MUSIC_RESPONSE_INVALID',
        'Upstream Gemini response contained a malformed music-generation protobuf payload.',
        502,
        isCommitted() ? { generationCommitted: true } : null,
      );
    }
    const cleanedText = sanitizeUpstreamMessage(
      latestText.replace(MUSIC_PLACEHOLDER_RE, '').trim(),
    );
    const reason = cleanedText
      ? `Gemini did not produce music: ${cleanedText}`
      : 'Gemini completed the turn without producing a generated music track.';
    reject(
      'MUSIC_GENERATION_NO_TRACK',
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
    tracks: latestTracks,
    exitReason: turnResult.exitReason,
    wireEnded: turnResult.wireEnded,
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
  const effectiveDeadlineAt = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? deadlineAt : now() + timeoutMs;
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

    const computeDownloadBudget = (): number => {
      const left = Math.floor(effectiveDeadlineAt - now());
      if (left <= 0) {
        reject('GENERATED_MUSIC_DOWNLOAD_TIMEOUT', 'Music generation deadline expired before download completed.', 504, {
          generationCommitted: true,
        });
      }
      return Math.max(1, Math.min(left, downloadTimeoutMs));
    };

    let activeToken = accessToken;
    let refreshedOnce = false;
    const refreshDownloadTokenOnce = async (): Promise<string | null> => {
      if (refreshedOnce || typeof refreshAccessToken !== 'function' || signal?.aborted) {
        return null;
      }
      refreshedOnce = true;
      diagnostics?.setPhase('download_auth_refresh');
      try {
        const fresh = await refreshAccessToken();
        if (typeof fresh === 'string' && fresh && !/\s/.test(fresh)) {
          activeToken = fresh;
          return fresh;
        }
        return null;
      } catch (refreshErr) {
        if (signal?.aborted || errorField(refreshErr, 'code') === 'NATIVE_TURN_TIMEOUT' || errorField(refreshErr, 'code') === 'REQUEST_CANCELLED') {
          throw ensureCommittedError(refreshErr);
        }
        return null;
      }
    };

    diagnostics?.setPhase('download');
    let downloaded!: DownloadedGeneratedMusic;
    try {
      downloaded = await downloadMusic(mediaUrl, activeToken, {
        format,
        signal,
        timeoutMs: computeDownloadBudget(),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      });
    } catch (err) {
      const isDownloadAuth =
        errorField(err, 'code') === 'GENERATED_MUSIC_DOWNLOAD_AUTH' ||
        (errorField(err, 'code') === 'NATIVE_PERMISSION_OR_AUTH' && errorField(err, 'generationCommitted') === true);
      if (isDownloadAuth) {
        const freshToken = await refreshDownloadTokenOnce();
        if (!freshToken) {
          reject(
            'GENERATED_MUSIC_DOWNLOAD_FAILED',
            'Music was generated, but OAuth authorization for download failed.',
            502,
            { generationCommitted: true },
          );
        }
        diagnostics?.setPhase('download');
        try {
          downloaded = await downloadMusic(mediaUrl, freshToken, {
            format,
            signal,
            timeoutMs: computeDownloadBudget(),
            ...(maxBytes !== undefined ? { maxBytes } : {}),
          });
        } catch (retryErr) {
          if (errorField(retryErr, 'code') === 'GENERATED_MUSIC_DOWNLOAD_AUTH') {
            reject(
              'GENERATED_MUSIC_DOWNLOAD_FAILED',
              'Music was generated, but Google rejected OAuth authorization on download retry.',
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

    // Optional cover art uses a strictly bounded supplemental budget recomputed from remaining deadline
    // so slow cover downloads never consume the full deadline or discard an already-downloaded music track.
    let cover: Awaited<ReturnType<typeof downloadGeneratedImage>> | null = null;
    const coverRemainingMs = (): number => Math.floor(effectiveDeadlineAt - now());
    if (normalizedRequest.includeCover && selected.coverUrl && !signal?.aborted && coverRemainingMs() > 500) {
      const attemptCover = async (token: unknown): Promise<Awaited<ReturnType<typeof downloadGeneratedImage>> | null> => {
        const rem = coverRemainingMs();
        if (rem <= 500) return null;
        const supplementalBudget = Math.max(500, Math.min(coverTimeoutMs, Math.floor(rem / 2)));
        const coverAbort = new AbortController();
        const coverTimer = setTimeout(() => { coverAbort.abort(); }, supplementalBudget);
        coverTimer.unref();
        const onParentAbort = (): void => { coverAbort.abort(); };
        if (signal) {
          if (signal.aborted) coverAbort.abort();
          else signal.addEventListener('abort', onParentAbort, { once: true });
        }
        try {
          return await downloadCover(selected.coverUrl, token, {
            signal: coverAbort.signal,
            timeoutMs: supplementalBudget,
          });
        } finally {
          clearTimeout(coverTimer);
          signal?.removeEventListener('abort', onParentAbort);
        }
      };
      try {
        cover = await attemptCover(activeToken);
      } catch (coverErr) {
        const isCoverAuth =
          errorField(coverErr, 'code') === 'GENERATED_IMAGE_DOWNLOAD_AUTH' ||
          (errorField(coverErr, 'code') === 'NATIVE_PERMISSION_OR_AUTH' && errorField(coverErr, 'generationCommitted') === true);
        if (isCoverAuth && !signal?.aborted && coverRemainingMs() > 500) {
          let freshToken: string | null = null;
          try {
            freshToken = await refreshDownloadTokenOnce();
          } catch {
            freshToken = null;
          }
          if (freshToken && !signal?.aborted && coverRemainingMs() > 500) {
            try {
              cover = await attemptCover(freshToken);
            } catch {
              cover = null;
            }
          }
        }
        // Best-effort cover download: never discard a committed music track if cover art fails.
      }
    }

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
