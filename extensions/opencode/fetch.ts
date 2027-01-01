import crypto from 'node:crypto';
import { NativeDirectProvider, type NativeTurnResult } from '../../src/native-provider.ts';
import { extractEarliestQuotaReset, type QuotaResetInfoLike } from '../../src/gateway/quota.ts';
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.ts';
import { createImageBlobCache } from '../../src/gateway/image-upload.ts';
import {
  automaticRecoveryKind as defaultAutomaticRecoveryKind,
  maxAutomaticRecoveryRetries,
  resolveMaxRecoveryRetriesEnv,
} from '../../src/gateway/automatic-recovery.ts';
import { canCompleteInterruptedOutput } from '../../src/gateway/output-recovery.ts';
import { measurePromptImagePayload, estimateUsage } from '../../src/openai-usage.ts';
import { CANONICAL_BUILT, freeTierEffectiveModel, ignoresThinkingInput, normalizeChatRequest, resolveDefaultThinkingLevelEnv, toChatAnnotations } from '../../src/openai-contract.ts';
import { normalizeNativeToolReportReason } from '../../src/gateway/native-tool-guidance.ts';
import { ContinuationCache, buildContinuationPlan } from '../../src/gateway/continuation-cache.ts';
import type { AutoCleanupTokenProvider, ConversationAutoCleanup } from '../../src/gateway/conversation-auto-cleanup.ts';
import type { ContinuationBodyView, ContinuationGuard, ContinuationPlan } from '../../src/gateway/continuation-cache.ts';
import { resolveContinuationStore, type ContinuationStore } from '../../src/gateway/continuation-store.ts';
import { PrefixCacheAttempt } from '../../src/gateway/app-prefix-cache.ts';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.ts';
import { runNativeToolTurn } from '../../src/gateway/native-search-diagnostic.ts';
import { bestEffort } from '../../src/best-effort.ts';
import { normalizeOpenCodeModelId } from './models.ts';
import { DEFAULT_OPENCODE_TIMEOUT_MS, resolvePrefixCacheEnabled } from './options.ts';
import { applyReasoningEffortInput, codedErrorView, formatOpenCodeErrorMessage, getRequestHeader, getRequestSignal, getRequestUrl, jsonErrorResponse, measureCachedPromptChars, measurePromptChars, readRequestJson } from './fetch-request.ts';
import type { ChatBodyRecord } from './fetch-request.ts';

interface DirectToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
  [key: string]: unknown;
}
interface DirectDelta {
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
  clientInstanceId?: string | undefined;
}
type ResolveAccessTokenFunction = (options: {
  signal?: AbortSignal | undefined;
  forceRefresh?: boolean | undefined;
}) => Promise<string | ResolvedAccessToken | null | undefined>;

type OutputCommitState = { publishedBytes: number; toolCallCount: number; streamCommitted?: boolean | undefined };
type AutomaticRecoveryKindFunction = (error: unknown, model: string, options: { allowAutoModel: boolean }) => string | null;

// 输入：fetch 工厂依赖；输出：OpenCode fetch 桥接函数；预期：resolveAccessToken 必填。
export interface OpenCodeFetchDeps {
  resolveAccessToken: ResolveAccessTokenFunction;
  resolveQuotaResetAt?: ((options: {
    accountKey?: string | undefined;
    accessToken?: string | undefined;
    signal?: AbortSignal | undefined;
  }) => Promise<string | null>) | undefined;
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
  ssePrefixBufferBytes?: number | string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  streamThoughts?: boolean | undefined;
  defaultReasoningEffort?: string | number | undefined;
  maxRecoveryRetries?: string | number | undefined;
  prefixCacheEnabled?: boolean | (() => boolean) | undefined;
  prefixCacheMaxEntries?: number | undefined;
  prefixCacheStore?: ContinuationStore | null | undefined;
  prefixCachePersist?: boolean | string | null | undefined;
  continuationCache?: ContinuationCache | undefined;
  conversationAutoCleanup?: ConversationAutoCleanup | undefined;
  getCleanupAccessToken?: AutoCleanupTokenProvider | undefined;
}

const SSE_TEXT_ENCODER = new TextEncoder();
const SSE_DONE_BYTES = SSE_TEXT_ENCODER.encode('data: [DONE]\n\n');
const SSE_KEEPALIVE_BYTES = SSE_TEXT_ENCODER.encode(': keepalive\n\n');
const KEEPALIVE_INTERVAL_MS = 15_000;
const DEFAULT_SSE_HIGH_WATER_BYTES = 256 * 1024;
const DEFAULT_SSE_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const DEFAULT_SSE_PREFIX_BUFFER_BYTES = 2048;
const MAX_SSE_PREFIX_BUFFER_BYTES = 65536;
const OPENCODE_SSE_PREFIX_BUFFER_BYTES_ENV = 'GEMINI_OPENCODE_SSE_PREFIX_BUFFER_BYTES';

export function parseOpenCodeSsePrefixBufferBytes(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_SSE_PREFIX_BUFFER_BYTES ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_SSE_PREFIX_BUFFER_BYTES ? parsed : null;
  }
  return null;
}

export function resolveOpenCodeSsePrefixBufferBytes(
  env: NodeJS.ProcessEnv = process.env,
  explicit?: number | string,
): number {
  const explicitParsed = parseOpenCodeSsePrefixBufferBytes(explicit);
  if (explicitParsed !== null) return explicitParsed;
  const envParsed = parseOpenCodeSsePrefixBufferBytes(env[OPENCODE_SSE_PREFIX_BUFFER_BYTES_ENV]);
  if (envParsed !== null) return envParsed;
  return DEFAULT_SSE_PREFIX_BUFFER_BYTES;
}
const PREFIX_CACHE_OWNER = 'gemini-app';
const PREFIX_CACHE_ACCOUNT_ID = 'opencode-session';
const PRE_OUTPUT_CONTINUATION_FALLBACK_CODES = new Set([
  'CONTINUATION_STALE_HANDLE',
  'NATIVE_TURN_FAILED',
  'NATIVE_PRECONDITION_REQUIRED',
  'NATIVE_HTTP_REJECTED',
  'NATIVE_INVALID_STATUS',
]);

function isOutputCommitted(state: OutputCommitState): boolean {
  return state.streamCommitted === true || state.publishedBytes > 0 || state.toolCallCount > 0;
}

function startDeadlineTimer(
  controller: AbortController,
  timeoutMs: number,
  makeReason: () => Error,
): ReturnType<typeof setTimeout> | null {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  const timer = setTimeout(() => { controller.abort(makeReason()); }, timeoutMs);
  timer.unref();
  return timer;
}

// 输入：fetch 桥接依赖；输出：供 OpenCode 调用的 fetch 函数；预期：非聊天路径回落全局 fetch。
export function createOpenCodeFetch({
  resolveAccessToken,
  resolveQuotaResetAt,
  getSubscriptionTier = () => 'unknown',
  openTurn = defaultOpenDirectTurn as unknown as OpenTurnFunction,
  uploadImages,
  automaticRecoveryKind = defaultAutomaticRecoveryKind as AutomaticRecoveryKindFunction,
  fallbackFetch = globalThis.fetch,
  timeoutMs = DEFAULT_OPENCODE_TIMEOUT_MS,
  postCompleteGraceMs,
  keepaliveMs = KEEPALIVE_INTERVAL_MS,
  sseHighWaterBytes = DEFAULT_SSE_HIGH_WATER_BYTES,
  sseMaxBufferedBytes = DEFAULT_SSE_MAX_BUFFERED_BYTES,
  ssePrefixBufferBytes,
  env,
  streamThoughts = true,
  defaultReasoningEffort,
  maxRecoveryRetries,
  prefixCacheEnabled: prefixCacheEnabledOption,
  prefixCacheMaxEntries,
  prefixCacheStore,
  prefixCachePersist,
  continuationCache: sharedContinuationCache,
  conversationAutoCleanup,
  getCleanupAccessToken,
}: OpenCodeFetchDeps = {} as OpenCodeFetchDeps) {
  if (typeof resolveAccessToken !== 'function') {
    throw new TypeError('resolveAccessToken is required');
  }
  const blobCache = createImageBlobCache();
  const effectiveOpenTurn: OpenTurnFunction =
    openTurn === (defaultOpenDirectTurn as unknown as OpenTurnFunction)
      ? (token, turnOpts) => (defaultOpenDirectTurn as unknown as OpenTurnFunction)(token, turnOpts, { env })
      : openTurn;
  const effectiveDefaultThinkingLevel = resolveDefaultThinkingLevelEnv(env, defaultReasoningEffort);
  const effectiveMaxRecoveryRetries = resolveMaxRecoveryRetriesEnv(env, maxRecoveryRetries);
  const effectiveSsePrefixBufferBytes = resolveOpenCodeSsePrefixBufferBytes(env, ssePrefixBufferBytes);
  const resolvedPrefixCacheStore = resolveContinuationStore({
    continuationCache: sharedContinuationCache,
    prefixCacheStore,
    prefixCachePersist,
  });
  const continuationCache = sharedContinuationCache ?? new ContinuationCache({
    ...(resolvedPrefixCacheStore ? { store: resolvedPrefixCacheStore } : {}),
    ...(prefixCacheMaxEntries !== undefined
      ? { maxEntries: prefixCacheMaxEntries, maxEntriesPerOwner: prefixCacheMaxEntries }
      : { maxEntriesPerOwner: 512 }),
  });
  const resolvePrefixCache = (): boolean => (
    typeof prefixCacheEnabledOption === 'function'
      ? prefixCacheEnabledOption()
      : (prefixCacheEnabledOption ?? resolvePrefixCacheEnabled())
  );
  const triggerAutoCleanupSweep = (): void => {
    if (!conversationAutoCleanup) return;
    const tokenProvider: AutoCleanupTokenProvider = getCleanupAccessToken ?? (async (_accountId, opts) => {
      const resolved = await resolveAccessToken({ forceRefresh: opts?.forceRefresh });
      if (typeof resolved === 'string') return resolved;
      return resolved?.accessToken ?? null;
    });
    void conversationAutoCleanup.triggerSweep({ getAccessToken: tokenProvider });
  };

  type RetryDiag = {
    startedAt: number;
    attempts: number;
    lastRecoveryCode: string | null;
  };
  const enrichTimeoutError = (err: unknown, diag: RetryDiag, cacheHeader: string | null): unknown => {
    const view = codedErrorView(err);
    if (view.code !== 'NATIVE_TURN_TIMEOUT') return err;
    const elapsedSec = ((Date.now() - diag.startedAt) / 1000).toFixed(1);
    const details = [`attempt ${String(Math.max(1, diag.attempts))}`];
    if (diag.lastRecoveryCode) details.push(`last retry: ${diag.lastRecoveryCode}`);
    if (cacheHeader) details.push(`cache: ${cacheHeader}`);
    return Object.assign(
      new Error(`[NATIVE_TURN_TIMEOUT] Request timed out after ${elapsedSec}s (${details.join(', ')}).`),
      {
        code: 'NATIVE_TURN_TIMEOUT',
        status: 504,
        ...(typeof view.providerAttempts === 'number' && Number.isSafeInteger(view.providerAttempts) && view.providerAttempts > 0
          ? { providerAttempts: view.providerAttempts }
          : {}),
      },
    );
  };

  // 输入：原始请求体与增量回调；输出：直接轮次结果；预期：账号 epoch 固定后才允许重试，prefix cache 在首字输出前可回退完整重播。
  async function runWithRetry({ rawBody, requestedModel, signal, onDelta, onAttemptReset, onProviderAttempt, getOutputCommitState, onModelResolved, cachePartition, prefixCacheEnabled, onPrefixCacheHeader, onCachedPromptUsage, retryDiag }: {
    rawBody: ChatBodyRecord;
    requestedModel: string;
    signal?: AbortSignal | undefined;
    onDelta: (ev: DirectDelta) => void | Promise<void>;
    onAttemptReset?: (() => void) | undefined;
    onProviderAttempt?: ((count: number) => void) | undefined;
    getOutputCommitState: () => OutputCommitState;
    onModelResolved?: ((model: string) => void) | undefined;
    cachePartition: string;
    prefixCacheEnabled: boolean;
    onPrefixCacheHeader?: ((value: string, bypassReason?: string | null) => void) | undefined;
    onCachedPromptUsage?: ((usage: { chars: number; images: number }) => void) | undefined;
    retryDiag?: RetryDiag | undefined;
  }): Promise<NativeTurnResult> {
    let attempts = 0;
    let providerAttempts = 0;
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
      if (retryDiag) retryDiag.attempts += 1;
      let currentToken: string | undefined;
      let currentTier: string | undefined;
      let currentEpoch: number | undefined;
      let currentAccountKey: string | undefined;
      let currentAccountLabel: string | undefined;
      let currentClientInstanceId: string | undefined;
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
          currentClientInstanceId = resolved?.clientInstanceId;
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
          typeof view.status === 'number' && Number.isFinite(view.status) && view.status >= 400 && view.status <= 599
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
      // Free accounts may select only the free-tier models; anything else resolves to Auto.
      const effectiveModel = currentTier === 'free' ? freeTierEffectiveModel(requestedModel) : requestedModel;
      const isAuto = effectiveModel === 'gemini-auto';
      const payload: ChatBodyRecord = { ...rawBody, model: effectiveModel };
      // Models without a caller-facing thinking control ignore caller thinking hints entirely.
      if (ignoresThinkingInput(effectiveModel, { nativeTool: Boolean(payload.native_search || payload.native_youtube) })) {
        delete payload.thinking_level;
        delete payload.reasoning_effort;
        delete payload.reasoningEffort;
        delete payload.reasoning;
      }
      onModelResolved?.(effectiveModel);

      const provider = new NativeDirectProvider(
        { getValidAccessToken: () => Promise.resolve(currentToken) },
        {
          openTurn: effectiveOpenTurn as never,
          nativeToolRunner: runNativeToolTurn as never,
          ...(uploadImages ? { uploadImages: uploadImages as never } : {}),
          blobCache,
          modelAlias: payload.model as string,
          allowAutoModel: isAuto,
          timeoutMs,
          postCompleteGraceMs,
          ...(currentClientInstanceId ? { clientInstanceId: currentClientInstanceId } : {}),
        },
      );
      const canonicalBody = normalizeChatRequest(payload, {
        allowAutoModel: isAuto,
        defaultThinkingLevel: effectiveDefaultThinkingLevel,
      });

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
        continuationCache.purgeExpired();
        triggerAutoCleanupSweep();
        const requestGuard: ContinuationGuard = continuationCache.captureGuard();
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
      const attemptSeedGuard = attempt.seedGuardFor();
      const baseContext = {
        incrementalOutput: Boolean(payload.stream),
        holdSoftErrorPrefix: Boolean(payload.stream),
        includeThoughts: streamThoughts,
        deferToolCalls: true,
        rejectParallelCallSalvage: true,
        defaultThinkingLevel: effectiveDefaultThinkingLevel,
        signal,
        recoveryCode,
        recoveryReason: typeof recoveryReason === 'string' ? recoveryReason : null,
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
          const savedBytes = Math.max(
            0,
            Buffer.byteLength(fullWireStr, 'utf8') - Buffer.byteLength(deltaPrompt, 'utf8'),
          );
          onCachedPromptUsage?.({
            chars: measureCachedPromptChars(rawBody, prefixPlan.lastAssistantIdx),
            images: Math.max(0, prefixPlan.deltaImageOffset),
          });
          try {
            providerAttempts++;
            onProviderAttempt?.(providerAttempts);
            const deltaResult = await provider.runTurn(accountCacheId, canonicalBody, onDelta, {
              ...baseContext,
              wireMessages: prefixPlan.deltaMessages,
              wireImageOffset: prefixPlan.deltaImageOffset,
              wireRenderMessages: prefixPlan.renderDeltaMessages,
              continuation: { bytes: lease.contBytes, expectedConvId: lease.convId },
              captureContinuation: true,
            });
            attempt.markDeltaSuccess(savedBytes);
            attempt.finish(deltaResult, accountCacheId, prefixCacheEnabled && resolvePrefixCache(), currentAccountLabel);
            publishPrefixHeader();
            triggerAutoCleanupSweep();
            return deltaResult;
          } catch (deltaError) {
            const replayBlocked = isOutputCommitted(getOutputCommitState());
            const errView = codedErrorView(deltaError);
            const code = typeof errView.code === 'string' ? errView.code : '';
            const canFallbackInPlace = !replayBlocked && !signal?.aborted && PRE_OUTPUT_CONTINUATION_FALLBACK_CODES.has(code);
            if (PRE_OUTPUT_CONTINUATION_FALLBACK_CODES.has(code) || replayBlocked) {
              attempt.invalidateAfterDeltaFailure();
            } else {
              attempt.releaseAfterTransientFailure();
            }
            onCachedPromptUsage?.({ chars: 0, images: 0 });
            if (!canFallbackInPlace) throw deltaError;
            onAttemptReset?.();
            attempt.markFallback();
            publishPrefixHeader();
          }
        }

        attempt.markFullReplay(attemptSeedGuard, shouldCaptureSeed);
        onCachedPromptUsage?.({ chars: 0, images: 0 });
        providerAttempts++;
        onProviderAttempt?.(providerAttempts);
        const turnResult = await provider.runTurn(accountCacheId, canonicalBody, onDelta, {
          ...baseContext,
          captureContinuation: shouldCaptureSeed,
        });
        attempt.finish(turnResult, accountCacheId, prefixCacheEnabled && resolvePrefixCache(), currentAccountLabel);
        publishPrefixHeader();
        triggerAutoCleanupSweep();
        return turnResult;
      } catch (err) {
        attempt.cleanup();
        const errView = codedErrorView(err);
        if (!isOutputCommitted(getOutputCommitState()) && !signal?.aborted) {
          if ((errView.code === 'NATIVE_PERMISSION_OR_AUTH' || errView.code === 'NATIVE_AUTH_REJECTED') && !authRefreshed) {
            authRefreshed = true;
            needForceRefresh = true;
            onAttemptReset?.();
            continue;
          }
          const kind = automaticRecoveryKind(err, payload.model as string, { allowAutoModel: isAuto });
          const maxRetries = maxAutomaticRecoveryRetries(kind, effectiveMaxRecoveryRetries);
          if (kind && kind !== 'quota' && attempts < maxRetries) {
            attempts++;
            recoveryCode = errView.code as string;
            if (retryDiag) retryDiag.lastRecoveryCode = recoveryCode;
            recoveryReason = errView.toolProtocolReason ?? errView.nativeEvidence?.toolProtocolReason ?? null;
            onAttemptReset?.();
            continue;
          }
          if (kind && kind !== 'quota' && kind !== 'transport' && attempts >= maxRetries && err && typeof err === 'object') {
            Object.assign(err, { recoveryExhausted: true });
          }
        }
        const isQuota429 =
          errView.code === 'NATIVE_QUOTA_EXHAUSTED' ||
          errView.code === 'NATIVE_QUOTA_INSUFFICIENT' ||
          errView.code === 'NATIVE_RATE_LIMITED' ||
          errView.status === 429;
        if (
          isQuota429 &&
          !signal?.aborted &&
          err &&
          typeof err === 'object' &&
          !errView.resetAt &&
          !errView.retryAfterSeconds
        ) {
          // Prefer passive same-frame quota observation when present (zero extra RPC).
          const errObj = err as { quotaInfo?: QuotaResetInfoLike | null; nativeEvidence?: { quota?: QuotaResetInfoLike | null } | null };
          const passiveReset = extractEarliestQuotaReset(errObj.quotaInfo ?? errObj.nativeEvidence?.quota);
          if (passiveReset) {
            const nowMs = Date.now();
            Object.assign(err, {
              resetAt: passiveReset.resetAtIso,
              retryAfterSeconds: Math.max(1, Math.ceil((passiveReset.resetAtMs - nowMs) / 1000)),
            });
          } else if (resolveQuotaResetAt) {
            try {
              const resetAt = await resolveQuotaResetAt({
                accountKey: currentAccountKey,
                accessToken: currentToken,
                signal,
              });
              if (resetAt) {
                const resetMs = Date.parse(resetAt);
                const nowMs = Date.now();
                if (Number.isFinite(resetMs) && resetMs > nowMs) {
                  Object.assign(err, {
                    resetAt: new Date(resetMs).toISOString(),
                    retryAfterSeconds: Math.max(1, Math.ceil((resetMs - nowMs) / 1000)),
                  });
                }
              }
            } catch {
              // Best-effort quota reset enrichment; never mask the original 429 error.
            }
          }
          if (
            errView.code === 'NATIVE_QUOTA_INSUFFICIENT' &&
            !(err as { retryAfterSeconds?: unknown }).retryAfterSeconds
          ) {
            Object.assign(err, { retryAfterSeconds: 5 });
          }
        }
        if (err && typeof err === 'object' && providerAttempts > 0) {
          Object.assign(err, { providerAttempts });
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

    try {
      applyReasoningEffortInput(rawBody, getRequestHeader(input, init, 'x-magpie-effort'));
    } catch (err) {
      return jsonErrorResponse(err);
    }

    const requestedModel = normalizeOpenCodeModelId(rawBody.model);
    let effectiveModel = requestedModel;
    const cachePartition = getRequestHeader(input, init, 'x-magpie-session');
    const prefixCacheEnabledNow = resolvePrefixCache();
    if (!prefixCacheEnabledNow) continuationCache.clear({ persist: false });
    let prefixCacheHeader: string | null = null;
    let prefixCacheBypassReason: string | null = null;
    let cachedPromptChars = 0;
    let cachedImageCount = 0;
    const onPrefixCacheHeader = (value: string, bypassReason: string | null = null): void => {
      prefixCacheHeader = value;
      prefixCacheBypassReason = value === 'bypass' ? bypassReason : null;
    };
    const buildPrefixCacheHeaders = (): Record<string, string> => ({
      ...(prefixCacheHeader ? { 'x-gemini-prefix-cache': prefixCacheHeader } : {}),
      ...(prefixCacheHeader === 'bypass' && prefixCacheBypassReason
        ? { 'x-gemini-prefix-cache-reason': prefixCacheBypassReason }
        : {}),
    });
    const onCachedPromptUsage = (usage: { chars: number; images: number }): void => {
      cachedPromptChars = usage.chars;
      cachedImageCount = usage.images;
    };
    const retryDiag: RetryDiag = { startedAt: Date.now(), attempts: 0, lastRecoveryCode: null };

    const stream = Boolean(rawBody.stream);
    const includeUsage = Boolean((rawBody.stream_options as { include_usage?: unknown } | undefined)?.include_usage);
    const needUsage = !stream || includeUsage;
    const promptChars = needUsage ? measurePromptChars(rawBody) : 0;
    const imageCount = needUsage ? measurePromptImagePayload(rawBody).imageCount : 0;
    const created = Math.floor(Date.now() / 1000);
    const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;

    const ignoredTokenParameters = ['max_tokens', 'max_completion_tokens'].filter(
      (key) => rawBody[key] !== undefined,
    );
    const buildAdvisoryTokenHeaders = (params: readonly string[] = ignoredTokenParameters): Record<string, string> => (
      params.length > 0
        ? {
            'x-gemini-token-limit': 'not-enforced',
            'x-gemini-ignored-parameters': params.join(', '),
          }
        : {}
    );

    if (!stream) {
      let jsonProviderAttempts = 0;
      const jsonAbort = new AbortController();
      const onCallerAbort = (): void => {
        jsonAbort.abort(callerSignal?.reason ?? new Error('Request aborted'));
      };
      if (callerSignal?.aborted) onCallerAbort();
      else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
      const jsonDeadlineTimer = startDeadlineTimer(jsonAbort, timeoutMs, () =>
        Object.assign(new Error('OpenCode request timeout'), { code: 'REQUEST_DEADLINE', status: 504 }),
      );
      try {
        const result = await runWithRetry({
          rawBody,
          requestedModel,
          signal: jsonAbort.signal,
          onDelta: () => {},
          onProviderAttempt: (count) => { jsonProviderAttempts = count; },
          getOutputCommitState: () => ({ publishedBytes: 0, toolCallCount: 0, streamCommitted: false }),
          onModelResolved: (m) => { effectiveModel = m; },
          cachePartition,
          prefixCacheEnabled: prefixCacheEnabledNow,
          onPrefixCacheHeader,
          onCachedPromptUsage,
          retryDiag,
        });
        const outputBytes =
          Buffer.byteLength(result.content || '', 'utf8') +
          Buffer.byteLength(result.reasoning_content || '', 'utf8') +
          result.calls.reduce((total, call) => total + Buffer.byteLength(JSON.stringify(call), 'utf8'), 0);
        const usage = estimateUsage({ promptChars, imageCount, outputBytes, cachedPromptChars, cachedImageCount });
        const finishReason = result.incomplete ? null : result.calls.length ? 'tool_calls' : 'stop';
        const message = {
          role: 'assistant',
          content: result.calls.length && !result.content ? null : (result.content || ''),
          ...(typeof result.reasoning_content === 'string' && result.reasoning_content.length > 0
            ? { reasoning_content: result.reasoning_content }
            : {}),
          ...(result.calls.length ? { tool_calls: result.calls } : {}),
          ...(result.annotations?.length ? { annotations: toChatAnnotations(result.annotations) } : {}),
        };
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          ...buildPrefixCacheHeaders(),
          ...(jsonProviderAttempts > 0 ? { 'x-gemini-provider-attempts': String(jsonProviderAttempts) } : {}),
          ...buildAdvisoryTokenHeaders(result.ignoredTokenParameters ?? ignoredTokenParameters),
        };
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
            headers,
          },
        );
      } catch (err) {
        if ((jsonAbort.signal.reason as { code?: unknown } | undefined)?.code === 'REQUEST_DEADLINE') {
          return jsonErrorResponse(enrichTimeoutError(
            Object.assign(new Error('OpenCode request timeout'), {
              code: 'NATIVE_TURN_TIMEOUT',
              status: 504,
              ...(jsonProviderAttempts > 0 ? { providerAttempts: jsonProviderAttempts } : {}),
            }),
            retryDiag,
            prefixCacheHeader,
          ));
        }
        return jsonErrorResponse(enrichTimeoutError(err, retryDiag, prefixCacheHeader));
      } finally {
        if (jsonDeadlineTimer) clearTimeout(jsonDeadlineTimer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
      }
    }

    // Streaming SSE response: defer HTTP 200 headers until first verified output (or completion)
    // so pre-output validation / auth / upstream errors return genuine 4xx/5xx JSON responses,
    // and link ReadableStream.cancel() to abort the underlying Google HTTP/2 turn.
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
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

    const resetPendingQueue = () => {
      pendingChunks.length = 0;
      pendingHead = 0;
      pendingBytes = 0;
    };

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

    let deadlineTimer = startDeadlineTimer(streamAbort, timeoutMs, () =>
      Object.assign(new Error('OpenCode stream timeout'), { code: 'NATIVE_TURN_TIMEOUT', status: 504 }),
    );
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

    const closeAndAbortStream = (reason: unknown, { errorController = false }: { errorController?: boolean } = {}) => {
      if (!streamClosed) {
        streamClosed = true;
        if (errorController) {
          streamError = reason;
          if (streamController) {
            const controller = streamController;
            bestEffort(() => { controller.error(reason); });
          }
        }
        resetPendingQueue();
        cleanup();
        streamAbort.abort(reason);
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
          closeAndAbortStream(new Error('Stream consumer closed'));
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

    const pushSse = (data: string | Uint8Array, { keepalive = false }: { keepalive?: boolean } = {}): Promise<void> => {
      if (streamClosed) return Promise.resolve();
      if (keepalive && currentQueuedBytes() > 0) {
        // Coalesce/skip keepalive comments when data or a prior keepalive is already buffered.
        return Promise.resolve();
      }
      const bytes = typeof data === 'string' ? SSE_TEXT_ENCODER.encode(data) : data;
      if (!keepalive && currentQueuedBytes() + bytes.byteLength > maxBufferedBytes) {
        const err = Object.assign(
          new Error(`SSE consumer buffer exceeded ${String(maxBufferedBytes)} byte limit`),
          { code: 'SLOW_CONSUMER_BUFFER_LIMIT', status: 503 },
        );
        closeAndAbortStream(err, { errorController: true });
        throw err;
      }
      if (streamController && pendingHead >= pendingChunks.length && (streamController.desiredSize ?? 1) > 0) {
        try {
          streamController.enqueue(bytes);
        } catch {
          closeAndAbortStream(new Error('Stream consumer closed'));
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
      if (streamController) flushPending();
      wakeDrainWaiters();
    };

    let cachedSseModel = '';
    let ssePrefix = '';
    const sseNullSuffix = includeUsage ? ',"finish_reason":null}],"usage":null}\n\n' : ',"finish_reason":null}]}\n\n';
    const getSsePrefix = (): string => {
      if (cachedSseModel !== effectiveModel) {
        cachedSseModel = effectiveModel;
        ssePrefix = `data: {"id":${JSON.stringify(completionId)},"object":"chat.completion.chunk","created":${String(created)},"model":${JSON.stringify(effectiveModel)},"choices":[{"index":0,"delta":`;
      }
      return ssePrefix;
    };
    const sendDeltaChunk = (
      delta: Record<string, unknown>,
      finishReason: string | null = null,
      extra?: Record<string, unknown>,
    ): Promise<void> => {
      if (finishReason === null && extra === undefined) {
        return pushSse(`${getSsePrefix()}${JSON.stringify(delta)}${sseNullSuffix}`);
      }
      return pushSse(`data: ${JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: effectiveModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(includeUsage ? { usage: null } : {}),
        ...extra,
      })}\n\n`);
    };

    const maybeSendUsageChunk = (): Promise<void> => {
      if (!includeUsage) return Promise.resolve();
      const usage = estimateUsage({
        promptChars,
        imageCount,
        outputBytes: publishedBytes + publishedThoughtBytes,
        cachedPromptChars,
        cachedImageCount,
      });
      return pushSse(`data: ${JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: effectiveModel,
        choices: [],
        usage,
      })}\n\n`);
    };

    const prefixBufferBytes = effectiveSsePrefixBufferBytes;
    const pendingTextChunks: string[] = [];
    let pendingTextBytes = 0;
    const pendingToolCalls: DirectToolCall[] = [];
    let streamProviderAttempts = 0;

    const resetUncommittedBuffer = (): void => {
      if (!sentRole) {
        pendingTextChunks.length = 0;
        pendingTextBytes = 0;
        pendingToolCalls.length = 0;
      }
    };

    const ensureRoleSent = () => {
      if (!sentRole) {
        void sendDeltaChunk({ role: 'assistant' }, null);
        sentRole = true;
        resolveStart();
        if (keepaliveMs > 0 && !keepaliveTimer) {
          keepaliveTimer = setInterval(() => {
            void pushSse(SSE_KEEPALIVE_BYTES, { keepalive: true });
          }, keepaliveMs);
          keepaliveTimer.unref();
        }
      }
    };

    const commitAndFlushPrefix = async (): Promise<void> => {
      if (isStreamClosed()) return;
      ensureRoleSent();
      if (pendingTextChunks.length > 0) {
        const chunks = pendingTextChunks.splice(0, pendingTextChunks.length);
        pendingTextBytes = 0;
        for (const text of chunks) {
          if (isStreamClosed()) return;
          publishedBytes += Buffer.byteLength(text, 'utf8');
          await pushSse(`${getSsePrefix()}{"content":${JSON.stringify(text)}}${sseNullSuffix}`);
        }
      }
    };

    const flushToolCalls = async (calls: readonly DirectToolCall[]): Promise<void> => {
      for (const call of calls) {
        if (isStreamClosed()) return;
        const index = toolCallCount++;
        publishedBytes += Buffer.byteLength(JSON.stringify(call), 'utf8');
        await sendDeltaChunk({ tool_calls: [{ index, ...call }] }, null);
      }
    };

    void (async () => {
      try {
        const result = await runWithRetry({
          rawBody,
          requestedModel,
          signal: streamAbort.signal,
          onAttemptReset: resetUncommittedBuffer,
          onProviderAttempt: (count) => { streamProviderAttempts = count; },
          getOutputCommitState: () => ({ publishedBytes, toolCallCount, streamCommitted: sentRole }),
          onModelResolved: (m) => { effectiveModel = m; },
          cachePartition,
          prefixCacheEnabled: prefixCacheEnabledNow,
          onPrefixCacheHeader,
          onCachedPromptUsage,
          retryDiag,
          onDelta: async (ev) => {
            if (isStreamClosed()) return;
            if (ev.reset) {
              if (!sentRole) {
                resetUncommittedBuffer();
                return;
              }
              throw Object.assign(new Error('Upstream stream reset after output already started'), {
                code: 'NON_MONOTONIC_NATIVE_RESPONSE',
              });
            }
            if (streamThoughts && typeof ev.reasoning_content === 'string' && ev.reasoning_content.length > 0) {
              await commitAndFlushPrefix();
              if (isStreamClosed()) return;
              publishedThoughtBytes += Buffer.byteLength(ev.reasoning_content, 'utf8');
              await pushSse(`${getSsePrefix()}{"reasoning_content":${JSON.stringify(ev.reasoning_content)}}${sseNullSuffix}`);
            }
            if (typeof ev.content === 'string' && ev.content.length > 0) {
              if (sentRole || prefixBufferBytes === 0) {
                await commitAndFlushPrefix();
                if (isStreamClosed()) return;
                publishedBytes += Buffer.byteLength(ev.content, 'utf8');
                await pushSse(`${getSsePrefix()}{"content":${JSON.stringify(ev.content)}}${sseNullSuffix}`);
              } else {
                pendingTextChunks.push(ev.content);
                pendingTextBytes += Buffer.byteLength(ev.content, 'utf8');
                if (pendingTextBytes > prefixBufferBytes) {
                  await commitAndFlushPrefix();
                }
              }
            }
            if (ev.call) {
              pendingToolCalls.push(ev.call);
            }
          },
        });

        if (isStreamClosed()) return;
        await commitAndFlushPrefix();
        pendingToolCalls.length = 0;
        if (isStreamClosed()) return;
        if (Array.isArray(result.calls) && result.calls.length > 0) {
          await flushToolCalls(result.calls as DirectToolCall[]);
        }
        if (isStreamClosed()) return;
        const finishReason = toolCallCount > 0 ? 'tool_calls' : 'stop';
        const annotations = result.annotations?.length ? toChatAnnotations(result.annotations) : null;
        await sendDeltaChunk(annotations ? { annotations } : {}, finishReason);
        if (isStreamClosed()) return;
        await maybeSendUsageChunk();
        if (isStreamClosed()) return;
        await pushSse(SSE_DONE_BYTES);
      } catch (err) {
        if (
          codedErrorView(err).code === 'SLOW_CONSUMER_BUFFER_LIMIT' ||
          codedErrorView(streamError).code === 'SLOW_CONSUMER_BUFFER_LIMIT'
        ) {
          if (!isStartSettled()) {
            rejectStart(streamError || err);
            cleanup();
            streamEnded = true;
            streamClosed = true;
            wakeDrainWaiters();
          }
          return;
        }
        if (isStreamClosed()) {
          return;
        }
        const partialCalls = (err as { partialResult?: { calls?: unknown } } | null)?.partialResult?.calls;
        const salvagedCalls: DirectToolCall[] =
          pendingToolCalls.length > 0
            ? pendingToolCalls.splice(0, pendingToolCalls.length)
            : !toolCallCount && Array.isArray(partialCalls)
              ? (partialCalls as DirectToolCall[])
              : [];
        const canSalvage = canCompleteInterruptedOutput({
          error: err as never,
          publishedBytes: publishedBytes + pendingTextBytes,
          callCount: toolCallCount + salvagedCalls.length,
          hasVisibleText: publishedBytes > 0 || pendingTextChunks.some((c) => c.trim().length > 0),
          prefixBytes: prefixBufferBytes,
          aborted: callerAborted,
          allowPrefixPartialOnTransport: false,
          salvageToolErrors: false,
        });
        if (canSalvage) {
          try {
            await commitAndFlushPrefix();
            if (salvagedCalls.length > 0) {
              await flushToolCalls(salvagedCalls);
            }
            if (isStreamClosed()) return;
            await sendDeltaChunk({}, toolCallCount > 0 ? 'tool_calls' : 'stop', { incomplete: true });
            if (isStreamClosed()) return;
            await maybeSendUsageChunk();
            if (isStreamClosed()) return;
            await pushSse(SSE_DONE_BYTES);
          } catch {
            if (!isStartSettled() && streamError) {
              rejectStart(streamError);
              cleanup();
              streamEnded = true;
              streamClosed = true;
              wakeDrainWaiters();
            }
          }
          return;
        }
        resetUncommittedBuffer();
        if (!isStartSettled()) {
          rejectStart(streamError || err);
          cleanup();
          streamEnded = true;
          streamClosed = true;
          wakeDrainWaiters();
          return;
        }
        try {
          const upstreamMessage = extractSafeUpstreamMessage(err, { singleLine: true });
          const errView = codedErrorView(err);
          const rawErrCode = errView.code;
          const errCode = typeof rawErrCode === 'string' && rawErrCode ? rawErrCode : 'UPSTREAM_ERROR';
          const nativeToolReportReason =
            errCode === 'UNSUPPORTED_NATIVE_TOOL_REPORT'
              ? normalizeNativeToolReportReason(errView.nativeToolReportReason)
              : null;
          await pushSse(
            `data: ${JSON.stringify({
              error: {
                code: errCode,
                message: formatOpenCodeErrorMessage(errCode, err, upstreamMessage) || 'Generation failed',
                ...(nativeToolReportReason ? { native_tool_report_reason: nativeToolReportReason } : {}),
              },
              incomplete: true,
            })}\n\n`,
          );
          await pushSse(SSE_DONE_BYTES);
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
      if (err && typeof err === 'object' && !codedErrorView(err).providerAttempts && streamProviderAttempts > 0) {
        Object.assign(err, { providerAttempts: streamProviderAttempts });
      }
      return jsonErrorResponse(enrichTimeoutError(err, retryDiag, prefixCacheHeader));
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
          closeAndAbortStream(reason instanceof Error ? reason : new Error('Stream cancelled by consumer'));
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: highWaterBytes }),
    );

    return new Response(sseStream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        ...buildPrefixCacheHeaders(),
        ...(streamProviderAttempts > 0 ? { 'x-gemini-provider-attempts': String(streamProviderAttempts) } : {}),
        ...buildAdvisoryTokenHeaders(),
      },
    });
  };
}
