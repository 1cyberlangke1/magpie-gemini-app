import crypto from 'node:crypto';
import { fault } from './state.ts';
import { quotaFailureCode, safeQuota } from './quota.ts';
import type { SafeQuota } from './quota.ts';
import { bestEffort } from '../best-effort.ts';

/** 输入：账户列表与刷新回调；输出：作业快照；行为：只读刷新不改账户。 */
export interface QuotaRefreshAccountLike {
  id: string;
  enabled?: boolean | undefined;
  authenticationStatus?: string;
  [key: string]: unknown;
}
export interface QuotaRefreshAccountStore {
  list: () => QuotaRefreshAccountLike[];
  refreshQuota?: ((id: string, options: { signal: AbortSignal }) => Promise<{ status?: unknown; refreshSkippedReason?: unknown }>) | undefined;
}
export interface QuotaRefreshResultEntry {
  accountId: string;
  status: string;
  reason: string | null;
  quota?: SafeQuota;
}
export interface QuotaRefreshJobRecord {
  id: string;
  status: string;
  trigger: string;
  startedAt: string;
  finishedAt: string | null;
  finishedMs: number | null;
  reason: string | null;
  results: QuotaRefreshResultEntry[];
  controller: AbortController;
  promise: Promise<void> | null;
}
export interface QuotaRefreshJobSnapshot {
  id: string;
  status: string;
  trigger: string;
  total: number;
  completed: number;
  updated: number;
  missing: number;
  failed: number;
  skipped: number;
  startedAt: string;
  finishedAt: string | null;
  reason: string | null;
  results: QuotaRefreshResultEntry[];
}
export interface QuotaRefreshJobsOptions {
  onComplete?: ((snapshot: QuotaRefreshJobSnapshot) => void) | undefined;
  now?: (() => number) | undefined;
  concurrency?: number | undefined;
  timeoutMs?: number | undefined;
  retentionMs?: number | undefined;
  maxJobs?: number | undefined;
}

// Read-only operator jobs. At most one active batch, two workers, no model
// inference, automatic retries, account changes or quota-reset assumptions.
export class QuotaRefreshJobs {
  accounts: QuotaRefreshAccountStore;
  onComplete: (snapshot: QuotaRefreshJobSnapshot) => void;
  now: () => number;
  concurrency: number;
  timeoutMs: number;
  retentionMs: number;
  maxJobs: number;
  jobs: Map<string, QuotaRefreshJobRecord>;
  active: QuotaRefreshJobRecord | null;
  closed: boolean;
  constructor(accounts: QuotaRefreshAccountStore, { onComplete = () => {}, now = Date.now,
    concurrency = 2, timeoutMs = 120000, retentionMs = 600000, maxJobs = 16 }: QuotaRefreshJobsOptions = {}) {
    if (typeof accounts.list !== 'function') throw new TypeError('accounts required');
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 2) throw new TypeError('invalid quota concurrency');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new TypeError('invalid quota deadline');
    this.accounts = accounts; this.onComplete = onComplete; this.now = now;
    if (!Number.isInteger(retentionMs) || retentionMs < 1 || retentionMs > 3600000 || !Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 64) throw new TypeError('invalid quota retention');
    this.concurrency = concurrency; this.timeoutMs = timeoutMs; this.retentionMs = retentionMs; this.maxJobs = maxJobs;
    this.jobs = new Map(); this.active = null; this.closed = false;
  }
  snapshot(job: QuotaRefreshJobRecord): QuotaRefreshJobSnapshot {
    const results: QuotaRefreshResultEntry[] = job.results.map(result => ({ ...result, ...(result.quota ? { quota: safeQuota(result.quota) } : {}) }));
    const count = (status: string): number => results.filter(result => result.status === status).length;
    const updated = count('updated'), missing = count('missing'), failed = count('failed'), skipped = count('skipped');
    return { id: job.id, status: job.status, trigger: job.trigger, total: results.length,
      completed: updated + missing + failed + skipped, updated, missing, failed, skipped,
      startedAt: job.startedAt, finishedAt: job.finishedAt, reason: job.reason, results };
  }
  prune(reserveSlot: boolean = false): void {
    for (const [id, job] of this.jobs) if (job.status !== 'running' && this.now() - (job.finishedMs ?? 0) >= this.retentionMs) this.jobs.delete(id);
    while (reserveSlot && this.jobs.size >= this.maxJobs) {
      const entry = [...this.jobs].find(([, job]) => job.status !== 'running');
      if (!entry) break;
      this.jobs.delete(entry[0]);
    }
  }
  start({ trigger = 'manual' }: { trigger?: string | undefined } = {}): { job: QuotaRefreshJobSnapshot; reused: boolean } {
    if (!['manual', 'auto'].includes(trigger)) throw fault('INVALID_QUOTA_REFRESH_TRIGGER');
    if (this.closed) throw fault('QUOTA_CANCELLED', 503);
    if (typeof this.accounts.refreshQuota !== 'function') throw fault('QUOTA_REFRESH_UNAVAILABLE', 503);
    this.prune(true);
    if (this.active?.status === 'running') return { job: this.snapshot(this.active), reused: true };
    const job: QuotaRefreshJobRecord = { id: 'quota_refresh_' + crypto.randomUUID(), status: 'running', trigger,
      startedAt: new Date(this.now()).toISOString(), finishedAt: null, finishedMs: null, reason: null,
      results: this.accounts.list().map(account => ({ accountId: account.id, status: 'queued', reason: null })), controller: new AbortController(), promise: null };
    this.active = job; this.jobs.set(job.id, job);
    job.promise = Promise.resolve().then(() => this.run(job)); job.promise.catch(() => {});
    return { job: this.snapshot(job), reused: false };
  }
  get(id: string): QuotaRefreshJobSnapshot {
    this.prune(); const job = this.jobs.get(id);
    if (!job) throw fault('QUOTA_REFRESH_JOB_NOT_FOUND', 404);
    return this.snapshot(job);
  }
  summary(): { running: boolean; jobId: string | null } { return { running: this.active?.status === 'running', jobId: this.active?.status === 'running' ? this.active.id : null }; }
  async run(job: QuotaRefreshJobRecord): Promise<void> {
    const refreshQuota = this.accounts.refreshQuota?.bind(this.accounts);
    if (typeof refreshQuota !== 'function') throw fault('QUOTA_REFRESH_UNAVAILABLE', 503);
    let next = 0;
    const abortReason = (): string => job.reason || 'QUOTA_CANCELLED';
    const jobAborted = (): boolean => job.controller.signal.aborted;
    let rejectAbort: (reason?: unknown) => void = () => undefined;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; }); aborted.catch(() => {});
    const onAbort = (): void => { rejectAbort(fault(abortReason(), job.reason === 'QUOTA_TIMEOUT' ? 504 : 499)); };
    job.controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { job.reason = 'QUOTA_TIMEOUT'; job.controller.abort(); }, this.timeoutMs); timer.unref();
    if (jobAborted()) onAbort();
    const worker = async (): Promise<void> => {
      while (next < job.results.length && !jobAborted()) {
        const result = job.results[next++];
        if (!result) continue;
        const account = this.accounts.list().find(account => account.id === result.accountId);
        let reason: string | null = !account ? 'ACCOUNT_NOT_FOUND' : !account.enabled ? 'ACCOUNT_DISABLED'
          : account.authenticationStatus !== 'signed_in' ? 'ACCOUNT_LOGIN_REQUIRED' : null;
        if (reason) { result.status = 'skipped'; result.reason = reason; continue; }
        result.status = 'running';
        try {
          const quota = await Promise.race([refreshQuota(result.accountId, { signal: job.controller.signal }), aborted]);
          if (jobAborted()) throw fault(abortReason(), 499);
          result.quota = safeQuota(quota);
          result.status = quota.refreshSkippedReason === 'QUOTA_SNAPSHOT_NEWER' ? 'skipped'
            : quota.status === 'ok' && result.quota.usageRows.some(row => Number.isFinite(row.providerPercent)) ? 'updated' : 'missing';
          result.reason = quota.refreshSkippedReason === 'QUOTA_SNAPSHOT_NEWER' ? 'QUOTA_SNAPSHOT_NEWER' : null;
        } catch (error) {
          reason = jobAborted() ? abortReason() : quotaFailureCode(error);
          result.status = reason === 'QUOTA_REFRESH_THROTTLED' ? 'skipped' : 'failed'; result.reason = reason;
        }
      }
    };
    try { await Promise.all(Array.from({ length: Math.min(this.concurrency, Math.max(1, job.results.length)) }, worker)); }
    catch { job.reason ||= 'QUOTA_REFRESH_FAILED'; }
    finally {
      clearTimeout(timer); job.controller.signal.removeEventListener('abort', onAbort);
      for (const result of job.results) if (['queued', 'running'].includes(result.status)) { result.status = 'failed'; result.reason = abortReason(); }
      job.status = job.controller.signal.aborted ? 'cancelled' : 'completed';
      const finishedMs = this.now(); job.finishedMs = finishedMs; job.finishedAt = new Date(finishedMs).toISOString();
      if (this.active === job) this.active = null;
      bestEffort(() => { this.onComplete(this.snapshot(job)); });
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    const running = [...this.jobs.values()].filter(job => job.status === 'running');
    for (const job of running) { job.reason = 'QUOTA_CANCELLED'; job.controller.abort(); }
    await Promise.allSettled(running.map(job => job.promise as Promise<void>));
  }
}
