/** Shared native Robin ProcessQuery stream lifecycle & phase diagnostics
 * for direct media generation turns (Nano Banana images & Lyria music).
 *
 * Mirrors NativeDirectProvider's completion/idle discipline without coupling
 * to text-splitter/tool-call logic or Veo's async GetConversationTurn polling:
 * - Single pending iterator.next() (never polls concurrently)
 * - Short post-complete grace after model `completed=true` (field 9 == 1)
 *   once downloadable asset(s) or cleaned non-placeholder refusal text exist
 * - Conservative post-asset idle watchdog reset ONLY by meaningful asset changes
 *   (repeated/duplicate/heartbeat frames never extend idle indefinitely)
 * - Records explicit exitReason ('wire_end' | 'complete_grace' | 'asset_idle')
 *   instead of forging grpcStatus=0
 * - Emits safe numeric/enum phase diagnostics (zero prompt/image/URL/account data)
 */
import { fault } from './oauth-client-defaults.ts';
import { inspectNativeToolReports } from '../../native-wire/robin-current.ts';
import type { ProtoField } from '../../native-wire/protobuf.ts';

// The public image/music alias selects the product and pool tier, not a chat model.
export function autoMediaModel(id: string, routingModel: string) {
  return Object.freeze({ id, routingModel, modeCategory: null, thinkingLevel: null, smartModelSelection: true });
}

// Stop before releasing any media or terminal text. A rejected generation may
// already have consumed quota, so never replay it on a different account.
export function checkMediaTools(
  fields: readonly ProtoField[],
  mode: string,
  markCommitted: () => void,
  hasImage: boolean = false,
): boolean {
  let reportReason: string;
  try {
    const reports = inspectNativeToolReports(fields, mode, 256, { hasImage });
    const hasField7 = fields.some((f) => f.number === 7);
    if (!hasField7 && !reports.unexpected) {
      // The only permitted typed image status is provisional analysis progress.
      // It commits this attempt but never authorizes returning analysis text.
      const requiresImage = mode === 'image_generation' && reports.events.length > 0;
      if (requiresImage) markCommitted();
      return requiresImage;
    }
    reportReason = hasField7 || reports.unexpectedToolInvocations > 0 ? 'unexpected_tool' : 'unverified_report';
  } catch (err) {
    // malformed or over-limit tool evidence is not a valid asset
    const errCode = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    reportReason = errCode === 'NATIVE_TOOL_STATUS_LIMIT' ? 'report_limit' : 'invalid_report';
  }
  markCommitted();
  throw Object.assign(fault('UNSUPPORTED_NATIVE_TOOL_REPORT', 502), {
    nativeToolTurn: true,
    nativeToolReportReason: reportReason,
  });
}
import { rejectMediaError } from './native-media-errors.ts';
import { bestEffort } from '../best-effort.ts';

export const DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS = 2_000;
export const DEFAULT_MEDIA_POST_ASSET_IDLE_MS = 15_000;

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
    const elapsed = modelCompletedAt !== null && modelCompletedAt !== undefined ? Math.max(0, nowMs - modelCompletedAt) : 0;
    return { kind: 'complete_grace', ms: Math.max(0, postCompleteGraceMs - elapsed) };
  }
  if (hasAsset) {
    if (postAssetIdleMs === null) return { kind: null, ms: null };
    const elapsed = lastAssetProgressAt !== null && lastAssetProgressAt !== undefined ? Math.max(0, nowMs - lastAssetProgressAt) : 0;
    return { kind: 'asset_idle', ms: Math.max(0, postAssetIdleMs - elapsed) };
  }
  return { kind: null, ms: null };
}

const IDLE_TIMEOUT_SENTINEL = Symbol('MEDIA_IDLE_TIMEOUT');

/** 输入：窗口值/回退/名称；输出：校验后毫秒或 null；行为：undefined 回退、null 禁用。 */
function validateIdleWindow(value: unknown, fallback: number, name: string): number | null {
  if (value === undefined) return fallback;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 600_000) {
    throw new TypeError(`Invalid ${name}`);
  }
  return value;
}

/** Consume a direct ProcessQuery media turn with bounded post-complete grace and
 * conservative post-asset idle recovery.
 */
export interface NativeMediaTurnEvent {
  type: string;
  bytes?: Buffer | undefined;
  httpStatus?: number | null | undefined;
  grpcStatus?: number | null | undefined;
  [key: string]: unknown;
}
export interface NativeMediaTurn {
  events: AsyncIterable<NativeMediaTurnEvent>;
  cancel?: (() => void) | undefined;
  [key: string]: unknown;
}
export interface MediaFrameState {
  hasEvidence?: boolean | undefined;
  hasAsset?: boolean | undefined;
  assetSignature?: string | null | undefined;
  hasTerminalText?: boolean | undefined;
  modelCompleted?: boolean | undefined;
  [key: string]: unknown;
}
export interface ConsumeNativeMediaTurnOptions {
  signal?: AbortSignal | null | undefined;
  deadlineAt?: number | null | undefined;
  now?: (() => number) | undefined;
  mediaLabel?: string | undefined;
  postCompleteGraceMs?: number | null | undefined;
  postAssetIdleMs?: number | null | undefined;
  onFrame?: ((bytes: Buffer) => MediaFrameState) | undefined;
  onCommit?: (() => void) | undefined;
}
export interface ConsumeNativeMediaTurnResult {
  endEvent: NativeMediaTurnEvent | null;
  wireEnded: boolean;
  exitReason: string;
}
type IdleTimeoutItem = { [IDLE_TIMEOUT_SENTINEL]: string };
export async function consumeNativeMediaTurn(
  turn: NativeMediaTurn,
  {
    signal,
    deadlineAt,
    now = Date.now,
    mediaLabel = 'media',
    postCompleteGraceMs = DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS,
    postAssetIdleMs = DEFAULT_MEDIA_POST_ASSET_IDLE_MS,
    onFrame,
    onCommit,
  }: ConsumeNativeMediaTurnOptions = {},
): Promise<ConsumeNativeMediaTurnResult> {
  if (typeof turn.events[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('turn.events async iterator is required');
  }
  if (typeof onFrame !== 'function') {
    throw new TypeError('onFrame callback is required');
  }
  const graceMs = validateIdleWindow(postCompleteGraceMs, DEFAULT_MEDIA_POST_COMPLETE_GRACE_MS, 'postCompleteGraceMs');
  const assetIdleMs = validateIdleWindow(postAssetIdleMs, DEFAULT_MEDIA_POST_ASSET_IDLE_MS, 'postAssetIdleMs');

  const iterator: AsyncIterator<NativeMediaTurnEvent> = turn.events[Symbol.asyncIterator]();
  let committed = false;
  let hasAsset = false;
  let hasTerminalText = false;
  let lastAssetSignature: string | null = null;
  let lastAssetProgressAt: number | null = null;
  let modelCompleted = false;
  let modelCompletedAt: number | null = null;
  let endEvent: NativeMediaTurnEvent | null = null;
  let wireEnded = false;
  let exitReason = 'wire_end';
  const isCommitted = (): boolean => committed;

  const triggerCommit = (): void => {
    if (committed) return;
    committed = true;
    if (typeof onCommit === 'function') {
      bestEffort(() => { onCommit(); });
    }
  };

  const raceNext = async (): Promise<IteratorResult<NativeMediaTurnEvent> | IdleTimeoutItem> => {
    const nowMs = now();
    const { kind: idleKind, ms: idleMs } = selectMediaIdleDeadline(
      {
        modelCompleted,
        modelCompletedAt,
        hasAsset,
        hasTerminalText,
        lastAssetProgressAt,
        postCompleteGraceMs: graceMs,
        postAssetIdleMs: assetIdleMs,
      },
      nowMs,
    );
    const remainingHardMs = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? Math.max(0, Math.floor(deadlineAt - nowMs)) : null;

    let waitKind: string | null = null;
    let waitMs: number | null = null;
    if (idleKind !== null && idleMs !== null) {
      if (remainingHardMs === null || idleMs <= remainingHardMs) {
        waitKind = idleKind;
        waitMs = idleMs;
      } else {
        waitKind = 'hard_deadline';
        waitMs = remainingHardMs;
      }
    } else if (remainingHardMs !== null) {
      waitKind = 'hard_deadline';
      waitMs = remainingHardMs;
    }

    const nextPromise = iterator.next();
    if (waitKind === null && !signal) {
      return await nextPromise;
    }
    // Suppress unhandled rejection if a timer or abort wins before turn.cancel() settles nextPromise.
    nextPromise.catch(() => {});

    const timeout: { timer: NodeJS.Timeout | null; abort: (() => void) | null } = { timer: null, abort: null };
    try {
      return await Promise.race<IteratorResult<NativeMediaTurnEvent> | IdleTimeoutItem>([
        nextPromise,
        new Promise<IteratorResult<NativeMediaTurnEvent> | IdleTimeoutItem>((resolve, reject) => {
          if (signal) {
            if (signal.aborted) {
              reject(fault('REQUEST_CANCELLED', 499));
              return;
            }
            timeout.abort = () => { reject(fault('REQUEST_CANCELLED', 499)); };
            signal.addEventListener('abort', timeout.abort, { once: true });
          }
          if (waitKind !== null && waitMs !== null) {
            timeout.timer = setTimeout(() => {
              resolve({ [IDLE_TIMEOUT_SENTINEL]: waitKind });
            }, waitMs);
          }
        }),
      ]);
    } finally {
      if (timeout.timer !== null) clearTimeout(timeout.timer);
      if (signal && timeout.abort) signal.removeEventListener('abort', timeout.abort);
    }
  };

  try {
    for (;;) {
      const item = await raceNext();
      if (IDLE_TIMEOUT_SENTINEL in item) {
        const kind = item[IDLE_TIMEOUT_SENTINEL];
        if (kind === 'hard_deadline') {
          const label = mediaLabel || 'media';
          const labelCap = label.charAt(0).toUpperCase() + label.slice(1);
          rejectMediaError(
            'NATIVE_TURN_TIMEOUT',
            `${labelCap} generation timed out.${isCommitted() ? ' Generation was committed; do not retry automatically.' : ''}`,
            504,
            isCommitted() ? { generationCommitted: true } : null,
          );
        }
        exitReason = kind;
        wireEnded = false;
        bestEffort(() => { turn.cancel?.(); });
        break;
      }
      if (item.done) break;
      const ev = item.value;
      if (ev.type === 'headers') continue;
      if (ev.type === 'frame') {
        const state = onFrame(ev.bytes as Buffer);
        if (state.hasEvidence || state.hasAsset) {
          triggerCommit();
        }
        if (state.hasAsset) {
          const sig = typeof state.assetSignature === 'string' && state.assetSignature.length
            ? state.assetSignature
            : '__asset__';
          if (!hasAsset || sig !== lastAssetSignature) {
            const becameReady = !hasAsset && !hasTerminalText;
            hasAsset = true;
            lastAssetSignature = sig;
            lastAssetProgressAt = now();
            if (modelCompleted && becameReady) {
              modelCompletedAt = lastAssetProgressAt;
            }
          }
        }
        if (typeof state.hasTerminalText === 'boolean') {
          const wasReady = hasAsset || hasTerminalText;
          hasTerminalText = state.hasTerminalText;
          if (modelCompleted && !wasReady && hasTerminalText) {
            modelCompletedAt = now();
          }
        }
        if (state.modelCompleted && !modelCompleted) {
          modelCompleted = true;
          modelCompletedAt = now();
        }
      } else if (ev.type === 'end') {
        endEvent = ev;
        wireEnded = true;
      }
    }
  } finally {
    bestEffort(() => { turn.cancel?.(); });
  }

  return {
    endEvent,
    wireEnded,
    exitReason,
  };
}
