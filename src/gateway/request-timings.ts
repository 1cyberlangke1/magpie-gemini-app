import { performance } from 'node:perf_hooks';

export const MAX_TIMING_ATTEMPTS = 16;

/** 输入：起止单调时钟读数；输出：非负毫秒差；行为：四舍五入并下限 0。 */
const elapsedMs = (start: number, end: number): number => Math.max(0, Math.round(end - start));
export interface TimingAttemptSnapshot {
  attempt: number;
  startedAtMs: number;
  durationMs: number | null;
  imageDownloadMs: number | null;
  imageUploadMs: number | null;
  openToHeadersMs: number | null;
  firstVerifiedTextMs: number | null;
  firstPublishedTextMs: number | null;
  blobRetries: number;
  outcome: string | null;
}
export interface TimingAttemptObserver {
  imageDownload(durationMs: number): void;
  imageUpload(durationMs: number): void;
  blobRetry(): void;
  openStart(): () => void;
  headers(): void;
  firstVerifiedText(): void;
  _markPublished(now: number): void;
  finish(ok: boolean): void;
}
export interface RequestTimingsSnapshot {
  totalMs: number;
  imageDownloadMs: number | null;
  imageUploadMs: number | null;
  openToHeadersMs: number | null;
  firstVerifiedTextMs: number | null;
  firstPublishedTextMs: number | null;
  attempts: TimingAttemptSnapshot[];
  omittedAttempts?: number;
}
export interface RequestTimings {
  startAttempt(): TimingAttemptObserver;
  markFirstPublishedText(): void;
  snapshot(): RequestTimingsSnapshot;
}
export interface CreateRequestTimingsOptions {
  monotonic?: (() => number) | undefined;
}

/**
 * Per-request monotonic latency telemetry (zero prompt/reply/PII/URL/identity).
 * Distinguishes logical request timings from physical upstream attempts.
 * - imageUploadMs covers total image attachment resolution (blob-cache SHA-256 lookup
 *   plus any upstream upload) whenever images are present (null for text-only turns).
 * - firstPublishedTextMs reflects server-side res.write() acceptance (not drain or
 *   client render), and excludes SSE headers, keepalive comments, role chunks, and tool calls.
 *   Note: attempts[i].firstPublishedTextMs only records mid-attempt streaming writes (null for
 *   buffered turns or < PREFIX_BYTES streams flushed in delivery.complete()); top-level
 *   firstPublishedTextMs covers both.
 */
/** 输入：可选单调时钟；输出：请求计时器；行为：仅记录数值时刻，不保留内容。 */
export function createRequestTimings({ monotonic = () => performance.now() }: CreateRequestTimingsOptions = {}): RequestTimings {
  const requestStart = monotonic();
  let firstVerifiedTextAt: number | null = null;
  let firstPublishedTextAt: number | null = null;
  let totalImageDownloadMs: number | null = null;
  let totalImageUploadMs: number | null = null;
  let lastOpenToHeadersMs: number | null = null;
  const attempts: TimingAttemptSnapshot[] = [];
  let omittedAttempts = 0;
  let activeAttempt: TimingAttemptObserver | null = null;

  const addDuration = (current: number | null, delta: number): number => (current === null ? delta : current + delta);

  return {
    startAttempt() {
      const startedAt = monotonic();
      const entry: TimingAttemptSnapshot = {
        attempt: attempts.length + omittedAttempts + 1,
        startedAtMs: elapsedMs(requestStart, startedAt),
        durationMs: null,
        imageDownloadMs: null,
        imageUploadMs: null,
        openToHeadersMs: null,
        firstVerifiedTextMs: null,
        firstPublishedTextMs: null,
        blobRetries: 0,
        outcome: null,
      };
      if (attempts.length < MAX_TIMING_ATTEMPTS) attempts.push(entry);
      else omittedAttempts++;

      let currentOpenSeq = 0;
      let currentHeadersMarker: (() => void) | null = null;
      let settled = false;

      const attemptObserver: TimingAttemptObserver = {
        imageDownload(durationMs) {
          if (settled || !Number.isFinite(durationMs) || durationMs < 0) return;
          const rounded = Math.round(durationMs);
          entry.imageDownloadMs = addDuration(entry.imageDownloadMs, rounded);
          totalImageDownloadMs = addDuration(totalImageDownloadMs, rounded);
        },
        imageUpload(durationMs) {
          if (settled || !Number.isFinite(durationMs) || durationMs < 0) return;
          const rounded = Math.round(durationMs);
          entry.imageUploadMs = addDuration(entry.imageUploadMs, rounded);
          totalImageUploadMs = addDuration(totalImageUploadMs, rounded);
        },
        blobRetry() {
          if (settled) return;
          entry.blobRetries++;
        },
        openStart() {
          if (settled) return () => {};
          const seq = ++currentOpenSeq;
          const openAt = monotonic();
          let fired = false;
          const markHeaders = () => {
            if (settled || fired || seq !== currentOpenSeq) return;
            fired = true;
            const delta = elapsedMs(openAt, monotonic());
            entry.openToHeadersMs = delta;
            lastOpenToHeadersMs = delta;
          };
          currentHeadersMarker = markHeaders;
          return markHeaders;
        },
        headers() {
          currentHeadersMarker?.();
        },
        firstVerifiedText() {
          if (settled) return;
          const now = monotonic();
          if (entry.firstVerifiedTextMs === null) {
            entry.firstVerifiedTextMs = elapsedMs(startedAt, now);
          }
          if (firstVerifiedTextAt === null) {
            firstVerifiedTextAt = now;
          }
        },
        _markPublished(now) {
          if (settled) return;
          if (entry.firstPublishedTextMs === null) {
            entry.firstPublishedTextMs = elapsedMs(startedAt, now);
          }
        },
        finish(ok) {
          if (settled) return;
          settled = true;
          currentHeadersMarker = null;
          entry.durationMs = elapsedMs(startedAt, monotonic());
          entry.outcome = ok ? 'ok' : 'error';
          if (activeAttempt === attemptObserver) activeAttempt = null;
        },
      };
      activeAttempt = attemptObserver;
      return attemptObserver;
    },
    markFirstPublishedText() {
      const now = monotonic();
      if (firstPublishedTextAt === null) {
        firstPublishedTextAt = now;
      }
      activeAttempt?._markPublished(now);
    },
    snapshot() {
      const now = monotonic();
      return {
        totalMs: elapsedMs(requestStart, now),
        imageDownloadMs: totalImageDownloadMs,
        imageUploadMs: totalImageUploadMs,
        openToHeadersMs: lastOpenToHeadersMs,
        firstVerifiedTextMs: firstVerifiedTextAt === null ? null : elapsedMs(requestStart, firstVerifiedTextAt),
        firstPublishedTextMs: firstPublishedTextAt === null ? null : elapsedMs(requestStart, firstPublishedTextAt),
        attempts: attempts.map(a => ({ ...a })),
        ...(omittedAttempts > 0 ? { omittedAttempts } : {}),
      };
    },
  };
}
