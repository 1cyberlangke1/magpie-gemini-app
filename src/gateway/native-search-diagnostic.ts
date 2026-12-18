import crypto from "node:crypto";
import { TextDecoder } from "node:util";
import { parse } from "../../native-wire/protobuf.ts";
import { NativeDirectProvider, EXECUTE_NATIVE_TURN } from "../native-provider.ts";
import {
  CANONICAL_BUILT,
  MODEL_MODES,
  PROMPT_MAX_BYTES,
  DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES,
  NATIVE_YOUTUBE_PROMPT_MAX_BYTES,
  resolveNativeSearchMaxPromptBytes,
  isNativeSearchModeAllowed,
  isNativeYoutubeModeAllowed,
  isNativeToolThinkingPromotionAllowed,
  buildCanonicalPrompt,
} from "../openai-contract.ts";
import { attachmentKindForMime } from "../../native-wire/robin-current.ts";
import { protocolError } from "../tool-protocol.ts";
import { decodeNativeSearchMetadata } from "./native-search-metadata.ts";
import type { NativeSearchCitation, NativeSearchWebSource } from "./native-search-metadata.ts";
import type { NativeTurnHandle, NativeTurnResult, OpenTurnFunction } from "../native-provider.ts";
import type { AuthManagerLike, NativeTurnContext } from "../native-provider.ts";
import type { CanonicalBody } from "../openai-contract.ts";
import {
  INTERNAL_RAW_ANSWER,
  mapNativeSearchAnnotations,
  extractNativeSearchSources,
} from "./native-search-citations.ts";
import { deleteNativeConversation, isValidConversationId } from "./native-conversation-cleanup.ts";
import type { NativeSearchAnnotation } from "./native-search-citations.ts";
import { hasNonWhitespaceControlChars } from '../text-guards.ts';

const MAX_FRAMES = 4096;
const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_METADATA_FRAMES = 128;
const MAX_METADATA_ITEMS = 256;
export const INTERNAL_ATTRIBUTION = Symbol("nativeSearchInternalAttribution");
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
function validUtf8Query(value: string): boolean {
  try {
    return strictUtf8.decode(Buffer.from(value)) === value;
  } catch {
    return false;
  }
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
function one(fields: ProtoFieldList, n: number, wire: number = 2): ProtoFieldList[number] | undefined {
  const found = fields.filter((field) => field.number === n);
  if (found.length > 1 || found.some((field) => field.wire !== wire))
    throw Object.assign(new Error(), { code: "INVALID_NATIVE_RESPONSE" });
  return found[0];
}
const MAX_THOUGHT_SUMMARY_BYTES = 16384;
const rawAnswerDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// Gemini 4 Neon emits non-tool thought-summary entries on field 6/8 when answering
// without invoking a tool: strictly { 1: <utf8 text>, 6: { 1: <identical utf8 text> } }
// with no field-2 ToolInvocation. Recognize only that exact benign shape in google mode.
function isThoughtSummaryStatus(statusFields: ProtoFieldList): boolean {
  if (!Array.isArray(statusFields) || statusFields.length !== 2) return false;
  const label = statusFields.find((field) => field.number === 1 && field.wire === 2);
  const wrapper = statusFields.find((field) => field.number === 6 && field.wire === 2);
  if (
    !label ||
    !wrapper ||
    label.payload.length === 0 ||
    label.payload.length > MAX_THOUGHT_SUMMARY_BYTES ||
    wrapper.payload.length > label.payload.length + 16
  ) {
    return false;
  }
  try {
    const text = strictUtf8.decode(label.payload);
    if (
      !text.trim() ||
      !Buffer.from(text, "utf8").equals(label.payload) ||
      hasNonWhitespaceControlChars(text) ||
      !/[^\s\p{Cf}]/u.test(text)
    ) {
      return false;
    }
    const wrapped = parse(wrapper.payload);
    const wrappedField = wrapped[0];
    return (
      wrapped.length === 1 &&
      wrappedField !== undefined &&
      wrappedField.number === 1 &&
      wrappedField.wire === 2 &&
      wrappedField.payload.equals(label.payload)
    );
  } catch {
    return false;
  }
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
  timing,
  executeTurn,
}: RunNativeSearchDiagnosticOptions = {}): Promise<NativeSearchDiagnosticReport> {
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

  const expectedToolId = isYoutubeMode ? "youtube_tool" : "google";
  interface MetadataFrameRecord {
    frameIndex: number;
    citations: NativeSearchCitation[];
    webSources: NativeSearchWebSource[];
    excludedUrls: string[];
  }
  const metadataFrames: MetadataFrameRecord[] = [];
  const matchedToolEvents: MatchedToolEvent[] = [];
  let toolStatusCount = 0,
    otherToolStatusCount = 0;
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
                      if (idsField.payload.length > 1024) {
                        throw Object.assign(new Error(), { code: "INVALID_NATIVE_RESPONSE" });
                      }
                      const convField = one(parse(idsField.payload), 1);
                      if (convField && convField.payload.length > 0) {
                        if (convField.payload.length > 256) {
                          throw Object.assign(new Error(), { code: "INVALID_NATIVE_RESPONSE" });
                        }
                        const decodedId = strictUtf8.decode(convField.payload);
                        const exactRoundTrip = Buffer.from(decodedId, "utf8").equals(convField.payload);
                        if (!exactRoundTrip || !isValidConversationId(decodedId)) {
                          throw Object.assign(new Error(), { code: "INVALID_NATIVE_RESPONSE" });
                        }
                        if (observedConversationId === null) {
                          observedConversationId = decodedId;
                        } else if (observedConversationId !== decodedId) {
                          throw Object.assign(new Error(), { code: "INVALID_NATIVE_RESPONSE" });
                        }
                      }
                    }
                  } catch {
                    conversationIdAmbiguous = true;
                    throw Object.assign(new Error(), { code: "INVALID_NATIVE_RESPONSE" });
                  }
                }
                one(fields, 6);
                for (const status of fields.filter(
                  (f) => f.number === 6 || f.number === 8,
                )) {
                  if (status.wire !== 2 || ++toolStatusCount > 256)
                    throw Object.assign(new Error(), {
                      code: "NATIVE_TOOL_STATUS_LIMIT",
                    });
                  const statusFields = parse(status.payload);
                  const processing = one(statusFields, 2);
                  if (!processing) {
                    if (status.number === 8) {
                      const benignSummary =
                        toolMode === "google" &&
                        isThoughtSummaryStatus(statusFields);
                      if (!benignSummary) otherToolStatusCount++;
                    }
                    continue;
                  }
                  const toolFields = parse(processing.payload),
                    idField = one(toolFields, 1),
                    stateField = one(toolFields, 3, 0);
                  if (idField && idField.payload.length > 128)
                    throw Object.assign(new Error(), {
                      code: "INVALID_NATIVE_RESPONSE",
                    });
                  const decodedToolId = idField
                    ? strictUtf8.decode(idField.payload)
                    : null;
                  const toolId =
                    decodedToolId !== null && Buffer.from(decodedToolId, "utf8").equals((idField as ProtoFieldList[number]).payload)
                      ? decodedToolId
                      : null;
                  let stateEnum: number | null = null;
                  if (stateField) {
                    let value = 0n,
                      shift = 0n;
                    for (const byte of stateField.payload) {
                      value |= BigInt(byte & 127) << shift;
                      shift += 7n;
                    }
                    if (value > 2147483647n)
                      throw Object.assign(new Error(), {
                        code: "INVALID_NATIVE_RESPONSE",
                      });
                    stateEnum = Number(value);
                  }
                  if (toolId === expectedToolId)
                    matchedToolEvents.push({
                      frameIndex: frameCount,
                      channel:
                        status.number === 8
                          ? "finalToolInvocations"
                          : "statusUpdate",
                      stateEnum,
                    });
                  else otherToolStatusCount++;
                }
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
                  if (!isYoutubeMode) {
                    const metadata = decodeNativeSearchMetadata(model.payload);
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
    return { ...turn, events };
  };

  let report: NativeSearchDiagnosticReport = fail("NATIVE_TURN_FAILED");
  try {
    const result = typeof executeTurn === "function"
      ? await executeTurn({ openTurn: diagnosticTransport, timeoutMs, signal, timing })
      : await new NativeDirectProvider(authManager, {
          openTurn: diagnosticTransport,
          timeoutMs,
          allowTextSnapshotReplacement: true,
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
    if (result.resolvedModeCategory !== expectedMode || !thinkingOk) {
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
    const errorRecord = typeof error === 'object' && error !== null ? error as { code?: unknown; status?: unknown; nativeEvidence?: unknown } : {};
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
    report = fail(code, {
      ...(errorStatus !== null ? { errorStatus } : {}),
      ...(evidence ? { nativeEvidence: evidence } : {}),
    });
  } finally {
    if (isYoutubeMode) {
      let conversationCleanedUp: boolean | null = null;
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
        } catch {
          conversationCleanedUp = false;
        } finally {
          if (cleanup.timer !== null) clearTimeout(cleanup.timer);
        }
      }
      report.conversationCleanedUp = conversationCleanedUp;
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
    thinkingLevel: body.thinking_level,
    toolMode: isYoutube ? "youtube_tool" : "google",
    maxPromptBytes: effectiveMaxPromptBytes,
    ...(provider.deleteConversation ? { deleteConversation: provider.deleteConversation } : {}),
    allowNativeTools: true,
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
        incremental: false,
      }),
  });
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
    const error = protocolError(report.errorCode, status);
    if (report.nativeEvidence) error.nativeEvidence = report.nativeEvidence;
    throw error;
  }
  if (report.otherToolStatusCount) throw protocolError("UNSUPPORTED_NATIVE_TOOL_REPORT", 502);
  const isAutoSearch = !isYoutube && body.native_search === "auto";
  const hasAmbiguousGoogleTrace =
    report.googleToolStatusCount > 0 ||
    report.citationCount > 0 ||
    report.webSourceCount > 0 ||
    (report.rawSourceCount ?? 0) > 0 ||
    (Array.isArray(report.excludedUrls) && report.excludedUrls.length > 0);
  if (isYoutube) {
    if (!report.youtubeToolReported) throw protocolError("NATIVE_YOUTUBE_NOT_OBSERVED", 502);
  } else if (!report.googleToolReported && (!isAutoSearch || hasAmbiguousGoogleTrace)) {
    throw protocolError("NATIVE_SEARCH_NOT_OBSERVED", 502);
  }
  const searchObserved = !isYoutube && report.googleToolReported;
  const annotations = searchObserved ? mapNativeSearchAnnotations(report.answer, report) : [];
  const sources = searchObserved ? extractNativeSearchSources(report) : [];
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
    requestedThinkingLevel: body.thinking_level,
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
