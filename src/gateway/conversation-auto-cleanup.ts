// Request-triggered automatic deletion of retired Robin conversations (zero background timers).
import {
  deleteNativeConversation,
  isValidConversationId,
  TRANSIENT_CLEANUP_FAILURE_CODES,
  type DeleteNativeConversationOptions,
  type DeleteNativeConversationResult,
} from "./native-conversation-cleanup.ts";

function sleep(ms: number): Promise<void> {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function makeQueueKey(accountId: string, conversationId: string): string {
  return `${accountId}\0${conversationId}`;
}

export type AutoCleanupTokenProvider = (
  accountId: string,
  options?: { forceRefresh?: boolean | undefined },
) => Promise<string | null | undefined>;

export interface ConversationAutoCleanupOptions {
  enabled?: boolean | undefined;
  isEnabled?: (() => boolean) | undefined;
  maxQueueSize?: number | undefined;
  maxPerTrigger?: number | undefined;
  delayMs?: number | undefined;
  deleteConversation?: ((
    accessToken: unknown,
    conversationId: unknown,
    options?: DeleteNativeConversationOptions,
  ) => Promise<DeleteNativeConversationResult>) | undefined;
  isActiveConvId?: ((accountId: string, conversationId: string) => boolean) | undefined;
}

export interface ConversationAutoCleanupSnapshot {
  enabled: boolean;
  pending: number;
  deleted: number;
  failed: number;
  skippedActive: number;
  dropped: number;
}

export interface ConversationAutoCleanup {
  enqueue: (accountId: string, conversationId: string) => boolean;
  remove: (accountId: string, conversationId: string) => boolean;
  removeAccount: (accountId: string) => number;
  triggerSweep: (options: { getAccessToken: AutoCleanupTokenProvider }) => Promise<void>;
  flush: (options: { getAccessToken: AutoCleanupTokenProvider; timeoutMs?: number | undefined }) => Promise<void>;
  snapshot: () => ConversationAutoCleanupSnapshot;
}

interface QueuedConversation {
  accountId: string;
  conversationId: string;
  attempts: number;
}

type AttemptOutcome = {
  ok: boolean;
  code?: string | undefined;
  stopLoop?: boolean | undefined;
  unattempted?: boolean | undefined;
  skippedActive?: boolean | undefined;
};

export function createConversationAutoCleanup({
  enabled = true,
  isEnabled,
  maxQueueSize = 512,
  maxPerTrigger = 2,
  delayMs = 250,
  deleteConversation = deleteNativeConversation,
  isActiveConvId = () => false,
}: ConversationAutoCleanupOptions = {}): ConversationAutoCleanup {
  const safeMaxQueue = Number.isFinite(maxQueueSize) && maxQueueSize >= 1 ? Math.trunc(maxQueueSize) : 512;
  const safeMaxPerTrigger = Number.isFinite(maxPerTrigger) && maxPerTrigger >= 1 ? Math.trunc(maxPerTrigger) : 2;
  const safeDelayMs = Number.isFinite(delayMs) && delayMs >= 0 ? Math.min(10000, Math.trunc(delayMs)) : 250;

  const queue = new Map<string, QueuedConversation>();
  let sweeping = false;
  let activeSweep: Promise<void> | null = null;
  let deleted = 0;
  let failed = 0;
  let skippedActive = 0;
  let dropped = 0;

  const checkEnabled = (): boolean => enabled && isEnabled?.() !== false;
  const checkActive = (accountId: string, conversationId: string): boolean => {
    try {
      return isActiveConvId(accountId, conversationId);
    } catch {
      return false;
    }
  };

  async function deleteOneWithRetry(
    item: QueuedConversation,
    getAccessToken: AutoCleanupTokenProvider,
    { retryDelayMs = 0, deadlineAt = null }: { retryDelayMs?: number; deadlineAt?: number | null } = {},
  ): Promise<AttemptOutcome> {
    const fetchToken = async (forceRefresh = false): Promise<string | null> => {
      try {
        const token = await getAccessToken(item.accountId, { forceRefresh });
        return typeof token === "string" && token.length > 0 ? token : null;
      } catch {
        return null;
      }
    };
    const computeRemainingMs = (): number => (deadlineAt === null ? Infinity : deadlineAt - Date.now());
    const boundTimeoutMs = (remainingMs: number): number => (deadlineAt === null ? 5000 : Math.min(5000, Math.max(1, remainingMs)));

    if (!checkEnabled()) return { ok: false, stopLoop: true, unattempted: true };
    if (checkActive(item.accountId, item.conversationId)) return { ok: false, skippedActive: true };
    let remainingMs = computeRemainingMs();
    if (deadlineAt !== null && remainingMs < 100) return { ok: false, stopLoop: true, unattempted: true };

    const token = await fetchToken(false);
    if (!checkEnabled()) return { ok: false, stopLoop: true, unattempted: true };
    if (checkActive(item.accountId, item.conversationId)) return { ok: false, skippedActive: true };
    remainingMs = computeRemainingMs();
    if (deadlineAt !== null && remainingMs < 100) return { ok: false, stopLoop: true, unattempted: true };
    if (!token) return { ok: false, code: "CLEANUP_INVALID_CREDENTIAL" };

    let res: DeleteNativeConversationResult;
    try {
      res = await deleteConversation(token, item.conversationId, { timeoutMs: boundTimeoutMs(remainingMs) });
    } catch {
      res = { ok: false, code: "CLEANUP_STREAM_FAILED" };
    }

    if (!res.ok && res.code === "CLEANUP_AUTH_REJECTED" && item.attempts < 1) {
      item.attempts += 1;
      if (!checkEnabled()) return { ...res, stopLoop: true };
      if (checkActive(item.accountId, item.conversationId)) return { ok: false, skippedActive: true };
      remainingMs = computeRemainingMs();
      if (deadlineAt !== null && remainingMs < 100) return { ...res, stopLoop: true };
      const retryToken = await fetchToken(true);
      if (!retryToken) return { ok: false, code: "CLEANUP_INVALID_CREDENTIAL" };
      try {
        res = await deleteConversation(retryToken, item.conversationId, { timeoutMs: boundTimeoutMs(remainingMs) });
      } catch {
        res = { ok: false, code: "CLEANUP_STREAM_FAILED" };
      }
    } else if (!res.ok && TRANSIENT_CLEANUP_FAILURE_CODES.has(res.code) && item.attempts < 1) {
      if (!checkEnabled()) return { ...res, stopLoop: true };
      if (checkActive(item.accountId, item.conversationId)) return { ok: false, skippedActive: true };
      const minNeededForRetry = (retryDelayMs > 0 ? retryDelayMs : 0) + 100;
      if (deadlineAt !== null && computeRemainingMs() < minNeededForRetry) {
        return { ...res, stopLoop: true };
      }
      item.attempts += 1;
      if (retryDelayMs > 0) await sleep(retryDelayMs);
      if (!checkEnabled()) return { ...res, stopLoop: true };
      if (checkActive(item.accountId, item.conversationId)) return { ok: false, skippedActive: true };
      remainingMs = computeRemainingMs();
      if (deadlineAt !== null && remainingMs < 100) return { ...res, stopLoop: true };
      const retryToken = await fetchToken(false);
      if (!retryToken) return { ok: false, code: "CLEANUP_INVALID_CREDENTIAL" };
      try {
        res = await deleteConversation(retryToken, item.conversationId, { timeoutMs: boundTimeoutMs(remainingMs) });
      } catch {
        res = { ok: false, code: "CLEANUP_STREAM_FAILED" };
      }
    }

    return res;
  }

  function enqueue(accountId: string, conversationId: string): boolean {
    if (!checkEnabled()) return false;
    if (typeof accountId !== "string" || !accountId) return false;
    if (!isValidConversationId(conversationId)) return false;
    const key = makeQueueKey(accountId, conversationId);
    if (queue.has(key)) return false;
    if (queue.size >= safeMaxQueue) {
      const oldestKey = queue.keys().next().value;
      if (oldestKey !== undefined) {
        queue.delete(oldestKey);
        dropped += 1;
      }
    }
    queue.set(key, { accountId, conversationId, attempts: 0 });
    return true;
  }

  function remove(accountId: string, conversationId: string): boolean {
    if (typeof accountId !== "string" || !accountId || typeof conversationId !== "string") return false;
    return queue.delete(makeQueueKey(accountId, conversationId));
  }

  function removeAccount(accountId: string): number {
    if (typeof accountId !== "string" || !accountId) return 0;
    let removed = 0;
    for (const [key, item] of queue) {
      if (item.accountId === accountId) {
        queue.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async function dispatchQueue({
    getAccessToken,
    maxItems = Infinity,
    pacingDelayMs = 0,
    retryDelayMs = 0,
    deadlineAt = null,
  }: {
    getAccessToken: AutoCleanupTokenProvider;
    maxItems?: number;
    pacingDelayMs?: number;
    retryDelayMs?: number;
    deadlineAt?: number | null;
  }): Promise<void> {
    let processedInBatch = 0;
    let attemptedInBatch = 0;
    while (processedInBatch < maxItems && queue.size > 0) {
      if (!checkEnabled()) break;
      if (deadlineAt !== null && deadlineAt - Date.now() < 100) break;

      const first = queue.entries().next();
      if (first.done) break;
      const [key, item] = first.value;

      if (checkActive(item.accountId, item.conversationId)) {
        queue.delete(key);
        processedInBatch += 1;
        skippedActive += 1;
        continue;
      }

      if (attemptedInBatch > 0 && pacingDelayMs > 0) {
        if (deadlineAt !== null) {
          const maxSleep = deadlineAt - Date.now() - 100;
          if (maxSleep > 0) await sleep(Math.min(pacingDelayMs, maxSleep));
        } else {
          await sleep(pacingDelayMs);
        }
        if (!checkEnabled()) break;
        if (deadlineAt !== null && deadlineAt - Date.now() < 100) break;
        if (checkActive(item.accountId, item.conversationId)) {
          queue.delete(key);
          processedInBatch += 1;
          skippedActive += 1;
          continue;
        }
      }

      queue.delete(key);
      processedInBatch += 1;
      attemptedInBatch += 1;
      const res = await deleteOneWithRetry(item, getAccessToken, { retryDelayMs, deadlineAt });
      if (res.unattempted) {
        if (!queue.has(key)) queue.set(key, item);
        break;
      }
      if (res.skippedActive) {
        skippedActive += 1;
      } else if (res.ok) {
        deleted += 1;
      } else {
        failed += 1;
      }
      if (res.stopLoop) break;
    }
  }

  function triggerSweep({ getAccessToken }: { getAccessToken: AutoCleanupTokenProvider }): Promise<void> {
    if (sweeping || queue.size === 0 || !checkEnabled()) return Promise.resolve();
    sweeping = true;
    const run = (async () => {
      try {
        await dispatchQueue({
          getAccessToken,
          maxItems: safeMaxPerTrigger,
          pacingDelayMs: safeDelayMs,
          retryDelayMs: safeDelayMs,
        });
      } finally {
        sweeping = false;
        activeSweep = null;
      }
    })();
    activeSweep = run;
    return run;
  }

  async function flush({
    getAccessToken,
    timeoutMs = 2500,
  }: {
    getAccessToken: AutoCleanupTokenProvider;
    timeoutMs?: number | undefined;
  }): Promise<void> {
    if (!checkEnabled()) return;
    const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : 2500;
    const deadlineAt = Date.now() + safeTimeout;
    if (activeSweep) {
      const waitMs = Math.max(0, deadlineAt - Date.now());
      if (waitMs > 0) {
        await Promise.race([activeSweep, sleep(waitMs)]);
      }
    }
    if (sweeping || queue.size === 0 || Date.now() >= deadlineAt) return;
    sweeping = true;
    try {
      await dispatchQueue({
        getAccessToken,
        maxItems: Infinity,
        pacingDelayMs: 0,
        retryDelayMs: 0,
        deadlineAt,
      });
    } finally {
      sweeping = false;
      activeSweep = null;
    }
  }

  function snapshot(): ConversationAutoCleanupSnapshot {
    return {
      enabled: checkEnabled(),
      pending: queue.size,
      deleted,
      failed,
      skippedActive,
      dropped,
    };
  }

  return {
    enqueue,
    remove,
    removeAccount,
    triggerSweep,
    flush,
    snapshot,
  };
}
