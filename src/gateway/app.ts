import http from "node:http";
import type { EventEmitter } from "node:events";
import fs from "node:fs";
import crypto from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import * as protocol from "../native-provider.ts";
import { CANONICAL_BUILT, CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from "../openai-contract.ts";
import { RESPONSE_TOOL_IDENTITIES } from "../responses-tool-namespaces.ts";
import { Security } from "./security.ts";
import { openDirectTurn } from "./native-transport.ts";
import { runNativeToolTurn } from "./native-search-diagnostic.ts";
import { Accounts } from "./accounts.ts";
import { AccountPool, DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS } from "./pool.ts";
import {
  AdmissionQueue,
  DEFAULT_MAX_QUEUED_RAW_BYTES,
  DEFAULT_MAX_TOTAL_SOCKETS,
} from "./admission-queue.ts";
import { ContinuationCache, buildContinuationPlan } from "./continuation-cache.ts";
import { fault } from "./state.ts";
import { resolveSessionIdentity, describeRequest } from "./request-identity.ts";
import { safeNativeEvidence } from "./native-evidence.ts";
import { RequestResumption } from './request-resumption.ts';
import { QuotaRefreshJobs } from './quota-refresh-jobs.ts';
import { NativeDiagnostic, observeNative } from './native-diagnostic.ts';
import { createRequestTimings } from './request-timings.ts';
import { createResponseDelivery } from './response-delivery.ts';
import {
  normalizeImageGenerationRequest,
  downloadGeneratedImage as defaultDownloadGeneratedImage,
  MAX_IMAGE_GEN_PROMPT_BYTES,
} from './native-image-generation.ts';
import {
  normalizeMusicGenerationRequest,
  downloadGeneratedMusic as defaultDownloadGeneratedMusic,
  MAX_MUSIC_GEN_PROMPT_BYTES,
} from './native-music-generation.ts';
import {
  normalizeVideoGenerationRequest,
  pollNativeVideoTurn as defaultPollVideoTurn,
  downloadGeneratedVideo as defaultDownloadGeneratedVideo,
  MAX_VIDEO_GEN_PROMPT_BYTES,
  MAX_HTTP_JSON_VIDEO_BYTES,
} from './native-video-generation.ts';
import type { StateStore, GatewaySettings } from './state.ts';
import type { CanonicalBody } from '../openai-contract.ts';
import type { NativeDirectProvider, NativeDirectProviderOptions, NativeToolRunner, OpenTurnFunction } from '../native-provider.ts';
import type { DeliveryErrorView, DeliveryResultView } from './response-delivery.ts';
import type { ContinuationPlan } from './continuation-cache.ts';
import type { PoolExecuteContext, PoolRunReservation } from './pool.ts';
import type { QueueGrant } from './admission-queue.ts';
import type { SessionIdentity, RequestDescription } from './request-identity.ts';
import type { NativeDiagnosticTrace } from './native-diagnostic.ts';
import type { TimingAttemptObserver } from './request-timings.ts';
import {
  hasDuplicateHostHeader,
  parseHostHeader,
  parseProbeHosts,
  isInternalProbeHost,
  json,
  readJson,
  effectiveMaxImages,
  effectiveImageGenMaxRefs,
  effectiveVideoGenMaxRefs,
  type BodyBudget,
  type ParsedHost,
  type ProbeHostRule,
} from './app-http.ts';
import { errorPayload, errorFieldOf, errorStatusOf, NO_OUTPUT_FAILURES, type GatewayErrorView } from './app-errors.ts';
import { PrefixCacheAttempt } from './app-prefix-cache.ts';
import { createMediaExecutors } from './app-media.ts';
import { handleAdminRoute } from './app-admin.ts';
import { handleMcpRoute } from './app-mcp.ts';
import { bestEffortValue } from '../best-effort.ts';
import { hasControlChars } from '../text-guards.ts';

function containsRemoteImageUrl(messages: Array<{ content?: unknown }>): boolean {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as unknown[]) {
      if (part === null || typeof part !== 'object' || !('type' in part)) continue;
      const record = part as { type?: unknown; image_url?: { url?: unknown } };
      if (record.type === 'image_url' && typeof record.image_url?.url === 'string' && /^https?:/i.test(record.image_url.url)) return true;
    }
  }
  return false;
}

interface GatewayRequestView {
  headers: Record<string, unknown>;
  destroyed?: boolean | undefined;
  readableAborted?: boolean | undefined;
  once(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

function poolReservationFromGrant(grant: QueueGrant | null): PoolRunReservation | null {
  const reservation = grant?.reservation;
  if (!reservation) return null;
  const accountId = reservation.accountId;
  const adopt = reservation.adopt;
  if (typeof accountId !== 'string' || typeof adopt !== 'function') return null;
  const adoptFn = adopt as () => boolean;
  return { accountId, adopt: adoptFn, release: () => { reservation.release(); } };
}

export { parseProbeHosts, errorPayload };
export type { ParsedHost, ProbeHostRule, BodyBudget };

export type AppCanonicalBody = CanonicalBody & { model: string };

export interface GatewayResponseLike {
  destroyed: boolean;
  writableEnded: boolean;
  writableNeedDrain?: boolean | undefined;
  headersSent: boolean;
  statusCode: number;
  incomplete?: boolean | undefined;
  setHeader(name: string, value: string): unknown;
  writeHead(status: number, headers?: Record<string, string>): unknown;
  write(chunk: string | Buffer | Uint8Array): boolean;
  flushHeaders?: (() => void) | undefined;
  end(chunk?: Buffer | string): unknown;
  destroy?(): unknown;
  once(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

export interface RequestBodyView {
  __promptBytes?: number | undefined;
  stream?: unknown;
  native_youtube?: unknown;
  native_search?: unknown;
  prompt_cache_key?: unknown;
  stream_options?: { include_usage?: boolean | undefined } | undefined;
  [key: string]: unknown;
}

export interface ProviderTurnResultView {
  content?: string | undefined;
  calls?: Array<{ id?: string | undefined; [key: string]: unknown }> | undefined;
  nativeEvidence?: unknown;
  continuationHandle?: { bytes: Buffer; conversationId: string } | undefined;
  revisionCount?: unknown;
  continued?: unknown;
  resolvedModeCategory?: unknown;
  thinkingLevel?: unknown;
  id?: string | undefined;
  [key: string]: unknown;
}

export interface NormalizedMediaRequest {
  model: string;
  modelSpec: { routingModel: string };
  images?: unknown[] | undefined;
  [key: string]: unknown;
}

export interface ImageGenerationResultView {
  created: number;
  images: Array<{ data: Buffer; mimeType: string; width: number; height: number }>;
  model: string;
  attribution?: string | undefined;
}

export interface MusicGenerationResultView {
  created: number;
  tracks: Array<{
    data: Buffer;
    format: string;
    mimeType: string;
    filename: string;
    durationMs?: number | undefined;
    cover?: { data: Buffer; mimeType: string; width?: number | undefined; height?: number | undefined } | undefined;
  }>;
  model: string;
  attribution?: string | undefined;
}

export interface VideoGenerationResultView {
  created: number;
  videos: Array<{
    data: Buffer;
    format: string;
    aspectRatio?: string | undefined;
    mimeType: string;
    filename: string;
    width?: number | undefined;
    height?: number | undefined;
    durationMs?: number | undefined;
    thumbnail?: { data: Buffer; mimeType: string; width?: number | undefined; height?: number | undefined } | undefined;
  }>;
  model: string;
  attribution?: string | undefined;
  conversationCleanedUp?: boolean | null | undefined;
}

export interface GatewayRequestRecord {
  id: string;
  at: number;
  path: string;
  model: string | undefined;
  accountId: string | null;
  status: number;
  durationMs: number;
  queueWaitMs?: number | undefined;
  timings?: unknown;
  errorCode: string | null;
  cancellationSource?: string | undefined;
  previousRequestId?: string | null | undefined;
  toolCalls?: number | undefined;
  continued?: boolean | undefined;
  sessionSource?: string | undefined;
  providerAttempts: number;
  providerFailures?: unknown[] | undefined;
  outputIncomplete?: boolean | undefined;
  nativeResponseRevisions?: number | undefined;
  promptBytes?: number | undefined;
  inputMessages?: number | undefined;
  declaredTools?: number | undefined;
  imageCount?: number | undefined;
  mediaDiagnostics?: unknown;
  nativeEvidence?: unknown;
  [key: string]: unknown;
}

export interface CreateGatewayOptions {
  store?: StateStore | undefined;
  accounts?: Accounts | undefined;
  provider?: NativeDirectProvider | undefined;
  openTurn?: OpenTurnFunction | undefined;
  uploadImages?: NativeDirectProviderOptions['uploadImages'];
  downloadImages?: NativeDirectProviderOptions['downloadImages'];
  downloadGeneratedImage?: typeof defaultDownloadGeneratedImage | undefined;
  downloadGeneratedMusic?: typeof defaultDownloadGeneratedMusic | undefined;
  downloadGeneratedVideo?: typeof defaultDownloadGeneratedVideo | undefined;
  pollVideoTurn?: typeof defaultPollVideoTurn | undefined;
  videoPollIntervalMs?: number | undefined;
  allowFailover?: boolean | undefined;
  allowQuotaFailover?: boolean | undefined;
  allowEmptyResponseFailover?: boolean | undefined;
  allowAutomaticRecovery?: boolean | undefined;
  routingAccountIds?: unknown;
  probeHosts?: unknown;
  secureCookies?: boolean | undefined;
  publicOrigin?: string | null | undefined;
  callbackPort?: number | undefined;
  callbackHost?: string | undefined;
  keepaliveHeadersDelayMs?: number | undefined;
  maxInFlightBodyBytes?: number | null | undefined;
  deleteConversation?: NativeDirectProviderOptions['deleteConversation'];
  queueWaitMs?: number | undefined;
  queueMaxPending?: number | undefined;
  maxQueuedRawBytes?: number | undefined;
  maxTotalSockets?: number | undefined;
  downgradeBackoffRetries?: number | undefined;
  downgradeBackoffScheduleMs?: readonly number[] | undefined;
  downgradeBackoffJitter?: number | undefined;
}

const uiRoot = new URL("../admin-v2/", import.meta.url);
function readPackageVersion(): string {
  try {
    const raw: unknown = JSON.parse(
      fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    );
    if (raw === null || typeof raw !== 'object' || !('version' in raw)) return "0.0.0";
    const version = (raw as { version?: unknown }).version;
    if (typeof version !== 'string') return "0.0.0";
    return version.trim() || "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const PACKAGE_VERSION = readPackageVersion();
const assets = new Map([
  ["/admin", "index.html"],
  ["/admin/", "index.html"],
  ["/admin/index.html", "index.html"],
  ["/admin/app.js", "app.ts"],
  ["/admin/styles.css", "styles.css"],
  ["/admin/logo.png", "logo.png"],
]);
export interface GatewayRuntimeState {
  active: number;
  inFlightBodyBytes: number;
  totalRequests: number;
  totalErrors: number;
  closing: boolean;
  settingsInvalidationPending: boolean;
  origin: string | null;
}

export interface GatewayAuditEvent {
  id: string;
  at: number;
  action: string;
  target: string | null;
}

export function createGateway({
  store: storeInput,
  accounts: accountsInput,
  provider: providerInput,
  openTurn = openDirectTurn as unknown as OpenTurnFunction,
  uploadImages,
  downloadImages,
  downloadGeneratedImage = defaultDownloadGeneratedImage,
  downloadGeneratedMusic = defaultDownloadGeneratedMusic,
  downloadGeneratedVideo = defaultDownloadGeneratedVideo,
  pollVideoTurn = defaultPollVideoTurn,
  videoPollIntervalMs,
  allowFailover = true,
  allowQuotaFailover = false,
  allowEmptyResponseFailover = false,
  allowAutomaticRecovery = false,
  routingAccountIds = null,
  probeHosts = null,
  secureCookies = false,
  publicOrigin = null,
  callbackPort = 18765,
  callbackHost = "127.0.0.1",
  keepaliveHeadersDelayMs = 45000,
  maxInFlightBodyBytes = null,
  deleteConversation,
  queueWaitMs,
  queueMaxPending,
  maxQueuedRawBytes = DEFAULT_MAX_QUEUED_RAW_BYTES,
  maxTotalSockets = DEFAULT_MAX_TOTAL_SOCKETS,
  downgradeBackoffRetries,
  downgradeBackoffScheduleMs = DEFAULT_DOWNGRADE_BACKOFF_SCHEDULE_MS,
  downgradeBackoffJitter = 0.15,
}: CreateGatewayOptions = {}) {
  if (!storeInput) throw new TypeError("store required");
  const store: StateStore = storeInput;
  let accounts = accountsInput;
  let provider = providerInput;
  if (queueWaitMs !== undefined && (!Number.isSafeInteger(queueWaitMs) || (queueWaitMs !== 0 && (queueWaitMs < 100 || queueWaitMs > 90000)))) {
    throw fault("INVALID_QUEUE_WAIT_MS");
  }
  if (queueMaxPending !== undefined && (!Number.isSafeInteger(queueMaxPending) || queueMaxPending < 1 || queueMaxPending > 32)) {
    throw fault("INVALID_QUEUE_MAX_PENDING");
  }
  if (downgradeBackoffRetries !== undefined && (!Number.isSafeInteger(downgradeBackoffRetries) || downgradeBackoffRetries < 0 || downgradeBackoffRetries > 2)) {
    throw fault("INVALID_DOWNGRADE_BACKOFF_RETRIES");
  }
  const hasStoredSetting = (key: string): boolean => Object.hasOwn(store.data.settings, key);
  const liveQueueWaitMs = () => (queueWaitMs !== undefined && !hasStoredSetting("queueWaitMs") ? queueWaitMs : store.settings().queueWaitMs);
  const liveQueueMaxPending = () => (queueMaxPending !== undefined && !hasStoredSetting("queueMaxPending") ? queueMaxPending : store.settings().queueMaxPending);
  const liveDowngradeBackoffRetries = () => (downgradeBackoffRetries !== undefined && !hasStoredSetting("downgradeBackoffRetries") ? downgradeBackoffRetries : store.settings().downgradeBackoffRetries);
  const normalizedProbeHosts = parseProbeHosts(probeHosts);
  const startedAt = Date.now();
  const requests: GatewayRequestRecord[] = [];
  const audit: GatewayAuditEvent[] = [];
  // A settings write during in-flight work defers cache invalidation to the
  // first idle moment instead of disturbing accepted requests.
  const runtime: GatewayRuntimeState = {
    active: 0,
    inFlightBodyBytes: 0,
    totalRequests: 0,
    totalErrors: 0,
    closing: false,
    settingsInvalidationPending: false,
    origin: publicOrigin,
  };
  const controllers = new Set<AbortController>();
  const inFlightTasks = new Set<Promise<unknown>>();
  let admission: AdmissionQueue | null = null;
  const continuationCache = new ContinuationCache();
  const PRE_OUTPUT_CONTINUATION_FALLBACK_CODES = new Set([
    "CONTINUATION_STALE_HANDLE",
    "NATIVE_TURN_FAILED",
    "NATIVE_PRECONDITION_REQUIRED",
    "NATIVE_HTTP_REJECTED",
    "NATIVE_INVALID_STATUS",
  ]);
  const auditEvent = (action: string, target: string | null = null): void => {
    audit.unshift({ id: crypto.randomUUID(), at: Date.now(), action, target });
    audit.length = Math.min(audit.length, 200);
    if (target && ["account.updated", "account.removed", "account.login"].includes(action)) {
      continuationCache.evictByAccount(target);
    } else if (target && action === "key.revoked") {
      continuationCache.evictByOwner(target);
    }
    admission?.pump();
  };
  accounts ??= new Accounts(store, {
    callbackPort,
    callbackHost,
    onChange: auditEvent,
  });
  provider ??= new protocol.NativeDirectProvider(accounts, {
    openTurn,
    uploadImages,
    downloadImages,
    ...(deleteConversation ? { deleteConversation } : {}),
    nativeToolRunner: runNativeToolTurn as unknown as NativeToolRunner,
    timeoutMs: store.settings().timeoutMs,
    continuation: store.settings().continuation,
    maxSessions: store.settings().maxSessions,
    sessionTtlMs: store.settings().sessionTtlMs,
  } as NativeDirectProviderOptions);
  const gatewayAccounts: Accounts = accounts;
  const gatewayProvider: NativeDirectProvider = provider;
  const pool = new AccountPool(accounts, {
    settings: () => store.settings(),
    allowFailover,
    allowQuotaFailover,
    allowEmptyResponseFailover,
    allowAutomaticRecovery,
    downgradeBackoffRetries: liveDowngradeBackoffRetries(),
    getDowngradeBackoffRetries: liveDowngradeBackoffRetries,
    downgradeBackoffScheduleMs,
    downgradeBackoffJitter,
    routingAccountIds,
    onFailover: () => { auditEvent("request.failover"); },
    onCapacityChange: () => admission?.pump(),
  });
  admission = new AdmissionQueue({
    queueWaitMs: liveQueueWaitMs(),
    maxPending: liveQueueMaxPending(),
    getQueueWaitMs: liveQueueWaitMs,
    getMaxPending: liveQueueMaxPending,
    maxQueuedBytes: maxQueuedRawBytes,
    maxTotalSockets,
    getActive: () => runtime.active,
    incActive: () => { runtime.active++; },
    decActive: () => {
      runtime.active--;
      if (!runtime.active && runtime.settingsInvalidationPending) {
        runtime.settingsInvalidationPending = false;
        (gatewayProvider as { sessions?: { clear(): void } | undefined }).sessions?.clear();
      }
    },
    getMaxConcurrent: () => store.settings().maxConcurrent,
    hasEligibleAccount: (model) => pool.hasEligibleAccount(model),
    tryReserveAccount: (model, selectionHint) => pool.reserveSlot(model, selectionHint),
  });
  const quotaRefreshJobs = new QuotaRefreshJobs(gatewayAccounts, {
    onComplete: job => { auditEvent('quota.batch.' + job.status, job.id); },
  });
  const security = new Security(store, { secureCookies });
  const resumption = new RequestResumption({ maxEntries: Math.min(64, store.settings().maxSessions) });
  const nativeDiagnostic = new NativeDiagnostic(store.directory);
  const effectiveSettings = (): GatewaySettings & { port: number; host: string } => {
    const addr = server.address() as { port: number; address: string } | null;
    return {
      ...store.settings(),
      queueWaitMs: liveQueueWaitMs(),
      queueMaxPending: liveQueueMaxPending(),
      downgradeBackoffRetries: liveDowngradeBackoffRetries(),
      ...(server.listening && addr
        ? { port: addr.port, host: addr.address }
        : {}),
    };
  };
  const ready = () =>
    !runtime.closing &&
    !!store.data.profile &&
    (pool.available().length > 0 ||
      (admission.enabled() && admission.canAcceptMore(0) && pool.hasEligibleAccount("gemini-neon")));
  const availability = () => {
    const eligible = pool.available("gemini-neon");
    const verified = eligible.filter(
      (a) => a.modelStates?.["gemini-neon"]?.state === "verified",
    ).length;
    return {
      defaultModel: "gemini-neon",
      eligibleAccounts: eligible.length,
      verifiedAccounts: verified,
      upstreamVerified: verified > 0,
      automaticModelProbes: false,
      routingPolicy: pool.routingPolicy(),
    };
  };
  const overview = () => {
    const times = requests.map((r) => r.durationMs).sort((a, b) => a - b),
      quantile = (p: number): number =>
        times.length
          ? times[Math.min(times.length - 1, Math.floor(times.length * p))] ?? 0
          : 0;
    return {
      version: PACKAGE_VERSION,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      mode: "native-direct",
      toolProtocol: "prompt",
      generalFailoverDisabled: !allowFailover,
      quotaFailoverEnabled: pool.allowQuotaFailover,
      emptyResponseFailoverEnabled: pool.allowEmptyResponseFailover,
      automaticRecoveryEnabled: pool.allowAutomaticRecovery,
      requestResumption: { enabled: allowAutomaticRecovery, ...resumption.snapshot() },
      trafficShaping: {
        queueEnabled: admission.enabled(),
        downgradeBackoffRetries: pool.downgradeBackoffRetries,
        ...admission.snapshot(),
      },
      prefixCache: continuationCache.snapshot({ enabled: store.settings().prefixCacheEnabled }),
      quotaRefresh: quotaRefreshJobs.summary(),
      ready: ready(),
      availability: availability(),
      metrics: {
        requests: runtime.totalRequests,
        errors: runtime.totalErrors,
        active: runtime.active,
        queued: admission.size,
        successRate: runtime.totalRequests
          ? Math.round((100 * (runtime.totalRequests - runtime.totalErrors)) / runtime.totalRequests)
          : 100,
        p50Ms: quantile(0.5),
        p95Ms: quantile(0.95),
      },
      accounts: pool.snapshotAccounts(),
      sessions: pool.listSessions(),
      failovers: [...pool.failovers],
      requests: [...requests],
      audit: [...audit],
      models: protocol.NATIVE_MODELS,
      modelTelemetry: pool.modelTelemetry(),
      settings: effectiveSettings(),
      keyCount: store.listKeys().filter((k) => !k.revokedAt).length,
    };
  };
  function assertPromptByteLimit(body: RequestBodyView | null | undefined): void {
    const promptLimit = store.settings().maxPromptBytes;
    const promptBytes = body?.__promptBytes;
    if (
      Number.isSafeInteger(promptLimit) &&
      promptLimit > 0 &&
      Number.isInteger(promptBytes) &&
      (promptBytes as number) > promptLimit
    ) {
      throw fault("PROMPT_SIZE_LIMIT", 413);
    }
  }
  async function execute(
    req: GatewayRequestView,
    res: GatewayResponseLike,
    body: RequestBodyView,
    { owner, route, playground = false, mcp = false, accountTestId = null, canonical: preNormalized = null, identity: preIdentity = null, admissionGrant = null, continuationPlan: preContinuationPlan = null }: {
      owner: string;
      route: string;
      playground?: boolean | undefined;
      mcp?: boolean | undefined;
      accountTestId?: string | null | undefined;
      canonical?: AppCanonicalBody | null | undefined;
      identity?: SessionIdentity | null | undefined;
      admissionGrant?: QueueGrant | null | undefined;
      continuationPlan?: ContinuationPlan | null | undefined;
    } = {} as { owner: string; route: string },
  ): Promise<void> {
    let grant: QueueGrant | null = admissionGrant;
    const releaseGrant = (): void => {
      if (!grant) return;
      const g = grant;
      grant = null;
      g.release();
    };
    if (req.readableAborted || res.destroyed) {
      releaseGrant();
      return;
    }
    let settings: GatewaySettings;
    let canonical: AppCanonicalBody;
    let outputStreaming: boolean;
    try {
      // A conversation can grow past the point where the upstream finishes the turn at all.
      // Rejecting it up front turns a 70-200 s dead wait into an immediate, explicit answer.
      // Disabled by default (0).
      assertPromptByteLimit(body);
      settings = store.settings();
      if (!grant && runtime.active >= settings.maxConcurrent) throw fault("GATEWAY_BUSY", 429);
      const maxImages = effectiveMaxImages(settings);
      canonical =
        preNormalized ??
        (route === "responses"
          ? protocol.normalizeResponsesRequest(body, { ...(maxImages !== undefined ? { maxImages } : {}), includePrompts: false }).body as AppCanonicalBody
          : protocol.normalizeChatRequest(body, { ...(maxImages !== undefined ? { maxImages } : {}) }) as AppCanonicalBody);
      if (!settings.allowRemoteImages && containsRemoteImageUrl(canonical.messages))
        throw fault("REMOTE_IMAGES_DISABLED", 403);
      if (canonical.native_youtube && !settings.nativeYoutubeEnabled)
        throw fault("NATIVE_YOUTUBE_DISABLED", 403);
      outputStreaming = !playground && body.stream === true;
    } catch (preError) {
      releaseGrant();
      throw preError;
    }
    const queueWaitMsValue = grant?.queueWaitMs ?? 0;
    const deadlineMs = settings.timeoutMs + 1000;
    const deadlineAt = Date.now() + deadlineMs;
    let hardDestroyTimer: ReturnType<typeof setTimeout> | null = null;
    const controller = new AbortController(),
      timer = setTimeout(() => {
        controller.abort(fault('REQUEST_DEADLINE', 504));
        if (res.headersSent && !res.destroyed && !res.writableEnded) {
          // Give delivery.interrupt() a short window to flush a clean SSE termination
          // frame (e.g. finish_reason: "tool_calls" + [DONE]); destroy immediately only
          // if the client socket is already backpressured, or after a 2s fallback.
          if (res.writableNeedDrain) {
            res.destroy?.();
          } else {
            hardDestroyTimer = setTimeout(() => {
              if (!res.destroyed && !res.writableEnded) res.destroy?.();
            }, 2000);
            hardDestroyTimer.unref();
          }
        }
      }, deadlineMs);
    timer.unref();
    controllers.add(controller);
    const requestTimings = createRequestTimings();
    const delivery = createResponseDelivery(res, { route, stream: outputStreaming, model: canonical.model,
      thinkingLevel: canonical.thinking_level, reasoningEffort: (canonical.reasoning_effort ?? canonical.reasoning?.effort) as string | undefined,
      ignoredTokenParameters: ['max_tokens', 'max_completion_tokens'].filter(key => canonical[key] !== undefined),
      includeUsage: body.stream_options?.include_usage === true, parallelToolCalls: canonical.parallel_tool_calls ?? true,
      responseToolIdentities: canonical[RESPONSE_TOOL_IDENTITIES],
      promptChars: canonical[CANONICAL_PROMPT_CHARS] ?? 0, imageCount: canonical[CANONICAL_IMAGE_COUNT] ?? 0,
      deferEmptyStart: !playground && !accountTestId && !canonical.native_search && !canonical.native_youtube,
      signal: controller.signal, writeTimeoutMs: Math.min(settings.timeoutMs, 30000),
      keepaliveHeadersDelayMs: route === 'chat' ? keepaliveHeadersDelayMs : 0,
      onFirstPublishedText: () => { observeNative(requestTimings, 'markFirstPublishedText'); } });
    let resolveInFlight: () => void = () => {};
    const inFlightPromise = new Promise<void>((r) => { resolveInFlight = r; });
    inFlightTasks.add(inFlightPromise);
    if (!grant) runtime.active++;
    runtime.totalRequests++;
    const id = "req_" + crypto.randomUUID(),
      at = Date.now();
    let accountId: string | null = null,
      status = 200,
      errorCode: string | null = null,
      toolCalls = 0,
      continued = false,
      nativeEvidence: ReturnType<typeof safeNativeEvidence> = null,
      nativeResponseRevisions: number | null = null,
      previousRequestId: string | null = null,
      identity: SessionIdentity = { sessionId: undefined, source: "generated" },
      description: RequestDescription | null = null,
      providerAttempts = 0;
    let outputIncomplete = false;
    const getAccountId = (): string | null => accountId;
    const getHardDestroyTimer = (): ReturnType<typeof setTimeout> | null => hardDestroyTimer;
    const isControllerAborted = (): boolean => controller.signal.aborted;
    const isOutputIncomplete = (): boolean => outputIncomplete;
    const providerFailures: Array<{ accountId: string; status: number; code: string; nativeEvidence?: unknown }> = [];
    let diagnostic: NativeDiagnosticTrace | null = null;
    let prefixAttempt: PrefixCacheAttempt | null = null;
    res.setHeader("X-Request-ID", id);
    res.setHeader("X-Gemini-Provider-Attempts", "0");
    res.setHeader("X-Gemini-Failover-Count", "0");
    if (queueWaitMsValue > 0) res.setHeader("X-Gemini-Queue-Wait-Ms", String(queueWaitMsValue));
    const disconnect = () => {
      if (!res.writableEnded) controller.abort(fault('CLIENT_DISCONNECTED', 499));
    };
    const isDisconnected = (): boolean => req.readableAborted || res.destroyed;
    const isResponseClosed = (): boolean => res.destroyed || res.writableEnded;
    req.once("aborted", disconnect);
    res.once("close", disconnect);
    if (isDisconnected()) disconnect();
    try {
      const publicRequest = !accountTestId && !playground;
      identity = publicRequest ? (preIdentity ?? resolveSessionIdentity(req.headers, canonical as Parameters<typeof resolveSessionIdentity>[1])) : { sessionId: undefined, source: "admin" };
      const sid = identity.sessionId;
      description = describeRequest(canonical as Parameters<typeof describeRequest>[0]);
      if (publicRequest && canonical.model === 'gemini-neon' && !canonical.native_search && !canonical.native_youtube)
        diagnostic = nativeDiagnostic.claim(id);
      const prefixCacheActive = publicRequest && !mcp && settings.prefixCacheEnabled;
      const requestGuard = continuationCache.captureGuard(owner, null);
      const cachePartition = sid || "";
      const continuationPlan = prefixCacheActive
        ? (preContinuationPlan ?? buildContinuationPlan(canonical as Parameters<typeof buildContinuationPlan>[0]))
        : null;
      const attempt = new PrefixCacheAttempt({
        cache: continuationCache,
        owner,
        partition: cachePartition,
        active: prefixCacheActive,
        plan: continuationPlan,
        requestGuard,
      });
      prefixAttempt = attempt;
      if (prefixCacheActive) {
        attempt.begin(() => grant?.reservation?.accountId
          ? new Set([grant.reservation.accountId as string])
          : new Set(pool.available(canonical.model).map((a) => a.id)));
      }
      const turn = async (acc: string, context: PoolExecuteContext): Promise<unknown> => {
        // A fresh attempt inherits nothing from a discarded short fragment.
        if (providerAttempts > 0) delivery.discard();
        accountId = acc;
        providerAttempts++;
        const attemptDiagnostic = bestEffortValue(() => diagnostic?.attempt() ?? null) ?? null;
        const canUseDelta = attempt.onAttempt(acc, context.recoveryCode, context.recoveryReason);
        if (!res.headersSent) {
          res.setHeader("X-Gemini-Provider-Attempts", String(providerAttempts));
          res.setHeader("X-Gemini-Failover-Count", String(providerAttempts - 1));
          if (context.responseSessionId) res.setHeader('X-Session-ID', context.responseSessionId);
          if (context.failoverReason) res.setHeader("X-Gemini-Failover-Reason", context.failoverReason);
          if (providerFailures.length) res.setHeader('X-Gemini-Recovery-Errors', [...new Set(providerFailures.map(f => f.code))].join(','));
          if (attempt.header) res.setHeader("X-Gemini-Prefix-Cache", attempt.header);
        }
        const attemptTiming: TimingAttemptObserver | null = bestEffortValue(() => requestTimings.startAttempt()) ?? null;
        const baseTurnOptions = {
          ...context,
          timeoutMs: settings.timeoutMs,
          preNormalized: true,
          incrementalOutput: true,
          deferToolCalls: true,
          outputMode: outputStreaming ? 'stream' : 'buffered',
          getOutputCommitState: () => delivery.outputCommitState(),
          ...(attemptTiming ? { timing: attemptTiming as { openStart?: (() => unknown) | undefined } } : {}),
          ...(attemptDiagnostic ? { nativeDiagnostic: attemptDiagnostic } : {}),
        };
        const attemptSeedGuard = attempt.seedGuardFor(acc);
        const shouldCaptureSeed = attempt.shouldCaptureSeed(context.recoveryCode);
        try {
          if (canUseDelta) {
            attempt.markDeltaAttempted();
            const fullWireStr = (canonical[CANONICAL_BUILT]?.messages[0]?.content as string | undefined) ?? "";
            const savedChars = Math.max(0, (continuationPlan?.fullPromptChars ?? 0) - (continuationPlan?.deltaPromptChars ?? 0));
            const savedBytes = Math.max(0, Buffer.byteLength(fullWireStr, "utf8") - Buffer.byteLength(continuationPlan?.deltaPrompt ?? "", "utf8"));
            delivery.setCachedPromptChars(savedChars);
            try {
              const deltaResult = await gatewayProvider.runTurn(acc, canonical, event => delivery.accept(event), {
                ...baseTurnOptions,
                wireMessages: continuationPlan?.deltaMessages as never[] | undefined,
                continuation: { bytes: attempt.lease?.contBytes as Buffer, expectedConvId: attempt.lease?.convId as string },
                captureContinuation: true,
              });
              attempt.markDeltaSuccess(savedBytes);
              observeNative(attemptTiming, 'finish', true);
              return deltaResult;
            } catch (deltaErr) {
              const disposition = delivery.attemptDisposition(deltaErr as DeliveryErrorView);
              const canFallbackInPlace =
                !disposition.replayBlocked &&
                !controller.signal.aborted &&
                PRE_OUTPUT_CONTINUATION_FALLBACK_CODES.has(errorFieldOf(deltaErr, 'code') as string);
              attempt.invalidateAfterDeltaFailure();
              if (!canFallbackInPlace) throw deltaErr;
              // Pre-output stale/rejected handle: evict without tainting account health
              // and immediately run Full Replay on the same account slot.
              attempt.markFallback();
              delivery.discard();
              if (!res.headersSent) res.setHeader("X-Gemini-Prefix-Cache", "fallback");
              const fallbackResult = await gatewayProvider.runTurn(acc, canonical, event => delivery.accept(event), {
                ...baseTurnOptions,
                captureContinuation: shouldCaptureSeed,
              });
              attempt.markFullReplay(attemptSeedGuard, shouldCaptureSeed);
              observeNative(attemptTiming, 'finish', true);
              return fallbackResult;
            }
          }
          attempt.markFullReplay(attemptSeedGuard, shouldCaptureSeed);
          delivery.setCachedPromptChars(0);
          const turnResult = await gatewayProvider.runTurn(acc, canonical, event => delivery.accept(event), {
            ...baseTurnOptions,
            captureContinuation: shouldCaptureSeed,
          });
          observeNative(attemptTiming, 'finish', true);
          return turnResult;
        }
        catch (error) {
          observeNative(attemptTiming, 'finish', false);
          const errorView = error as GatewayErrorView & { responseStarted?: boolean | undefined; shortOutput?: boolean | undefined };
          // Delivery owns the cross-attempt commit boundary: a held tiny prefix
          // or comment-only SSE keepalive header is still replaceable without splicing output.
          const disposition = delivery.attemptDisposition(errorView);
          errorView.responseStarted = disposition.replayBlocked;
          if (disposition.shortOutput) errorView.shortOutput = true;
          const evidence = safeNativeEvidence(errorView.nativeEvidence);
          const failure = { accountId: acc, status: errorStatusOf(errorView),
            code: errorPayload(error).error.code, ...(evidence ? { nativeEvidence: evidence } : {}) };
          providerFailures.push(failure);
          if (evidence) try {
            gatewayAccounts.recordUpstreamError(acc, { at: Date.now(), status: failure.status, code: failure.code,
              model: canonical.model, nativeEvidence: evidence });
          } catch { /* Diagnostic persistence must not replace the provider error. */ }
          throw error;
        }
      };
      const output = accountTestId
        ? await pool.runTest(accountTestId, { model: canonical.model, signal: controller.signal }, turn)
        : await pool.run({
            owner,
            sessionId: sid,
            signal: controller.signal,
            model: canonical.model,
            reservation: poolReservationFromGrant(grant),
            deadlineAt,
            preferredAccountId: attempt.lease?.accountId ?? null,
          }, turn);
      if (controller.signal.aborted) throw fault("REQUEST_CANCELLED", 499);
      const result = output.result as ProviderTurnResultView;
      nativeEvidence = safeNativeEvidence(result.nativeEvidence);
      try {
        const committedAccountId = getAccountId();
        if (committedAccountId !== null) gatewayAccounts.recordProviderSuccess(committedAccountId, canonical.model, result);
      } catch {
        /* A diagnostic-state write must not fabricate an inference failure. */
      }
      toolCalls = result.calls?.length ?? 0;
      if (Number.isSafeInteger(result.revisionCount) && (result.revisionCount as number) >= 0 && (result.revisionCount as number) <= 4096) {
        nativeResponseRevisions = result.revisionCount as number;
        if (!res.headersSent) res.setHeader('X-Gemini-Response-Revisions', String(nativeResponseRevisions));
      }
      continued = !!result.continued;
      if (!res.headersSent) {
        res.setHeader("X-Request-ID", id);
        res.setHeader("X-Session-ID", output.sessionId);
        if (attempt.header) res.setHeader("X-Gemini-Prefix-Cache", attempt.header);
        if (Number.isSafeInteger(result.resolvedModeCategory)) res.setHeader("X-Native-Mode", String(result.resolvedModeCategory));
        const resultThinkingLevel = result.thinkingLevel;
        if (typeof resultThinkingLevel === 'number' || typeof resultThinkingLevel === 'string') {
          res.setHeader("X-Thinking-Level", String(resultThinkingLevel));
        }
      }
      await delivery.complete(result as DeliveryResultView);
      if (!isControllerAborted() && !isOutputIncomplete()) {
        attempt.finish(result, accountId, store.settings().prefixCacheEnabled);
      }
    } catch (caughtError) {
      let error: unknown = caughtError;
      const errorView = error as GatewayErrorView;
      const reasonCode = (controller.signal.reason as { code?: unknown } | undefined)?.code;
      if (reasonCode === 'REQUEST_DEADLINE') {
        error = Object.assign(fault('NATIVE_TURN_TIMEOUT', 504), { nativeEvidence: errorView.nativeEvidence });
      } else if (reasonCode === 'SERVER_SHUTDOWN') {
        error = Object.assign(fault('SERVER_SHUTDOWN', 503), { nativeEvidence: errorView.nativeEvidence });
        if (!res.headersSent) res.setHeader('Retry-After', '2');
      }
      status = errorStatusOf(error);
      errorCode = errorPayload(error).error.code;
      previousRequestId = errorPayload(error).error.previous_request_id ?? null;
      // Report the actual failure. Retrying never requires a local allowance.
      nativeEvidence = safeNativeEvidence(errorView.nativeEvidence);
      toolCalls = delivery.callCount;
      runtime.totalErrors++;
      // Internal attempts have finished. Do not turn an empty failed operation into
      // a retryable 5xx, empty success, fabricated token limit, or model-written reply.
      const partialView = errorView.partialResult as { content?: string | undefined; calls?: unknown[] | undefined } | undefined;
      if (!playground && !accountTestId && !canonical.native_search && !canonical.native_youtube && providerAttempts > 0 &&
          NO_OUTPUT_FAILURES.has(errorView.code as string) && !delivery.hasContent &&
          !partialView?.content?.length && !partialView?.calls?.length &&
          !isResponseClosed() &&
          reasonCode !== 'CLIENT_DISCONNECTED') {
        // Codex treats HTTP422 as a reconnectable Responses stream failure;
        // its terminal HTTP400 path is required. Keep server_error + upstream cause.
        const terminalStatus = route === 'responses' ? 400 : 422;
        const terminal = Object.assign(fault('GENERATION_FAILED', terminalStatus), {
          terminalNoOutput: true, upstreamCode: errorCode, upstreamStatus: status, nativeEvidence,
        }) as Error & { code: string };
        if (!res.headersSent) {
          status = terminalStatus; errorCode = terminal.code; outputIncomplete = true; res.incomplete = true;
          res.setHeader('X-Should-Retry', 'false');
          throw terminal;
        }
        if (delivery.keepaliveOnlyHeaders) {
          error = terminal;
          errorCode = terminal.code;
        }
      }
      let interrupted = false;
      try {
        interrupted = await delivery.interrupt(error as GatewayErrorView);
      } catch (interruptError) {
        error = interruptError;
        status = errorStatusOf(error);
        errorCode = errorPayload(error).error.code;
      }
      if (interrupted) { status = 200; outputIncomplete = true; return; }
      if (res.headersSent) status = res.statusCode;
      throw error;
    } finally {
      prefixAttempt?.cleanup();
      observeNative(diagnostic, 'finish', { status, errorCode, providerAttempts });
      if (grant) {
        releaseGrant();
      } else {
        runtime.active--;
        // Defer session-cache invalidation until all accepted work has finished.
        if (!runtime.active && runtime.settingsInvalidationPending) {
          runtime.settingsInvalidationPending = false;
          (gatewayProvider as { sessions?: { clear(): void } | undefined }).sessions?.clear();
        }
        admission?.pump();
      }
      controllers.delete(controller);
      clearTimeout(timer);
      const pendingDestroyTimer = getHardDestroyTimer();
      if (pendingDestroyTimer !== null) clearTimeout(pendingDestroyTimer);
      req.off("aborted", disconnect);
      res.off("close", disconnect);
      delivery.close();
      const timings = requestTimings.snapshot();
      requests.unshift({
        id,
        at,
        path: accountTestId ? "/admin/api/accounts/test" : playground
          ? "/admin/api/playground"
          : mcp ? "/mcp"
          : `/v1/${route === "responses" ? "responses" : "chat/completions"}`,
        model: canonical.model,
        accountId,
        status,
        durationMs: timings.totalMs,
        ...(queueWaitMsValue > 0 ? { queueWaitMs: queueWaitMsValue } : {}),
        timings,
        errorCode,
        ...(controller.signal.aborted ? { cancellationSource: (controller.signal.reason as { code?: unknown } | undefined)?.code === 'REQUEST_DEADLINE' ? 'request_deadline'
          : (controller.signal.reason as { code?: unknown } | undefined)?.code === 'SERVER_SHUTDOWN' ? 'server_shutdown' : 'client_disconnect' } : {}),
        ...(previousRequestId ? { previousRequestId } : {}),
        toolCalls,
        continued,
        sessionSource: identity.source,
        providerAttempts,
        providerFailures,
        ...(outputIncomplete ? { outputIncomplete: true } : {}),
        ...(nativeResponseRevisions !== null ? { nativeResponseRevisions } : {}),
        ...(description ? { promptBytes: description.promptBytes, inputMessages: description.messageCount,
          declaredTools: description.toolCount, imageCount: description.imageCount } : {}),
        ...(nativeEvidence ? { nativeEvidence } : {}),
      });
      requests.length = Math.min(200, requests.length);
      inFlightTasks.delete(inFlightPromise);
      resolveInFlight();
    }
  }
  const mediaExecutors = createMediaExecutors({
    store, gatewayAccounts, gatewayProvider, pool,
    admission: admission,
    runtime, controllers, inFlightTasks, requests,
    openTurn, uploadImages, downloadGeneratedImage, downloadGeneratedMusic, downloadGeneratedVideo,
    pollVideoTurn, videoPollIntervalMs, deleteConversation, assertPromptByteLimit,
  });
  const executeImageGeneration = mediaExecutors.executeImageGeneration;
  const executeMusicGeneration = mediaExecutors.executeMusicGeneration;
  const executeVideoGeneration = mediaExecutors.executeVideoGeneration;

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    let reservedBodyBytes = 0;
    let transferredBodyBudget = false;
    const bodyBudget: BodyBudget = {
      reserve(n: number) {
        const configuredLimit = maxInFlightBodyBytes ?? 0;
        const limit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0
          ? configuredLimit
          : Math.max(256 * 1024 * 1024, store.settings().maxBodyBytes * 2);
        if (runtime.inFlightBodyBytes + n > limit) return false;
        runtime.inFlightBodyBytes += n;
        reservedBodyBytes += n;
        return true;
      },
      release() {
        if (!transferredBodyBudget && reservedBodyBytes > 0) {
          runtime.inFlightBodyBytes = Math.max(0, runtime.inFlightBodyBytes - reservedBodyBytes);
          reservedBodyBytes = 0;
        }
      },
      transfer() {
        if (transferredBodyBudget) return () => {};
        transferredBodyBudget = true;
        let held = reservedBodyBytes;
        reservedBodyBytes = 0;
        return () => {
          if (held > 0) {
            runtime.inFlightBodyBytes = Math.max(0, runtime.inFlightBodyBytes - held);
            held = 0;
          }
        };
      },
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      if (!runtime.origin) throw fault("STARTING", 503);
      if (hasDuplicateHostHeader(req.rawHeaders))
        throw fault("HOST_REJECTED", 403);
      const parsedHost = parseHostHeader(req.headers.host);
      if (!parsedHost) throw fault("HOST_REJECTED", 403);
      if (
        typeof req.url !== "string" ||
        !req.url.startsWith("/") ||
        req.url.startsWith("//") ||
        req.url.includes("\\") ||
        req.url.includes("#") ||
        /%(?![0-9A-Fa-f]{2})|%00/.test(req.url) || hasControlChars(req.url)
      )
        throw fault("ENDPOINT_NOT_FOUND", 404);
      const expected = new URL(runtime.origin);
      let url;
      try {
        url = new URL(req.url, expected.origin);
      } catch {
        throw fault("ENDPOINT_NOT_FOUND", 404);
      }
      if (url.origin !== expected.origin)
        throw fault("ENDPOINT_NOT_FOUND", 404);
      const defaultPort = expected.protocol === "https:" ? "443" : "80";
      const expectedPort = expected.port || defaultPort;
      const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];
      const expectedHostname = expected.hostname.toLowerCase();
      const expectedIsLoopbackHttp =
        expected.protocol === "http:" &&
        loopbackHosts.includes(expectedHostname);
      const adminAllowedHostnames = new Set(
        expectedIsLoopbackHttp ? loopbackHosts : [expectedHostname],
      );
      const isAdminHost =
        adminAllowedHostnames.has(parsedHost.hostname) &&
        (parsedHost.port || defaultPort) === expectedPort;
      const originPortSuffix =
        expectedPort === defaultPort ? "" : `:${expectedPort}`;
      const adminAllowedOrigins = new Set(
        expectedIsLoopbackHttp
          ? loopbackHosts.map((h) => `http://${h}${originPortSuffix}`)
          : [expected.origin],
      );
      const p = url.pathname;
      const isApiRoute = p.startsWith("/v1/") || p === "/mcp";
      const isProbeRoute =
        req.method === "GET" && (p === "/health" || p === "/ready");
      if (isProbeRoute) {
        if (
          !isAdminHost &&
          !isInternalProbeHost(parsedHost, normalizedProbeHosts)
        )
          throw fault("HOST_REJECTED", 403);
      } else if (!isApiRoute) {
        if (!isAdminHost) throw fault("HOST_REJECTED", 403);
      }
      if (req.method === "GET" && p === "/health")
        { json(res, {
          status: "ok",
          version: PACKAGE_VERSION,
          mode: "native-direct",
          toolProtocol: "prompt",
          liveValidation: !allowFailover && !pool.allowQuotaFailover && !pool.allowEmptyResponseFailover && !pool.allowAutomaticRecovery,
          generalFailoverDisabled: !allowFailover,
          quotaFailoverEnabled: pool.allowQuotaFailover,
          emptyResponseFailoverEnabled: pool.allowEmptyResponseFailover,
          automaticRecoveryEnabled: pool.allowAutomaticRecovery,
        }); return; }
      if (req.method === "GET" && p === "/ready")
        { json(
          res,
          {
            ready: ready(),
            ...availability(),
            reason: ready()
              ? null
              : runtime.closing
                ? "SHUTTING_DOWN"
                : !store.data.profile || gatewayAccounts.list().length === 0
                  ? "ACCOUNT_OR_PROFILE_REQUIRED"
                  : "NO_ELIGIBLE_ACCOUNTS",
          },
          ready() ? 200 : 503,
        ); return; }
      if (req.method === "GET" && (p === "/" || p === "/admin")) {
        res.writeHead(302, { Location: "/admin/" + url.search });
        res.end();
        return;
      }
      if (req.method === "GET" && assets.has(p)) {
        const filename = assets.get(p) as string;
        let bytes: Buffer | string;
        try {
          const assetUrl = new URL(filename, uiRoot);
          bytes = filename.endsWith(".ts")
            ? stripTypeScriptTypes(fs.readFileSync(assetUrl, "utf8"))
            : fs.readFileSync(assetUrl);
        } catch {
          throw fault("ADMIN_ASSET_UNAVAILABLE", 503);
        }
        res.writeHead(200, {
          "Content-Type": p.endsWith(".html")
            ? "text/html; charset=utf-8"
            : p.endsWith(".js")
              ? "text/javascript; charset=utf-8"
              : p.endsWith(".png")
                ? "image/png"
                : "text/css; charset=utf-8",
        });
        res.end(bytes);
        return;
      }
      if (p.startsWith("/admin/api/")) {
        await handleAdminRoute({
          store, security, gatewayAccounts, pool, quotaRefreshJobs, continuationCache,
          admission: admission, gatewayProvider, auditEvent, overview,
          effectiveSettings, execute, controllers, runtime, bodyBudget,
          adminAllowedOrigins, isAdminHost,
        }, req, res, p);
        return;
      }

      if (p.startsWith("/v1/")) {
        const owner = security.apiOwner(req);
        if (url.search) throw fault("UNSUPPORTED_QUERY_PARAMETER");
        if (p === "/v1/models" && req.method === "GET") {
          json(res, {
            object: "list",
            data: protocol.NATIVE_MODELS.map((id) => {
              const spec = protocol.MODEL_SPECS[id];
              return {
                id,
                object: "model",
                created: 0,
                owned_by: "google",
                // Advisory gateway budget, not a measured upstream token limit.
                ...(spec?.advertiseContextWindow
                  ? { context_window: spec.contextWindow }
                  : {}),
              };
            }),
          }); return;
        }
        if (
          req.method === "POST" &&
          ["/v1/chat/completions", "/v1/responses"].includes(p)
        ) {
          const settings = store.settings();
          const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
          if (req.readableAborted || res.destroyed) return;
          assertPromptByteLimit(body);
          const route = p.endsWith('responses') ? 'responses' : 'chat';
          const bodyScope = allowAutomaticRecovery ? resumption.scopeBody(body) : null;
          // Check resumption followers before rejecting busy slots, and reject new
          // overloaded requests before expensive schema/image normalization.
          const explicitIdentity = resolveSessionIdentity(req.headers, null);
          const runResumableLeader = (
            input: EventEmitter & { headers: Record<string, unknown> },
            output: GatewayResponseLike & { discard(): void },
            opts: Parameters<typeof execute>[3],
          ): Promise<void> => {
            const releaseLeaderBody = bodyBudget.transfer();
            return (async (): Promise<void> => {
              try { await execute(input, output, body, opts); }
              catch (error) {
                if (output.headersSent) { output.incomplete = true; output.end(); }
                else {
                  output.discard();
                  const rawStatus = errorFieldOf(error, 'status');
                  const errStatus = Number.isInteger(rawStatus) && (rawStatus as number) >= 400 && (rawStatus as number) <= 599 ? (rawStatus as number) : 500;
                  json(output, errorPayload(error), errStatus, errStatus === 413 ? { "X-Should-Retry": "false" } : null);
                }
              }
              finally { releaseLeaderBody(); }
            })();
          };
          if (body.native_youtube === true && !settings.nativeYoutubeEnabled) {
            throw fault("NATIVE_YOUTUBE_DISABLED", 403);
          }
          if (
            allowAutomaticRecovery &&
            resumption.size > 0 &&
            explicitIdentity.sessionId !== undefined &&
            resumption.has({ owner, sessionId: explicitIdentity.sessionId, route, body, bodyScope })
          ) {
            await resumption.run({ req, res, owner, sessionId: explicitIdentity.sessionId, route, body, bodyScope }, (input, output) =>
              runResumableLeader(input, output, { owner, route })); return;
          }
          const maybePiResumptionFollower =
            allowAutomaticRecovery &&
            resumption.size > 0 &&
            explicitIdentity.sessionId === undefined &&
            typeof body.prompt_cache_key === 'string' &&
            body.prompt_cache_key.length > 0 &&
            resumption.hasBodyCandidate({ owner, route, body, bodyScope });
          const rawBodyBytes = body.__promptBytes ?? 0;
          if (
            runtime.active >= settings.maxConcurrent &&
            !maybePiResumptionFollower &&
            (!admission.enabled() || !admission.canAcceptMore(rawBodyBytes))
          ) {
            throw fault("GATEWAY_BUSY", 429);
          }
          const maxImages = effectiveMaxImages(settings);
          const canonical = (route === 'responses'
            ? protocol.normalizeResponsesRequest(body, { ...(maxImages !== undefined ? { maxImages } : {}), includePrompts: false }).body
            : protocol.normalizeChatRequest(body, { ...(maxImages !== undefined ? { maxImages } : {}) })) as AppCanonicalBody;
          if (!settings.allowRemoteImages && containsRemoteImageUrl(canonical.messages)) {
            throw fault("REMOTE_IMAGES_DISABLED", 403);
          }
          if (canonical.native_youtube && !settings.nativeYoutubeEnabled) {
            throw fault("NATIVE_YOUTUBE_DISABLED", 403);
          }
          const identity = explicitIdentity.sessionId !== undefined
            ? explicitIdentity
            : resolveSessionIdentity(req.headers, canonical as Parameters<typeof resolveSessionIdentity>[1]);
          const isResumable = allowAutomaticRecovery && identity.sessionId !== undefined;
          const canAttachFollower = isResumable
            ? () => resumption.has({ owner, sessionId: identity.sessionId, route, body, bodyScope })
            : null;
          if (canAttachFollower?.()) {
            await resumption.run({ req, res, owner, sessionId: identity.sessionId, route, body, bodyScope }, (input, output) =>
              runResumableLeader(input, output, { owner, route, canonical, identity })); return;
          }
          const preContinuationPlan = settings.prefixCacheEnabled
            ? buildContinuationPlan(canonical as Parameters<typeof buildContinuationPlan>[0])
            : null;
          let admissionGrant = null;
          if (admission.enabled()) {
            const baseHint = pool.selectionHintFor(owner, identity.sessionId, canonical.model);
            const cachedAccountId = preContinuationPlan?.canHit
              ? continuationCache.peekAccountId(owner, identity.sessionId || "", preContinuationPlan.prefixHash as string)
              : null;
            const selectionHint = cachedAccountId && !baseHint?.preferredAccountId
              ? { ...baseHint, preferredAccountId: cachedAccountId }
              : baseHint;
            admissionGrant = await admission.acquire({
              model: canonical.model,
              selectionHint,
              rawBytes: rawBodyBytes,
              req,
              res,
              maxWaitMs: settings.timeoutMs,
              canAttachFollower,
            });
            // Either woken immediately as a follower (zero slots taken) OR an identical
            // resumable leader started while we waited -> attach cleanly without a slot.
            if (admissionGrant.attachedFollower || canAttachFollower?.()) {
              admissionGrant.release();
              await resumption.run({ req, res, owner, sessionId: identity.sessionId, route, body, bodyScope }, (input, output) =>
                runResumableLeader(input, output, { owner, route, canonical, identity, continuationPlan: preContinuationPlan })); return;
            }
          } else if (runtime.active >= settings.maxConcurrent) {
            throw fault("GATEWAY_BUSY", 429);
          }
          if (isResumable) {
            let adoptedByLeader = false;
            try {
              await resumption.run({ req, res, owner, sessionId: identity.sessionId, route, body, bodyScope }, (input, output) => {
                adoptedByLeader = true;
                // Now registered in `resumption`: immediately wake any identical queued
                // waiters so they attach as followers without waiting for another slot.
                admission.pump();
                return runResumableLeader(input, output, { owner, route, canonical, identity, admissionGrant, continuationPlan: preContinuationPlan });
              }); return;
            } finally {
              const adopted = (): boolean => adoptedByLeader;
              if (!adopted()) admissionGrant?.release();
            }
          }
          await execute(req, res, body, { owner, route, canonical, identity, admissionGrant, continuationPlan: preContinuationPlan }); return;
        }
        if (req.method === "POST" && p === "/v1/images/generations") {
          const settings = store.settings();
          const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
          if (req.readableAborted || res.destroyed) return;
          assertPromptByteLimit(body);
          const maxPromptBytes = settings.maxPromptBytes > 0
            ? Math.min(settings.maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
            : MAX_IMAGE_GEN_PROMPT_BYTES;
          const normalized = normalizeImageGenerationRequest(body, {
            maxPromptBytes,
            maxReferenceImages: effectiveImageGenMaxRefs(settings),
          });
          const result = await executeImageGeneration(req, res, body, { owner, normalized: normalized }) as ImageGenerationResultView;
          json(res, {
            created: result.created,
            data: result.images.map((img) => ({
              b64_json: img.data.toString("base64"),
              mime_type: img.mimeType,
              width: img.width,
              height: img.height,
            })),
            model: result.model,
            ...(result.attribution ? { attribution: result.attribution } : {}),
          }); return;
        }
        if (req.method === "POST" && p === "/v1/music/generations") {
          const settings = store.settings();
          const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
          if (req.readableAborted || res.destroyed) return;
          assertPromptByteLimit(body);
          const maxPromptBytes = settings.maxPromptBytes > 0
            ? Math.min(settings.maxPromptBytes, MAX_MUSIC_GEN_PROMPT_BYTES)
            : MAX_MUSIC_GEN_PROMPT_BYTES;
          const normalized = normalizeMusicGenerationRequest(body, { maxPromptBytes });
          const result = await executeMusicGeneration(req, res, body, { owner, normalized: normalized }) as MusicGenerationResultView;
          json(res, {
            created: result.created,
            data: result.tracks.map((trk) => ({
              b64_json: trk.data.toString("base64"),
              format: trk.format,
              mime_type: trk.mimeType,
              filename: trk.filename,
              bytes: trk.data.length,
              ...(trk.durationMs ? { duration_ms: trk.durationMs } : {}),
              ...(trk.cover
                ? {
                    cover_b64_json: trk.cover.data.toString("base64"),
                    cover_mime_type: trk.cover.mimeType,
                    cover_width: trk.cover.width,
                    cover_height: trk.cover.height,
                  }
                : {}),
            })),
            model: result.model,
            ...(result.attribution ? { attribution: result.attribution } : {}),
          }); return;
        }
        if (req.method === "POST" && p === "/v1/videos/generations") {
          const settings = store.settings();
          const body = await readJson(req, settings.maxBodyBytes, { budget: bodyBudget });
          if (req.readableAborted || res.destroyed) return;
          assertPromptByteLimit(body);
          const maxPromptBytes = settings.maxPromptBytes > 0
            ? Math.min(settings.maxPromptBytes, MAX_VIDEO_GEN_PROMPT_BYTES)
            : MAX_VIDEO_GEN_PROMPT_BYTES;
          const normalized = normalizeVideoGenerationRequest(body, {
            maxPromptBytes,
            maxReferenceImages: effectiveVideoGenMaxRefs(settings),
          });
          const result = await executeVideoGeneration(req, res, body, {
            owner,
            normalized,
            maxBytes: MAX_HTTP_JSON_VIDEO_BYTES,
          }) as VideoGenerationResultView;
          json(res, {
            created: result.created,
            data: result.videos.map((vid) => ({
              b64_json: vid.data.toString("base64"),
              format: vid.format,
              aspect_ratio: vid.aspectRatio || normalized.aspectRatio,
              mime_type: vid.mimeType,
              filename: vid.filename,
              bytes: vid.data.length,
              ...(vid.width ? { width: vid.width } : {}),
              ...(vid.height ? { height: vid.height } : {}),
              ...(vid.durationMs ? { duration_ms: vid.durationMs } : {}),
              ...(vid.thumbnail
                ? {
                    thumbnail_b64_json: vid.thumbnail.data.toString("base64"),
                    thumbnail_mime_type: vid.thumbnail.mimeType,
                    thumbnail_width: vid.thumbnail.width,
                    thumbnail_height: vid.thumbnail.height,
                  }
                : {}),
            })),
            model: result.model,
            ...(result.attribution ? { attribution: result.attribution } : {}),
            ...(result.conversationCleanedUp !== null && result.conversationCleanedUp !== undefined
              ? { conversation_cleaned_up: result.conversationCleanedUp }
              : {}),
          }); return;
        }
        throw fault("UNSUPPORTED_ENDPOINT", 404);
      }
      if (p === "/mcp") {
        await handleMcpRoute({
          store, security, admission: admission, gatewayAccounts,
          overview, execute, executeImageGeneration, executeMusicGeneration,
          executeVideoGeneration, runtime, bodyBudget, adminAllowedOrigins,
          version: PACKAGE_VERSION,
        }, req, res, url);
        return;
      }

      throw fault("ENDPOINT_NOT_FOUND", 404);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      const rawStatus = errorFieldOf(error, 'status');
      const status =
        Number.isInteger(rawStatus) &&
        (rawStatus as number) >= 400 &&
        (rawStatus as number) <= 599
          ? (rawStatus as number)
          : 500;
      const retryAfter = errorFieldOf(error, 'retryAfterSeconds');
      const extraHeaders = status === 413 || errorFieldOf(error, 'generationCommitted') === true
        ? { "X-Should-Retry": "false" }
        : (Number.isInteger(retryAfter) && (retryAfter as number) > 0
          ? { "Retry-After": String(retryAfter) }
          : null);
      if (!res.headersSent) json(res, errorPayload(error), status, extraHeaders);
      else res.end();
    } finally {
      bodyBudget.release();
    }
  };
  const server = http.createServer((req, res) => { void handleRequest(req, res); });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 64;
  server.maxConnections = 128;
  return {
    server,
    store,
    accounts: gatewayAccounts,
    quotaRefreshJobs,
    provider: gatewayProvider,
    pool,
    security,
    overview,
    async listen({
      host = store.settings().host,
      port = store.settings().port,
    }: { host?: string | undefined; port?: number | undefined } = {}): Promise<string> {
      if (!security.adminAuthRequired) {
        const loopbacks = ["127.0.0.1", "::1", "localhost"];
        let originUrl: URL | null;
        try { originUrl = publicOrigin ? new URL(publicOrigin) : null; } catch { throw fault("ADMIN_PASSWORD_REQUIRED_FOR_REMOTE", 503); }
        if (!loopbacks.includes(host) || (originUrl && (!["http:", "https:"].includes(originUrl.protocol) || ![...loopbacks, "[::1]"].includes(originUrl.hostname))))
          throw fault("ADMIN_PASSWORD_REQUIRED_FOR_REMOTE", 503);
      }
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (!runtime.origin) {
        const addr = server.address() as { port: number };
        runtime.origin = `http://${host.includes(":") ? "[" + host + "]" : host === "0.0.0.0" ? "127.0.0.1" : host}:${String(addr.port)}`;
      }
      return runtime.origin;
    },
    async close(): Promise<void> {
      runtime.closing = true;
      continuationCache.clear();
      admission.close();
      pool.close();
      for (const c of controllers) c.abort(fault('SERVER_SHUTDOWN', 503));
      resumption.close();
      await quotaRefreshJobs.close();
      const accountsDrain = Promise.resolve(gatewayAccounts.close());
      server.closeIdleConnections();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { server.closeAllConnections(); }, 1500);
        timer.unref();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      await Promise.allSettled([accountsDrain, ...inFlightTasks]);
    },
  };
}
