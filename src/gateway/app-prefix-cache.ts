// Prefix-cache (continuation) wiring for a single gateway request
// (input: continuation plan + lease state; output: header/lease decisions).
// Encapsulates lease acquisition, delta-vs-full-replay choice, seed capture,
// and commit/invalidate so execute() only orchestrates the provider turn.
import type {
  ContinuationCache,
  ContinuationGuard,
  ContinuationLease,
  ContinuationPlan,
  PrefixCacheBypassReason,
} from './continuation-cache.ts';

export interface PrefixCacheResultView {
  content?: string | undefined;
  calls?: unknown[] | undefined;
  continuationHandle?: { bytes: Buffer; conversationId: string } | undefined;
}

export interface PrefixCacheAttemptDeps {
  cache: ContinuationCache;
  owner: string;
  partition: string;
  active: boolean;
  plan: ContinuationPlan | null;
  requestGuard: ContinuationGuard;
}

export class PrefixCacheAttempt {
  header: string | null = null;
  lease: ContinuationLease | null = null;
  leaseSettled = false;
  deltaAttempted = false;
  winningUsedDelta = false;
  winningSavedWireBytes = 0;
  winningSeedGuard: ContinuationGuard | null = null;
  winningShouldSeed = false;

  readonly #cache: ContinuationCache;
  readonly #owner: string;
  readonly #partition: string;
  readonly #active: boolean;
  readonly #plan: ContinuationPlan | null;
  readonly #requestGuard: ContinuationGuard;

  constructor({ cache, owner, partition, active, plan, requestGuard }: PrefixCacheAttemptDeps) {
    this.#cache = cache;
    this.#owner = owner;
    this.#partition = partition;
    this.#active = active;
    this.#plan = plan;
    this.#requestGuard = requestGuard;
  }

  get bypassReason(): PrefixCacheBypassReason | null {
    return this.header === "bypass" ? (this.#plan?.bypassReason ?? null) : null;
  }

  begin(availableAccountIds: () => Set<string>): void {
    if (!this.#active) return;
    if (!this.#plan?.eligible) {
      this.#cache.recordBypass();
      this.header = "bypass";
    } else if (this.#plan.canHit) {
      this.lease = this.#cache.acquireLease({
        owner: this.#owner,
        partition: this.#partition,
        prefixHash: this.#plan.prefixHash as string,
        availableAccountIds: availableAccountIds(),
      });
      this.header = this.lease ? "hit" : "miss";
    } else {
      this.header = "seed";
    }
  }

  seedGuardFor(accountId: string): ContinuationGuard {
    return {
      ...this.#requestGuard,
      accountEpoch: this.#cache.captureGuard(this.#owner, accountId).accountEpoch,
    };
  }

  shouldCaptureSeed(recoveryCode?: string | null): boolean {
    return Boolean(this.#active && this.#plan?.canSeed && !recoveryCode);
  }

  onAttempt(accountId: string, recoveryCode?: string | null, recoveryReason?: string | null): boolean {
    const canUseDelta = Boolean(
      this.lease &&
      !this.leaseSettled &&
      !this.deltaAttempted &&
      accountId === this.lease.accountId &&
      !recoveryCode &&
      !recoveryReason,
    );
    if (this.lease && !this.leaseSettled && !canUseDelta) {
      this.lease.releaseWithoutCommit();
      this.leaseSettled = true;
      this.lease = null;
      if (this.header === "hit") this.header = "miss";
    }
    // If a prior delta attempt failed via pool failover (e.g. quota/transient),
    // this retry runs Full Replay, so clear provisional "hit" header.
    if (!canUseDelta && this.header === "hit") {
      this.header = "miss";
    }
    return canUseDelta;
  }

  markDeltaAttempted(): void {
    this.deltaAttempted = true;
  }

  markDeltaSuccess(savedWireBytes: number): void {
    this.winningUsedDelta = true;
    this.winningSavedWireBytes = savedWireBytes;
    this.winningShouldSeed = false;
    this.winningSeedGuard = null;
  }

  invalidateAfterDeltaFailure(): void {
    this.lease?.invalidate();
    this.leaseSettled = true;
    this.lease = null;
  }

  releaseAfterTransientFailure(): void {
    this.lease?.releaseWithoutCommit();
    this.leaseSettled = true;
    this.lease = null;
  }

  markFallback(): void {
    this.#cache.recordFallback();
    this.header = "fallback";
  }

  markFullReplay(guard: ContinuationGuard, shouldSeed: boolean): void {
    this.winningUsedDelta = false;
    this.winningSavedWireBytes = 0;
    this.winningShouldSeed = shouldSeed;
    this.winningSeedGuard = guard;
  }

  finish(
    result: PrefixCacheResultView,
    accountId: string | null,
    enabled: boolean,
    accountLabel?: string | null,
  ): void {
    if (!this.#active || !this.#plan) return;
    const nextPrefixHash = this.#plan.computeNextPrefixHash({
      role: "assistant",
      content: result.content ?? "",
      tool_calls: result.calls ?? [],
    } as Parameters<ContinuationPlan['computeNextPrefixHash']>[0]);
    if (result.continuationHandle && nextPrefixHash && enabled) {
      if (this.winningUsedDelta && this.lease && !this.leaseSettled) {
        this.lease.commit({
          nextPrefixHash,
          nextContBytes: result.continuationHandle.bytes,
          nextConvId: result.continuationHandle.conversationId,
          savedWireBytes: this.winningSavedWireBytes,
          ...(accountLabel ? { accountLabel } : {}),
        });
        this.leaseSettled = true;
        this.lease = null;
      } else if (this.winningShouldSeed && this.winningSeedGuard) {
        this.#cache.commitSeed({
          owner: this.#owner,
          partition: this.#partition,
          accountId: accountId as string,
          ...(accountLabel ? { accountLabel } : {}),
          nextPrefixHash,
          contBytes: result.continuationHandle.bytes,
          convId: result.continuationHandle.conversationId,
          guard: this.winningSeedGuard,
        });
      }
    }
    if (this.lease && !this.leaseSettled) {
      if (this.deltaAttempted) this.lease.invalidate();
      else this.lease.releaseWithoutCommit();
      this.leaseSettled = true;
      this.lease = null;
    }
  }

  cleanup(): void {
    if (this.lease && !this.leaseSettled) {
      if (this.deltaAttempted) this.lease.invalidate();
      else this.lease.releaseWithoutCommit();
      this.leaseSettled = true;
    }
  }
}
