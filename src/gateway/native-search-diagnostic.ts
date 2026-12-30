import crypto from "node:crypto";
import { findUniqueField, parse } from "../../native-wire/protobuf.ts";
import { NativeDirectProvider, EXECUTE_NATIVE_TURN, INSPECTED_TOOL_REPORTS } from "../native-provider.ts";
import {
  CANONICAL_BUILT,
  MODEL_MODES,
  canonicalModel,
  PROMPT_MAX_BYTES,
  DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES,
  NATIVE_YOUTUBE_PROMPT_MAX_BYTES,
  resolveNativeSearchMaxPromptBytes,
  isNativeSearchModeAllowed,
  isNativeYoutubeModeAllowed,
  isNativeToolThinkingPromotionAllowed,
  buildCanonicalPrompt,
} from "../openai-contract.ts";
import { attachmentKindForMime, inspectNativeToolReports } from "../../native-wire/robin-current.ts";
import { protocolError } from "../tool-protocol.ts";
import { decodeNativeSearchMetadataFromFields } from "./native-search-metadata.ts";
import type { NativeSearchCitation, NativeSearchWebSource } from "./native-search-metadata.ts";
import type { NativeTurnHandle, NativeTurnResult, OpenTurnFunction } from "../native-provider.ts";
import type { AuthManagerLike, NativeTurnContext } from "../native-provider.ts";
import type { CanonicalBody } from "../openai-contract.ts";
import {
  INTERNAL_RAW_ANSWER,
  extractNativeSearchAnnotationsAndSources,
} from "./native-search-citations.ts";
import { deleteNativeConversation, isValidConversationId } from "./native-conversation-cleanup.ts";
import type { NativeSearchAnnotation } from "./native-search-citations.ts";

const MAX_FRAMES = 4096;
const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_METADATA_FRAMES = 128;
const MAX_METADATA_ITEMS = 256;
export const INTERNAL_ATTRIBUTION = Symbol("nativeSearchInternalAttribution");
function validUtf8Query(value: string): boolean {
  return value.isWellFormed() && value.charCodeAt(0) !== 0xfeff;
}
export interface NativeSearchDiagnosticFailure {
  ok: false;
  errorCode: string;
  stopRound: boolean;
  citations: unknown[];
  webSources: unknown[];
  citationCount: number;
  webSourceCount: number;
  searchExecuted: null;
  errorStatus?: number;
  nativeEvidence?: unknown;
  conversationCleanedUp?: boolean | null;
  cleanupOutcome?: string;
  [key: string]: unknown;
}
export interface MatchedToolEvent {
  frameIndex: number;
  channel: string;
  stateEnum: number | null;
}
export interface NativeSearchDiagnosticSuccess {
  ok: true;
  answer: string;
  query: string;
  requestedModel: string;
  revisionCount: unknown;
  resolvedModeCategory: unknown;
  requestedThinkingLevel: number;
  thinkingLevel: number | null | undefined;
  nativeToolsRequested: boolean;
  toolMode: string;
  searchExecuted: null;
  googleToolReported: boolean;
  googleToolStatusCount: number;
  googleFinalInvocationCount: number;
  googleToolEvents: MatchedToolEvent[];
  youtubeToolReported?: boolean;
  youtubeToolStatusCount?: number;
  youtubeFinalInvocationCount?: number;
  otherToolStatusCount: number;
  toolEvidenceKind: string;
  lastTextFrameIndex: number;
  framesWithMetadata: number[];
  citations: Array<NativeSearchCitation & { frameIndex: number }>;
  webSources: Array<NativeSearchWebSource & { frameIndex: number }>;
  excludedUrls: string[];
  citationCount: number;
  webSourceCount: number;
  rawSourceCount?: number;
  quotaObservation: unknown;
  conversationCleanedUp?: boolean | null;
  [INTERNAL_ATTRIBUTION]?: unknown;
  [INTERNAL_RAW_ANSWER]?: unknown;
  [key: string]: unknown;
}
export type NativeSearchDiagnosticReport = NativeSearchDiagnosticSuccess | NativeSearchDiagnosticFailure;
const fail = (code: string, extra: Record<string, unknown> = {}): NativeSearchDiagnosticFailure => ({
  ok: false,
  errorCode: code,
  stopRound: [
    "NATIVE_RATE_LIMITED",
    "NATIVE_AUTH_REJECTED",
    "NATIVE_PERMISSION_REJECTED",
    "NATIVE_PERMISSION_OR_AUTH",
    "NATIVE_QUOTA_EXHAUSTED",
    "NATIVE_QUOTA_INSUFFICIENT",
    "NATIVE_AUTH_FAILED",
    "NATIVE_PRECONDITION_REQUIRED",
    "ACCOUNT_LOGIN_REQUIRED",
    "OAUTH_REFRESH_FAILED",
    "NATIVE_TURN_ABORTED",
    "NATIVE_STREAM_RESET",
    "NATIVE_UPSTREAM_UNAVAILABLE",
  ].includes(code),
  citations: [],
  webSources: [],
  citationCount: 0,
  webSourceCount: 0,
  searchExecuted: null,
  ...extra,
});
type ProtoFieldList = ReturnType<typeof parse>;
function invalidNativeResponse(): never {
  throw Object.assign(new Error(), { code: "INVALID_NATIVE_RESPONSE" });
}
const one = (fields: ProtoFieldList, n: number, wire: number = 2): ProtoFieldList[number] | undefined =>
  findUniqueField(fields, n, invalidNativeResponse, wire);
const rawAnswerDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function hasLeadingUtf8Bom(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

/** Bounded diagnostic over the same validation path as product native turns.
 * Requires explicit model completion and stable response identity for whole-text updates.
 * Metadata is withheld unless NativeDirectProvider validates the whole turn.
 */
export interface NativeSearchDiagnosticExecuteContext {
  openTurn: OpenTurnFunction;
  timeoutMs: number;
  signal?: AbortSignal | null | undefined;
  timing?: NativeTurnContext['timing'];
}
export interface RunNativeSearchDiagnosticOptions {
  getAccessToken?: ((accountId?: string) => Promise<string> | string) | undefined;
  openTurn?: OpenTurnFunction | undefined;
  query?: string | undefined;
  model?: string | undefined;
  thinkingLevel?: number | undefined;
  toolMode?: string | undefined;
  deleteConversation?: ((...args: never[]) => unknown) | undefined;
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  maxPromptBytes?: number | undefined;
  allowNativeTools?: boolean | undefined;
  failFastUnexpectedTool?: boolean | undefined;
  timing?: NativeTurnContext['timing'];
  executeTurn?: ((context: NativeSearchDiagnosticExecuteContext) => Promise<NativeTurnResult>) | undefined;
}
export async function runNativeSearchDiagnostic({
  getAccessToken,
  openTurn,
  query,
  model = "gemini-neon",
  thinkingLevel = 2,
  toolMode = "google",
  deleteConversation = deleteNativeConversation,
  signal,
  timeoutMs = 180000,
  maxPromptBytes,
  allowNativeTools = false,
  failFastUnexpectedTool = false,
  timing,
  executeTurn,
}: RunNativeSearchDiagnosticOptions = {}): Promise<NativeSearchDiagnosticReport> {
  model = canonicalModel(model);
  const isYoutubeMode = toolMode === "youtube_tool";
  const effectiveMaxPromptBytes =
    maxPromptBytes === undefined
      ? (isYoutubeMode ? NATIVE_YOUTUBE_PROMPT_MAX_BYTES : DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES)
      : maxPromptBytes;
  const maxPromptBytesValid = isYoutubeMode
    ? effectiveMaxPromptBytes === NATIVE_YOUTUBE_PROMPT_MAX_BYTES
    : Number.isSafeInteger(effectiveMaxPromptBytes) &&
      effectiveMaxPromptBytes >= DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES &&
      effectiveMaxPromptBytes <= PROMPT_MAX_BYTES;
  if (
    typeof getAccessToken !== "function" ||
    typeof openTurn !== "function" ||
    typeof deleteConversation !== "function" ||
    (executeTurn !== undefined && typeof executeTurn !== "function") ||
    (toolMode !== "google" && toolMode !== "youtube_tool") ||
    !maxPromptBytesValid ||
    typeof query !== "string" ||
    !query.trim() ||
    !validUtf8Query(query) ||
    Buffer.byteLength(query, "utf8") > effectiveMaxPromptBytes ||
    !(toolMode === "youtube_tool"
      ? isNativeYoutubeModeAllowed(model, thinkingLevel)
      : isNativeSearchModeAllowed(model, thinkingLevel)) ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 180000 ||
    typeof allowNativeTools !== "boolean"
  )
    return fail("INVALID_DIAGNOSTIC_INPUT");
  if (signal?.aborted) return fail("NATIVE_TURN_ABORTED");

  interface MetadataFrameRecord {
    frameIndex: number;
    citations: NativeSearchCitation[];
    webSources: NativeSearchWebSource[];
    excludedUrls: string[];
  }
  const metadataFrames: MetadataFrameRecord[] = [];
  const matchedToolEvents: MatchedToolEvent[] = [];
  let toolStatusCount = 0,
    otherToolStatusCount = 0,
    otherToolInvocationCount = 0;
  let frameCount = 0;
  let lastTextFrameIndex = 0;
  let lastRawTextPayload: Buffer | null = null;
  let totalBytes = 0;
  let citationCount = 0;
  let sourceCount = 0;
  let rawSourceCount = 0;
  let wrapperFailure: string | null = null;
  let capturedToken: string | null = null;
  let observedQuery = query;
  let observedConversationId: string | null = null;
  let conversationIdAmbiguous = false;
  const getCapturedToken = (): string | null => capturedToken;
  const getObservedConversationId = (): string | null => observedConversationId;
  const isConversationIdAmbiguous = (): boolean => conversationIdAmbiguous;
  const getLastRawTextPayload = (): Buffer | null => lastRawTextPayload;
  const getWrapperFailure = (): string | null => wrapperFailure;
  // getAccessToken may synchronously return a string in injected diagnostics; AuthManagerLike expects a promise-returning getter. The assertion only widens the compile-time view — the runtime function is passed through unchanged and callers await it.
  const authManager: AuthManagerLike = { getValidAccessToken: (() => getAccessToken()) as AuthManagerLike['getValidAccessToken'] };
  interface DiagnosticTransportOptions {
    images?: unknown;
    messages?: Array<{ content?: unknown }> | undefined;
    [key: string]: unknown;
  }
  const diagnosticTransport = (token: string, options: DiagnosticTransportOptions): NativeTurnHandle => {
    capturedToken = token;
    metadataFrames.length = 0;
    matchedToolEvents.length = 0;
    toolStatusCount = 0;
    otherToolStatusCount = 0;
    otherToolInvocationCount = 0;
    frameCount = 0;
    lastTextFrameIndex = 0;
    lastRawTextPayload = null;
    totalBytes = 0;
    citationCount = 0;
    sourceCount = 0;
    rawSourceCount = 0;
    wrapperFailure = null;
    observedConversationId = null;
    conversationIdAmbiguous = false;
    const wireImages: unknown = options.images ?? [];
    if (!Array.isArray(wireImages)) {
      throw protocolError("NATIVE_SEARCH_MEDIA_UNSUPPORTED", 400);
    }
    if (wireImages.length) {
      if (isYoutubeMode) throw protocolError("NATIVE_YOUTUBE_IMAGES_UNSUPPORTED", 400);
      if (!allowNativeTools || wireImages.some((img: unknown) => attachmentKindForMime(typeof img === 'object' && img !== null ? (img as { mimeType?: unknown }).mimeType : undefined) !== "image")) {
        throw protocolError("NATIVE_SEARCH_MEDIA_UNSUPPORTED", 400);
      }
    }
    if (typeof executeTurn === "function") {
      const wireText = options.messages?.[0]?.content;
      if (typeof wireText !== "string" || !wireText.trim() || !validUtf8Query(wireText)) {
        throw protocolError("INVALID_DIAGNOSTIC_INPUT", 400);
      }
      if (Buffer.byteLength(wireText, "utf8") > effectiveMaxPromptBytes) {
        throw protocolError(isYoutubeMode ? "NATIVE_YOUTUBE_PROMPT_TOO_LARGE" : "NATIVE_SEARCH_PROMPT_TOO_LARGE", 413);
      }
      observedQuery = wireText;
    }
    const turn = openTurn(token, {
      ...options,
      ...(typeof executeTurn === "function" ? {} : { messages: [{ role: "user", content: query }] }),
      temporaryChat: !isYoutubeMode,
      allowNativeTools,
      ...(allowNativeTools ? { nativeToolMode: toolMode } : {}),
    });
    const events = (async function* () {
      for await (const event of turn.events) {
        if (event.type === "frame") {
          frameCount++;
          const bytes = event.bytes as Buffer;
          if (
            !Buffer.isBuffer(bytes) ||
            bytes.length > MAX_FRAME_BYTES ||
            frameCount > MAX_FRAMES ||
            (totalBytes += bytes.length) > MAX_WIRE_BYTES
          ) {
            wrapperFailure = "NATIVE_RESPONSE_LIMIT";
            throw protocolError(wrapperFailure, 502);
          }
          try {
            const outer = parse(bytes);
            const wrapper = one(outer, 1003);
            if (wrapper) {
              const client = one(parse(wrapper.payload), 1);
              if (client) {
                const fields = parse(client.payload);
                if (isYoutubeMode) {
                  try {
                    const idsField = one(fields, 2);
                    if (idsField) {
                      if (idsField.payload.length > 1024) invalidNativeResponse();
                      const convField = one(parse(idsField.payload), 1);
                      if (convField && convField.payload.length > 0) {
                        if (convField.payload.length > 256 || hasLeadingUtf8Bom(convField.payload)) {
                          invalidNativeResponse();
                        }
                        const decodedId = rawAnswerDecoder.decode(convField.payload);
                        if (!isValidConversationId(decodedId)) invalidNativeResponse();
                        if (observedConversationId === null) observedConversationId = decodedId;
                        else if (observedConversationId !== decodedId) invalidNativeResponse();
                      }
                    }
                  } catch {
                    conversationIdAmbiguous = true;
                    invalidNativeResponse();
                  }
                }
                const reports = inspectNativeToolReports(fields, toolMode, 256 - toolStatusCount);
                toolStatusCount += reports.count;
                otherToolStatusCount += reports.unexpected;
                otherToolInvocationCount += reports.unexpectedToolInvocations;
                if (failFastUnexpectedTool && reports.unexpected > 0) {
                  try { turn.cancel?.(); } catch { /* best-effort cancel */ }
                  throw Object.assign(new Error(), {
                    code: "UNSUPPORTED_NATIVE_TOOL_REPORT",
                    nativeToolTurn: true,
                    nativeToolReportReason: otherToolInvocationCount > 0 ? "unexpected_tool" : "unverified_report",
                  });
                }
                for (const event of reports.events) matchedToolEvents.push({ frameIndex: frameCount, ...event });
                const model = one(fields, 1);
                if (model) {
                  const modelFields = parse(model.payload);
                  const display = one(modelFields, 2);
                  if (display && display.wire === 2) {
                    const displayText = one(parse(display.payload), 1);
                    if (
                      displayText &&
                      displayText.wire === 2 &&
                      displayText.payload.length > 0
                    ) {
                      lastTextFrameIndex = frameCount;
                      lastRawTextPayload = displayText.payload;
                    }
                  }
                  if (!isYoutubeMode && modelFields.some((f) => f.number === 6 || f.number === 14)) {
                    const metadata = decodeNativeSearchMetadataFromFields(model.payload, modelFields);
                    rawSourceCount += metadata.counts.totalRawSources;
                    const excludedUrls = Array.isArray(metadata.excludedUrls) ? metadata.excludedUrls : [];
                    if (metadata.citations.length || metadata.webSources.length || excludedUrls.length) {
                      if (metadataFrames.length >= MAX_METADATA_FRAMES)
                        throw Object.assign(new Error(), {
                          code: "NATIVE_METADATA_LIMIT",
                        });
                      citationCount += metadata.citations.length;
                      sourceCount += metadata.webSources.length + excludedUrls.length;
                      if (
                        citationCount > MAX_METADATA_ITEMS ||
                        sourceCount > MAX_METADATA_ITEMS
                      )
                        throw Object.assign(new Error(), {
                          code: "NATIVE_METADATA_LIMIT",
                        });
                      metadataFrames.push({
                        frameIndex: frameCount,
                        citations: metadata.citations,
                        webSources: metadata.webSources,
                        excludedUrls,
                      });
                    }
                  }
                }
              }
            }
          } catch (error) {
            const errorCodeValue = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
            wrapperFailure =
              typeof errorCodeValue === 'string' && /^[A-Z0-9_]{1,80}$/.test(errorCodeValue)
                ? errorCodeValue
                : "INVALID_NATIVE_RESPONSE";
            throw protocolError(wrapperFailure, 502);
          }
        }
        yield event;
      }
    })();
    return { ...turn, events, [INSPECTED_TOOL_REPORTS]: allowNativeTools };
  };

  let report: NativeSearchDiagnosticReport = fail("NATIVE_TURN_FAILED");
  try {
    const result = typeof executeTurn === "function"
      ? await executeTurn({ openTurn: diagnosticTransport, timeoutMs, signal, timing })
      : await new NativeDirectProvider(authManager, {
          openTurn: diagnosticTransport,
          timeoutMs,
          allowTextSnapshotReplacement: true,
          allowAutoModel: model === "gemini-auto",
        }).runTurn(
          "diagnostic",
          {
            model,
            messages: [{ role: "user", content: query }],
            thinking_level: thinkingLevel,
          },
          () => {},
          { signal, ...(timing ? { timing } : {}) },
        );
    const expectedMode = Object.hasOwn(MODEL_MODES, model) ? (MODEL_MODES[model] as number) : null;
    // Upstream may promote thinking_level 0 to 1 on allowed native tool modes
    // (Hydrogen for Google/YouTube; Neon for Google Search).
    const thinkingOk =
      allowNativeTools && isNativeToolThinkingPromotionAllowed(toolMode, model, thinkingLevel)
        ? (result.thinkingLevel === 0 || result.thinkingLevel === 1)
        : result.thinkingLevel === thinkingLevel;
    const autoSearch = !isYoutubeMode && model === "gemini-auto";
    const validSelection = autoSearch
      ? typeof result.resolvedModeCategory === "number" &&
        Number.isInteger(result.resolvedModeCategory) &&
        result.resolvedModeCategory > 0 &&
        result.resolvedModeCategory <= 64
      : result.resolvedModeCategory === expectedMode && thinkingOk;
    if (!validSelection) {
      report = fail("NATIVE_THINKING_MISMATCH");
    } else {
      const finalCount = matchedToolEvents.filter(
        (event) => event.channel === "finalToolInvocations",
      ).length;
      const reported = finalCount > 0;
      report = {
        ok: true,
        answer: result.content,
        query: observedQuery,
        requestedModel: model,
        revisionCount: result.revisionCount,
        resolvedModeCategory: result.resolvedModeCategory,
        ...(result.attribution !== undefined ? { [INTERNAL_ATTRIBUTION]: result.attribution } : {}),
        requestedThinkingLevel: thinkingLevel,
        thinkingLevel: result.thinkingLevel,
        nativeToolsRequested: allowNativeTools,
        toolMode,
        searchExecuted: null,
        googleToolReported: !isYoutubeMode && reported,
        googleToolStatusCount: !isYoutubeMode ? matchedToolEvents.length : 0,
        googleFinalInvocationCount: !isYoutubeMode ? finalCount : 0,
        googleToolEvents: !isYoutubeMode ? matchedToolEvents : [],
        ...(isYoutubeMode
          ? {
              youtubeToolReported: reported,
              youtubeToolStatusCount: matchedToolEvents.length,
              youtubeFinalInvocationCount: finalCount,
            }
          : {}),
        otherToolStatusCount,
        ...(otherToolStatusCount > 0
          ? { nativeToolReportReason: otherToolInvocationCount > 0 ? "unexpected_tool" : "unverified_report" }
          : {}),
        toolEvidenceKind:
          "validated-upstream-tool-report; state-enum-semantics-unmapped",
        lastTextFrameIndex,
        framesWithMetadata: metadataFrames.map(({ frameIndex }) => frameIndex),
        citations: metadataFrames.flatMap(({ frameIndex, citations }) =>
          citations.map((item) => ({ ...item, frameIndex })),
        ),
        webSources: metadataFrames.flatMap(({ frameIndex, webSources }) =>
          webSources.map((item) => ({ ...item, frameIndex })),
        ),
        excludedUrls: metadataFrames.flatMap(({ excludedUrls = [] }) => excludedUrls),
        citationCount: metadataFrames.reduce(
          (n, item) => n + item.citations.length,
          0,
        ),
        webSourceCount: metadataFrames.reduce(
          (n, item) => n + item.webSources.length,
          0,
        ),
        rawSourceCount,
        quotaObservation: result.quotaObservation,
      };
      const rawTextPayload = getLastRawTextPayload();
      if (rawTextPayload) {
        let rawAnswer = null;
        try {
          rawAnswer = rawAnswerDecoder.decode(rawTextPayload);
        } catch {
          rawAnswer = null;
        }
        if (typeof rawAnswer === "string" && rawAnswer !== result.content) {
          Object.defineProperty(report, INTERNAL_RAW_ANSWER, {
            value: rawAnswer,
            enumerable: false,
          });
        }
      }
    }
  } catch (error) {
    const foreignToolSticky = otherToolStatusCount > 0;
    const errorRecord = typeof error === 'object' && error !== null ? error as { code?: unknown; status?: unknown; nativeEvidence?: unknown; nativeToolReportReason?: unknown } : {};
    const code = foreignToolSticky
      ? "UNSUPPORTED_NATIVE_TOOL_REPORT"
      : (getWrapperFailure() ??
        (typeof errorRecord.code === "string" && /^[A-Z0-9_]{1,80}$/.test(errorRecord.code)
          ? errorRecord.code
          : "NATIVE_TURN_FAILED"));
    const errorStatus =
      !foreignToolSticky &&
      !getWrapperFailure() &&
      typeof errorRecord.status === 'number' &&
      Number.isInteger(errorRecord.status) &&
      errorRecord.status >= 400 &&
      errorRecord.status <= 599
        ? errorRecord.status
        : null;
    const evidence = foreignToolSticky ? null : errorRecord.nativeEvidence;
    const nativeToolReportReason =
      code === "UNSUPPORTED_NATIVE_TOOL_REPORT"
        ? (foreignToolSticky
            ? (otherToolInvocationCount > 0 ? "unexpected_tool" : "unverified_report")
            : (typeof errorRecord.nativeToolReportReason === "string" ? errorRecord.nativeToolReportReason : null))
        : null;
    report = fail(code, {
      ...(errorStatus !== null ? { errorStatus } : {}),
      ...(evidence ? { nativeEvidence: evidence } : {}),
      ...(nativeToolReportReason ? { nativeToolReportReason } : {}),
    });
  } finally {
    if (isYoutubeMode) {
      let conversationCleanedUp: boolean | null = null;
      let cleanupOutcome = isConversationIdAmbiguous() ? "ambiguous_id" : "unknown_id";
      const captured = getCapturedToken();
      const conversationId = getObservedConversationId();
      if (captured && conversationId && !isConversationIdAmbiguous()) {
        const cleanup = { timer: null as NodeJS.Timeout | null };
        try {
          const cleanupResult: unknown = await Promise.race([
            Promise.resolve()
              .then(() =>
                (deleteConversation as (accessToken: string, conversationId: string, options?: { timeoutMs?: number | undefined }) => unknown)(captured, conversationId, {
                  timeoutMs: 5000,
                }),
              )
              .catch(() => ({ ok: false, code: "CLEANUP_FAILED" })),
            new Promise<{ ok: false; code: string }>((resolve) => {
              const timer = setTimeout(
                () => { resolve({ ok: false, code: "CLEANUP_TIMEOUT" }); },
                5000,
              );
              cleanup.timer = timer;
              timer.unref();
            }),
          ]);
          conversationCleanedUp = typeof cleanupResult === 'object' && cleanupResult !== null && (cleanupResult as { ok?: unknown }).ok === true;
          cleanupOutcome = conversationCleanedUp ? "deleted" : "failed";
        } catch {
          conversationCleanedUp = false;
          cleanupOutcome = "failed";
        } finally {
          if (cleanup.timer !== null) clearTimeout(cleanup.timer);
        }
      }
      report.conversationCleanedUp = conversationCleanedUp;
      report.cleanupOutcome = cleanupOutcome;
    }
  }
  return report;
}

/** 输入：provider/账户/规范请求/回调；输出：工具回合结果；行为：经 diagnostic 校验后映射。 */
export interface RunNativeToolTurnRequest {
  provider: NativeDirectProvider;
  accountId: string;
  body: CanonicalBody;
  onDelta: (event: Record<string, unknown>) => unknown;
  context: NativeTurnContext;
}
export async function runNativeToolTurn({ provider, accountId, body, onDelta, context }: RunNativeToolTurnRequest) {
  const timeoutMs = context.timeoutMs ?? provider.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) throw protocolError("INVALID_TIMEOUT", 400);
  const isYoutube = body.native_youtube === true;
  const effectiveMaxPromptBytes = isYoutube
    ? NATIVE_YOUTUBE_PROMPT_MAX_BYTES
    : resolveNativeSearchMaxPromptBytes(context.nativeSearchMaxPromptBytes ?? body[CANONICAL_BUILT]?.nativeSearchMaxPromptBytes);
  const built = body[CANONICAL_BUILT] ?? buildCanonicalPrompt(body, undefined, undefined, undefined, undefined, effectiveMaxPromptBytes);
  const { messages, images } = built;
  const firstBuiltMessage = messages[0] as { content: unknown };
  if (isYoutube && images.length) throw protocolError("NATIVE_YOUTUBE_IMAGES_UNSUPPORTED", 400);
  if (!isYoutube && images.some((item) => item.kind !== "image")) {
    throw protocolError("NATIVE_SEARCH_MEDIA_UNSUPPORTED", 400);
  }
  const effectiveTimeoutMs = Math.min(timeoutMs, 180000);
  const report = await runNativeSearchDiagnostic({
    getAccessToken: () => provider.authManager.getValidAccessToken(accountId),
    openTurn: provider.openTurn,
    query: firstBuiltMessage.content as string,
    model: body.model,
    thinkingLevel: body.thinking_level ?? undefined,
    toolMode: isYoutube ? "youtube_tool" : "google",
    maxPromptBytes: effectiveMaxPromptBytes,
    ...(provider.deleteConversation ? { deleteConversation: provider.deleteConversation } : {}),
    allowNativeTools: true,
    failFastUnexpectedTool: true,
    timeoutMs: effectiveTimeoutMs,
    signal: context.signal,
    ...(context.timing ? { timing: context.timing } : {}),
    executeTurn: ({ openTurn: wrappedOpenTurn, timeoutMs: turnTimeoutMs, signal, timing }) =>
      provider[EXECUTE_NATIVE_TURN](accountId, body, () => {}, {
        timeoutMs: turnTimeoutMs,
        signal,
        nativeSearchMaxPromptBytes: effectiveMaxPromptBytes,
        ...(timing ? { timing } : {}),
        ...(context.nativeDiagnostic ? { nativeDiagnostic: context.nativeDiagnostic } : {}),
        ...(context.accountTest === true ? { accountTest: true } : {}),
        openTurn: wrappedOpenTurn,
        allowTextSnapshotReplacement: true,
      }),
  });
  const attachYoutubeCleanupEvidence = <T extends { nativeEvidence?: unknown }>(error: T): T => {
    if (!isYoutube) return error;
    const base = error.nativeEvidence && typeof error.nativeEvidence === "object"
      ? (error.nativeEvidence as Record<string, unknown>)
      : {};
    error.nativeEvidence = {
      ...base,
      conversationCleanedUp: report.conversationCleanedUp ?? null,
      cleanupOutcome: report.cleanupOutcome ?? "unknown_id",
    };
    return error;
  };
  if (!report.ok) {
    const reportErrorStatus = report.errorStatus;
    const status =
      typeof reportErrorStatus === 'number' && Number.isInteger(reportErrorStatus) && reportErrorStatus >= 400 && reportErrorStatus <= 599
        ? reportErrorStatus
        : ["NATIVE_RATE_LIMITED", "NATIVE_QUOTA_EXHAUSTED"].includes(report.errorCode) ? 429
        : ["NATIVE_CREDENTIAL_REQUIRED", "NATIVE_UPSTREAM_UNAVAILABLE"].includes(report.errorCode) ? 503
        : report.errorCode === "NATIVE_TURN_TIMEOUT" ? 504
        : report.errorCode === "NATIVE_TURN_ABORTED" ? 499
        : report.errorCode === "ACCOUNT_LOGIN_REQUIRED" ? 401
        : report.errorCode === "NATIVE_PERMISSION_OR_AUTH" ? 403 : 502;
    const error = protocolError(report.errorCode, status) as ReturnType<typeof protocolError> & { nativeToolTurn?: boolean; nativeToolReportReason?: string };
    if (report.errorCode === "UNSUPPORTED_NATIVE_TOOL_REPORT" || report.errorCode === "UNSUPPORTED_NATIVE_TOOL_EVENT") {
      error.nativeToolTurn = true;
      if (report.errorCode === "UNSUPPORTED_NATIVE_TOOL_REPORT" && typeof report.nativeToolReportReason === "string") {
        error.nativeToolReportReason = report.nativeToolReportReason;
      }
    }
    if (report.nativeEvidence) error.nativeEvidence = report.nativeEvidence;
    throw attachYoutubeCleanupEvidence(error);
  }
  if (report.otherToolStatusCount) {
    throw attachYoutubeCleanupEvidence(
      Object.assign(protocolError("UNSUPPORTED_NATIVE_TOOL_REPORT", 502), {
        nativeToolTurn: true,
        ...(typeof report.nativeToolReportReason === "string" ? { nativeToolReportReason: report.nativeToolReportReason } : {}),
      }),
    );
  }
  const isAutoSearch = !isYoutube && body.native_search === "auto";
  const hasAmbiguousGoogleTrace =
    report.googleToolStatusCount > 0 ||
    report.citationCount > 0 ||
    report.webSourceCount > 0 ||
    (report.rawSourceCount ?? 0) > 0 ||
    (Array.isArray(report.excludedUrls) && report.excludedUrls.length > 0);
  if (isYoutube) {
    if (!report.youtubeToolReported) throw attachYoutubeCleanupEvidence(protocolError("NATIVE_YOUTUBE_NOT_OBSERVED", 502));
  } else if (!report.googleToolReported && (!isAutoSearch || hasAmbiguousGoogleTrace)) {
    throw protocolError("NATIVE_SEARCH_NOT_OBSERVED", 502);
  }
  const searchObserved = !isYoutube && report.googleToolReported;
  const { annotations, sources } = searchObserved
    ? extractNativeSearchAnnotationsAndSources(report.answer, report)
    : { annotations: [], sources: [] };
  interface NativeToolTurnResultAccumulator {
    id: string;
    created: number;
    model: string | undefined;
    resolvedModeCategory: unknown;
    content: string;
    calls: unknown[];
    annotations?: NativeSearchAnnotation[];
    thinkingLevel: number | null | undefined;
    requestedThinkingLevel: number | undefined;
    continued: boolean;
    nativeYoutube?: Record<string, unknown>;
    nativeSearch?: Record<string, unknown>;
    requestedReasoningEffort?: unknown;
    ignoredTokenParameters?: string[];
    quotaObservation?: unknown;
    [key: string]: unknown;
  }
  const result: NativeToolTurnResultAccumulator = {
    id: "chatcmpl-" + crypto.randomBytes(16).toString("hex"),
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    resolvedModeCategory: report.resolvedModeCategory,
    ...(report[INTERNAL_ATTRIBUTION] !== undefined ? { attribution: report[INTERNAL_ATTRIBUTION] } : {}),
    content: report.answer,
    calls: [],
    ...(annotations.length ? { annotations } : {}),
    thinkingLevel: report.thinkingLevel,
    requestedThinkingLevel: body.thinking_level ?? undefined,
    continued: false,
    ...(isYoutube
      ? {
          nativeYoutube: {
            provider: "gemini",
            evidence: "upstream_final_tool_invocation",
            youtubeToolReported: true,
            youtubeToolStatusCount: report.youtubeToolStatusCount,
            youtubeFinalInvocationCount: report.youtubeFinalInvocationCount,
            revisionCount: report.revisionCount,
            conversationCleanedUp: report.conversationCleanedUp ?? null,
          },
        }
      : {
          nativeSearch: {
            provider: "gemini",
            mode: isAutoSearch ? "auto" : "required",
            evidence: searchObserved ? "upstream_final_tool_invocation" : "google_final_invocation_not_reported",
            grounding_verified: searchObserved,
            googleToolReported: searchObserved,
            googleToolStatusCount: report.googleToolStatusCount,
            googleFinalInvocationCount: report.googleFinalInvocationCount,
            revisionCount: report.revisionCount,
            structuredCitationCount: searchObserved ? report.citationCount : 0,
            structuredSourceCount: searchObserved ? report.webSourceCount : 0,
            mappedAnnotationCount: annotations.length,
            sources,
            sourceFormat: !searchObserved
              ? "answer_text; search_not_invoked"
              : annotations.length
                ? "url_citation_annotations"
                : "answer_text; no_public_web_annotations",
          },
        }),
  };
  const effort = body.reasoning_effort ?? body.reasoning?.effort;
  if (effort !== undefined) result.requestedReasoningEffort = effort;
  result.ignoredTokenParameters = ["max_tokens", "max_completion_tokens"].filter((key) => body[key] !== undefined);
  if (report.quotaObservation) result.quotaObservation = report.quotaObservation;
  await onDelta({ content: result.content, response: result });
  return result;
}
