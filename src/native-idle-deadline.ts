export interface IdleDeadlineFacts {
  verified?: boolean | undefined;
  modelComplete?: boolean | undefined;
  postCompleteGraceMs?: number | null | undefined;
  modelCompleteAt?: number | null | undefined;
  hasLiveToolError?: boolean | undefined;
  hasClosedToolError?: boolean | undefined;
  postToolIdleMs?: number | null | undefined;
  liveToolErrorDeadline?: number | null | undefined;
  lastTextProgressAt?: number | null | undefined;
  hasText?: boolean | undefined;
  hasLiveCalls?: boolean | undefined;
  streamingTool?: boolean | undefined;
  lastGenerationProgressAt?: number | null | undefined;
  cleanOutput?: boolean | undefined;
  awaitingOptionalTool?: boolean | undefined;
  postOutputToolIdleMs?: number | null | undefined;
  postOutputIdleMs?: number | null | undefined;
  maxPostOutputThoughtHoldMs?: number | null | undefined;
}
export interface IdleDeadlineSelection {
  kind: string | null;
  ms: number | null;
}
export const DEFAULT_POST_COMPLETE_GRACE_MS = 2_000;
export const DEFAULT_MEDIA_CONTINUATION_POST_COMPLETE_GRACE_MS = 6_000;

export function resolvePostCompleteGraceMs({
  configuredGraceMs = DEFAULT_POST_COMPLETE_GRACE_MS,
  hasContextOverride = false,
  hasImages = false,
  captureContinuation = false,
}: {
  configuredGraceMs?: number | null | undefined;
  hasContextOverride?: boolean | undefined;
  hasImages?: boolean | undefined;
  captureContinuation?: boolean | undefined;
} = {}): number | null {
  if (
    configuredGraceMs !== null &&
    hasImages &&
    captureContinuation &&
    !hasContextOverride &&
    configuredGraceMs === DEFAULT_POST_COMPLETE_GRACE_MS
  ) {
    return DEFAULT_MEDIA_CONTINUATION_POST_COMPLETE_GRACE_MS;
  }
  return configuredGraceMs;
}

export function selectIdleDeadline(facts: IdleDeadlineFacts | null | undefined, now: number = Date.now()): IdleDeadlineSelection {
  if (!facts?.verified) return { kind: null, ms: null };
  const remaining = (budgetMs: number | null | undefined, anchor: number | null | undefined): number | null =>
    budgetMs == null ? null : Math.max(0, budgetMs - (anchor != null ? Math.max(0, now - anchor) : 0));
  const completeRemaining = facts.modelComplete ? remaining(facts.postCompleteGraceMs, facts.modelCompleteAt) : null;
  if (facts.hasLiveToolError || facts.hasClosedToolError) {
    const toolErrorRemaining = facts.hasLiveToolError
      ? (facts.postToolIdleMs == null ? null : Math.max(0, (facts.liveToolErrorDeadline ?? now) - now))
      : remaining(facts.postToolIdleMs, facts.lastTextProgressAt);
    const ms = toolErrorRemaining !== null && completeRemaining !== null
      ? Math.min(toolErrorRemaining, completeRemaining)
      : (toolErrorRemaining ?? completeRemaining);
    return ms !== null ? { kind: 'post_tool_error', ms } : { kind: null, ms: null };
  }
  if (facts.modelComplete && facts.hasText) return { kind: 'post_complete', ms: completeRemaining };
  if (facts.hasLiveCalls && !facts.streamingTool) return { kind: 'post_tool', ms: remaining(facts.postToolIdleMs, facts.lastTextProgressAt) };
  if (facts.cleanOutput) {
    if (facts.awaitingOptionalTool) {
      const toolBudgetMs = (facts.postOutputToolIdleMs === undefined ? facts.postOutputIdleMs : facts.postOutputToolIdleMs) ?? null;
      const idleRemaining = remaining(toolBudgetMs, facts.lastGenerationProgressAt ?? facts.lastTextProgressAt);
      if (idleRemaining === null) return { kind: 'post_output', ms: null };
      const capRemaining = facts.lastTextProgressAt != null ? remaining(facts.maxPostOutputThoughtHoldMs, facts.lastTextProgressAt) : null;
      return { kind: 'post_output', ms: capRemaining === null ? idleRemaining : Math.min(idleRemaining, capRemaining) };
    }
    return { kind: 'post_output', ms: remaining(facts.postOutputIdleMs, facts.lastTextProgressAt) };
  }
  return { kind: null, ms: null };
}
export const validateIdleMs = (value: unknown, name: string): number | null => {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 600_000) throw new TypeError(`invalid ${name}`);
  return value as number;
};
