import crypto from "node:crypto";
import { fault } from "./state.ts";
import { normalizeRoutingAccountIds } from './routing-policy.ts';
import { isExplicitQuotaFailure, isTransientQuotaDowngrade } from './quota-failover.ts';
import { isVerifiedEmptyResponse } from './output-recovery.ts';
import { automaticRecoveryKind } from './automatic-recovery.ts';
import { ACCOUNT_MODELS, isConfirmedFreeSubscription, modelRoutingAllowed } from "./provider-state.ts";
import { canonicalModel } from "../openai-contract.ts";
import { ModelTelemetry, type TelemetrySnapshot } from "./model-telemetry.ts";
import type { ProviderAccountView, ProviderModelState } from "./provider-state.ts";
import { AccountPacer } from './pool-pacing.ts';
import {
  classifyFailure,
  planRetry,
  DEFAULT_DOWNGRADE_BACKOFF_JITTER,
  DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS,
  MAX_DOWNGRADE_BACKOFF_RETRIES,
  MIN_DEADLINE_HEADROOM_MS,
  type PoolErrorView,
} from './pool-retry.ts';

export {
  classifyFailure,
  planRetry,
  DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS,
  MAX_DOWNGRADE_BACKOFF_RETRIES,
} from './pool-retry.ts';
export type {
  PoolErrorView,
  RetryFailureView,
  RetryLedgerView,
  RetryPolicyView,
  RetryBudgetDelta,
  RetryMetadataView,
  RetryDecision,
} from './pool-retry.ts';

const keyOf = (owner: string, id: string): string => crypto.createHash("sha256").update(owner + "\0" + id).digest("hex");
function sleepWithAbort(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(fault("REQUEST_CANCELLED", 499));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(fault("REQUEST_CANCELLED", 499));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
export interface PoolAccountView extends ProviderAccountView {
  id: string;
  enabled?: boolean | undefined;
  status: string;
  authenticationStatus?: string | undefined;
  modelStates?: Record<string, ProviderModelState | undefined> | undefined;
  [key: string]: unknown;
}

export interface PoolAccountSource {
  list(): PoolAccountView[];
  invalidate?(id: string): void;
}

export interface PoolSettingsView {
  maxSessions: number;
  sessionTtlMs: number;
  [key: string]: unknown;
}

export interface AccountRuntimeStat {
  inFlight: number;
  requests: number;
  failures: number;
  lastUsedAt: number | null;
}

export interface PoolSession {
  id: string;
  owner: string;
  accountId: string | null;
  model: string | null;
  lastFailure: { accountId: string; model: string; kind: string } | null;
  turns: number;
  lastUsedAt: number;
  inFlight: boolean;
  activeRequests: number;
  requestSequence: number;
  outcomeSequence: number;
}

export interface FailoverEvent {
  at: number;
  sessionId: string;
  from: string;
  to: string;
  reason: string;
}

export interface EligibilityOptions {
  excludeConfirmedFree?: boolean | undefined;
}

export interface SelectionHintView {
  preferredAccountId?: string | null | undefined;
  avoidAccountId?: string | null | undefined;
}

export type SlotReservation = {
  accountId: string;
  model: string;
  adopt(): boolean;
  release(): void;
};

export interface PoolRunReservation {
  accountId: string;
  adopt(): boolean;
  release(): void;
}

export interface AccountPoolOptions {
  settings?: (() => PoolSettingsView) | undefined;
  now?: (() => number) | undefined;
  allowFailover?: boolean | undefined;
  allowQuotaFailover?: boolean | undefined;
  allowEmptyResponseFailover?: boolean | undefined;
  allowAutomaticRecovery?: boolean | undefined;
  sameAccountRetryDelayMs?: number | undefined;
  downgradeBackoffRetries?: number | undefined;
  getDowngradeBackoffRetries?: (() => number) | null | undefined;
  downgradeBackoffScheduleMs?: readonly number[] | undefined;
  downgradeBackoffJitter?: number | undefined;
  random?: (() => number) | undefined;
  routingAccountIds?: unknown;
  onFailover?: ((event: FailoverEvent) => void) | undefined;
  onCapacityChange?: (() => void) | undefined;
}

export interface PoolExecuteContext {
  owner: string;
  sessionId: string | null;
  responseSessionId?: string | undefined;
  signal?: AbortSignal | null | undefined;
  failover: boolean;
  failoverReason?: string | null | undefined;
  recoveryCode?: string | null | undefined;
  recoveryReason?: string | null | undefined;
  accountTest?: boolean | undefined;
}

export type PoolExecuteFn = (accountId: string, context: PoolExecuteContext) => Promise<unknown> | unknown;

export interface PoolRunResult {
  result: unknown;
  accountId: string;
  sessionId: string;
}

export interface PoolRunParams {
  owner: string;
  sessionId?: string | undefined;
  signal?: AbortSignal | null | undefined;
  model?: string | undefined;
  reservation?: PoolRunReservation | null | undefined;
  deadlineAt?: number | null | undefined;
  preferredAccountId?: string | null | undefined;
  excludeConfirmedFree?: boolean | undefined;
}

const ACCOUNT_MODEL_IDS: readonly string[] = ACCOUNT_MODELS;

export class AccountPool {
  readonly accounts: PoolAccountSource;
  readonly settings: () => PoolSettingsView;
  readonly now: () => number;
  readonly allowFailover: boolean;
  readonly allowQuotaFailover: boolean;
  readonly allowEmptyResponseFailover: boolean;
  readonly allowAutomaticRecovery: boolean;
  readonly sameAccountRetryDelayMs: number;
  readonly downgradeBackoffScheduleMs: number[];
  readonly downgradeBackoffJitter: number;
  readonly random: () => number;
  readonly onFailover: (event: FailoverEvent) => void;
  readonly onCapacityChange: () => void;
  readonly sessions: Map<string, PoolSession>;
  readonly runtime: Map<string, AccountRuntimeStat>;
  readonly failovers: FailoverEvent[];
  cursor: number;

  #routingAccountIds: Set<string> | null;
  #telemetry: ModelTelemetry;
  #pacer: AccountPacer;
  constructor(accounts: PoolAccountSource, {
    settings = () => ({ maxSessions: 256, sessionTtlMs: 3600000 }),
    now = Date.now, allowFailover = true, allowQuotaFailover = false,
    allowEmptyResponseFailover = false, allowAutomaticRecovery = false,
    sameAccountRetryDelayMs = 250,
    downgradeBackoffRetries = 0,
    getDowngradeBackoffRetries = null,
    downgradeBackoffScheduleMs = DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS,
    downgradeBackoffJitter = DEFAULT_DOWNGRADE_BACKOFF_JITTER,
    random = Math.random,
    routingAccountIds = null, onFailover = () => {}, onCapacityChange = () => {},
  }: AccountPoolOptions = {}) {
    this.accounts = accounts;
    this.settings = settings;
    this.now = now;
    this.allowFailover = allowFailover;
    this.allowQuotaFailover = allowQuotaFailover === true;
    this.allowEmptyResponseFailover = allowEmptyResponseFailover === true;
    this.allowAutomaticRecovery = allowAutomaticRecovery === true;
    this.sameAccountRetryDelayMs = Number.isInteger(sameAccountRetryDelayMs) && sameAccountRetryDelayMs >= 0 ? sameAccountRetryDelayMs : 250;
    this.#staticDowngradeBackoffRetries = Number.isInteger(downgradeBackoffRetries) && downgradeBackoffRetries >= 0
      ? Math.min(MAX_DOWNGRADE_BACKOFF_RETRIES, downgradeBackoffRetries)
      : 0;
    this.#getDowngradeBackoffRetries = typeof getDowngradeBackoffRetries === "function"
      ? getDowngradeBackoffRetries
      : null;
    this.downgradeBackoffScheduleMs = Array.isArray(downgradeBackoffScheduleMs) && downgradeBackoffScheduleMs.length > 0
      ? [...downgradeBackoffScheduleMs]
      : [...DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS];
    this.downgradeBackoffJitter = Number.isFinite(downgradeBackoffJitter) && downgradeBackoffJitter >= 0
      ? downgradeBackoffJitter
      : DEFAULT_DOWNGRADE_BACKOFF_JITTER;
    this.random = random;
    this.onFailover = onFailover;
    this.onCapacityChange = onCapacityChange;
    const ids = normalizeRoutingAccountIds(routingAccountIds);
    this.#routingAccountIds = ids === null ? null : new Set(ids);
    this.#telemetry = new ModelTelemetry({ now: this.now });
    this.#pacer = new AccountPacer(this.now, () => this.onCapacityChange());
    this.sessions = new Map();
    this.runtime = new Map();
    this.failovers = [];
    this.cursor = 0;
  }
  #staticDowngradeBackoffRetries = 0;
  #getDowngradeBackoffRetries: (() => number) | null = null;
  get downgradeBackoffRetries(): number {
    const raw = this.#getDowngradeBackoffRetries ? this.#getDowngradeBackoffRetries() : this.#staticDowngradeBackoffRetries;
    return Number.isInteger(raw) && raw >= 0 ? Math.min(MAX_DOWNGRADE_BACKOFF_RETRIES, raw) : 0;
  }
  routingAllowed(id: string): boolean { return this.#routingAccountIds === null || this.#routingAccountIds.has(id); }
  routingPolicy(): { mode: string; configuredAccountCount: number | null } {
    return { mode: this.#routingAccountIds === null ? 'all_eligible_accounts' : 'account_allowlist', configuredAccountCount: this.#routingAccountIds?.size ?? null };
  }
  modelTelemetry(): TelemetrySnapshot {
    return this.#telemetry.snapshot();
  }
  stats(id: string): AccountRuntimeStat {
    let stat = this.runtime.get(id);
    if (!stat) {
      stat = { inFlight: 0, requests: 0, failures: 0, lastUsedAt: null };
      this.runtime.set(id, stat);
    }
    return stat;
  }
  close(): void {
    this.#pacer.close();
  }
  #isStructurallyEligible(account: PoolAccountView, model: string, { excludeConfirmedFree = false }: EligibilityOptions = {}): boolean {
    return Boolean(
      this.routingAllowed(account.id) &&
      account.enabled &&
      account.status === "ready" &&
      modelRoutingAllowed(account, model) &&
      (!excludeConfirmedFree || !isConfirmedFreeSubscription(account)),
    );
  }
  hasEligibleAccount(model = "gemini-neon", eligibility: EligibilityOptions | undefined = undefined): boolean {
    model = canonicalModel(model) as string;
    if (!ACCOUNT_MODEL_IDS.includes(model)) return false;
    return this.accounts.list().some(a => this.#isStructurallyEligible(a, model, eligibility));
  }
  available(model = "gemini-neon", eligibility: EligibilityOptions | undefined = undefined): PoolAccountView[] {
    model = canonicalModel(model) as string;
    if (!ACCOUNT_MODEL_IDS.includes(model)) return [];
    const now = this.now();
    return this.accounts.list().filter(a => this.#isStructurallyEligible(a, model, eligibility) && this.stats(a.id).inFlight < 2 && !this.#pacer.isPaced(a.id, model, now));
  }
  #selectAccount(choices: PoolAccountView[], { preferredAccountId = null, avoidAccountId = null }: SelectionHintView = {}): PoolAccountView | null {
    if (!choices.length) return null;
    let candidates = choices;
    if (avoidAccountId) {
      const alternatives = candidates.filter(a => a.id !== avoidAccountId);
      if (alternatives.length) candidates = alternatives;
    }
    const pinned = preferredAccountId ? candidates.find(a => a.id === preferredAccountId) : null;
    return pinned ?? (candidates[this.cursor++ % candidates.length] as PoolAccountView);
  }
  selectionHintFor(owner: unknown, sessionId: unknown, model = "gemini-neon"): { preferredAccountId: string | null; avoidAccountId: string | null } | null {
    if (typeof owner !== "string" || !owner || typeof sessionId !== "string" || !sessionId) return null;
    const session = this.sessions.get(keyOf(owner, sessionId));
    if (!session) return null;
    if (!session.inFlight && this.now() - session.lastUsedAt > this.settings().sessionTtlMs) return null;
    const targetModel = canonicalModel(model) as string;
    const failure = session.lastFailure;
    const avoidAccountId = failure && failure.model === targetModel ? failure.accountId : null;
    return { preferredAccountId: session.accountId ?? null, avoidAccountId };
  }
  reserveSlot(model = "gemini-neon", selectionHint: string | SelectionHintView | null = null, eligibility: EligibilityOptions | undefined = undefined): SlotReservation | null {
    model = canonicalModel(model) as string;
    const choices = this.available(model, eligibility);
    const hint = typeof selectionHint === "string"
      ? { preferredAccountId: selectionHint, avoidAccountId: null }
      : (selectionHint ?? {});
    const account = this.#selectAccount(choices, hint);
    if (!account) return null;
    const stat = this.stats(account.id);
    stat.inFlight++;
    let adopted = false;
    let released = false;
    return {
      accountId: account.id,
      model,
      adopt: () => {
        if (adopted || released) return false;
        adopted = true;
        return true;
      },
      release: () => {
        if (adopted || released) return;
        released = true;
        this.#releaseAccount(account.id, stat);
      },
    };
  }
  snapshotAccounts(): Array<PoolAccountView & AccountRuntimeStat & {
    routingAllowed: boolean;
    routingExclusionReason: string | null;
    routingEligibilityByModel: Record<string, boolean | undefined>;
    planExcludedModels: string[];
    modelStates: Record<string, ProviderModelState>;
    modelTelemetry: ReturnType<ModelTelemetry['account']>;
    routingEligible: boolean;
  }> {
    return this.accounts.list().map(a => {
      const stat = this.stats(a.id);
      // Historical provider rejections remain evidence, never an admission block.
      const states = Object.fromEntries(ACCOUNT_MODELS.map(model => [model, a.modelStates?.[model] ?? { state: "unverified", checkedAt: null, mode: null, errorCode: null }]));
      const baseEligible = this.routingAllowed(a.id) && a.enabled && a.status === "ready" && stat.inFlight < 2;
      const byModel = Object.fromEntries(ACCOUNT_MODELS.map(model => [model, baseEligible && modelRoutingAllowed(a, model)]));
      const planExcludedModels = ACCOUNT_MODELS.filter(model => !modelRoutingAllowed(a, model));
      const eligible = ACCOUNT_MODELS.some(model => byModel[model]);
      return {
        ...a, ...stat,
        routingAllowed: this.routingAllowed(a.id),
        routingExclusionReason: this.routingAllowed(a.id) ? null : 'DEPLOYMENT_ACCOUNT_ALLOWLIST',
        routingEligibilityByModel: byModel,
        planExcludedModels,
        modelStates: states, modelTelemetry: this.#telemetry.account(a.id), routingEligible: eligible,
      };
    });
  }
  prune(): void {
    const cfg = this.settings();
    for (const [k, v] of this.sessions) if (!v.inFlight && this.now() - v.lastUsedAt > cfg.sessionTtlMs) this.sessions.delete(k);
    while (this.sessions.size >= cfg.maxSessions) {
      const victim = [...this.sessions].find(([, v]) => !v.inFlight);
      if (!victim) throw fault("SESSION_CAPACITY", 503);
      this.sessions.delete(victim[0]);
    }
  }
  listSessions(): Array<{ id: string; accountId: string | null; turns: number; lastUsedAt: number; inFlight: boolean; inFlightCount: number }> {
    return [...this.sessions.values()].map(({ id, accountId, turns, lastUsedAt, inFlight, activeRequests }) => ({ id, accountId, turns, lastUsedAt, inFlight, inFlightCount: activeRequests }));
  }
  accountBusy(id: string): boolean { return this.stats(id).inFlight > 0; }
  forgetAccount(id: string): void {
    // Deleting configuration never cancels an already accepted request. Retain
    // its counter until that request releases it, but remove future affinity.
    for (const session of this.sessions.values()) if (session.accountId === id) { session.accountId = null; session.lastFailure = null; }
    this.#pacer.clearForAccount(id);
    if (!this.runtime.get(id)?.inFlight) this.runtime.delete(id);
    this.#telemetry.forgetAccount(id);
    this.onCapacityChange();
  }
  #releaseAccount(id: string, stat: AccountRuntimeStat): void {
    stat.inFlight--;
    if (!stat.inFlight && this.runtime.get(id) === stat && !this.accounts.list().some(a => a.id === id)) {
      this.runtime.delete(id);
      this.#telemetry.forgetAccount(id);
    }
    this.onCapacityChange();
  }
  async runTest(accountId: string, { model, signal }: { model: string; signal?: AbortSignal | null | undefined }, execute: PoolExecuteFn): Promise<PoolRunResult> {
    model = canonicalModel(model) as string;
    if (!ACCOUNT_MODEL_IDS.includes(model)) throw fault("UNSUPPORTED_MODEL");
    const account = this.accounts.list().find(a => a.id === accountId);
    if (!account) throw fault("ACCOUNT_NOT_FOUND", 404);
    if (!this.routingAllowed(accountId)) throw fault("ACCOUNT_ROUTING_EXCLUDED", 403);
    if (account.authenticationStatus !== "signed_in") throw fault("ACCOUNT_LOGIN_REQUIRED", 401);
    const stat = this.stats(accountId);
    // This is the existing explicit per-account capacity, not a management lock.
    if (stat.inFlight >= 2) throw fault("ACCOUNT_BUSY", 409);
    if (signal?.aborted) throw fault("REQUEST_CANCELLED", 499);
    stat.inFlight++; stat.requests++; stat.lastUsedAt = this.now();
    this.#telemetry.start(accountId, model, { isRetry: false });
    try {
      const result = await execute(accountId, { owner: "admin-account-test", sessionId: null, signal, failover: false, accountTest: true });
      this.#telemetry.succeed(accountId, model, result);
      return { result, accountId, sessionId: crypto.randomUUID() };
    } catch (error) {
      stat.failures++;
      this.#telemetry.fail(accountId, model, error as PoolErrorView);
      // A generation error is not proof that the stored OAuth grant is invalid.
      if (classifyFailure(error as PoolErrorView) === "auth") this.accounts.invalidate?.(accountId);
      throw error;
    } finally { this.#releaseAccount(accountId, stat); }
  }
  async run({ owner, sessionId, signal, model = "gemini-neon", reservation = null, deadlineAt = null, preferredAccountId = null, excludeConfirmedFree = false }: PoolRunParams, execute: PoolExecuteFn): Promise<PoolRunResult> {
    const eligibility = excludeConfirmedFree ? { excludeConfirmedFree: true } : undefined;
    model = canonicalModel(model) as string;
    if (!ACCOUNT_MODEL_IDS.includes(model)) {
      reservation?.release();
      throw fault("UNSUPPORTED_MODEL");
    }
    if (typeof owner !== "string" || !owner) {
      reservation?.release();
      throw fault("INVALID_OWNER", 401);
    }
    if (sessionId !== undefined && (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId))) {
      reservation?.release();
      throw fault("INVALID_SESSION_ID");
    }
    const id = sessionId ?? crypto.randomUUID(), key = sessionId !== undefined ? keyOf(owner, sessionId) : null;
    let session = key !== null ? this.sessions.get(key) : null;
    if (session && key !== null && !session.inFlight && this.now() - session.lastUsedAt > this.settings().sessionTtlMs) { this.sessions.delete(key); session = null; }
    if (session && key !== null) {
      this.sessions.delete(key);
      this.sessions.set(key, session);
    }
    if (!session) {
      if (key !== null) {
        try { this.prune(); } catch (err) { reservation?.release(); throw err; }
      }
      session = { id: "ses_" + crypto.randomBytes(10).toString("hex"), owner, accountId: null, model: null, lastFailure: null,
        turns: 0, lastUsedAt: this.now(), inFlight: false, activeRequests: 0, requestSequence: 0, outcomeSequence: 0 };
      if (key !== null) this.sessions.set(key, session);
    }
    const sequence = ++session.requestSequence;
    session.activeRequests++; session.inFlight = true;
    // Affinity is a per-request preference. Concurrent requests do not mutate
    // each other's route or require a single request to own the session.
    const preferredId = preferredAccountId || session.accountId, previousModel = session.model, remembered = session.lastFailure;
    const tried = new Set();
    let previous: { id: string; reason: string } | null = null, emptyRecoveries = 0, shortOutputRecoveries = 0, toolProtocolRecoveries = 0, sameAccountRetries = 0, downgradeBackoffRetries = 0, sameAccountRetryId: string | null = null, retryDelayMs = 0, formatRecoveryCode: string | null = null, formatRecoveryReason: string | null = null, quotaFailures = 0, outcome: { accountId: string; model: string; lastFailure: { accountId: string; model: string; kind: string } | null } | null = null;
    let heldSlot: { accountId: string; stat: AccountRuntimeStat } | null = null;
    let pendingDowngradeError: PoolErrorView | null = null;
    const maxAttempts = this.allowAutomaticRecovery || this.allowQuotaFailover || this.allowEmptyResponseFailover ? 4 : 3;
    try {
      if (signal?.aborted) {
        reservation?.release();
        throw fault('REQUEST_CANCELLED', 499);
      }
      const boundaryRecovery = remembered?.model === model ? remembered : null;
      for (let attempt = 0; attempt < maxAttempts + quotaFailures + downgradeBackoffRetries; attempt++) {
        if (retryDelayMs > 0) {
          const delay = retryDelayMs;
          retryDelayMs = 0;
          try {
            await sleepWithAbort(delay, signal);
          } catch (sleepError) {
            if (heldSlot) {
              const slot = heldSlot;
              heldSlot = null;
              this.#releaseAccount(slot.accountId, slot.stat);
            }
            if ((signal?.reason as { code?: unknown } | undefined)?.code === 'REQUEST_DEADLINE' && pendingDowngradeError) {
              throw pendingDowngradeError;
            }
            throw sleepError;
          }
        }
        if (signal?.aborted) {
          if (heldSlot) {
            const slot = heldSlot;
            heldSlot = null;
            this.#releaseAccount(slot.accountId, slot.stat);
          }
          if ((signal?.reason as { code?: unknown } | undefined)?.code === 'REQUEST_DEADLINE' && pendingDowngradeError) {
            throw pendingDowngradeError;
          }
          throw fault("REQUEST_CANCELLED", 499);
        }
        let account: PoolAccountView | null = null;
        let stat: AccountRuntimeStat | null = null;
        let preReserved = false;
        const carried = attempt === 0 ? boundaryRecovery : null;

        if (attempt === 0 && reservation) {
          const reserved = reservation;
          const candidate = this.accounts.list().find(a => a.id === reserved.accountId);
          if (candidate && this.#isStructurallyEligible(candidate, model, eligibility) && reservation.adopt()) {
            account = candidate;
            stat = this.stats(account.id);
            preReserved = true;
          } else {
            reservation.release();
          }
          reservation = null;
        }

        if (!account && heldSlot) {
          const held: { accountId: string; stat: AccountRuntimeStat } = heldSlot;
          const alternatives = this.available(model, eligibility).filter(a => !tried.has(a.id));
          if (alternatives.length > 0) {
            // Atomically claim the alternative account's slot BEFORE releasing heldSlot
            // (releasing triggers admission.pump() synchronously, which could otherwise
            // take the alternative's last slot and push its inFlight past 2).
            const alt = this.#selectAccount(alternatives) as PoolAccountView;
            const altStat = this.stats(alt.id);
            altStat.inFlight++;
            account = alt;
            stat = altStat;
            preReserved = true;
            const slot = heldSlot;
            heldSlot = null;
            this.#releaseAccount(slot.accountId, slot.stat);
          } else {
            const candidate: PoolAccountView | undefined = this.accounts.list().find(a => a.id === held.accountId);
            if (candidate && this.#isStructurallyEligible(candidate, model, eligibility)) {
              account = candidate;
              stat = held.stat;
              preReserved = true;
              heldSlot = null;
            } else {
              const slot = heldSlot;
              heldSlot = null;
              this.#releaseAccount(slot.accountId, slot.stat);
              if (pendingDowngradeError) throw pendingDowngradeError;
            }
          }
        }

        if (!account) {
          let choices = this.available(model, eligibility).filter(a => !tried.has(a.id));
          if (!choices.length && sameAccountRetryId) {
            choices = this.available(model, eligibility).filter(a => a.id === sameAccountRetryId);
            sameAccountRetryId = null;
          }
          account = this.#selectAccount(choices, {
            preferredAccountId: preferredId,
            avoidAccountId: carried?.accountId ?? null,
          });
        }
        if (!account) {
          if (pendingDowngradeError) throw pendingDowngradeError;
          throw fault("NO_AVAILABLE_ACCOUNTS", 503);
        }
        stat ??= this.stats(account.id);
        tried.add(account.id);
        if (!preReserved) stat.inFlight++;
        stat.requests++; stat.lastUsedAt = this.now();
        this.#telemetry.start(account.id, model, { isRetry: attempt > 0 });
        if (!previous && preferredId && preferredId !== account.id) previous = { id: preferredId,
          reason: previousModel && previousModel !== model ? 'requested_model_changed' : carried?.kind ?? 'account_unavailable' };
        if (previous) {
          const event = { at: this.now(), sessionId: session.id, from: previous.id, to: account.id, reason: previous.reason };
          this.failovers.unshift(event); this.failovers.length = Math.min(100, this.failovers.length); this.onFailover(event);
        }
        let keepSlotForBackoff = false;
        try {
          const result = await execute(account.id, { owner, sessionId: sessionId ?? null, responseSessionId: id, signal,
            failover: previous !== null, failoverReason: previous?.reason ?? null, recoveryCode: formatRecoveryCode, recoveryReason: formatRecoveryReason });
          this.#telemetry.succeed(account.id, model, result);
          outcome = { accountId: account.id, model, lastFailure: null };
          session.turns++;
          return { result, accountId: account.id, sessionId: id };
        } catch (rawError) {
          const error = rawError as PoolErrorView;
          const benignPostIdle = error?.postToolIdleStall === true || error?.postOutputIdleStall === true;
          if (!benignPostIdle) {
            stat.failures++;
            this.#telemetry.fail(account.id, model, error);
          } else {
            this.#telemetry.succeed(account.id, model, error?.partialResult ?? {});
            session.turns++;
          }
          const kind = classifyFailure(error);
          if (kind === "auth") this.accounts.invalidate?.(account.id);
          const rawAutomaticKind = this.allowAutomaticRecovery ? automaticRecoveryKind(error, model) : null;
          const recoveryKind = rawAutomaticKind ?? kind;
          // Verified post_tool / post_output idle stalls delivered usable output; do not poison
          // sticky session affinity (which would ping-pong accounts and thrash per-account blobCache).
          outcome = {
            accountId: account.id,
            model,
            lastFailure: (!benignPostIdle && recoveryKind) ? { accountId: account.id, model, kind: recoveryKind } : null,
          };
          const hasAlternative = this.available(model).some(a => !tried.has(a.id));
          const decision = planRetry(
            {
              error,
              kind,
              rawAutomaticKind,
              verifiedEmpty: isVerifiedEmptyResponse(error, model),
              explicitQuota: isExplicitQuotaFailure(error),
              transientQuotaDowngrade: isTransientQuotaDowngrade(error),
            },
            { attempt, maxAttempts, quotaFailures, emptyRecoveries, shortOutputRecoveries, toolProtocolRecoveries, sameAccountRetries, downgradeBackoffRetries, triedCount: tried.size },
            {
              allowFailover: this.allowFailover,
              allowQuotaFailover: this.allowQuotaFailover,
              allowEmptyResponseFailover: this.allowEmptyResponseFailover,
              allowAutomaticRecovery: this.allowAutomaticRecovery,
              sameAccountRetryDelayMs: this.sameAccountRetryDelayMs,
              downgradeBackoffRetries: this.downgradeBackoffRetries,
              downgradeBackoffScheduleMs: this.downgradeBackoffScheduleMs,
              downgradeBackoffJitter: this.downgradeBackoffJitter,
              random: this.random,
            },
            { hasAlternative },
          );
          if (decision.action === 'stop') {
            quotaFailures += decision.quotaFailuresDelta ?? 0;
            throw error;
          }
          if (decision.action === 'retry_same' && decision.isDowngradeBackoff) {
            // Do not sleep into a guaranteed REQUEST_DEADLINE (which would turn a
            // retryable 429 into terminal 422 GENERATION_FAILED). Surface 429 now.
            if (typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) && (deadlineAt - this.now()) <= decision.delayMs + MIN_DEADLINE_HEADROOM_MS) {
              throw error;
            }
            // Record short in-memory pacing BEFORE any other slot can jump in, and hold
            // this attempt's slot across sleepWithAbort to eliminate slot stealing.
            this.#pacer.setPacing(account.id, model, decision.delayMs);
            keepSlotForBackoff = true;
            heldSlot = { accountId: account.id, stat };
            pendingDowngradeError = error;
          }
          quotaFailures += decision.budgetDelta.quotaFailures;
          emptyRecoveries += decision.budgetDelta.emptyRecoveries;
          shortOutputRecoveries += decision.budgetDelta.shortOutputRecoveries;
          toolProtocolRecoveries += decision.budgetDelta.toolProtocolRecoveries;
          downgradeBackoffRetries += decision.budgetDelta.downgradeBackoffRetries ?? 0;
          if (decision.nextRecoveryCode !== undefined) {
            formatRecoveryCode = decision.nextRecoveryCode;
            formatRecoveryReason = decision.nextRecoveryReason ?? null;
          }
          previous = { id: account.id, ...decision.metadata };
          if (decision.action === 'retry_same') {
            if (!decision.isDowngradeBackoff) {
              sameAccountRetries++;
              sameAccountRetryId = account.id;
            }
            if (decision.delayMs > 0) retryDelayMs = decision.delayMs;
          }
        } finally {
          if (!keepSlotForBackoff) this.#releaseAccount(account.id, stat);
        }
      }
      if (pendingDowngradeError) throw pendingDowngradeError;
      throw fault("NO_AVAILABLE_ACCOUNTS", 503);
    } finally {
      if (reservation) reservation.release();
      if (heldSlot) {
        const slot = heldSlot;
        heldSlot = null;
        this.#releaseAccount(slot.accountId, slot.stat);
      }
      // Newer requests' outcomes win; an older completion cannot restore an old
      // account/failure hint. This is bookkeeping, never an admission condition.
      const settledOutcome = outcome;
      if (settledOutcome && sequence >= session.outcomeSequence) {
        session.outcomeSequence = sequence;
        const present = this.accounts.list().some(a => a.id === settledOutcome.accountId);
        session.accountId = present ? settledOutcome.accountId : null;
        session.model = settledOutcome.model;
        session.lastFailure = present ? settledOutcome.lastFailure : null;
      }
      session.activeRequests--; session.inFlight = session.activeRequests > 0;
      session.lastUsedAt = this.now();
      if (key !== null && this.sessions.get(key) === session) {
        this.sessions.delete(key);
        this.sessions.set(key, session);
      }
    }
  }
}
