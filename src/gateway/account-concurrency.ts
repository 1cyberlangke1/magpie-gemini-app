// Shared concurrency primitives for account refresh flows (input: promises and
// abort signals; output: shutdown-aware, single-flight awaited results).
import { fault } from './state.ts';
import type { SingleFlightEntry } from './account-types.ts';

export function trackBackgroundTask<T>(tasks: Set<Promise<unknown>>, promise: Promise<T>): Promise<T> {
  const settled = Promise.resolve(promise).then(() => {}, () => {}).finally(() => {
    tasks.delete(settled);
  });
  tasks.add(settled);
  return promise;
}

export function raceWithShutdown<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  cancelError: () => Error,
  extraSignal: AbortSignal | null = null,
): Promise<T> {
  if (signal.aborted || extraSignal?.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(cancelError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(cancelError());
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      extraSignal?.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    extraSignal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { cleanup(); resolve(value); },
      (error: unknown) => {
        cleanup();
        reject(error instanceof Error ? error : new Error('Promise rejected with a non-Error value'));
      },
    );
  });
}

export function awaitSingleFlight<T>(
  entry: SingleFlightEntry<T>,
  signal: AbortSignal | null | undefined,
  cancelCode: string,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(fault(cancelCode, 499));
  entry.waiters++;
  if (!signal) {
    return entry.task.finally(() => { entry.waiters--; });
  }
  return new Promise<T>((resolve, reject) => {
    let detached = false;
    const onCallerAbort = () => {
      if (detached) return;
      detached = true;
      entry.waiters--;
      if (entry.waiters <= 0) {
        entry.controller.abort();
        entry.task.then(resolve, reject);
      } else {
        reject(fault(cancelCode, 499));
      }
    };
    signal.addEventListener("abort", onCallerAbort, { once: true });
    entry.task.then(
      (value) => {
        if (detached) return;
        detached = true;
        signal.removeEventListener("abort", onCallerAbort);
        entry.waiters--;
        resolve(value);
      },
      (error: unknown) => {
        if (detached) return;
        detached = true;
        signal.removeEventListener("abort", onCallerAbort);
        entry.waiters--;
        reject(error instanceof Error ? error : new Error('Promise rejected with a non-Error value'));
      },
    );
  });
}
