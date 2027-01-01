import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ProtocolError, protocolError, compileToolPolicy, isCompiledToolPolicy, createToolCallSplitter, extractLiteralSelfLinks, validateToolCompletion, errorCode, plainObject } from './tool-protocol.ts';
import type { SplitterEvent, SplitterToolCall, ToolCallSplitter } from './tool-protocol.ts';
import { MODEL_ATTRIBUTION, MODEL_MODES, ATTRIBUTION_TESTS, PROMPT_MAX_BYTES, CANONICAL_BUILT, requiresAttribution, temporaryChatForMode, buildCanonicalPrompt } from './openai-contract.ts';
import type { CanonicalBody } from './openai-contract.ts';
import { safeNativeEvidence } from './gateway/native-evidence.ts';
import { mergeQuotaObservation } from './gateway/quota.ts';
import type { SafeQuota } from './gateway/quota.ts';
import { quotaDowngradeCode } from './gateway/quota-failover.ts';
import { TOOL_ERRORS, toolRecoveryInstruction } from './gateway/automatic-recovery.ts';
import { validateStructuredOutputText } from './gateway/structured-output.ts';
import { couldBeSoftErrorPrefix, softErrorReason } from './gateway/soft-error.ts';
import { bestEffort, bestEffortValue, observeNative } from './best-effort.ts';
import type { CollectedImage, CollectInputMessage } from './image-input.ts';
import type { ImageBlobCacheEntry } from './gateway/image-upload.ts';
import type { NativeOutputInspection } from './gateway/output-recovery.ts';
import { frameInfo, extractContinuationHandle } from './native-response-frame.ts';
import { NATIVE_RESPONSE_LIMITS as RESPONSE_LIMITS } from './gateway/native-response-limits.ts';
import { resolvePostCompleteGraceMs, selectIdleDeadline, validateIdleMs } from './native-idle-deadline.ts';
import { MAX_NATIVE_TOOL_STATUS_REPORTS, attachmentKindForMime } from '../native-wire/robin-current.ts';
import { safeFailure, failWithEvidence, commonPrefixBytes } from './native-error-recovery.ts';
import { errorField } from './gateway/native-media-errors.ts';
import { resolveNativeImageAttachments } from './gateway/image-upload.ts';
import type { NativeTurnContext, NativeDeltaHandler, NativeTurnResult, NativeTurnEvent, NativeTurnHandle } from './native-turn-types.ts';
import { INSPECTED_TOOL_REPORTS } from './native-provider.ts';
import type { NativeDirectProvider } from './native-provider.ts';

const fail = (code: string, status: number = 502): never => { throw protocolError(code, status); };
const MAX_THOUGHT_STREAM_BYTES = 1024 * 1024;
// Input: unknown thrown value and property key. Output: none. Expected: deletes flag only when present on object.
function clearErrorField(error: unknown, key: string): void {
  if (error === null || typeof error !== 'object') return;
  Reflect.deleteProperty(error, key);
}

const ASYNC_DEEP_THINK_PLACEHOLDER_RE = /^\s*I'm on it\.\s*Responses with Deep Think can take some time, so check back in a bit\.\s*https?:\/\/googleusercontent\.com\/agentic_processing_chip\/\d+\s*$/i;
const ASYNC_DEEP_THINK_MAX_LENGTH = 256;
const NON_WHITESPACE_RE = /\S/;
const CLOSING_FENCE_LINE_RE = /^ {0,3}`{3,}/;
const PENDING_TOOL_OPEN_RE = /^ {0,3}`{3,}[ \t]*t(?:o(?:o(?:l(?:_(?:c(?:a(?:l(?:l)?)?)?)?)?)?)?)?[ \t]*$/;
const AUTH_PASSTHROUGH_CODES = new Set(['NATIVE_PERMISSION_OR_AUTH', 'NATIVE_CREDENTIAL_REQUIRED', 'OAUTH_REFRESH_FAILED', 'ACCOUNT_LOGIN_REQUIRED']);
const STALE_BLOB_CODES = new Set(['NATIVE_HTTP_REJECTED', 'NATIVE_INVALID_STATUS', 'NATIVE_PRECONDITION_REQUIRED', 'NATIVE_TURN_FAILED']);
const REJECTED_SNAPSHOT_CODES = new Set(['NON_MONOTONIC_NATIVE_RESPONSE', 'INVALID_NATIVE_RESPONSE']);
const isAsyncDeepThinkPlaceholder = (text: string): boolean => text.length <= ASYNC_DEEP_THINK_MAX_LENGTH && ASYNC_DEEP_THINK_PLACEHOLDER_RE.test(text);
function partitionSplitterItems(items: SplitterEvent[]): { calls: SplitterToolCall[]; content: string } {
  const calls: SplitterToolCall[] = [];
  let content = '';
  for (const item of items) {
    if (item.type === 'call') calls.push(item.call);
    else content += item.text;
  }
  return { calls, content };
}

const IDLE_TIMEOUT_SENTINEL = Symbol('IDLE_TIMEOUT_SENTINEL');
export interface ProbeSnapshot {
  kind: string;
  error?: ProtocolError | undefined;
  hasCalls?: boolean | undefined;
  suppressed?: boolean | undefined;
  content?: string | undefined;
  calls?: SplitterToolCall[] | undefined;
  items?: SplitterEvent[] | undefined;
}
interface IdleTimeoutItem {
  [IDLE_TIMEOUT_SENTINEL]: string;
  verified: boolean;
  probeError: ProtocolError | null;
}
// Input: unknown iterator item. Output: true iff idle-timeout sentinel present. Expected: type guard for nextEventWithIdle results.
function isIdleTimeoutItem(value: unknown): value is IdleTimeoutItem {
  return Boolean(value && typeof value === 'object' && (value as IdleTimeoutItem)[IDLE_TIMEOUT_SENTINEL]);
}

  /** Internal turn executor shared by ordinary turns and injected native tool runners without re-dispatching. */
export async function executeNativeTurn(provider: NativeDirectProvider, accountId: string, body: CanonicalBody, onDelta: NativeDeltaHandler = (): void => {}, context: NativeTurnContext = {}): Promise<NativeTurnResult> {
  const timeoutMs = context.timeoutMs ?? provider.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) fail('INVALID_TIMEOUT', 400);
  const postCompleteGraceMs = context.postCompleteGraceMs === undefined
    ? provider.postCompleteGraceMs
    : validateIdleMs(context.postCompleteGraceMs, 'postCompleteGraceMs');
  const postToolIdleMs = context.postToolIdleMs === undefined
    ? provider.postToolIdleMs
    : validateIdleMs(context.postToolIdleMs, 'postToolIdleMs');
  const postOutputIdleMs = context.postOutputIdleMs === undefined
    ? provider.postOutputIdleMs
    : validateIdleMs(context.postOutputIdleMs, 'postOutputIdleMs');
  const configuredPostOutputToolIdleMs = context.postOutputToolIdleMs !== undefined
    ? validateIdleMs(context.postOutputToolIdleMs, 'postOutputToolIdleMs')
    : provider.postOutputToolIdleMs;
  const postOutputToolIdleMs = configuredPostOutputToolIdleMs !== undefined
    ? configuredPostOutputToolIdleMs
    : (postOutputIdleMs === null ? null : Math.max(postOutputIdleMs, 45_000));
  const maxPostOutputThoughtHoldMs = context.maxPostOutputThoughtHoldMs !== undefined
    ? validateIdleMs(context.maxPostOutputThoughtHoldMs, 'maxPostOutputThoughtHoldMs')
    : provider.maxPostOutputThoughtHoldMs !== undefined
      ? provider.maxPostOutputThoughtHoldMs
      : (postOutputToolIdleMs === null ? null : Math.min(600_000, postOutputToolIdleMs * 3));
  const openTurn = typeof context.openTurn === 'function' ? context.openTurn : provider.openTurn;
  const allowTextSnapshotReplacement = typeof context.allowTextSnapshotReplacement === 'boolean'
    ? context.allowTextSnapshotReplacement
    : provider.allowTextSnapshotReplacement;
  const recoveryInstruction = toolRecoveryInstruction(context.recoveryCode as string, context.recoveryReason ?? null);
  const appendRecovery = (promptMessages: CollectInputMessage[]): CollectInputMessage[] => {
    if (!recoveryInstruction || !promptMessages.length) return promptMessages;
    const next = promptMessages.map((msg: CollectInputMessage) => ({ ...msg }));
    const last = next[next.length - 1];
    const suffix = `\n\n${recoveryInstruction}`;
    const lastContent = last?.content;
    if (last && typeof lastContent === 'string' && Buffer.byteLength(lastContent + suffix) <= PROMPT_MAX_BYTES) {
      last.content = lastContent + suffix;
    }
    return next;
  };
  if (allowTextSnapshotReplacement && body.tools.length) fail('NATIVE_TEXT_SNAPSHOT_TOOLS_FORBIDDEN', 400);
  const built = body[CANONICAL_BUILT];
  const effectiveSearchMaxBytes = context.nativeSearchMaxPromptBytes ?? built?.nativeSearchMaxPromptBytes;
  const effectiveToolLimits = context.toolLimits ?? built?.toolLimits;
  const policy = isCompiledToolPolicy(built?.policy) ? built.policy : compileToolPolicy(body.tools, body.tool_choice, effectiveToolLimits);
  let { messages, images } = built ?? buildCanonicalPrompt(body, undefined, undefined, policy, undefined, effectiveSearchMaxBytes, effectiveToolLimits);
  // Compute from full canonical conversation attachments before delta-wire narrowing so
  // Turn 2+ follow-ups on a cached .xlsx conversation keep read-only data_analysis_tool allowed.
  const allowDataAnalysis = !body.native_search && !body.native_youtube &&
    images.some((img) => (img.kind || attachmentKindForMime(img.mimeType)) === 'document');
  const continuationRequest = context.continuation && Buffer.isBuffer(context.continuation.bytes) && typeof context.continuation.expectedConvId === 'string' && context.continuation.expectedConvId.length > 0
    ? context.continuation
    : null;
  // Never seed/capture continuation when a retry appended toolRecoveryInstruction,
  // because the upstream prompt diverges from the client's canonical history.
  const captureContinuation = Boolean((context.captureContinuation === true && !recoveryInstruction) || continuationRequest);
  let useWireDelta = false;
  if (
    continuationRequest &&
    Array.isArray(context.wireMessages) &&
    context.wireMessages.length === 1 &&
    !recoveryInstruction
  ) {
    useWireDelta = true;
    const rawImageOffset = context.wireImageOffset;
    const imageOffset = typeof rawImageOffset === 'number' && Number.isSafeInteger(rawImageOffset) && rawImageOffset >= 0 ? rawImageOffset : 0;
    if (imageOffset > 0) images = images.slice(imageOffset);
    messages = context.wireMessages;
  } else {
    messages = appendRecovery(messages);
  }
  const effectivePostCompleteGraceMs = resolvePostCompleteGraceMs({
    configuredGraceMs: postCompleteGraceMs,
    hasExplicitConfig: provider.hasExplicitPostCompleteGraceMs,
    hasContextOverride: context.postCompleteGraceMs !== undefined,
    hasImages: images.length > 0,
    captureContinuation,
  });
  const postCompleteAutoWidened =
    postCompleteGraceMs !== null &&
    effectivePostCompleteGraceMs !== null &&
    effectivePostCompleteGraceMs > postCompleteGraceMs;
  const postToolErrorCompleteCapMs = postCompleteAutoWidened ? postCompleteGraceMs : effectivePostCompleteGraceMs;
  const turnDeadlineAt = Date.now() + timeoutMs;
  const autoSearch = Boolean(body.native_search) && body.model === 'gemini-auto';
  const isAutoModel = body.model === 'gemini-auto';
  const modeCategory: number | undefined | null = isAutoModel ? null : MODEL_MODES[body.model as string];
  const isNonTemporaryTurn = !temporaryChatForMode(modeCategory);
  const modeMatches = (mode: number | bigint | null | undefined): boolean => isAutoModel
    ? (mode === null || (Number.isSafeInteger(mode) && (mode as number) >= 0 && (mode as number) <= 64))
    : mode === modeCategory;
  if (context.signal?.aborted) fail('NATIVE_TURN_ABORTED', 499);
  const controller = new AbortController();
  const note = (name: string, values?: Record<string, unknown>): void => { if (values === undefined) observeNative(context.nativeDiagnostic, 'event', name); else observeNative(context.nativeDiagnostic, 'event', name, values); };
  let turn: NativeTurnHandle | undefined, iterator: AsyncIterator<NativeTurnEvent> | undefined, rejectDeadline: ((reason?: unknown) => void) | undefined;
  const deadline = new Promise<never>((_: unknown, reject: (reason?: unknown) => void) => { rejectDeadline = reject; });
  deadline.catch(() => {});
  const stop = (error: ProtocolError): void => {
    note('provider_stop', { code: error.code });
    rejectDeadline?.(error);
    controller.abort();
    bestEffort(() => { turn?.cancel?.(); });
  };
  const abort = (): void => {
    const reasonCode = errorCode(context.signal?.reason);
    stop(reasonCode === 'REQUEST_DEADLINE' || reasonCode === 'NATIVE_TURN_TIMEOUT'
      ? protocolError('NATIVE_TURN_TIMEOUT', 504) : protocolError('NATIVE_TURN_ABORTED', 499));
  };
  context.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { stop(protocolError('NATIVE_TURN_TIMEOUT', 504)); }, timeoutMs);
  const isControllerAborted = (): boolean => controller.signal.aborted;
  const bounded = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, deadline]);
  // Attribution requirements are declared once in openai-contract (mode-1 Helium and its
  // level-pinned gemini-helium-low variant share the same FAST attribution check).
  const attributionKind = requiresAttribution(body.model) ? MODEL_ATTRIBUTION[body.model as string] : undefined;
  const requiredAttribution = attributionKind !== undefined ? ATTRIBUTION_TESTS[attributionKind] : null;
  let rawText = '', lastRawLf = -1, lastCallerMarkerIdx = 0, hasNonWhitespaceRawText = false, frames = 0, received = 0;
  let observedMode: number | bigint | null = null, observedThinking: number | null = null;
  let modelComplete = false, modelCompleteAt: number | null = null, lastTextProgressAt: number | null = null, lastGenerationProgressAt: number | null = null, ended = false, grpc: number | null = null, httpStatus: number | null = null, downgrade = false, phase = 'auth';
  let thoughtHighWaterBytes = 0, allowThoughtRebase = false;
  const includeThoughts = context.includeThoughts === true && !body.native_search && !body.native_youtube;
  let reasoningContent = '', thoughtSnapshot = '', reasoningBytes = 0, sentReasoningLength = 0, thoughtEmissionDisabled = false, thoughtWrapped12_1_1 = false;
  const thoughtSummarySeen = new Set<string>();
  let observedFallback: number | bigint | null = null, downgradeReason: number | bigint | null = null, observedAttribution: string | null = null;
  const attributionMatches = (value: string | null | undefined): boolean => requiredAttribution === null || requiredAttribution(value);
  const attributionVerified = (): boolean => attributionMatches(observedAttribution);
  const isModeVerified = (): boolean => !downgrade && !outputShape.nativeRefusalPresent && modeMatches(observedMode) && attributionVerified();
  let snapshotId: string | null = null, revisionCount = 0, quotaObservation: SafeQuota | null = null, quotaFrames = 0;
  let implicitGoogleReports = 0;
  let capturedContinuation: { conversationId: string; bytes: Buffer } | null = null, observed1003ConvId: string | null = null, convIdConflict = false;
  const observedConvState: { id: string | null } = { id: null };
  let continuationVerified = !continuationRequest;
  const recordObservedConversationId = (incomingId: string | null | undefined): void => {
    if (!isNonTemporaryTurn || !incomingId || convIdConflict) return;
    if (observedConvState.id && observedConvState.id !== incomingId) {
      convIdConflict = true;
      observedConvState.id = null;
      return;
    }
    observedConvState.id = incomingId;
  };
  let emptyResponseReason: string | null = null, outputObserved = false, responseLimitReason: string | null = null, outputFailureReason: string | null = null;
  let firstVerifiedTextMarked = false;
  const outputShape: NativeOutputInspection = { nativeShareableTextBytes: 0, nativeThoughtsPresent: false, nativeThoughtBytes: 0, nativeStructuredOutputPresent: false, nativeRefusalPresent: false };
  const incremental = context.incrementalOutput === true && !body.response_format;
  const identity: { id: string; created: number; model: string; requestedThinkingLevel: number | null | undefined; ignoredTokenParameters: string[]; requestedReasoningEffort?: string | undefined; [key: string]: unknown } = { id: 'chatcmpl-' + crypto.randomBytes(16).toString('hex'), created: Math.floor(Date.now() / 1000), model: body.model as string,
    requestedThinkingLevel: body.thinking_level, ignoredTokenParameters: ['max_tokens', 'max_completion_tokens'].filter((key: string) => body[key] !== undefined),
    ...((body.reasoning_effort ?? body.reasoning?.effort) === undefined ? {} : { requestedReasoningEffort: (body.reasoning_effort ?? body.reasoning?.effort) as string }) };
  let cachedResponseMetaThinking: number | null = observedThinking;
  let cachedResponseMeta: Record<string, unknown> = { ...identity, thinkingLevel: observedThinking };
  const getResponseMeta = (): Record<string, unknown> => {
    if (cachedResponseMetaThinking !== observedThinking) {
      cachedResponseMetaThinking = observedThinking;
      cachedResponseMeta = { ...identity, thinkingLevel: observedThinking };
    }
    return cachedResponseMeta;
  };
  const preserveSelfLinks = policy.enabled ? extractLiteralSelfLinks(body) : null;
  const makeSplitter = (): ToolCallSplitter => createToolCallSplitter({ policy, stripGroundingSpans: !body.response_format, preserveSelfLinks });
  let liveSplitter: ToolCallSplitter | null = incremental ? makeSplitter() : null;
  const requireSplitter = (): ToolCallSplitter => liveSplitter as ToolCallSplitter;
  let liveItems: SplitterEvent[] = [], liveContent = '', hasNonWhitespaceLiveContent = false, livePreCallContent = '', liveCalls: SplitterToolCall[] = [], publishedContent = '', publishedCalls = 0, liveSyncedLength = 0, publishedBaseLen = 0, publishedPreview = '', publishedMode: 'content' | 'pre' | 'pre_only' | '' = '';
  const hasLiveNonWhitespace = (): boolean => hasNonWhitespaceLiveContent;
  let liveToolError: ProtocolError | null = null, liveToolErrorTailStart = 0, liveToolErrorDeadline: number | null = null;
  let validatedIdleOutput: ProbeSnapshot | null = null, readExit = 'none';
  const sink = { failed: false };
  const isSinkFailed = (): boolean => sink.failed;
  const deliver = async (event: Record<string, unknown>): Promise<void> => {
    try { await onDelta(event); }
    catch (error) { sink.failed = true; throw error; }
  };
  const deliverNonIncremental = async (items: SplitterEvent[], content: string, calls: SplitterToolCall[], { includeMeta = false }: { includeMeta?: boolean } = {}): Promise<void> => {
    const extra = includeMeta ? { response: getResponseMeta() } : {};
    if (body.response_format && !calls.length) {
      if (content) await deliver({ content, ...extra });
    } else {
      for (const item of items) {
        await deliver(item.type === 'call' ? { call: item.call, ...extra } : { content: item.text, ...extra });
      }
    }
  };
  // The sink owns the commit boundary: provider-published text may still be held.
  // Missing/invalid feedback is conservative for streaming callers.
  const committedOutput = (): { publishedBytes: number; toolCallCount: number; streamCommitted?: boolean | undefined } => {
    const state = bestEffortValue(() => context.getOutputCommitState?.());
    if (state && Number.isSafeInteger(state.publishedBytes) && state.publishedBytes >= 0 &&
        Number.isSafeInteger(state.toolCallCount) && state.toolCallCount >= 0) return state;
    return context.outputMode === 'buffered'
      ? { publishedBytes: 0, toolCallCount: 0, streamCommitted: false }
      : {
          publishedBytes: Buffer.byteLength(publishedContent),
          toolCallCount: publishedCalls,
          streamCommitted: sentReasoningLength > 0,
        };
  };
  // Gemini App may revise a same-id snapshot mid-stream, including inside tool_call
  // bodies. With deferToolCalls, calls (and any text after the first call) are held
  // until the turn is final so callers never receive draft calls that upstream rewrites.
  const deferCalls = incremental && context.deferToolCalls === true;
  const holdSoftErrorPrefix = incremental && context.holdSoftErrorPrefix === true;
  const rejectParallelCallSalvage = context.rejectParallelCallSalvage === true;
  const visibleText = (hasCalls: boolean, preCallContent: string, content: string, splitter: ToolCallSplitter, final: boolean): string => {
    if (!deferCalls || final) return content + splitter.preview();
    if (hasCalls) return preCallContent;
    return preCallContent + splitter.preview();
  };
  // Same-id revision after output was committed: accept it only if replaying the new
  // snapshot reproduces everything already delivered (visible text prefix + identical calls).
  // A recoverable TOOL_ERRORS failure in an unpublished tail is deferred so a subsequent
  // same-id revision can still repair the draft without leaking old held calls.
  const tryRebaseLive = (nextText: string): boolean => {
    let splitter = makeSplitter();
    let items: SplitterEvent[];
    let rebaseToolError: ProtocolError | null = null;
    try {
      items = splitter.push(nextText);
    } catch (splitError) {
      if (!TOOL_ERRORS.has(errorCode(splitError) ?? '')) return false;
      const replay = makeSplitter();
      items = [];
      for (let pos = 0; pos < nextText.length;) {
        const nl = nextText.indexOf('\n', pos);
        const end = nl < 0 ? nextText.length : nl + 1;
        try {
          items.push(...replay.push(nextText.slice(pos, end)));
        } catch (lineErr) {
          if (!TOOL_ERRORS.has(errorCode(lineErr) ?? '')) return false;
          rebaseToolError = lineErr as ProtocolError;
          break;
        }
        pos = end;
      }
      if (!rebaseToolError) return false;
      splitter = replay;
    }
    let content = '';
    let preCallContent = '';
    const calls: SplitterToolCall[] = [];
    for (const item of items) {
      if (item.type === 'content') {
        content += item.text;
        if (calls.length === 0) preCallContent += item.text;
      } else calls.push(item.call);
    }
    if (calls.length < publishedCalls) return false;
    for (let i = 0; i < publishedCalls; i++) {
      if (calls[i]?.function.name !== liveCalls[i]?.function.name || calls[i]?.function.arguments !== liveCalls[i]?.function.arguments) return false;
    }
    if (!visibleText(calls.length > 0, preCallContent, content, splitter, false).startsWith(publishedContent)) return false;
    // Preserve IDs of calls that were already delivered.
    let callIndex = 0;
    for (const item of items) {
      if (item.type === 'call') {
        if (callIndex < publishedCalls) item.call = liveCalls[callIndex] as SplitterToolCall;
        calls[callIndex] = item.call;
        callIndex++;
      }
    }
    liveSplitter = splitter;
    liveItems = items;
    liveContent = content; publishedBaseLen = -1;
    hasNonWhitespaceLiveContent = NON_WHITESPACE_RE.test(content);
    livePreCallContent = preCallContent;
    liveCalls = calls;
    liveSyncedLength = nextText.length;
    liveToolError = rebaseToolError;
    liveToolErrorTailStart = rebaseToolError ? (Number.isInteger(rebaseToolError.postFenceOffset) ? rebaseToolError.postFenceOffset as number : nextText.length) : 0;
    liveToolErrorDeadline = rebaseToolError && postToolIdleMs !== null ? Date.now() + postToolIdleMs : null;
    return true;
  };
  const publish = async (
    items: SplitterEvent[],
    { final = false, releaseSoftErrorHold = false }: { final?: boolean; releaseSoftErrorHold?: boolean | 'if_not_soft_error' } = {},
  ): Promise<void> => {
    for (const item of items) {
      liveItems.push(item);
      if (item.type === 'content') {
        liveContent += item.text;
        if (!hasNonWhitespaceLiveContent && NON_WHITESPACE_RE.test(item.text)) {
          hasNonWhitespaceLiveContent = true;
        }
        if (liveCalls.length === 0) livePreCallContent += item.text;
      } else {
        liveCalls.push(item.call);
      }
    }
    const nextMode: 'content' | 'pre' | 'pre_only' = (!deferCalls || final) ? 'content' : (liveCalls.length > 0 ? 'pre_only' : 'pre');
    const base = nextMode === 'content' ? liveContent : livePreCallContent;
    const preview = nextMode === 'pre_only' ? '' : requireSplitter().preview();
    const textLen = base.length + preview.length;
    let isMonotonic: boolean;
    if (publishedContent.length === 0) {
      isMonotonic = true;
    } else if (publishedBaseLen >= 0 && nextMode === publishedMode && base.length >= publishedBaseLen) {
      if (publishedPreview.length === 0) {
        isMonotonic = true;
      } else {
        const grown = base.length - publishedBaseLen;
        if (grown >= publishedPreview.length) {
          isMonotonic = base.startsWith(publishedPreview, publishedBaseLen);
        } else {
          isMonotonic = base.startsWith(publishedPreview.slice(0, grown), publishedBaseLen) &&
            preview.startsWith(publishedPreview.slice(grown));
        }
      }
    } else {
      isMonotonic = (preview.length ? base + preview : base).startsWith(publishedContent);
    }
    if (!isMonotonic) {
      const text = preview.length ? base + preview : base;
      const committed = committedOutput();
      if (snapshotId === null || committed.publishedBytes || committed.toolCallCount || committed.streamCommitted === true) failWithEvidence('NON_MONOTONIC_NATIVE_RESPONSE', {
        phase: 'output', nonMonotonicSite: 'provider_publish', sameResponseIdentity: snapshotId !== null,
        snapshotPriorBytes: Buffer.byteLength(publishedContent), snapshotNextBytes: Buffer.byteLength(text),
        snapshotCommonPrefixBytes: commonPrefixBytes(publishedContent, text), ...committed });
      await deliver({ reset: true, sameResponseIdentity: true, response: identity });
      publishedContent = ''; publishedCalls = 0; publishedBaseLen = 0; publishedPreview = ''; publishedMode = '';
    }
    const callsCommittedOrFinal = publishedCalls > 0 || (liveCalls.length > 0 && (!deferCalls || final));
    const candidateText = textLen > publishedContent.length ? (preview.length ? base + preview : base) : '';
    const holdForSoftErrorCheck =
      holdSoftErrorPrefix &&
      publishedContent.length === 0 &&
      !callsCommittedOrFinal &&
      (releaseSoftErrorHold === false
        ? couldBeSoftErrorPrefix(candidateText)
        : releaseSoftErrorHold === 'if_not_soft_error'
          ? !outputShape.nativeStructuredOutputPresent && Boolean(softErrorReason(candidateText, body, liveCalls.length))
          : false);
    if (!holdForSoftErrorCheck && textLen > publishedContent.length) {
      const content = candidateText.slice(publishedContent.length);
      await deliver({ content, response: getResponseMeta() });
      publishedContent = candidateText;
      publishedBaseLen = base.length;
      publishedPreview = preview;
      publishedMode = nextMode;
    }
    if (rejectParallelCallSalvage && (!deferCalls || final) && body.parallel_tool_calls === false && liveCalls.length > 1) {
      fail('PARALLEL_TOOL_CALLS_DISABLED');
    }
    while ((!deferCalls || final) && publishedCalls < liveCalls.length) {
      if (body.parallel_tool_calls === false && publishedCalls >= 1) fail('PARALLEL_TOOL_CALLS_DISABLED');
      const call = liveCalls[publishedCalls];
      await deliver({ call, response: getResponseMeta() });
      publishedCalls++;
    }
  };
  try {
    if (images.some(image => image.url)) {
      phase = 'upload';
      const downloadStart = performance.now();
      try {
        images = await bounded(provider.downloadImages(images, { signal: controller.signal, timeoutMs: Math.min(timeoutMs, 30000) })) as CollectedImage[];
      } finally {
        observeNative(context.timing, 'imageDownload', performance.now() - downloadStart);
      }
      if (useWireDelta) {
        const renderedMessages = context.wireRenderMessages?.(images);
        if (renderedMessages) messages = renderedMessages;
      } else {
        ({ messages, images } = buildCanonicalPrompt(body, images, undefined, policy, undefined, effectiveSearchMaxBytes, effectiveToolLimits));
        messages = appendRecovery(messages);
      }
    }
    phase = 'auth';
    let token = '';
    try { token = await bounded(provider.authManager.getValidAccessToken(accountId, { accountTest: context.accountTest === true })); }
    catch (error) { if (error instanceof ProtocolError || AUTH_PASSTHROUGH_CODES.has(errorCode(error) ?? '')) throw safeFailure(error); fail('NATIVE_AUTH_FAILED', 503); }
    if (controller.signal.aborted) await deadline;
    phase = 'upload';
    let attachments: ImageBlobCacheEntry[] = [], usedCachedKeys: string[] = [];
    if (images.length) {
      const uploadStart = performance.now();
      try {
        ({ attachments, usedCachedKeys } = await bounded(resolveNativeImageAttachments(token, images, { accountId, blobCache: provider.blobCache, uploadImages: provider.uploadImages, signal: controller.signal, timeoutMs })));
      } finally {
        observeNative(context.timing, 'imageUpload', performance.now() - uploadStart);
      }
    }
    if (controller.signal.aborted) await deadline;
    const clientInstanceId =
      context.clientInstanceId ??
      provider.clientInstanceId ??
      bestEffortValue(() => provider.authManager.getClientInstanceId?.(accountId)) ??
      null;
    // The product injects its independent transport; historical research ledgers are untouched.
    for (let blobAttempt = 0; ; blobAttempt++) {
      let toolStatusCount = 0;
      implicitGoogleReports = 0;
      phase = 'open';
      const opened = bestEffortValue(() => context.timing?.openStart?.());
      const markHeaders = typeof opened === 'function' ? (opened as () => void) : null;
      turn = openTurn(token, { messages, images: attachments, temporaryChat: temporaryChatForMode(modeCategory),
        ...(continuationRequest ? { continuation: continuationRequest.bytes } : {}),
        ...(clientInstanceId ? { clientInstanceId } : {}),
        modeCategory: isAutoModel ? null : modeCategory,
        thinkingLevel: isAutoModel ? null : body.thinking_level,
        ...(isAutoModel ? { smartModelSelection: true } : {}),
        timeoutMs, signal: controller.signal,
        emitHeaders: incremental,
        ...(markHeaders ? { onHeaders: () => { bestEffort(markHeaders); } } : {}),
        ...(context.nativeDiagnostic ? { diagnostic: context.nativeDiagnostic } : {}) });
      iterator = turn.events[Symbol.asyncIterator]();
      try {
    let cachedFallbackText: string | null = null, cachedFallbackRevision = -1, cachedFallbackComplete: boolean | null = null, cachedFallbackResult: ProbeSnapshot = { kind: 'none' };
    let idleSplitter: ToolCallSplitter | null = null, idleSyncedLen = 0, idleRevision = -1, idleErrorSnap: ProbeSnapshot | null = null, idleContent = '', idleHasNonWs = false;
    const probeFullRawText = (): ProbeSnapshot => {
      if (cachedFallbackText === rawText && cachedFallbackRevision === revisionCount && cachedFallbackComplete === modelComplete) return cachedFallbackResult;
      cachedFallbackText = rawText;
      cachedFallbackRevision = revisionCount;
      cachedFallbackComplete = modelComplete;
      if (!hasNonWhitespaceRawText || isAsyncDeepThinkPlaceholder(rawText)) {
        return (cachedFallbackResult = { kind: 'none' });
      }
      let probeItems: SplitterEvent[];
      let probeSuppressed: boolean;
      try {
        const probe = makeSplitter();
        probeItems = [...probe.push(rawText), ...probe.flush({ interrupted: !modelComplete })];
        probeSuppressed = probe.suppressed;
      } catch (probeError) {
        if (errorCode(probeError) === 'TRUNCATED_TOOL_CALL') return (cachedFallbackResult = { kind: 'streaming_tool' });
        if (TOOL_ERRORS.has(errorCode(probeError) ?? '')) return (cachedFallbackResult = { kind: 'closed_tool_error', error: probeError as ProtocolError });
        return (cachedFallbackResult = { kind: 'none' });
      }
      if (liveCalls.length > 0) return (cachedFallbackResult = { kind: 'none', suppressed: probeSuppressed });
      try {
        const { calls: probeCalls, content: rawProbeContent } = partitionSplitterItems(probeItems);
        let probeContent = rawProbeContent;
        if (!outputShape.nativeStructuredOutputPresent && softErrorReason(probeContent, body, probeCalls.length)) return (cachedFallbackResult = { kind: 'none', suppressed: probeSuppressed });
        if (body.parallel_tool_calls === false && probeCalls.length > 1) return (cachedFallbackResult = { kind: 'none', suppressed: probeSuppressed });
        validateToolCompletion(probeCalls, policy);
        if (!probeCalls.length && !probeContent.trim()) return (cachedFallbackResult = { kind: 'none', suppressed: probeSuppressed });
        if (body.response_format && !probeCalls.length) probeContent = validateStructuredOutputText(probeContent, body.response_format) as string;
        return (cachedFallbackResult = { kind: 'clean_output', hasCalls: probeCalls.length > 0, suppressed: probeSuppressed, content: probeContent, calls: probeCalls, items: probeItems });
      } catch {
        return (cachedFallbackResult = { kind: 'none', suppressed: probeSuppressed });
      }
    };
    // O(1) incremental idle classification for streaming turns via liveSplitter.state;
    // only falls back to full probe when a pending closing fence lacks trailing LF or !incremental.
    const classifyIdleSnapshot = (): ProbeSnapshot => {
      if (!hasNonWhitespaceRawText || isAsyncDeepThinkPlaceholder(rawText)) return { kind: 'none' };
      const trailingLine = lastRawLf < 0 ? rawText : rawText.slice(lastRawLf + 1);
      if (!liveSplitter) {
        if (!idleSplitter || idleRevision !== revisionCount || rawText.length < idleSyncedLen) {
          idleSplitter = makeSplitter();
          idleSyncedLen = 0;
          idleRevision = revisionCount;
          idleErrorSnap = null;
          idleContent = '';
          idleHasNonWs = false;
        }
        if (idleErrorSnap) return idleErrorSnap;
        if (rawText.length > idleSyncedLen) {
          try {
            const evs = idleSplitter.push(rawText.slice(idleSyncedLen));
            idleSyncedLen = rawText.length;
            for (let i = 0; i < evs.length; i++) {
              const ev = evs[i];
              if (ev && ev.type === 'content') {
                idleContent += ev.text;
                if (!idleHasNonWs && NON_WHITESPACE_RE.test(ev.text)) idleHasNonWs = true;
              }
            }
          } catch (probeError) {
            if (errorCode(probeError) === 'TRUNCATED_TOOL_CALL') return (idleErrorSnap = { kind: 'streaming_tool' });
            if (TOOL_ERRORS.has(errorCode(probeError) ?? '')) return (idleErrorSnap = { kind: 'closed_tool_error', error: probeError as ProtocolError });
            return (idleErrorSnap = { kind: 'none' });
          }
        }
      }
      const splitter = liveSplitter ?? idleSplitter;
      if (!splitter) return { kind: 'none' };
      if (splitter.state === 'tool_fence') {
        if (trailingLine && CLOSING_FENCE_LINE_RE.test(trailingLine)) return probeFullRawText();
        return { kind: 'streaming_tool' };
      }
      if (splitter.state === 'text' && trailingLine && PENDING_TOOL_OPEN_RE.test(trailingLine)) {
        return { kind: 'streaming_tool' };
      }
      if (!liveSplitter) {
        if (splitter.toolCallCount > 0 || policy.choice === 'required' || policy.forced) return probeFullRawText();
        if (body.response_format) {
          if (!modelComplete) {
            const tail = (trailingLine || rawText).trimEnd();
            const lastChar = tail ? tail.charCodeAt(tail.length - 1) : 0;
            // Defer full re-split/JSON parse until completion or a plausible JSON value terminator.
            if (lastChar !== 125 && lastChar !== 93 && lastChar !== 34 && lastChar !== 101 && lastChar !== 108 && (lastChar < 48 || lastChar > 57)) {
              return { kind: 'none' };
            }
          }
          return probeFullRawText();
        }
      } else {
        if (liveCalls.length > 0 || policy.choice === 'required' || policy.forced) return { kind: 'none' };
      }
      const contentStr = liveSplitter ? liveContent : idleContent;
      const hasNonWs = liveSplitter ? hasNonWhitespaceLiveContent : idleHasNonWs;
      if (hasNonWs && contentStr.length > 1024) return { kind: 'clean_output', hasCalls: false };
      const candidateText = contentStr + splitter.preview();
      if (!hasNonWs && !NON_WHITESPACE_RE.test(candidateText)) return { kind: 'none' };
      if (!outputShape.nativeStructuredOutputPresent && softErrorReason(candidateText, body, 0)) return { kind: 'none' };
      return { kind: 'clean_output', hasCalls: false };
    };
    const nextEventWithIdle = async (): Promise<IteratorResult<NativeTurnEvent, undefined> | IdleTimeoutItem> => {
      const verified = isModeVerified();
      const snap: ProbeSnapshot = (verified && !liveToolError) ? classifyIdleSnapshot() : { kind: 'none' };
      const hasParsedCalls = liveCalls.length > 0 || snap.hasCalls === true;
      const awaitingOptionalTool = policy.enabled && policy.choice === 'auto' && !hasParsedCalls;
      const requiredToolUnsatisfied = Boolean((policy.choice === 'required' || policy.forced) && !hasParsedCalls);
      const { kind: idleKind, ms: idleMs } = selectIdleDeadline({
        verified,
        hasText: hasNonWhitespaceRawText,
        hasLiveToolError: Boolean(liveToolError),
        hasClosedToolError: snap.kind === 'closed_tool_error',
        modelComplete,
        hasLiveCalls: hasParsedCalls,
        streamingTool: snap.kind === 'streaming_tool',
        cleanOutput: snap.kind === 'clean_output' && !hasParsedCalls,
        awaitingOptionalTool,
        requiredToolUnsatisfied,
        liveToolErrorDeadline,
        lastTextProgressAt,
        lastGenerationProgressAt,
        modelCompleteAt,
        postCompleteGraceMs: effectivePostCompleteGraceMs,
        postCompleteAutoWidened,
        postCompleteBaseGraceMs: postCompleteGraceMs,
        turnDeadlineAt,
        postToolErrorCompleteCapMs,
        postToolIdleMs,
        postOutputIdleMs,
        postOutputToolIdleMs,
        maxPostOutputThoughtHoldMs,
      });
      const nextPromise = (iterator as AsyncIterator<NativeTurnEvent>).next();
      if (idleMs === null) return bounded(nextPromise);
      nextPromise.catch(() => {});
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          bounded(nextPromise),
          new Promise<IdleTimeoutItem>(resolve => {
            idleTimer = setTimeout(() => { resolve({ [IDLE_TIMEOUT_SENTINEL]: idleKind as string, verified, probeError: snap.error ?? null }); }, idleMs);
            idleTimer.unref();
          }),
        ]);
      } finally {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
      }
    };
    for (;;) {
      phase = 'read';
      const item = await nextEventWithIdle();
      if (isIdleTimeoutItem(item)) {
        const idleKind = item[IDLE_TIMEOUT_SENTINEL];
        if (idleKind === 'post_complete' && item.verified && hasNonWhitespaceRawText) {
          note('post_complete_idle_finish', { bytes: Buffer.byteLength(rawText) });
          bestEffort(() => { turn?.cancel?.(); });
          readExit = 'complete_grace';
          ended = true;
          httpStatus = 200;
          grpc = 0;
          break;
        }
        if (idleKind === 'post_tool_error' && item.verified && (liveToolError || item.probeError)) {
          if (!liveToolError) liveToolError = item.probeError;
          note('post_tool_error_idle_finish', { code: liveToolError?.code, bytes: Buffer.byteLength(rawText) });
          bestEffort(() => { turn?.cancel?.(); });
          readExit = 'deferred_tool_error';
          break;
        }
        const finalSnap: ProbeSnapshot = item.verified ? classifyIdleSnapshot() : { kind: 'none' };
        note(`${idleKind}_idle_timeout`, {
          frames,
          calls: liveCalls.length || (finalSnap.calls?.length ?? 0),
          textBytes: Buffer.byteLength(rawText),
        });
        bestEffort(() => { turn?.cancel?.(); });
        const idleError = protocolError('NATIVE_TURN_TIMEOUT', 504);
        if (idleKind === 'post_tool' && item.verified && (liveCalls.length > 0 || finalSnap.hasCalls === true)) {
          idleError.postToolIdleStall = true;
          if (!incremental && finalSnap.kind === 'clean_output') validatedIdleOutput = finalSnap;
        }
        if (idleKind === 'post_output' && item.verified && finalSnap.kind === 'clean_output' && !finalSnap.hasCalls && liveCalls.length === 0) {
          idleError.postOutputIdleStall = true;
          if (!incremental) validatedIdleOutput = finalSnap;
        }
        throw idleError;
      }
      if (item.done) break;
      const event = item.value;
      if (incremental && event.type === 'headers') {
        observeNative(context.timing, 'headers');
        await deliver({ start: true, response: identity });
        continue;
      }
      if (event.type === 'frame') {
        frames++;
        received += event.bytes?.length ?? RESPONSE_LIMITS.wireBytes + 1;
        if (frames > RESPONSE_LIMITS.frames || received > RESPONSE_LIMITS.wireBytes) {
          responseLimitReason = frames > RESPONSE_LIMITS.frames ? 'frame_count' : 'wire_bytes';
          fail('NATIVE_RESPONSE_LIMIT');
        }
        phase = 'decode';
        const verifyContinuationConvId = (convId: string): void => {
          if (!continuationRequest) return;
          if (convId !== continuationRequest.expectedConvId) {
            bestEffort(() => { turn?.cancel?.(); });
            fail('CONTINUATION_STALE_HANDLE', 502);
          }
          continuationVerified = true;
        };
        if (captureContinuation || isNonTemporaryTurn) {
          const ext1014 = extractContinuationHandle(event.bytes);
          if (captureContinuation && ext1014) {
            verifyContinuationConvId(ext1014.conversationId);
            if (capturedContinuation && capturedContinuation.conversationId !== ext1014.conversationId) {
              convIdConflict = true;
              observedConvState.id = null;
            }
            capturedContinuation = ext1014;
          }
          recordObservedConversationId(ext1014?.conversationId);
        }
        const info = frameInfo(event.bytes, {
          includeThoughts,
          preferWrappedThought: thoughtWrapped12_1_1,
          nativeToolTurn: turn[INSPECTED_TOOL_REPORTS] === true,
          allowDataAnalysis,
          toolStatusRemaining: MAX_NATIVE_TOOL_STATUS_REPORTS - toolStatusCount,
        });
        if (info?.toolStatusCount) toolStatusCount += info.toolStatusCount;
        if (info?.implicitGoogleReports) implicitGoogleReports += info.implicitGoogleReports;
        if (info?.thoughtWrapped) thoughtWrapped12_1_1 = true;
        if (captureContinuation && info?.conversationId) {
          verifyContinuationConvId(info.conversationId);
          if (observed1003ConvId && observed1003ConvId !== info.conversationId) {
            convIdConflict = true;
            observedConvState.id = null;
          }
          observed1003ConvId = info.conversationId;
        }
        recordObservedConversationId(info?.conversationId);
        if (continuationRequest && !continuationVerified && info && ((info.text !== null && info.text.length > 0) || info.completed)) {
          bestEffort(() => { turn?.cancel?.(); });
          fail('CONTINUATION_STALE_HANDLE', 502);
        }
        if (info?.outputShape) {
          outputObserved = true;
          outputShape.nativeShareableTextBytes = Math.max(outputShape.nativeShareableTextBytes, info.outputShape.nativeShareableTextBytes);
          outputShape.nativeThoughtBytes = Math.max(outputShape.nativeThoughtBytes, info.outputShape.nativeThoughtBytes);
          for (const key of ['nativeThoughtsPresent', 'nativeStructuredOutputPresent', 'nativeRefusalPresent'] as const) outputShape[key] ||= info.outputShape[key];
          if (info.outputShape.nativeCompletenessState !== undefined) outputShape.nativeCompletenessState = info.outputShape.nativeCompletenessState;
        }
        if (!info) continue;
        observedFallback = info.fallback ?? observedFallback;
        downgradeReason = info.downgradeReason ?? downgradeReason;
        const frameMode = info.resolvedModeCategory;
        const hasContentOrComplete = (info.text !== null && info.text.length > 0) || info.completed;
        const frameResolved = (frameMode !== null && frameMode !== 0) || hasContentOrComplete;
        if (frameMode !== null && (frameMode !== 0 || hasContentOrComplete || observedMode === null)) {
          observedMode = frameMode;
        }
        if (frameResolved && info.attribution !== null && info.attribution.length > 0) {
          observedAttribution = info.attribution;
          if (!attributionMatches(info.attribution)) downgrade = true;
        }
        // Final generate evidence must name the requested mode unless auto selection is enabled.
        // Prior proven rejection is sticky; an unresolved zero is not a proven downgrade.
        if (!isAutoModel || autoSearch) {
          if (!isAutoModel && observedMode !== null && observedMode !== 0 && observedMode !== modeCategory) downgrade = true;
          if (info.fallback === 1 || (info.downgradeReason !== null && info.downgradeReason !== 0)) downgrade = true;
        }
        if (info.thinkingLevel !== null) {
          if (!Number.isSafeInteger(info.thinkingLevel) || (info.thinkingLevel as number) < 0 || (info.thinkingLevel as number) > 4) fail('INVALID_NATIVE_THINKING_LEVEL');
          observedThinking = info.thinkingLevel as number;
        }
        // Stop as soon as a wrong model is proven; do not pay for a full
        // downgraded answer that this gateway can never return as success.
        if (downgrade) {
          const quotaCode = quotaDowngradeCode(downgradeReason);
          if (quotaCode) fail(quotaCode, 429);
          fail('MODEL_DOWNGRADE_REJECTED');
        }
        if (outputShape.nativeRefusalPresent) fail('NATIVE_RESPONSE_REFUSED', 422);
        let textProgressed = false;
        let rebased = false;
        if (info.text !== null) {
          const id = info.responseId || null;
          if (allowTextSnapshotReplacement && !id) fail('INVALID_NATIVE_RESPONSE');
          if (snapshotId !== null && id !== snapshotId) fail('INVALID_NATIVE_RESPONSE');
          const extendsPrior = info.text.startsWith(rawText);
          if (!extendsPrior) {
            const committed = committedOutput();
            // Validate identity BEFORE asking the sink to discard any buffered data.
            if (!id || snapshotId !== id) failWithEvidence('NON_MONOTONIC_NATIVE_RESPONSE', {
              phase: 'decode', nonMonotonicSite: 'snapshot_identity', sameResponseIdentity: false,
              snapshotPriorBytes: Buffer.byteLength(rawText), snapshotNextBytes: Buffer.byteLength(info.text),
              snapshotCommonPrefixBytes: commonPrefixBytes(rawText, info.text), ...committed });
            if (incremental && (committed.publishedBytes || committed.toolCallCount || committed.streamCommitted === true)) {
              if (!tryRebaseLive(info.text)) failWithEvidence('NON_MONOTONIC_NATIVE_RESPONSE', {
                phase: 'decode', nonMonotonicSite: 'snapshot_stream', sameResponseIdentity: true,
                snapshotPriorBytes: Buffer.byteLength(rawText), snapshotNextBytes: Buffer.byteLength(info.text),
                snapshotCommonPrefixBytes: commonPrefixBytes(rawText, info.text), ...committed });
              note('snapshot_rebase', { priorBytes: Buffer.byteLength(rawText), nextBytes: Buffer.byteLength(info.text) });
              rebased = true;
            } else if (incremental) {
              if (liveSyncedLength > 0) await deliver({ reset: true, sameResponseIdentity: true, response: identity });
              liveSplitter = makeSplitter(); liveItems = []; liveContent = ''; hasNonWhitespaceLiveContent = false; livePreCallContent = ''; liveCalls = []; publishedContent = ''; publishedCalls = 0; liveSyncedLength = 0; publishedBaseLen = 0; publishedPreview = ''; publishedMode = ''; liveToolError = null; liveToolErrorTailStart = 0; liveToolErrorDeadline = null;
            }
          }
          if (id) snapshotId = id;
          if (!extendsPrior) {
            revisionCount++;
            lastCallerMarkerIdx = 0;
            thoughtHighWaterBytes = 0;
            allowThoughtRebase = false;
            if (sentReasoningLength === 0) {
              reasoningContent = '';
              thoughtSnapshot = '';
              reasoningBytes = 0;
              thoughtSummarySeen.clear();
              thoughtEmissionDisabled = false;
            }
          }
          if (info.text !== rawText) {
            const progressAt = Date.now();
            modelComplete = info.completed;
            modelCompleteAt = modelComplete ? progressAt : null;
            lastTextProgressAt = progressAt;
            lastGenerationProgressAt = progressAt;
            allowThoughtRebase = true;
            textProgressed = true;
            if (!extendsPrior) {
              hasNonWhitespaceRawText = NON_WHITESPACE_RE.test(info.text);
              lastRawLf = info.text.lastIndexOf('\n');
            } else {
              if (!hasNonWhitespaceRawText) {
                hasNonWhitespaceRawText = NON_WHITESPACE_RE.test(info.text.slice(rawText.length));
              }
              for (let i = info.text.length - 1; i >= rawText.length; i--) {
                if (info.text.charCodeAt(i) === 10) { lastRawLf = i; break; }
              }
            }
          }
          rawText = info.text;
        } else if (snapshotId !== null && info.responseId && info.responseId !== snapshotId) {
          fail('INVALID_NATIVE_RESPONSE');
        }
        // Completion evidence applies ONLY after frame identity and monotonicity checks succeed.
        if (!textProgressed) {
          const wasComplete = modelComplete;
          modelComplete ||= info.completed;
          if (!wasComplete && modelComplete) modelCompleteAt = Date.now();
        }
        const hadAllowThoughtRebase = allowThoughtRebase;
        const frameThoughtBytes = info.outputShape.nativeThoughtBytes;
        if (textProgressed) {
          // Keep allowThoughtRebase armed if this text-progress frame also carried the tail
          // of pre-text thoughts; if a smaller post-text block already started here, rebase now.
          if (frameThoughtBytes > thoughtHighWaterBytes) thoughtHighWaterBytes = frameThoughtBytes;
          else if (frameThoughtBytes > 0 && frameThoughtBytes < thoughtHighWaterBytes) {
            thoughtHighWaterBytes = frameThoughtBytes;
            allowThoughtRebase = false;
          }
        } else if (frameThoughtBytes > 0) {
          if (frameThoughtBytes > thoughtHighWaterBytes) {
            thoughtHighWaterBytes = frameThoughtBytes;
            allowThoughtRebase = false;
            if (lastTextProgressAt !== null) lastGenerationProgressAt = Date.now();
          } else if (frameThoughtBytes < thoughtHighWaterBytes && allowThoughtRebase) {
            // Post-text new thought block restarted at a smaller byte count: rebase once
            // without advancing the clock; a subsequent strictly larger frame must prove progress.
            thoughtHighWaterBytes = frameThoughtBytes;
            allowThoughtRebase = false;
          }
        }
        if (includeThoughts && !thoughtEmissionDisabled && typeof info.thoughtText === 'string' && info.thoughtText.length > 0 && info.thoughtText !== thoughtSnapshot) {
          const nextThought = info.thoughtText;
          if (sentReasoningLength === 0 && lastTextProgressAt === null) {
            const nextBytes = Buffer.byteLength(nextThought, 'utf8');
            if (nextBytes <= MAX_THOUGHT_STREAM_BYTES) {
              reasoningContent = nextThought;
              reasoningBytes = nextBytes;
              thoughtSnapshot = nextThought;
            } else {
              reasoningContent = '';
              thoughtSnapshot = '';
              reasoningBytes = 0;
              thoughtEmissionDisabled = true;
            }
          } else {
            let thoughtDelta = '';
            if (nextThought.startsWith(thoughtSnapshot)) {
              thoughtDelta = nextThought.slice(thoughtSnapshot.length);
            } else if (thoughtSnapshot.startsWith(nextThought)) {
              thoughtDelta = '';
            } else if (hadAllowThoughtRebase && lastTextProgressAt !== null) {
              thoughtDelta = (reasoningContent ? '\n\n' : '') + nextThought;
            } else {
              thoughtEmissionDisabled = true;
            }
            if (thoughtDelta) {
              const deltaBytes = Buffer.byteLength(thoughtDelta, 'utf8');
              if (reasoningBytes + deltaBytes <= MAX_THOUGHT_STREAM_BYTES) {
                reasoningContent += thoughtDelta;
                reasoningBytes += deltaBytes;
                thoughtSnapshot = nextThought;
              } else {
                thoughtEmissionDisabled = true;
              }
            }
          }
        } else if (
          includeThoughts &&
          !thoughtEmissionDisabled &&
          !thoughtSnapshot &&
          typeof info.thoughtSummary === 'string' &&
          info.thoughtSummary.length > 0 &&
          !thoughtSummarySeen.has(info.thoughtSummary)
        ) {
          const summary = info.thoughtSummary;
          thoughtSummarySeen.add(summary);
          const thoughtDelta = (reasoningContent ? '\n\n' : '') + summary;
          const deltaBytes = Buffer.byteLength(thoughtDelta, 'utf8');
          if (reasoningBytes + deltaBytes <= MAX_THOUGHT_STREAM_BYTES) {
            reasoningContent += thoughtDelta;
            reasoningBytes += deltaBytes;
          } else {
            thoughtEmissionDisabled = true;
          }
        }
        const thoughtVerified =
          includeThoughts &&
          incremental &&
          !downgrade &&
          !outputShape.nativeRefusalPresent &&
          !liveToolError &&
          continuationVerified &&
          (isAutoModel
            ? (observedMode !== null && Number(observedMode) > 0)
            : (modeMatches(observedMode) && attributionVerified()));
        if (thoughtVerified && reasoningContent.length > sentReasoningLength) {
          const delta = reasoningContent.slice(sentReasoningLength);
          sentReasoningLength = reasoningContent.length;
          await deliver({ reasoning_content: delta, response: getResponseMeta() });
        }
        if (!firstVerifiedTextMarked && isModeVerified() && hasNonWhitespaceRawText) {
          firstVerifiedTextMarked = true;
          observeNative(context.timing, 'firstVerifiedText');
        }
        if (incremental && !liveToolError && modeMatches(observedMode) && attributionVerified() && (rebased || liveSyncedLength < rawText.length)) {
          if (rebased) {
            await publish([]);
          } else {
            const delta = rawText.slice(liveSyncedLength);
            liveSyncedLength = rawText.length;
            try {
              await publish(requireSplitter().push(delta));
            } catch (splitError) {
              // Defer recoverable tool-protocol errors briefly until stream completion so
              // upstream completion/downgrade/refusal evidence is fully verified and
              // automatic tool_protocol recovery (or same-ID revision) can run cleanly.
              if (!sink.failed && TOOL_ERRORS.has(errorCode(splitError) ?? '')) {
                const err = splitError as ProtocolError;
                liveToolError = err;
                liveToolErrorTailStart = Number.isInteger(err.postFenceOffset) ? err.postFenceOffset as number : rawText.length;
                liveToolErrorDeadline = postToolIdleMs === null ? null : Date.now() + postToolIdleMs;
              } else {
                throw splitError;
              }
            }
          }
          // Once valid output or tool_call(s) have been parsed and the model begins hallucinating
          // a fake [Caller tool result], stop upstream immediately instead of waiting
          // minutes for the model to finish generating discarded text.
          if (!liveToolError && requireSplitter().suppressed && (liveCalls.length > 0 || hasLiveNonWhitespace()) && !downgrade && !outputShape.nativeRefusalPresent) {
            note('early_stop_post_tool_hallucination', { calls: liveCalls.length });
            bestEffort(() => { turn?.cancel?.(); });
            readExit = liveCalls.length > 0 ? 'suppressed_after_valid_call' : 'suppressed_after_valid_text';
            ended = true;
            modelComplete = true;
            httpStatus = 200;
            grpc = 0;
            break;
          }
        }
        if (!incremental && !allowTextSnapshotReplacement && rawText.length > 0 && isModeVerified()) {
          const markerIdx = rawText.indexOf('[Caller tool result]', lastCallerMarkerIdx);
          if (markerIdx !== -1) {
            const snap = probeFullRawText();
            if (snap.kind === 'closed_tool_error' && snap.error?.toolProtocolReason === 'hallucinated_caller_result') {
              liveToolError = snap.error;
              note('early_stop_post_tool_error', { code: liveToolError.code, bytes: Buffer.byteLength(rawText) });
              bestEffort(() => { turn?.cancel?.(); });
              readExit = 'deferred_tool_error';
              break;
            }
            if (snap.suppressed) {
              note('early_stop_post_tool_hallucination', { calls: snap.calls?.length ?? 0 });
              bestEffort(() => { turn?.cancel?.(); });
              readExit = snap.hasCalls ? 'suppressed_after_valid_call' : 'suppressed_after_valid_text';
              ended = true;
              modelComplete = true;
              httpStatus = 200;
              grpc = 0;
              break;
            }
            const markerLineNl = rawText.indexOf('\n', markerIdx + 20);
            if (markerLineNl !== -1 && rawText.indexOf('\n', markerLineNl + 1) !== -1) {
              lastCallerMarkerIdx = markerIdx + 20;
            }
          }
        }
        if (incremental && liveToolError && isModeVerified()) {
          const postErrorTail = rawText.slice(liveToolErrorTailStart);
          const postErrorTailBytes = Buffer.byteLength(postErrorTail);
          const graceExpired = liveToolErrorDeadline !== null && Date.now() >= liveToolErrorDeadline;
          if (postErrorTail.includes('[Caller tool result]') || postErrorTailBytes > 4096 || graceExpired) {
            note('early_stop_post_tool_error', { code: liveToolError.code, bytes: postErrorTailBytes });
            bestEffort(() => { turn?.cancel?.(); });
            readExit = 'deferred_tool_error';
            break;
          }
        }
        if (info.quotaObservation) {
          quotaFrames++;
          if (quotaFrames > 16) quotaObservation = null;
          else if (info.quotaObservation.source === 'official') quotaObservation = mergeQuotaObservation(quotaObservation, info.quotaObservation);
        }
      } else if (event.type === 'end') {
        phase = 'end'; readExit = 'wire_end'; ended = true; grpc = event.grpcStatus ?? null; httpStatus = event.httpStatus ?? null;
        if (event.httpStatus === 429 || grpc === 8) fail('NATIVE_RATE_LIMITED', 429);
        if (event.httpStatus === 401 || grpc === 16) fail('NATIVE_AUTH_REJECTED');
        if (event.httpStatus === 403 || grpc === 7) fail('NATIVE_PERMISSION_REJECTED');
        if (event.httpStatus === 200 && grpc === 9) fail('NATIVE_PRECONDITION_REQUIRED');
        if (event.httpStatus === 503 || grpc === 14) fail('NATIVE_UPSTREAM_UNAVAILABLE', 503);
        if (event.httpStatus !== 200 || (grpc !== null && grpc !== 0)) fail('NATIVE_TURN_FAILED');
        if (continuationRequest && !continuationVerified) fail('CONTINUATION_STALE_HANDLE', 502);
        break;
      } else fail('INVALID_NATIVE_EVENT');
    }
        break;
      } catch (turnErr) {
        const safeErr = safeFailure(turnErr);
        const isStaleBlob =
          usedCachedKeys.length > 0 &&
          frames === 0 &&
          !outputObserved &&
          !controller.signal.aborted &&
          STALE_BLOB_CODES.has(safeErr.code);
        if (isStaleBlob) {
          for (const key of usedCachedKeys) provider.blobCache?.delete(key);
        }
        if (!isStaleBlob || blobAttempt !== 0 || continuationRequest) throw turnErr;
        bestEffort(() => { turn?.cancel?.(); });
        turn = undefined; iterator = undefined; ended = false; grpc = null; httpStatus = null;
        phase = 'upload';
        observeNative(context.timing, 'blobRetry');
        const retryUploadStart = performance.now();
        try {
          ({ attachments, usedCachedKeys } = await bounded(resolveNativeImageAttachments(token, images, { accountId, blobCache: provider.blobCache, uploadImages: provider.uploadImages, signal: controller.signal, timeoutMs, bypassCache: true })));
        } finally {
          observeNative(context.timing, 'imageUpload', performance.now() - retryUploadStart);
        }
        if (isControllerAborted()) await deadline;
      }
    }
    phase = 'validate';
    if (downgrade) fail('MODEL_DOWNGRADE_REJECTED');
    if (outputShape.nativeRefusalPresent) fail('NATIVE_RESPONSE_REFUSED', 422);
    if (readExit === 'deferred_tool_error' && liveToolError) {
      if (!modeMatches(observedMode)) fail('MISSING_NATIVE_MODE_EVIDENCE');
      if (!attributionVerified()) fail('MODEL_DOWNGRADE_REJECTED');
      throw liveToolError;
    }
    if (!ended) fail('INCOMPLETE_NATIVE_RESPONSE');
    // An ordinary RPC close is not model completion. Async UI placeholders
    // must be non-retryable or PI will repeatedly submit fresh generations.
    if (isAsyncDeepThinkPlaceholder(rawText)) fail('NATIVE_ASYNC_RESPONSE_UNSUPPORTED', 422);
    if (!modelComplete) fail('INCOMPLETE_NATIVE_RESPONSE');
    if (!modeMatches(observedMode)) fail('MISSING_NATIVE_MODE_EVIDENCE');
    if (!attributionVerified()) fail('MODEL_DOWNGRADE_REJECTED');
    if (!hasNonWhitespaceRawText) {
      if (outputShape.nativeShareableTextBytes || outputShape.nativeStructuredOutputPresent) fail('NATIVE_OUTPUT_NOT_TEXT', 422);
      emptyResponseReason = rawText.length ? 'whitespace_only' : outputShape.nativeThoughtsPresent ? 'thoughts_only' : 'no_text';
      fail('EMPTY_NATIVE_RESPONSE');
    }
    let items: SplitterEvent[];
    let outputSuppressed = false;
    if (incremental) {
      if (liveToolError) throw liveToolError;
      if (liveSyncedLength < rawText.length) {
        const delta = rawText.slice(liveSyncedLength);
        liveSyncedLength = rawText.length;
        await publish(requireSplitter().push(delta));
      }
      await publish(requireSplitter().flush(), { final: true });
      outputSuppressed = requireSplitter().suppressed;
      items = liveItems;
    }
    else {
      const splitter = makeSplitter();
      items = [...splitter.push(rawText), ...splitter.flush()];
      outputSuppressed = splitter.suppressed;
    }
    const { calls, content: rawContent } = partitionSplitterItems(items);
    let content = rawContent;
    if (!outputShape.nativeStructuredOutputPresent) {
      outputFailureReason = softErrorReason(content, body, calls.length);
      if (outputFailureReason) fail('NATIVE_SOFT_ERROR_RESPONSE');
    }
    if (body.parallel_tool_calls === false && calls.length > 1) fail('PARALLEL_TOOL_CALLS_DISABLED');
    validateToolCompletion(calls, policy);
    if (!calls.length && !content.trim()) { emptyResponseReason = 'post_parse_empty'; fail('EMPTY_NATIVE_RESPONSE'); }
    if (body.response_format && !calls.length) {
      content = validateStructuredOutputText(content, body.response_format) as string;
    }
    const cleanWireComplete =
      captureContinuation &&
      // post-complete grace is a valid clean finish after a verified completed
      // frame; the upstream often holds the end frame open past the grace.
      (readExit === 'wire_end' || readExit === 'complete_grace') &&
      !outputSuppressed &&
      httpStatus === 200 &&
      (grpc === 0 || grpc === null) &&
      !convIdConflict &&
      capturedContinuation !== null &&
      (!observed1003ConvId || observed1003ConvId === capturedContinuation.conversationId) &&
      (!continuationRequest || (continuationVerified && continuationRequest.expectedConvId === capturedContinuation.conversationId));
    const result: NativeTurnResult = {
      ...identity,
      resolvedModeCategory: observedMode,
      ...(observedAttribution !== null ? { attribution: observedAttribution } : {}),
      ...(includeThoughts && reasoningContent ? { reasoning_content: reasoningContent } : {}),
      content,
      calls,
      frames,
      thinkingLevel: observedThinking,
      continued: Boolean(continuationRequest),
      ...(cleanWireComplete ? { continuationHandle: { conversationId: (capturedContinuation as { conversationId: string }).conversationId, bytes: Buffer.from((capturedContinuation as { bytes: Buffer }).bytes) } } : {}),
    };
    if (quotaObservation) result.quotaObservation = { ...quotaObservation, observedModel: body.model as string };
    if (snapshotId !== null) { result.revisionCount = revisionCount; result.textSnapshotPolicy = 'same-id-whole-text-replacement'; }
    if (!convIdConflict && observedConvState.id) {
      Object.defineProperty(result, 'conversationId', { value: observedConvState.id, enumerable: false, configurable: true });
    }
    result.nativeEvidence = safeNativeEvidence({ phase: 'validate', upstreamHttpStatus: httpStatus, grpcStatus: grpc,
      wireEnded: readExit === 'wire_end', modelCompleted: modelComplete, frameCount: frames, receivedBytes: received,
      observedMode, observedThinking, fallback: observedFallback, downgradeReason,
      nativeTextBytes: Buffer.byteLength(rawText), ...outputShape,
      ...(implicitGoogleReports > 0 ? { implicitGoogleReports } : {}),
      nativeResponseRevisions: revisionCount, nativeResponseIdentityVerified: snapshotId !== null });
    phase = 'output';
    if (incremental) {
      await publish([], { final: true, releaseSoftErrorHold: true });
    }
    if (!incremental && includeThoughts && reasoningContent && context.incrementalOutput === true) {
      await deliver({ reasoning_content: reasoningContent, response: getResponseMeta() });
    }
    if (!incremental) await deliverNonIncremental(items, content, calls, { includeMeta: context.incrementalOutput === true || calls.length > 0 });
    note('provider_success', implicitGoogleReports > 0 ? { implicitGoogleReports } : undefined);
    return result;
  } catch (caughtError) {
    let error: unknown = caughtError;
    const errCode = errorCode(error);
    const toolRejected = errCode === 'UNSUPPORTED_NATIVE_TOOL_REPORT' || errCode === 'UNSUPPORTED_NATIVE_TOOL_EVENT';
    const modeVerified = !toolRejected && isModeVerified();
    // Only an accepted snapshot may authorize releasing held tool calls; a rejected
    // frame (wrong identity or failed rebase) must never promote old draft calls.
    const snapshotAccepted = !REJECTED_SNAPSHOT_CODES.has(errorCode(error) ?? '');
    const isSoftError = errCode === 'NATIVE_SOFT_ERROR_RESPONSE';
    const releaseHeld = snapshotAccepted && (errorField(error, 'postToolIdleStall') === true || modelComplete || errorCode(error) === 'NATIVE_TURN_TIMEOUT');
    const releaseSoftErrorMode: boolean | 'if_not_soft_error' = releaseHeld && !isSoftError ? 'if_not_soft_error' : false;
    const isBatchViolation = (c: string | undefined): boolean => c === 'TOOL_CALL_LIMIT' || c === 'PARALLEL_TOOL_CALLS_DISABLED';
    if (incremental && !isSoftError && !liveToolError && modeVerified && !isSinkFailed()) {
      try { await publish(requireSplitter().flush({ interrupted: true }), { final: releaseHeld, releaseSoftErrorHold: releaseSoftErrorMode }); }
      catch (flushError) {
        if (isSinkFailed() || isBatchViolation(errorCode(flushError))) error = flushError;
        else if (releaseHeld && deferCalls) {
          try { await publish([], { final: true, releaseSoftErrorHold: releaseSoftErrorMode }); } catch (releaseError) { if (isSinkFailed() || isBatchViolation(errorCode(releaseError))) error = releaseError; }
        }
      }
    }
    // Deferred tool-protocol errors (or transport reset/timeout after a bad tail) leave
    // earlier validated calls from the same accepted snapshot eligible for salvage,
    // except turn-level batch cardinality violations (TOOL_CALL_LIMIT / PARALLEL_TOOL_CALLS_DISABLED).
    const noBatchSalvage = isBatchViolation(errorCode(error)) || isBatchViolation(errorCode(liveToolError));
    if (deferCalls && modeVerified && !isSinkFailed() && snapshotAccepted && publishedCalls < liveCalls.length &&
        !noBatchSalvage && (TOOL_ERRORS.has(errorCode(error) ?? '') || releaseHeld)) {
      try { await publish([], { final: true }); } catch (releaseError) { if (isSinkFailed() || isBatchViolation(errorCode(releaseError))) error = releaseError; }
    }
    if (incremental && errorField(error, 'postToolIdleStall') === true && publishedCalls === 0) clearErrorField(error, 'postToolIdleStall');
    if (incremental && errorField(error, 'postOutputIdleStall') === true && !publishedContent.trim().length) clearErrorField(error, 'postOutputIdleStall');
    let nonIncrementalDelivered: ProbeSnapshot | null = null;
    if (!incremental && !liveToolError && modeVerified && !isSinkFailed() &&
        (errorField(error, 'postOutputIdleStall') === true || errorField(error, 'postToolIdleStall') === true) &&
        validatedIdleOutput && ((validatedIdleOutput.content as string).length || (validatedIdleOutput.calls as SplitterToolCall[]).length)) {
      try {
        await deliverNonIncremental(validatedIdleOutput.items as SplitterEvent[], validatedIdleOutput.content as string, validatedIdleOutput.calls as SplitterToolCall[], { includeMeta: true });
        nonIncrementalDelivered = validatedIdleOutput;
      } catch (sinkError) {
        error = sinkError;
      }
    }
    const safe = safeFailure(error);
    if (!modeVerified) safe.unverifiedOutput = true;
    note('provider_failure', { code: safe.code });
    const transport: Record<string, unknown> = bestEffortValue(() => turn?.getSafeStatus?.()) ?? {};
    const committedOnFailure = committedOutput();
    const rawEvidence = errorField(error, 'nativeEvidence');
    const errorEvidence: Record<string, unknown> = plainObject(rawEvidence) ? rawEvidence : {};
    safe.nativeEvidence = safeNativeEvidence({
      // Keep guard-site diagnostics raised deeper in this turn; they are byte counts only.
      ...((committedOnFailure.publishedBytes > 0 || committedOnFailure.toolCallCount > 0 || TOOL_ERRORS.has(safe.code)) ? committedOnFailure : {}),
      ...errorEvidence,
      phase, upstreamHttpStatus: transport.httpStatus ?? httpStatus,
      grpcStatus: transport.grpcStatus ?? grpc,
      http2ResetCode: transport.http2ResetCode,
      http2GoawayCode: transport.http2GoawayCode,
      http2GoawayReason: transport.http2GoawayReason,
      http2FailureScope: transport.http2FailureScope,
      pingSentCount: transport.pingSentCount,
      lastApplicationDataAgoMs: transport.lastApplicationDataAgoMs,
      transportElapsedMs: transport.transportElapsedMs,
      connectionEndObserved: transport.connectionEndObserved,
      streamCloseCode: transport.streamCloseCode,
      upstreamMessage: transport.grpcMessage,
      wireEnded: transport.ended ?? (readExit === 'wire_end'), modelCompleted: modelComplete,
      frameCount: frames, receivedBytes: transport.receivedBytes ?? received,
      observedMode, observedThinking,
      fallback: observedFallback, downgradeReason,
      toolProtocolReason: safe.toolProtocolReason,
      ...((readExit === 'deferred_tool_error' || (readExit === 'complete_grace' && phase === 'validate' && TOOL_ERRORS.has(safe.code))) ? { toolErrorEarlyStop: true } : {}),
      ...(outputObserved ? { nativeTextBytes: Buffer.byteLength(rawText), ...outputShape,
        nativeResponseRevisions: revisionCount, nativeResponseIdentityVerified: snapshotId !== null } : {}),
      ...(responseLimitReason ? { nativeResponseLimitReason: responseLimitReason } : {}),
      ...(outputFailureReason ? { outputFailureReason, outputFailureSource: 'exact_text_signature', outputToolCalls: 0 } : {}),
      ...(emptyResponseReason ? { emptyResponseReason } : {}),
      ...(implicitGoogleReports > 0 ? { implicitGoogleReports } : {}),
    });
    const partial = (incremental && modeVerified && (publishedContent.length || publishedCalls))
      ? { content: publishedContent, calls: liveCalls.slice(0, publishedCalls) }
      : nonIncrementalDelivered;
    if (partial) safe.partialResult = { ...identity, content: partial.content, calls: partial.calls,
      thinkingLevel: observedThinking, resolvedModeCategory: observedMode, ...(observedAttribution !== null ? { attribution: observedAttribution } : {}), nativeEvidence: safe.nativeEvidence };
    if (!convIdConflict && observedConvState.id) {
      Object.defineProperty(safe, 'conversationId', { value: observedConvState.id, enumerable: false, configurable: true });
    }
    throw safe;
  }
  finally {
    note('provider_cleanup');
    clearTimeout(timer);
    context.signal?.removeEventListener('abort', abort);
    bestEffort(() => { turn?.cancel?.(); });
    controller.abort();
    // Do not wait for a stuck async generator on timeout/cancellation.
    bestEffort(() => { void Promise.resolve(iterator?.return?.()).catch(() => undefined); });
  }
}

