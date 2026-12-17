/** Native media turn phase diagnostics and pure idle-deadline selection.
 * Safe, non-sensitive timing/phase data only: zero prompt, image, URL or
 * account data. Split from native-media-turn.ts by responsibility: this
 * module owns diagnostics state and deadline arithmetic; the turn module
 * owns stream consumption.
 */
export const DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS = 2_000;
export const DEFAULT_MEDIA_POST_ASSET_IDLE_MS = 15_000;

const ALLOWED_PHASES = new Set([
  'init',
  'auth',
  'upload',
  'open',
  'pre_frame',
  'generating',
  'post_asset',
  'post_complete',
  'download',
  'download_auth_refresh',
]);

/** Safe, non-sensitive timing and phase tracker for native media generation attempts. */
export interface MediaDiagnosticsSnapshot {
  phase: string;
  elapsedMs: number;
  uploadMs?: number;
  headersMs?: number;
  firstFrameMs?: number;
  firstAssetMs?: number;
  modelCompletedMs?: number;
  frameCount: number;
  modelCompleted: boolean;
  wireEnded: boolean;
  exitReason?: string;
  generationCommitted: boolean;
}
export interface MediaDiagnostics {
  setPhase(next: string): void;
  startUpload(): void;
  finishUpload(): void;
  recordHeaders(): void;
  recordFrame(): void;
  recordAsset(): void;
  recordModelCompleted(): void;
  recordWireEnd(): void;
  recordExitReason(reason: string): void;
  markCommitted(): void;
  snapshot(): MediaDiagnosticsSnapshot;
}
export function createMediaDiagnostics({ now = Date.now }: { now?: (() => number) | undefined } = {}): MediaDiagnostics {
  const startedAt = now();
  let phase = 'init';
  let uploadStartedAt: number | null = null;
  let uploadMs: number | null = null;
  let headersMs: number | null = null;
  let firstFrameMs: number | null = null;
  let firstAssetMs: number | null = null;
  let modelCompletedMs: number | null = null;
  let frameCount = 0;
  let modelCompleted = false;
  let wireEnded = false;
  let exitReason: string | null = null;
  let generationCommitted = false;

  const elapsed = (): number => Math.max(0, Math.round(now() - startedAt));

  return {
    setPhase(next) {
      if (ALLOWED_PHASES.has(next)) phase = next;
    },
    startUpload() {
      phase = 'upload';
      uploadStartedAt = now();
    },
    finishUpload() {
      if (uploadStartedAt !== null) {
        uploadMs = Math.max(0, Math.round(now() - uploadStartedAt));
      }
    },
    recordHeaders() {
      if (headersMs === null) headersMs = elapsed();
      if (phase === 'open') phase = 'pre_frame';
    },
    recordFrame() {
      frameCount++;
      if (firstFrameMs === null) firstFrameMs = elapsed();
      if (phase === 'open' || phase === 'pre_frame') phase = 'generating';
    },
    recordAsset() {
      if (firstAssetMs === null) firstAssetMs = elapsed();
      if (phase !== 'post_complete' && phase !== 'download' && phase !== 'download_auth_refresh') {
        phase = 'post_asset';
      }
    },
    recordModelCompleted() {
      if (!modelCompleted) {
        modelCompleted = true;
        modelCompletedMs = elapsed();
      }
      if (phase !== 'download' && phase !== 'download_auth_refresh') {
        phase = 'post_complete';
      }
    },
    recordWireEnd() {
      wireEnded = true;
    },
    recordExitReason(reason) {
      exitReason = reason;
    },
    markCommitted() {
      generationCommitted = true;
    },
    snapshot() {
      return {
        phase,
        elapsedMs: elapsed(),
        ...(uploadMs !== null ? { uploadMs } : {}),
        ...(headersMs !== null ? { headersMs } : {}),
        ...(firstFrameMs !== null ? { firstFrameMs } : {}),
        ...(firstAssetMs !== null ? { firstAssetMs } : {}),
        ...(modelCompletedMs !== null ? { modelCompletedMs } : {}),
        frameCount,
        modelCompleted,
        wireEnded,
        ...(exitReason ? { exitReason } : {}),
        generationCommitted,
      };
    },
  };
}

/** Build a descriptive, non-sensitive publicMessage for a deadline timeout using phase diagnostics. */
export function formatMediaTimeoutMessage(mediaLabel: string | null | undefined, diag: MediaDiagnosticsSnapshot | null | undefined): string {
  const label = mediaLabel || 'media';
  const labelCap = label.charAt(0).toUpperCase() + label.slice(1);
  const elapsedSec = diag && Number.isFinite(diag.elapsedMs)
    ? `${(diag.elapsedMs / 1000).toFixed(1)}s`
    : null;
  const timingSuffix = elapsedSec ? ` after ${elapsedSec}` : '';
  const committedNote = diag?.generationCommitted
    ? ' Generation was committed; do not retry automatically.'
    : '';
  switch (diag?.phase) {
    case 'auth':
      return `${labelCap} generation timed out while refreshing OAuth credentials${timingSuffix}.`;
    case 'upload':
      return `${labelCap} generation timed out while uploading reference image(s)${timingSuffix}.`;
    case 'open':
      return `${labelCap} generation timed out waiting for upstream response headers${timingSuffix}.`;
    case 'pre_frame':
      return `${labelCap} generation timed out waiting for the first upstream response frame${timingSuffix}.`;
    case 'generating': {
      const framesNote = Number.isInteger(diag.frameCount) && diag.frameCount > 0
        ? ` (${String(diag.frameCount)} frame${diag.frameCount === 1 ? '' : 's'} received)`
        : '';
      return `${labelCap} generation timed out waiting for upstream ${label} output${timingSuffix}${framesNote}.${committedNote}`;
    }
    case 'post_asset':
    case 'post_complete':
      return `${labelCap} generation timed out waiting for upstream stream completion after receiving output${timingSuffix}.${committedNote}`;
    case 'download':
    case 'download_auth_refresh':
      return `${labelCap} generation timed out while downloading the generated ${label}${timingSuffix}.${committedNote}`;
    default:
      return `${labelCap} generation timed out${timingSuffix}.${committedNote}`;
  }
}

/** Pure idle deadline selector for consumeNativeMediaTurn(). */
export interface MediaIdleDeadlineState {
  modelCompleted: boolean;
  modelCompletedAt: number | null | undefined;
  hasAsset: boolean;
  hasTerminalText: boolean;
  lastAssetProgressAt: number | null | undefined;
  postCompleteGraceMs: number | null;
  postAssetIdleMs: number | null;
}
export interface MediaIdleDeadline { kind: string | null; ms: number | null }
export function selectMediaIdleDeadline(
  {
    modelCompleted,
    modelCompletedAt,
    hasAsset,
    hasTerminalText,
    lastAssetProgressAt,
    postCompleteGraceMs,
    postAssetIdleMs,
  }: MediaIdleDeadlineState,
  nowMs: number,
): MediaIdleDeadline {
  if (modelCompleted && (hasAsset || hasTerminalText)) {
    if (postCompleteGraceMs === null) return { kind: null, ms: null };
    const elapsed = modelCompletedAt !== null && modelCompletedAt !== undefined
      ? Math.max(0, nowMs - modelCompletedAt)
      : 0;
    return { kind: 'complete_grace', ms: Math.max(0, postCompleteGraceMs - elapsed) };
  }
  if (hasAsset) {
    if (postAssetIdleMs === null) return { kind: null, ms: null };
    const elapsed = lastAssetProgressAt !== null && lastAssetProgressAt !== undefined
      ? Math.max(0, nowMs - lastAssetProgressAt)
      : 0;
    return { kind: 'asset_idle', ms: Math.max(0, postAssetIdleMs - elapsed) };
  }
  return { kind: null, ms: null };
}
