import crypto from 'node:crypto';
import { NativeDirectProvider as NativeDirectProviderImpl } from '../../src/native-provider.ts';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.ts';
import { createImageBlobCache } from '../../src/gateway/image-upload.ts';
import { TOOL_ERRORS, automaticRecoveryKind as defaultAutomaticRecoveryKind } from '../../src/gateway/automatic-recovery.ts';
import { canCompleteInterruptedOutput as canCompleteInterruptedOutputImpl } from '../../src/gateway/output-recovery.ts';
import { measurePromptImagePayload as measurePromptImagePayloadImpl, estimateUsage as estimateUsageImpl } from '../../src/openai-usage.ts';
import { CANONICAL_BUILT, normalizeChatRequest, toChatAnnotations as toChatAnnotationsImpl } from '../../src/openai-contract.ts';
import { ContinuationCache, buildContinuationPlan } from '../../src/gateway/continuation-cache.ts';
import type { ContinuationBodyView, ContinuationGuard, ContinuationPlan } from '../../src/gateway/continuation-cache.ts';
import { createContinuationStore, resolvePrefixCacheStorePath, type ContinuationStore } from '../../src/gateway/continuation-store.ts';
import { PrefixCacheAttempt } from '../../src/gateway/app-prefix-cache.ts';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.ts';
import { runNativeToolTurn } from '../../src/gateway/native-search-diagnostic.ts';
import { bestEffort } from '../../src/best-effort.ts';
import { normalizeOpenCodeModelId } from './models.ts';
import { DEFAULT_OPENCODE_TIMEOUT_MS, resolvePrefixCacheEnabled } from './options.ts';
export { DEFAULT_OPENCODE_TIMEOUT_MS };
import { codedErrorView, getRequestHeader, getRequestSignal, getRequestUrl, jsonErrorResponse, measurePromptChars, readRequestJson } from './fetch-request.ts';
import type { ChatBodyRecord } from './fetch-request.ts';
export type { ChatBodyRecord } from './fetch-request.ts';


// 输入：直接调用产出的工具调用条目；输出：可写入 Chat 消息的条目视图；预期：未知字段原样保留。
export interface DirectToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
  [key: string]: unknown;
}

// 输入：直接调用结果；输出：桥接层消费的字段视图；预期：缺失字段按 undefined 处理。
export interface DirectTurnResult {
  content?: string;
  reasoning_content?: string | undefined;
  calls?: DirectToolCall[];
  annotations?: unknown[];
  id?: string;
  model?: string;
  incomplete?: unknown;
  incompleteDetails?: unknown;
}

// 输入：直接调用增量事件；输出：桥接层转发的文本/工具增量；预期：未知事件字段忽略。
export interface DirectDelta {
  content?: string;
  reasoning_content?: string | undefined;
  call?: DirectToolCall;
  reset?: boolean;
  [key: string]: unknown;
}


// 输入：直接轮次函数；输出：桥接层使用的可调用视图；预期：仅转发给 provider 构造选项。
export type OpenTurnFunction = (
  accessToken: string,
  options: Record<string, unknown>,
  dependencies?: Record<string, unknown>,
) => Promise<unknown>;

// 输入：图片上传函数；输出：桥接层使用的可调用视图；预期：仅转发给 provider 构造选项。
export type UploadImagesFunction = (
  accessToken: string,
  images: unknown[],
  options?: Record<string, unknown>,
  dependencies?: Record<string, unknown>,
) => Promise<unknown>;

// 输入：令牌解析选项；输出：令牌字符串或带层级/epoch 的结果；预期：桥接层据此决定重试账号。
export interface ResolvedAccessToken {
  accessToken: string;
  subscriptionTier?: string | undefined;
  accountEpoch?: number | undefined;
  accountKey?: string | undefined;
  accountLabel?: string | undefined;
}
export type ResolveAccessTokenFunction = (options: {
  signal?: AbortSignal | undefined;
  forceRefresh?: boolean | undefined;
}) => Promise<string | ResolvedAccessToken | null | undefined>;

// 输入：runTurn 上下文；输出：provider 消费的选项视图；预期：恢复与提交状态回调原样传递。
interface RunTurnContext {
  incrementalOutput: boolean;
  includeThoughts?: boolean | undefined;
  deferToolCalls: boolean;
  signal?: AbortSignal | undefined;
  recoveryCode?: string | null | undefined;
  recoveryReason?: unknown;
  getOutputCommitState: () => { publishedBytes: number; toolCallCount: number; streamCommitted?: boolean | undefined };
  timeoutMs: number;
  preNormalized?: boolean | undefined;
  wireMessages?: unknown[] | undefined;
  wireImageOffset?: number | undefined;
  wireRenderMessages?: ((images: readonly { kind?: unknown; mimeType?: unknown }[]) => Array<{ role: string; content: string }>) | undefined;
  continuation?: { bytes: Buffer; expectedConvId: string } | undefined;
  captureContinuation?: boolean | undefined;
}

// 输入：native provider 类；输出：桥接层构造视图；预期：仅用于本模块实例化。
type NativeDirectProviderCtor = new (
  authManager: { getValidAccessToken: () => Promise<string> },
  options: {
    openTurn?: OpenTurnFunction | undefined;
    uploadImages?: UploadImagesFunction | undefined;
    blobCache?: unknown;
    nativeToolRunner?: unknown;
    modelAlias: string;
    allowAutoModel: boolean;
    timeoutMs: number;
    postCompleteGraceMs?: number | undefined;
  },
) => {
  runTurn: (
    accountId: string,
    payload: ChatBodyRecord,
    onDelta: (ev: DirectDelta) => void | Promise<void>,
    context: RunTurnContext,
  ) => Promise<DirectTurnResult>;
};
const NativeDirectProvider = NativeDirectProviderImpl as unknown as NativeDirectProviderCtor;

// 输入：上游辅助函数；输出：本地类型视图；预期：运行时函数不变，仅收紧调用签名。
const canCompleteInterruptedOutput = canCompleteInterruptedOutputImpl as (options: {
  error?: unknown;
  publishedBytes?: number;
  callCount?: number;
  hasVisibleText?: boolean;
  aborted?: boolean;
  allowPrefixPartialOnTransport?: boolean;
  salvageToolErrors?: boolean;
  toolErrors?: ReadonlySet<string> | null;
}) => boolean;
const measurePromptImagePayload = measurePromptImagePayloadImpl as (
  body: unknown,
) => { imageCount: number };
const estimateUsage = estimateUsageImpl as (options: {
  promptChars: number;
  imageCount: number;
  outputBytes: number;
  cachedPromptChars?: number;
}) => Record<string, unknown>;
const toChatAnnotations = toChatAnnotationsImpl as (annotations: unknown[]) => unknown[];
type AutomaticRecoveryKindFunction = (
  error: unknown,
  model: string,
  options: { allowAutoModel: boolean },
) => string | null;
const defaultAutomaticRecoveryKindTyped =
  defaultAutomaticRecoveryKind as AutomaticRecoveryKindFunction;

// 输入：fetch 工厂依赖；输出：OpenCode fetch 桥接函数；预期：resolveAccessToken 必填。
export interface OpenCodeFetchDeps {
  resolveAccessToken: ResolveAccessTokenFunction;
  getSubscriptionTier?: (() => string) | undefined;
  openTurn?: OpenTurnFunction | undefined;
  uploadImages?: UploadImagesFunction | undefined;
  automaticRecoveryKind?: AutomaticRecoveryKindFunction | undefined;
  fallbackFetch?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
  postCompleteGraceMs?: number | undefined;
  keepaliveMs?: number | undefined;
  sseHighWaterBytes?: number | undefined;
  sseMaxBufferedBytes?: number | undefined;
  streamThoughts?: boolean | undefined;
  prefixCacheEnabled?: boolean | (() => boolean) | undefined;
  prefixCacheMaxEntries?: number | undefined;
  prefixCacheStore?: ContinuationStore | null | undefined;
  prefixCachePersist?: boolean | string | null | undefined;
  continuationCache?: ContinuationCache | undefined;
}

const KEEPALIVE_INTERVAL_MS = 15_000;
const DEFAULT_TIMEOUT_MS = DEFAULT_OPENCODE_TIMEOUT_MS;
const DEFAULT_SSE_HIGH_WATER_BYTES = 256 * 1024;
const DEFAULT_SSE_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const PREFIX_CACHE_OWNER = 'gemini-app';
const PREFIX_CACHE_ACCOUNT_ID = 'opencode-session';
const PRE_OUTPUT_CONTINUATION_FALLBACK_CODES = new Set([
  'CONTINUATION_STALE_HANDLE',
  'NATIVE_TURN_FAILED',
  'NATIVE_PRECONDITION_REQUIRED',
  'NATIVE_HTTP_REJECTED',
  'NATIVE_INVALID_STATUS',
]);

// 输入：fetch 桥接依赖；输出：供 OpenCode 调用的 fetch 函数；预期：非聊天路径回落全局 fetch。
export function createOpenCodeFetch({
  resolveAccessToken,
  getSubscriptionTier = () => 'unknown',
  openTurn = defaultOpenDirectTurn as unknown as OpenTurnFunction,
  uploadImages,
  automaticRecoveryKind = defaultAutomaticRecoveryKindTyped,
  fallbackFetch = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  postCompleteGraceMs,
  keepaliveMs = KEEPALIVE_INTERVAL_MS,
  sseHighWaterBytes = DEFAULT_SSE_HIGH_WATER_BYTES,
  sseMaxBufferedBytes = DEFAULT_SSE_MAX_BUFFERED_BYTES,
  streamThoughts = false,
  prefixCacheEnabled: prefixCacheEnabledOption,
  prefixCacheMaxEntries,
  prefixCacheStore,
  prefixCachePersist,
  continuationCache: sharedContinuationCache,
}: OpenCodeFetchDeps = {} as OpenCodeFetchDeps) {
  if (typeof resolveAccessToken !== 'function') {
    throw new TypeError('resolveAccessToken is required');
  }
  const blobCache = createImageBlobCache();
  const resolvedPrefixCacheStore: ContinuationStore | null = (() => {
    if (sharedContinuationCache) return null;
    if (prefixCacheStore !== undefined) return prefixCacheStore;
    if (prefixCachePersist === false || prefixCachePersist === null) return null;
    if (typeof prefixCachePersist === 'string' && prefixCachePersist.trim()) {
      return createContinuationStore({ filePath: prefixCachePersist.trim() });
    }
    const storePath = resolvePrefixCacheStorePath();
    return storePath ? createContinuationStore({ filePath: storePath }) : null;
  })();
  const continuationCache = sharedContinuationCache ?? new ContinuationCache({
    ...(resolvedPrefixCacheStore ? { store: resolvedPrefixCacheStore } : {}),
    ...(prefixCacheMaxEntries !== undefined
      ? { maxEntries: prefixCacheMaxEntries, maxEntriesPerOwner: prefixCacheMaxEntries }
      : { maxEntriesPerOwner: 512 }),
  });
  const resolvePrefixCache = (): boolean => {
    const option = prefixCacheEnabledOption;
    return typeof option === 'function' ? option() : (option ?? resolvePrefixCacheEnabled());
  };

  // 输入：原始请求体与增量回调；输出：直接轮次结果；预期：账号 epoch 固定后才允许重试，prefix cache 在首字输出前可回退完整重播。
  async function runWithRetry({ rawBody, requestedModel, signal, onDelta, getOutputCommitState, onModelResolved, cachePartition, prefixCacheEnabled, onPrefixCacheHeader, onCachedPromptChars }: {
    rawBody: ChatBodyRecord;
    requestedModel: string;
    signal?: AbortSignal | undefined;
    onDelta: (ev: DirectDelta) => void | Promise<void>;
    getOutputCommitState: () => { publishedBytes: number; toolCallCount: number; streamCommitted?: boolean | undefined };
    onModelResolved?: ((model: string) => void) | undefined;
    cachePartition: string;
    prefixCacheEnabled: boolean;
    onPrefixCacheHeader?: ((value: string, bypassReason?: string | null) => void) | undefined;
    onCachedPromptChars?: ((chars: number) => void) | undefined;
  }): Promise<DirectTurnResult> {
    let attempts = 0;
    let recoveryCode: string | undefined;
    let recoveryReason: unknown;
    let authRefreshed = false;
    let needForceRefresh = false;
    let pinnedAccountEpoch: number | undefined;
    let prefixAttempt: PrefixCacheAttempt | null = null;
    let prefixPlan: ContinuationPlan | null = null;
    let prefixAttemptModel: string | null = null;
    let prefixAttemptPartition: string | null = null;
    const publishPrefixHeader = (): void => {
      const header = prefixAttempt?.header;
      if (header) onPrefixCacheHeader?.(header, prefixAttempt?.bypassReason ?? null);
    };

    for (;;) {
      let currentToken: string | undefined;
      let currentTier: string | undefined;
      let currentEpoch: number | undefined;
      let currentAccountKey: string | undefined;
      let currentAccountLabel: string | undefined;
      try {
        const forceRefresh = needForceRefresh;
        needForceRefresh = false;
        const resolved = await resolveAccessToken({ signal, forceRefresh });
        if (typeof resolved === 'string') {
          currentToken = resolved;
          currentTier = getSubscriptionTier();
        } else {
          currentToken = resolved?.accessToken;
          currentTier = resolved?.subscriptionTier ?? getSubscriptionTier();
          currentEpoch = resolved?.accountEpoch;
          currentAccountKey = resolved?.accountKey;
          currentAccountLabel = resolved?.accountLabel;
        }
        if (typeof currentToken !== 'string' || !currentToken) {
          throw Object.assign(new Error('OAuth did not return a valid access token'), {
            code: 'OAUTH_REFRESH_FAILED',
            status: 401,
          });
        }
        // Pin retries strictly to the original request's account epoch so switching accounts
        // between attempt 1 and automatic recovery/auth retry never replays Account A's prompt to Account B.
        if (pinnedAccountEpoch === undefined) {
          pinnedAccountEpoch = currentEpoch;
        } else if (currentEpoch !== undefined && currentEpoch !== pinnedAccountEpoch) {
          throw Object.assign(new Error('Google Gemini account changed before retry; aborting to prevent cross-account replay.'), {
            code: 'OAUTH_ACCOUNT_CHANGED',
            status: 401,
          });
        }
      } catch (err) {
        const view = codedErrorView(err);
        const status =
          typeof view.status === 'number' &&
          Number.isFinite(view.status) &&
          view.status >= 400 &&
          view.status <= 599
            ? view.status
            : 401;
        const message =
          err instanceof Error
            ? err.message
            : typeof view.message === 'string' && view.message
              ? view.message
              : String(err);
        const publicMessage =
          err && typeof err === 'object' && 'publicMessage' in err
            ? (err as { publicMessage?: unknown }).publicMessage
            : undefined;
        throw Object.assign(new Error(message, { cause: err }), {
          code: (typeof view.code === 'string' && view.code) || 'OAUTH_REFRESH_FAILED',
          status,
          ...(publicMessage !== undefined ? { publicMessage } : {}),
        });
      }

      // Compute effective model & gemini-auto AFTER resolving the active account's token and tier.
      const effectiveModel = currentTier === 'free' ? 'gemini-auto' : requestedModel;
      const isAuto = effectiveModel === 'gemini-auto';
      const payload: ChatBodyRecord = { ...rawBody, model: effectiveModel };
      if (isAuto) {
        delete payload.thinking_level;
        delete payload.reasoning_effort;
        delete payload.reasoning;
      }
      onModelResolved?.(effectiveModel);

      const provider = new NativeDirectProvider(
        { getValidAccessToken: () => Promise.resolve(currentToken) },
        {
          openTurn,
          nativeToolRunner: runNativeToolTurn,
          ...(uploadImages ? { uploadImages } : {}),
          blobCache,
          modelAlias: payload.model as string,
          allowAutoModel: isAuto,
          timeoutMs,
          postCompleteGraceMs,
        },
      );
      const canonicalBody = normalizeChatRequest(payload, { allowAutoModel: isAuto });

      const accountCacheId = currentAccountKey || (currentEpoch !== undefined ? `epoch-${String(currentEpoch)}` : PREFIX_CACHE_ACCOUNT_ID);
      const accountPartition = `${accountCacheId}\0${cachePartition}`;

      if (prefixAttempt && (prefixAttemptModel !== effectiveModel || prefixAttemptPartition !== accountPartition)) {
        prefixAttempt.cleanup();
        prefixAttempt = null;
        prefixPlan = null;
        prefixAttemptModel = null;
        prefixAttemptPartition = null;
      }

      if (!prefixAttempt) {
        const requestGuard: ContinuationGuard = continuationCache.captureGuard(PREFIX_CACHE_OWNER, null);
        prefixPlan = prefixCacheEnabled ? buildContinuationPlan(canonicalBody as ContinuationBodyView) : null;
        prefixAttempt = new PrefixCacheAttempt({
          cache: continuationCache,
          owner: PREFIX_CACHE_OWNER,
          partition: accountPartition,
          active: prefixCacheEnabled,
          plan: prefixPlan,
          requestGuard,
        });
        prefixAttemptModel = effectiveModel;
        prefixAttemptPartition = accountPartition;
        prefixAttempt.begin(() => new Set([accountCacheId]));
        publishPrefixHeader();
      }
      const attempt = prefixAttempt;
      const canUseDelta = attempt.onAttempt(
        accountCacheId,
        recoveryCode ?? null,
        typeof recoveryReason === 'string' ? recoveryReason : null,
      );
      publishPrefixHeader();
      const shouldCaptureSeed = attempt.shouldCaptureSeed(recoveryCode);
      const attemptSeedGuard = attempt.seedGuardFor(accountCacheId);
      const baseContext = {
        incrementalOutput: Boolean(payload.stream),
        includeThoughts: streamThoughts,
        deferToolCalls: true,
        signal,
        recoveryCode,
        recoveryReason,
        getOutputCommitState,
        timeoutMs,
        preNormalized: true,
      };

      try {
        const lease = attempt.lease;
        if (canUseDelta && prefixPlan?.deltaMessages && lease) {
          attempt.markDeltaAttempted();
          const built = canonicalBody[CANONICAL_BUILT];
          const fullContent = built?.messages[0]?.content;
          const fullWireStr = typeof fullContent === 'string' ? fullContent : '';
          const deltaPrompt = prefixPlan.deltaPrompt ?? '';
          const savedChars = Math.max(0, prefixPlan.fullPromptChars - prefixPlan.deltaPromptChars);
          const savedBytes = Math.max(
            0,
            Buffer.byteLength(fullWireStr, 'utf8') - Buffer.byteLength(deltaPrompt, 'utf8'),
          );
          onCachedPromptChars?.(savedChars);
          try {
            const deltaResult = await provider.runTurn(accountCacheId, canonicalBody, onDelta, {
              ...baseContext,
              wireMessages: prefixPlan.deltaMessages,
              wireImageOffset: prefixPlan.deltaImageOffset,
              wireRenderMessages: prefixPlan.renderDeltaMessages,
              continuation: { bytes: lease.contBytes, expectedConvId: lease.convId },
              captureContinuation: true,
            });
            attempt.markDeltaSuccess(savedBytes);
            attempt.finish(deltaResult, accountCacheId, prefixCacheEnabled, currentAccountLabel);
            publishPrefixHeader();
            return deltaResult;
          } catch (deltaError) {
            const commitState = getOutputCommitState();
            const replayBlocked =
              commitState.streamCommitted === true ||
              commitState.publishedBytes > 0 ||
              commitState.toolCallCount > 0;
            const errView = codedErrorView(deltaError);
            const code = typeof errView.code === 'string' ? errView.code : '';
            const canFallbackInPlace = !replayBlocked && !signal?.aborted && PRE_OUTPUT_CONTINUATION_FALLBACK_CODES.has(code);
            if (PRE_OUTPUT_CONTINUATION_FALLBACK_CODES.has(code) || replayBlocked) {
              attempt.invalidateAfterDeltaFailure();
            } else {
              attempt.releaseAfterTransientFailure();
            }
            onCachedPromptChars?.(0);
            if (!canFallbackInPlace) throw deltaError;
            attempt.markFallback();
            publishPrefixHeader();
            const fallbackResult = await provider.runTurn(accountCacheId, canonicalBody, onDelta, {
              ...baseContext,
              captureContinuation: shouldCaptureSeed,
            });
            attempt.markFullReplay(attemptSeedGuard, shouldCaptureSeed);
            attempt.finish(fallbackResult, accountCacheId, prefixCacheEnabled, currentAccountLabel);
            publishPrefixHeader();
            return fallbackResult;
          }
        }

        attempt.markFullReplay(attemptSeedGuard, shouldCaptureSeed);
        onCachedPromptChars?.(0);
        const turnResult = await provider.runTurn(accountCacheId, canonicalBody, onDelta, {
          ...baseContext,
          captureContinuation: shouldCaptureSeed,
        });
        attempt.finish(turnResult, accountCacheId, prefixCacheEnabled, currentAccountLabel);
        publishPrefixHeader();
        return turnResult;
      } catch (err) {
        attempt.cleanup();
        const commitState = getOutputCommitState();
        const committed =
          commitState.streamCommitted === true ||
          commitState.publishedBytes > 0 ||
          commitState.toolCallCount > 0;
        const errView = codedErrorView(err);
        if (!committed && !signal?.aborted) {
          if ((errView.code === 'NATIVE_PERMISSION_OR_AUTH' || errView.code === 'NATIVE_AUTH_REJECTED') && !authRefreshed) {
            authRefreshed = true;
            needForceRefresh = true;
            continue;
          }
          const kind = automaticRecoveryKind(err, payload.model as string, { allowAutoModel: isAuto });
          const maxRetries = kind === 'tool_protocol' || kind === 'structured_output' ? 2 : 1;
          if (kind && kind !== 'quota' && attempts < maxRetries) {
            attempts++;
            recoveryCode = errView.code as string;
            recoveryReason = errView.toolProtocolReason ?? errView.nativeEvidence?.toolProtocolReason ?? null;
            continue;
          }
        }
        throw err;
      }
    }
  }

  return async function openCodeGeminiFetch(
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> {
    const rawUrl = getRequestUrl(input);
    let pathname: string;
    try {
      pathname = new URL(rawUrl).pathname;
    } catch {
      return fallbackFetch(input, init);
    }

    if (!pathname.endsWith('/chat/completions')) {
      return fallbackFetch(input, init);
    }

    const callerSignal = getRequestSignal(input, init);
    let rawBody: ChatBodyRecord;
    try {
      const parsed = await readRequestJson(input, init);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonErrorResponse(Object.assign(new Error('Expected JSON object request body'), { code: 'INVALID_JSON', status: 400 }));
      }
      rawBody = parsed as ChatBodyRecord;
    } catch (err) {
      return jsonErrorResponse(Object.assign(err as object, { code: 'INVALID_JSON', status: 400 }));
    }

    const requestedModel = normalizeOpenCodeModelId(rawBody.model);
    let effectiveModel = requestedModel;
    const cachePartition = getRequestHeader(input, init, 'x-magpie-session');
    const prefixCacheEnabledNow = resolvePrefixCache();
    if (!prefixCacheEnabledNow) continuationCache.clear({ persist: false });
    let prefixCacheHeader: string | null = null;
    let prefixCacheBypassReason: string | null = null;
    let cachedPromptChars = 0;
    const onPrefixCacheHeader = (value: string, bypassReason: string | null = null): void => {
      prefixCacheHeader = value;
      prefixCacheBypassReason = value === 'bypass' ? bypassReason : null;
    };
    const currentPrefixCacheHeader = (): string | null => prefixCacheHeader;
    const currentPrefixCacheBypassReason = (): string | null => prefixCacheBypassReason;
    const onCachedPromptChars = (chars: number): void => { cachedPromptChars = chars; };

    const stream = Boolean(rawBody.stream);
    const includeUsage = Boolean(
      (rawBody.stream_options as { include_usage?: unknown } | undefined)?.include_usage,
    );
    const promptChars = measurePromptChars(rawBody);
    const { imageCount } = measurePromptImagePayload(rawBody);
    const created = Math.floor(Date.now() / 1000);
    const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;

    if (!stream) {
      const jsonAbort = new AbortController();
      const onCallerAbort = (): void => {
        jsonAbort.abort(callerSignal?.reason ?? new Error('Request aborted'));
      };
      if (callerSignal?.aborted) {
        onCallerAbort();
      } else {
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
      }
      let jsonDeadlineTimer: NodeJS.Timeout | null = null;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        jsonDeadlineTimer = setTimeout(() => {
          jsonAbort.abort(Object.assign(new Error('OpenCode request timeout'), { code: 'REQUEST_DEADLINE', status: 504 }));
        }, timeoutMs);
        jsonDeadlineTimer.unref();
      }
      try {
        const result = await runWithRetry({
          rawBody,
          requestedModel,
          signal: jsonAbort.signal,
          onDelta: () => {},
          getOutputCommitState: () => ({ publishedBytes: 0, toolCallCount: 0, streamCommitted: false }),
          onModelResolved: (m) => { effectiveModel = m; },
          cachePartition,
          prefixCacheEnabled: prefixCacheEnabledNow,
          onPrefixCacheHeader,
          onCachedPromptChars,
        });
        const outputBytes = Buffer.byteLength(
          (result.content || '') +
            (result.reasoning_content || '') +
            (result.calls?.length ? JSON.stringify(result.calls) : ''),
          'utf8',
        );
        const usage = estimateUsage({ promptChars, imageCount, outputBytes, cachedPromptChars });
        const finishReason = result.incomplete ? null : result.calls?.length ? 'tool_calls' : 'stop';
        const message = {
          role: 'assistant',
          content: result.calls?.length && !result.content ? null : (result.content || ''),
          ...(typeof result.reasoning_content === 'string' && result.reasoning_content.length > 0
            ? { reasoning_content: result.reasoning_content }
            : {}),
          ...(result.calls?.length ? { tool_calls: result.calls } : {}),
          ...(result.annotations?.length ? { annotations: toChatAnnotations(result.annotations) } : {}),
        };
        const prefixCacheHeaderValue = currentPrefixCacheHeader();
        const prefixCacheBypassReasonValue = currentPrefixCacheBypassReason();
        return new Response(
          JSON.stringify({
            id: result.id || completionId,
            object: 'chat.completion',
            created,
            model: result.model || effectiveModel,
            ...(result.incomplete ? { status: 'incomplete', incomplete_details: result.incompleteDetails ?? { reason: 'interrupted' } } : {}),
            choices: [{ index: 0, message, finish_reason: finishReason }],
            usage,
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              ...(prefixCacheHeaderValue ? { 'x-gemini-prefix-cache': prefixCacheHeaderValue } : {}),
              ...(prefixCacheHeaderValue === 'bypass' && prefixCacheBypassReasonValue
                ? { 'x-gemini-prefix-cache-reason': prefixCacheBypassReasonValue }
                : {}),
            },
          },
        );
      } catch (err) {
        if ((jsonAbort.signal.reason as { code?: unknown } | undefined)?.code === 'REQUEST_DEADLINE') {
          const msg = err instanceof Error && err.message ? err.message : 'OpenCode request timeout';
          return jsonErrorResponse(Object.assign(new Error(msg), {
            code: 'NATIVE_TURN_TIMEOUT',
            status: 504,
          }));
        }
        return jsonErrorResponse(err);
      } finally {
        if (jsonDeadlineTimer) clearTimeout(jsonDeadlineTimer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
      }
    }

    // Streaming SSE response: defer HTTP 200 headers until first verified output (or completion)
    // so pre-output validation / auth / upstream errors return genuine 4xx/5xx JSON responses,
    // and link ReadableStream.cancel() to abort the underlying Google HTTP/2 turn.
    const encoder = new TextEncoder();
    const streamAbort = new AbortController();
    let callerAborted = Boolean(callerSignal?.aborted);
    const onCallerAbort = () => {
      callerAborted = true;
      streamAbort.abort(callerSignal?.reason || new Error('Aborted'));
    };
    if (callerSignal) {
      if (callerSignal.aborted) streamAbort.abort(callerSignal.reason);
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let resolveStart: () => void = () => {};
    let rejectStart: (err: unknown) => void = () => {};
    let startSettled = false;
    const isStartSettled = (): boolean => startSettled;
    const startGate = new Promise<void>((resolve, reject) => {
      resolveStart = () => {
        if (!isStartSettled()) {
          startSettled = true;
          resolve(undefined);
        }
      };
      rejectStart = (err: unknown) => {
        if (!isStartSettled()) {
          startSettled = true;
          if (err instanceof Error) {
            reject(err);
            return;
          }
          const view = codedErrorView(err);
          const message = typeof view.message === 'string' && view.message ? view.message : 'OpenCode stream failed';
          reject(Object.assign(new Error(message), {
            ...(typeof view.code === 'string' ? { code: view.code } : {}),
            ...(typeof view.status === 'number' ? { status: view.status } : {}),
            ...(view.param !== undefined ? { param: view.param } : {}),
          }));
        }
      };
    });

    const highWaterBytes = Number.isSafeInteger(sseHighWaterBytes) && sseHighWaterBytes > 0
      ? sseHighWaterBytes
      : DEFAULT_SSE_HIGH_WATER_BYTES;
    const maxBufferedBytes = Number.isSafeInteger(sseMaxBufferedBytes) && sseMaxBufferedBytes >= highWaterBytes
      ? sseMaxBufferedBytes
      : Math.max(DEFAULT_SSE_MAX_BUFFERED_BYTES, highWaterBytes);

    const pendingChunks: (Uint8Array | undefined)[] = [];
    let pendingHead = 0;
    let pendingBytes = 0;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let streamReady = false;
    let streamEnded = false;
    let streamClosed = false;
    const isStreamClosed = (): boolean => streamClosed;
    let streamError: unknown = null;
    let drainWaiters: Array<() => void> = [];
    let publishedBytes = 0;
    let publishedThoughtBytes = 0;
    let toolCallCount = 0;
    let sentRole = false;
    let emittedAny = false;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const currentQueuedBytes = () => {
      const ctrlQueued = streamController
        ? Math.max(0, highWaterBytes - (streamController.desiredSize ?? highWaterBytes))
        : 0;
      return pendingBytes + ctrlQueued;
    };

    const wakeDrainWaiters = () => {
      if (!drainWaiters.length) return;
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) resolve();
    };

    const cleanup = () => {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
      streamAbort.signal.removeEventListener('abort', wakeDrainWaiters);
    };
    streamAbort.signal.addEventListener('abort', wakeDrainWaiters, { once: true });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      deadlineTimer = setTimeout(() => {
        streamAbort.abort(
          Object.assign(new Error('OpenCode stream timeout'), { code: 'NATIVE_TURN_TIMEOUT', status: 504 }),
        );
      }, timeoutMs);
      deadlineTimer.unref();
    }

    const abortSlowConsumer = (err: unknown) => {
      if (!streamClosed) {
        streamClosed = true;
        streamError = err;
        pendingChunks.length = 0;
        pendingHead = 0;
        pendingBytes = 0;
        cleanup();
        if (streamController) {
          const controller = streamController;
          bestEffort(() => { controller.error(err); });
        }
        streamAbort.abort(err);
      }
      wakeDrainWaiters();
    };

    const flushPending = () => {
      while (
        streamController &&
        !streamClosed &&
        pendingHead < pendingChunks.length &&
        (streamController.desiredSize ?? 1) > 0
      ) {
        const chunk = pendingChunks[pendingHead];
        pendingChunks[pendingHead++] = undefined;
        if (chunk === undefined) break;
        pendingBytes = Math.max(0, pendingBytes - chunk.byteLength);
        try {
          streamController.enqueue(chunk);
        } catch {
          streamClosed = true;
          pendingChunks.length = 0;
          pendingHead = 0;
          pendingBytes = 0;
          cleanup();
          streamAbort.abort(new Error('Stream consumer closed'));
          break;
        }
      }
      if (pendingHead >= pendingChunks.length) {
        pendingChunks.length = 0;
        pendingHead = 0;
      } else if (pendingHead > 64 && pendingHead * 2 >= pendingChunks.length) {
        pendingChunks.splice(0, pendingHead);
        pendingHead = 0;
      }
      if (streamEnded && !streamClosed && streamController && pendingHead >= pendingChunks.length) {
        streamClosed = true;
        const controller = streamController;
        bestEffort(() => { controller.close(); });
      }
      if (streamClosed || currentQueuedBytes() < highWaterBytes) {
        wakeDrainWaiters();
      }
    };

    const waitForDrain = (): Promise<void> => {
      if (streamClosed || !streamReady || streamAbort.signal.aborted || currentQueuedBytes() < highWaterBytes) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        drainWaiters.push(() => { resolve(); });
      });
    };

    const pushSse = (text: string, { keepalive = false }: { keepalive?: boolean } = {}): Promise<void> => {
      if (streamClosed) return Promise.resolve();
      if (keepalive && currentQueuedBytes() > 0) {
        // Coalesce/skip keepalive comments when data or a prior keepalive is already buffered.
        return Promise.resolve();
      }
      const bytes = encoder.encode(text);
      if (!keepalive && currentQueuedBytes() + bytes.byteLength > maxBufferedBytes) {
        const err = Object.assign(
          new Error(`SSE consumer buffer exceeded ${String(maxBufferedBytes)} byte limit`),
          { code: 'SLOW_CONSUMER_BUFFER_LIMIT', status: 503 },
        );
        abortSlowConsumer(err);
        throw err;
      }
      if (streamController && pendingHead >= pendingChunks.length && (streamController.desiredSize ?? 1) > 0) {
        try {
          streamController.enqueue(bytes);
        } catch {
          streamClosed = true;
          cleanup();
          streamAbort.abort(new Error('Stream consumer closed'));
          wakeDrainWaiters();
          return Promise.resolve();
        }
      } else {
        pendingChunks.push(bytes);
        pendingBytes += bytes.byteLength;
        if (streamController) flushPending();
      }
      return keepalive ? Promise.resolve() : waitForDrain();
    };

    const finishSse = () => {
      cleanup();
      streamEnded = true;
      if (streamController) {
        flushPending();
      }
      wakeDrainWaiters();
    };

    const sendDeltaChunk = (
      delta: Record<string, unknown>,
      finishReason: string | null = null,
      extra: Record<string, unknown> = {},
    ): Promise<void> => {
      const chunk = {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: effectiveModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(includeUsage ? { usage: null } : {}),
        ...extra,
      };
      return pushSse(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    const sendUsageChunk = (usage: Record<string, unknown>): Promise<void> => {
      const chunk = {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: effectiveModel,
        choices: [],
        usage,
      };
      return pushSse(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    const ensureRoleSent = () => {
      if (!sentRole) {
        void sendDeltaChunk({ role: 'assistant' }, null);
        sentRole = true;
        resolveStart();
        if (keepaliveMs > 0 && !keepaliveTimer) {
          keepaliveTimer = setInterval(() => {
            void pushSse(': keepalive\n\n', { keepalive: true });
          }, keepaliveMs);
          keepaliveTimer.unref();
        }
      }
    };

    void (async () => {
      try {
        const result = await runWithRetry({
          rawBody,
          requestedModel,
          signal: streamAbort.signal,
          getOutputCommitState: () => ({ publishedBytes, toolCallCount, streamCommitted: sentRole }),
          onModelResolved: (m) => { effectiveModel = m; },
          cachePartition,
          prefixCacheEnabled: prefixCacheEnabledNow,
          onPrefixCacheHeader,
          onCachedPromptChars,
          onDelta: async (ev) => {
            if (ev.reset) {
              if (!emittedAny && !sentRole) return;
              throw Object.assign(new Error('Upstream stream reset after output already started'), {
                code: 'NON_MONOTONIC_NATIVE_RESPONSE',
              });
            }
            if (streamThoughts && typeof ev.reasoning_content === 'string' && ev.reasoning_content.length > 0) {
              ensureRoleSent();
              emittedAny = true;
              publishedThoughtBytes += Buffer.byteLength(ev.reasoning_content, 'utf8');
              await sendDeltaChunk({ reasoning_content: ev.reasoning_content }, null);
            }
            if (typeof ev.content === 'string' && ev.content.length > 0) {
              ensureRoleSent();
              emittedAny = true;
              publishedBytes += Buffer.byteLength(ev.content, 'utf8');
              await sendDeltaChunk({ content: ev.content }, null);
            }
            if (ev.call) {
              ensureRoleSent();
              emittedAny = true;
              const index = toolCallCount++;
              publishedBytes += Buffer.byteLength(JSON.stringify(ev.call), 'utf8');
              await sendDeltaChunk({ tool_calls: [{ index, ...ev.call }] }, null);
            }
          },
        });

        ensureRoleSent();
        const finishReason = toolCallCount > 0 || result.calls?.length ? 'tool_calls' : 'stop';
        const annotations = result.annotations?.length ? toChatAnnotations(result.annotations) : null;
        await sendDeltaChunk(annotations ? { annotations } : {}, finishReason);
        if (includeUsage) {
          const usage = estimateUsage({
            promptChars,
            imageCount,
            outputBytes: publishedBytes + publishedThoughtBytes,
            cachedPromptChars,
          });
          await sendUsageChunk(usage);
        }
        await pushSse('data: [DONE]\n\n');
      } catch (err) {
        if (!isStartSettled()) {
          rejectStart(streamError || err);
          cleanup();
          streamEnded = true;
          streamClosed = true;
          wakeDrainWaiters();
          return;
        }
        if (isStreamClosed() || codedErrorView(err).code === 'SLOW_CONSUMER_BUFFER_LIMIT') {
          return;
        }
        try {
          if (
            canCompleteInterruptedOutput({
              error: err,
              publishedBytes,
              callCount: toolCallCount,
              hasVisibleText: publishedBytes > 0,
              aborted: callerAborted,
              allowPrefixPartialOnTransport: false,
              salvageToolErrors: true,
              toolErrors: TOOL_ERRORS,
            })
          ) {
            await sendDeltaChunk({}, toolCallCount > 0 ? 'tool_calls' : 'stop', { incomplete: true });
            if (includeUsage) {
              const usage = estimateUsage({
                promptChars,
                imageCount,
                outputBytes: publishedBytes + publishedThoughtBytes,
                cachedPromptChars,
              });
              await sendUsageChunk(usage);
            }
            await pushSse('data: [DONE]\n\n');
          } else {
            const upstreamMessage = extractSafeUpstreamMessage(err, { singleLine: true });
            const errView = codedErrorView(err);
            const rawErrCode = errView.code;
            const errCode = typeof rawErrCode === 'string' && rawErrCode ? rawErrCode : 'UPSTREAM_ERROR';
            await pushSse(
              `data: ${JSON.stringify({
                error: {
                  code: errCode,
                  message: upstreamMessage
                    ? `${errCode} (upstream: ${upstreamMessage})`
                    : errView.message || 'Generation failed',
                },
                incomplete: true,
              })}\n\n`,
            );
            await pushSse('data: [DONE]\n\n');
          }
        } catch {
          // Slow consumer overflow or closed stream already transitioned streamController/streamAbort.
        }
      } finally {
        finishSse();
      }
    })();

    try {
      await startGate;
    } catch (err) {
      return jsonErrorResponse(err);
    }

    const sseStream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          streamController = controller;
          streamReady = true;
          if (streamError) {
            bestEffort(() => { controller.error(streamError); });
            return;
          }
          flushPending();
        },
        pull() {
          flushPending();
        },
        cancel(reason) {
          callerAborted = true;
          streamClosed = true;
          pendingChunks.length = 0;
          pendingHead = 0;
          pendingBytes = 0;
          cleanup();
          streamAbort.abort(reason instanceof Error ? reason : new Error('Stream cancelled by consumer'));
          wakeDrainWaiters();
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: highWaterBytes }),
    );

    const prefixCacheHeaderValue = currentPrefixCacheHeader();
    const prefixCacheBypassReasonValue = currentPrefixCacheBypassReason();
    return new Response(sseStream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        ...(prefixCacheHeaderValue ? { 'x-gemini-prefix-cache': prefixCacheHeaderValue } : {}),
        ...(prefixCacheHeaderValue === 'bypass' && prefixCacheBypassReasonValue
          ? { 'x-gemini-prefix-cache-reason': prefixCacheBypassReasonValue }
          : {}),
      },
    });
  };
}
