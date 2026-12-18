// Input: cleanup/observation callback. Output: true iff it completed without throwing.
// Expected: cleanup failures never mask primary control flow; callers may inspect false if actionable.
export function bestEffort(action: () => void): boolean {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}

// Input: fallible value-reading callback. Output: its value, or undefined if it threw.
// Expected: read failures degrade to undefined without an empty catch block.
export function bestEffortValue<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch {
    return undefined;
  }
}

/** 输入：观察者/方法名/参数；输出：无；行为：观察异常永不影响控制流。 */
export function observeNative(observer: unknown, method: string, ...args: unknown[]): void {
  try {
    const target = observer as Record<string, unknown> | null | undefined;
    const methodFn = target?.[method];
    if (typeof methodFn === 'function') (methodFn as (...callArgs: unknown[]) => unknown).apply(target, args);
  } catch { /* Observability is never control flow. */ }
}
