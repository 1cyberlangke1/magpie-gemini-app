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
