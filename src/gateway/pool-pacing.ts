// Per-account/model downgrade pacing (input: accountId + model + delay; output: paced check).
// Holds short in-memory blocks so freed slots cannot be stolen during backoff sleeps.
import { canonicalModel } from "../openai-contract.ts";

interface PacingEntry {
  until: number;
  timer: ReturnType<typeof setTimeout>;
}

export class AccountPacer {
  readonly #now: () => number;
  readonly #onCapacityChange: () => void;
  readonly #entries = new Map<string, PacingEntry>();

  constructor(now: () => number, onCapacityChange: () => void) {
    this.#now = now;
    this.#onCapacityChange = onCapacityChange;
  }

  pacingKey(accountId: string, model: string): string {
    return `${accountId}\0${canonicalModel(model) as string}`;
  }

  isPaced(accountId: string, model: string, now: number = this.#now()): boolean {
    if (this.#entries.size === 0) return false;
    const key = this.pacingKey(accountId, model);
    const entry = this.#entries.get(key);
    if (!entry) return false;
    if (now >= entry.until) {
      clearTimeout(entry.timer);
      this.#entries.delete(key);
      return false;
    }
    return true;
  }

  setPacing(accountId: string, model: string, delayMs: number): void {
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    const key = this.pacingKey(accountId, model);
    const until = this.#now() + delayMs;
    const existing = this.#entries.get(key);
    if (existing && existing.until >= until) return;
    if (existing) clearTimeout(existing.timer);
    let entry: PacingEntry;
    const timer = setTimeout(() => {
      if (this.#entries.get(key) === entry) {
        this.#entries.delete(key);
        this.#onCapacityChange();
      }
    }, delayMs);
    entry = { until, timer };
    timer.unref?.();
    this.#entries.set(key, entry);
  }

  clearForAccount(accountId: string): void {
    const prefix = `${accountId}\0`;
    for (const [key, entry] of this.#entries) {
      if (key.startsWith(prefix)) {
        clearTimeout(entry.timer);
        this.#entries.delete(key);
      }
    }
  }

  close(): void {
    for (const entry of this.#entries.values()) clearTimeout(entry.timer);
    this.#entries.clear();
  }
}
