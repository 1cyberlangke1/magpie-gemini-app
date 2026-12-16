// Pure retry/failover planning for account attempts (input: failure + ledger/policy; output: RetryDecision).
// Kept separate from AccountPool bookkeeping so budget decisions stay testable in isolation.
import { TOOL_ERRORS } from './automatic-recovery.ts';
import { isProviderRejection } from './provider-state.ts';
import { isTransientQuotaDowngrade } from './quota-failover.ts';
import type { NativeEvidenceView } from './output-recovery.ts';

const SAME_ACCOUNT_RECOVERY_KINDS = new Set([
  "transport",
  "empty_response",
  "provider_soft_error",
  "tool_protocol",
  "structured_output",
  "incomplete_response",
]);

export interface PoolErrorView {
  code?: unknown;
  status?: unknown;
  grpcStatus?: unknown;
  responseStarted?: unknown;
  generationCommitted?: unknown;
  shortOutput?: unknown;
  toolProtocolReason?: unknown;
  postToolIdleStall?: unknown;
  postOutputIdleStall?: unknown;
  partialResult?: unknown;
  nativeEvidence?: (NativeEvidenceView & { toolProtocolReason?: unknown }) | null | undefined;
  [key: string]: unknown;
}

export interface RetryFailureView {
  error: PoolErrorView | null | undefined;
  kind: string;
  rawAutomaticKind?: string | null | undefined;
  verifiedEmpty?: boolean | undefined;
  explicitQuota?: boolean | undefined;
  transientQuotaDowngrade?: boolean | undefined;
}

export interface RetryLedgerView {
  attempt: number;
  maxAttempts: number;
  quotaFailures: number;
  emptyRecoveries: number;
  shortOutputRecoveries: number;
  toolProtocolRecoveries: number;
  sameAccountRetries: number;
  downgradeBackoffRetries?: number | undefined;
  triedCount: number;
}

export interface RetryPolicyView {
  allowFailover?: boolean | undefined;
  allowQuotaFailover?: boolean | undefined;
  allowEmptyResponseFailover?: boolean | undefined;
  allowAutomaticRecovery?: boolean | undefined;
  sameAccountRetryDelayMs?: number | undefined;
  downgradeBackoffRetries?: number | undefined;
  downgradeBackoffScheduleMs?: readonly number[] | undefined;
  downgradeBackoffJitter?: number | undefined;
  random?: (() => number) | undefined;
}

export interface RetryBudgetDelta {
  quotaFailures: number;
  emptyRecoveries: number;
  shortOutputRecoveries: number;
  toolProtocolRecoveries: number;
  downgradeBackoffRetries: number;
}

export interface RetryMetadataView {
  reason: string;
  quotaFailover: boolean | undefined;
  quotaDowngradeBackoff: boolean;
  emptyRecovery: boolean | undefined;
  shortOutputRecovery: boolean | undefined;
  automaticRecovery: boolean;
}

export type RetryDecision =
  | { action: 'stop'; quotaFailuresDelta?: number | undefined }
  | {
      action: 'try_alternative';
      budgetDelta: RetryBudgetDelta;
      metadata: RetryMetadataView;
      nextRecoveryCode: string | undefined;
      nextRecoveryReason: string | null | undefined;
      delayMs: number;
    }
  | {
      action: 'retry_same';
      isDowngradeBackoff: boolean;
      budgetDelta: RetryBudgetDelta;
      metadata: RetryMetadataView;
      nextRecoveryCode: string | undefined;
      nextRecoveryReason: string | null | undefined;
      delayMs: number;
    };

export function classifyFailure(error: PoolErrorView | null | undefined): string {
  const code = typeof error?.code === 'string' ? error.code : "";
  if (error?.status === 429 || error?.grpcStatus === 8 || ["NATIVE_QUOTA_EXHAUSTED", "NATIVE_QUOTA_INSUFFICIENT", "NATIVE_RATE_LIMITED", "UPSTREAM_QUOTA", "QUOTA_EXHAUSTED"].includes(code)) return "quota";
  if (error?.status === 401 || error?.status === 403 || ["NATIVE_PERMISSION_OR_AUTH", "NATIVE_AUTH_REJECTED", "NATIVE_PERMISSION_REJECTED", "ACCOUNT_LOGIN_REQUIRED"].includes(code)) return "auth";
  if (code === "NATIVE_PRECONDITION_REQUIRED" || isProviderRejection(error)) return "precondition";
  if (["NATIVE_CONNECTION_FAILED", "NATIVE_STREAM_FAILED", "NATIVE_TRANSPORT_TIMEOUT", "NATIVE_IMAGE_UPLOAD_RESET", "NATIVE_IMAGE_UPLOAD_TIMEOUT", "OAUTH_REFRESH_FAILED", "UPSTREAM_UNAVAILABLE", "NATIVE_UPSTREAM_UNAVAILABLE"].includes(code)) return "transient";
  return "other";
}

export const DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS = Object.freeze([4000, 9000]);
export const MAX_DOWNGRADE_BACKOFF_RETRIES = 2;
export const DEFAULT_DOWNGRADE_BACKOFF_JITTER = 0.15;
export const MIN_DEADLINE_HEADROOM_MS = 5000;

function computeBackoffDelayMs(attemptIndex: number, scheduleMs: readonly number[], jitter: number, random: () => number = Math.random): number {
  const base = scheduleMs[Math.min(attemptIndex, scheduleMs.length - 1)] ?? 4000;
  if (!Number.isFinite(base) || base <= 0) return 0;
  if (!Number.isFinite(jitter) || jitter <= 0) return Math.round(base);
  const factor = 1 + (random() * 2 - 1) * jitter;
  return Math.max(1, Math.round(base * factor));
}

/** Pure gateway retry planner. Separates account/session bookkeeping in AccountPool
 * from budget/policy decisions while preserving overlapping retry counters. */
export function planRetry(
  failure: RetryFailureView,
  ledger: RetryLedgerView,
  policy: RetryPolicyView,
  availability: { hasAlternative: boolean },
): RetryDecision {
  const { error, kind, rawAutomaticKind, verifiedEmpty, explicitQuota, transientQuotaDowngrade = isTransientQuotaDowngrade(error) as boolean } = failure;
  if (error?.responseStarted === true || error?.generationCommitted === true) return { action: 'stop' };
  const isToolError = typeof error?.code === 'string' && TOOL_ERRORS.has(error.code);
  const toolProtocolCapped = isToolError && ledger.toolProtocolRecoveries >= 2;
  const automaticKind = policy.allowAutomaticRecovery && !(toolProtocolCapped && rawAutomaticKind === 'tool_protocol')
    ? rawAutomaticKind
    : null;
  const quotaRetry = (policy.allowQuotaFailover || policy.allowAutomaticRecovery) && explicitQuota;
  const rawDowngradeBackoffRetries = policy.downgradeBackoffRetries;
  const downgradeBackoffLimit = Number.isInteger(rawDowngradeBackoffRetries) && (rawDowngradeBackoffRetries as number) > 0
    ? Math.min(MAX_DOWNGRADE_BACKOFF_RETRIES, rawDowngradeBackoffRetries as number)
    : 0;
  const usedDowngradeBackoffs = ledger.downgradeBackoffRetries ?? 0;
  const downgradeBackoff =
    policy.allowFailover !== false &&
    downgradeBackoffLimit > 0 &&
    transientQuotaDowngrade &&
    usedDowngradeBackoffs < downgradeBackoffLimit;
  const emptyRetry = policy.allowEmptyResponseFailover && verifiedEmpty && ledger.emptyRecoveries === 0;
  // A turn interrupted before showing usable output may be replaced once without splicing,
  // except on terminal refusal/auth/precondition/downgrade or unpermitted quota failures.
  const quotaAllowed = policy.allowFailover || policy.allowQuotaFailover || policy.allowAutomaticRecovery;
  const shortOutputRetry =
    !toolProtocolCapped &&
    error?.shortOutput === true &&
    error?.code !== 'NATIVE_RESPONSE_REFUSED' &&
    error?.code !== 'MODEL_DOWNGRADE_REJECTED' &&
    kind !== 'auth' &&
    kind !== 'precondition' &&
    (kind !== 'quota' || quotaAllowed) &&
    ledger.shortOutputRecoveries === 0;
  const generalRetry = policy.allowFailover && ['quota', 'transient'].includes(kind) && ledger.attempt + 1 < 3;
  const quotaFailuresDelta = quotaRetry ? 1 : 0;
  const downgradeBackoffDelta = downgradeBackoff && !availability.hasAlternative ? 1 : 0;
  if (
    !(automaticKind || quotaRetry || emptyRetry || generalRetry || shortOutputRetry || downgradeBackoff) ||
    ledger.attempt + 1 >= ledger.maxAttempts + ledger.quotaFailures + quotaFailuresDelta + usedDowngradeBackoffs + downgradeBackoffDelta
  ) {
    return { action: 'stop', quotaFailuresDelta };
  }
  const budgetDelta = {
    quotaFailures: quotaFailuresDelta,
    emptyRecoveries: emptyRetry ? 1 : 0,
    shortOutputRecoveries: shortOutputRetry ? 1 : 0,
    toolProtocolRecoveries: (automaticKind === 'tool_protocol' || (isToolError && shortOutputRetry)) ? 1 : 0,
    downgradeBackoffRetries: downgradeBackoffDelta,
  };
  const reason = automaticKind ?? (emptyRetry ? 'empty_response' : shortOutputRetry ? 'short_output' : (downgradeBackoff && !availability.hasAlternative ? 'quota_downgrade_backoff' : kind));
  const nextRecoveryCode = (automaticKind === 'tool_protocol' || automaticKind === 'structured_output') ? error?.code as string | undefined : undefined;
  const nextRecoveryReason = (automaticKind === 'tool_protocol' || automaticKind === 'structured_output')
    ? (error?.toolProtocolReason ?? error?.nativeEvidence?.toolProtocolReason ?? null) as string | null
    : undefined;
  const metadata = {
    reason,
    quotaFailover: quotaRetry,
    quotaDowngradeBackoff: downgradeBackoff && !availability.hasAlternative,
    emptyRecovery: emptyRetry,
    shortOutputRecovery: shortOutputRetry,
    automaticRecovery: Boolean(automaticKind),
  };
  if (availability.hasAlternative) {
    return { action: 'try_alternative', budgetDelta, metadata, nextRecoveryCode, nextRecoveryReason, delayMs: 0 };
  }
  if (downgradeBackoff) {
    const schedule = Array.isArray(policy.downgradeBackoffScheduleMs) && policy.downgradeBackoffScheduleMs.length > 0
      ? policy.downgradeBackoffScheduleMs
      : DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS;
    const jitter = Number.isFinite(policy.downgradeBackoffJitter)
      ? policy.downgradeBackoffJitter as number
      : DEFAULT_DOWNGRADE_BACKOFF_JITTER;
    const delayMs = computeBackoffDelayMs(usedDowngradeBackoffs, schedule, jitter, policy.random ?? Math.random);
    return {
      action: 'retry_same',
      isDowngradeBackoff: true,
      budgetDelta,
      metadata,
      nextRecoveryCode,
      nextRecoveryReason,
      delayMs,
    };
  }
  const canRetrySameAccount =
    policy.allowAutomaticRecovery &&
    ledger.triedCount === 1 &&
    ledger.sameAccountRetries < 1 &&
    ((automaticKind !== null && automaticKind !== undefined && SAME_ACCOUNT_RECOVERY_KINDS.has(automaticKind)) || shortOutputRetry);
  if (!canRetrySameAccount) {
    return { action: 'stop', quotaFailuresDelta };
  }
  const delayMs = automaticKind === 'transport' && typeof policy.sameAccountRetryDelayMs === 'number' && policy.sameAccountRetryDelayMs > 0
    ? policy.sameAccountRetryDelayMs
    : 0;
  return { action: 'retry_same', isDowngradeBackoff: false, budgetDelta, metadata, nextRecoveryCode, nextRecoveryReason, delayMs };
}
