// Only a fully completed, verified empty ordinary turn is recoverable automatically.
// Never promote thoughts/shareable/structured output to an assistant answer.
import { MODEL_MODES, canonicalModel } from '../openai-contract.ts';
import { parse, type ProtoField } from '../../native-wire/protobuf.ts';
import { protocolError } from '../tool-protocol.ts';

// Shared structural views for gateway error objects. Unknown fields are kept
// unknown on purpose: recovery gates compare them defensively at runtime.
export interface NativeEvidenceView {
  phase?: unknown;
  upstreamHttpStatus?: unknown;
  grpcStatus?: unknown;
  observedMode?: unknown;
  wireEnded?: unknown;
  modelCompleted?: unknown;
  nativeRefusalPresent?: unknown;
  http2ResetCode?: unknown;
  emptyResponseReason?: unknown;
  nativeTextBytes?: unknown;
  nativeThoughtsPresent?: unknown;
  nativeShareableTextBytes?: unknown;
  nativeStructuredOutputPresent?: unknown;
  fallback?: unknown;
  downgradeReason?: unknown;
}

export interface CodedErrorView {
  code?: unknown;
  status?: unknown;
  nativeEvidence?: NativeEvidenceView | null | undefined;
  unverifiedOutput?: unknown;
  postOutputIdleStall?: unknown;
  at?: unknown;
}

export interface NativeOutputInspection {
  nativeShareableTextBytes: number;
  nativeThoughtsPresent: boolean;
  nativeThoughtBytes: number;
  nativeStructuredOutputPresent: boolean;
  nativeRefusalPresent: boolean;
  nativeCompletenessState?: number | undefined;
}

const MODEL_MODE_BY_ID: Readonly<Record<string, number>> = MODEL_MODES;
const EMPTY_REASON_VALUES: readonly unknown[] = ['no_text', 'whitespace_only', 'thoughts_only'];

export const EMPTY_RESPONSE_REASONS = Object.freeze(['no_text', 'whitespace_only', 'thoughts_only', 'post_parse_empty']);
const thoughtUtf8 = new TextDecoder('utf-8', { fatal: true });
function hasDisallowedThoughtControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return true;
    }
  }
  return false;
}
function decodePlainThoughtUtf8(bytes: Uint8Array): string | null {
  try {
    const text = thoughtUtf8.decode(bytes);
    return hasDisallowedThoughtControl(text) ? null : text;
  } catch {
    return null;
  }
}
function decodeWrappedThought12_1_1(payload: Buffer): string | null {
  try {
    const inner = parse(payload);
    const first = inner[0];
    if (inner.length === 1 && first !== undefined && first.number === 1 && first.wire === 2 && first.payload.length > 0) {
      return decodePlainThoughtUtf8(first.payload);
    }
  } catch {
    // ignore malformed wrapper
  }
  return null;
}
function decodeThoughtPayloadWithMeta(
  payload: unknown,
  { preferWrapped = false }: { preferWrapped?: boolean | undefined } = {},
): { text: string; wrapped: boolean } | null {
  if (!Buffer.isBuffer(payload) || payload.length === 0) return null;
  if (preferWrapped) {
    const wrapped = decodeWrappedThought12_1_1(payload);
    if (wrapped !== null) return { text: wrapped, wrapped: true };
    const direct = decodePlainThoughtUtf8(payload);
    return direct !== null ? { text: direct, wrapped: false } : null;
  }
  const direct = decodePlainThoughtUtf8(payload);
  if (direct !== null) return { text: direct, wrapped: false };
  const wrapped = decodeWrappedThought12_1_1(payload);
  return wrapped !== null ? { text: wrapped, wrapped: true } : null;
}
// Decode cumulative thought snapshot (ModelResponse field 12.1).
// Always test direct UTF-8 plaintext first (never unwrap leading 0x0a/\n heuristically);
// only fall back to a single-field 12.1.1 protobuf wrapper when direct UTF-8 fails or
// contains disallowed C0/DEL control bytes (unless preferWrapped is set after a prior
// frame in the same turn already proved 12.1.1 wrapping).
export function decodeThoughtPayload(
  payload: unknown,
  options?: { preferWrapped?: boolean | undefined },
): string | null {
  return decodeThoughtPayloadWithMeta(payload, options)?.text ?? null;
}
export interface InspectNativeOutputOptions {
  includeThoughts?: boolean | undefined;
  preferWrappedThought?: boolean | undefined;
  onThoughtText?: ((value: string, meta: { wrapped: boolean }) => void) | null | undefined;
}
export function inspectNativeOutput(
  fields: ProtoField[],
  preParsedModelFields: ProtoField[] | null = null,
  { includeThoughts = false, preferWrappedThought = false, onThoughtText = null }: InspectNativeOutputOptions = {},
): NativeOutputInspection {
  const singular = (list: ProtoField[], number: number, wire = 2): ProtoField | undefined => {
    const found = list.filter(field => field.number === number);
    if (found.length > 1 || found.some(field => field.wire !== wire)) throw protocolError('INVALID_NATIVE_RESPONSE', 502);
    return found[0];
  };
  const refusal = [13, 17].some(number => singular(fields, number) !== undefined);
  const safeParse = (bytes: Buffer): ProtoField[] => {
    try { return parse(bytes); } catch { throw protocolError('INVALID_NATIVE_RESPONSE', 502); }
  };
  const model = singular(fields, 1);
  const mf = model ? (Array.isArray(preParsedModelFields) ? preParsedModelFields : safeParse(model.payload)) : [];
  const shareable = singular(mf, 7), thoughts = singular(mf, 12);
  const tf = thoughts ? safeParse(thoughts.payload) : [];
  const thoughtText = singular(tf, 1);
  if (includeThoughts && typeof onThoughtText === 'function' && thoughtText?.payload.length) {
    const decodedThought = decodeThoughtPayloadWithMeta(thoughtText.payload, { preferWrapped: preferWrappedThought });
    if (decodedThought !== null) onThoughtText(decodedThought.text, { wrapped: decodedThought.wrapped });
  }
  let thoughtBytes = thoughtText?.payload.length ?? 0;
  for (const field of tf) {
    if (field.number === 3 && field.wire === 2 && field.payload.length > 0) thoughtBytes += field.payload.length;
  }
  // Structured thought headers (ModelResponse field 16) can repeat; sum wire===2 payloads without singular().
  let structuredThoughtHeaderBytes = 0;
  for (const field of mf) {
    if (field.number === 16 && field.wire === 2 && field.payload.length > 0) structuredThoughtHeaderBytes += field.payload.length;
  }
  const nativeThoughtBytes = thoughtBytes + structuredThoughtHeaderBytes;
  const thoughtsPresent = thoughtBytes > 0;
  // Descriptor model field19 is completenessState. Retain only the bounded raw
  // enum for diagnostics; its values are not established as acceptance rules.
  const completeness = mf.filter(field => field.number === 19);
  const onlyCompleteness = completeness[0];
  const cf = completeness.length === 1 && onlyCompleteness !== undefined && onlyCompleteness.wire === 0 ? onlyCompleteness : null;
  const completenessState = cf && cf.payload.length <= 5
    ? cf.payload.reduce((value: number, byte: number, i: number) => value + (byte & 127) * 2 ** (7 * i), 0) : null;
  // Native media/tree/artifact/goal channels are not caller-owned prompt tools.
  const structured = [4, 5, 13, 21, 23, 24, 25].some(number => mf.some(field => field.number === number && field.payload.length > 0));
  return { nativeShareableTextBytes: shareable?.payload.length ?? 0, nativeThoughtsPresent: thoughtsPresent,
    nativeThoughtBytes,
    nativeStructuredOutputPresent: structured, nativeRefusalPresent: refusal,
    ...(completenessState !== null && Number.isSafeInteger(completenessState) && completenessState >= 0 && completenessState <= 0x7fffffff ? { nativeCompletenessState: completenessState } : {}) };
}
export function isVerifiedEmptyResponse(error: CodedErrorView | null | undefined, model: unknown, { allowAutoModel = false }: { allowAutoModel?: boolean | undefined } = {}): boolean {
  const resolvedModel = canonicalModel(model);
  const e = error?.nativeEvidence;
  const isAuto = allowAutoModel && resolvedModel === 'gemini-auto';
  const modeOk = isAuto
    ? (e?.observedMode === null || e?.observedMode === undefined || (Number.isSafeInteger(e.observedMode) && (e.observedMode as number) >= 0 && (e.observedMode as number) <= 64))
    : (Object.hasOwn(MODEL_MODE_BY_ID, resolvedModel) && e?.observedMode === MODEL_MODE_BY_ID[resolvedModel]);
  return error?.status === 502 && error.code === 'EMPTY_NATIVE_RESPONSE' &&
    e?.phase === 'validate' && e.upstreamHttpStatus === 200 && e.grpcStatus === 0 &&
    e.wireEnded === true && e.modelCompleted === true && modeOk &&
    EMPTY_REASON_VALUES.includes(e.emptyResponseReason) &&
    Number.isSafeInteger(e.nativeTextBytes) && (e.nativeTextBytes as number) >= 0 && (e.nativeTextBytes as number) <= 8 * 1024 * 1024 &&
    (e.emptyResponseReason === 'whitespace_only' ? (e.nativeTextBytes as number) > 0 : e.nativeTextBytes === 0) &&
    typeof e.nativeThoughtsPresent === 'boolean' && (e.emptyResponseReason !== 'thoughts_only' || e.nativeThoughtsPresent) &&
    e.nativeShareableTextBytes === 0 && e.nativeStructuredOutputPresent === false && e.nativeRefusalPresent === false &&
    e.http2ResetCode === undefined &&
    (isAuto || ((e.fallback === undefined || e.fallback === 0) && (e.downgradeReason === undefined || e.downgradeReason === 0)));
}

/**
 * Shared terminal-outcome gate for interrupted turns across HTTP Gateway, Pi,
 * OpenClaw, and OpenCode. Unverified output (refusal/downgrade/missing mode)
 * and caller aborts NEVER qualify for partial-success completion.
 */
export interface InterruptedOutputOptions {
  error?: CodedErrorView | null | undefined;
  publishedBytes?: number | undefined;
  callCount?: number | undefined;
  hasVisibleText?: boolean | undefined;
  prefixBytes?: number | undefined;
  aborted?: boolean | undefined;
  allowPrefixPartialOnTransport?: boolean | undefined;
  salvageToolErrors?: boolean | undefined;
  toolErrors?: ReadonlySet<string> | null | undefined;
}

export function canCompleteInterruptedOutput({
  error,
  publishedBytes = 0,
  callCount = 0,
  hasVisibleText = false,
  prefixBytes = 2048,
  aborted = false,
  allowPrefixPartialOnTransport = false,
  salvageToolErrors = false,
  toolErrors = null,
}: InterruptedOutputOptions = {}): boolean {
  if (aborted || error?.unverifiedOutput === true) return false;
  if (allowPrefixPartialOnTransport) {
    return (
      publishedBytes >= prefixBytes ||
      callCount > 0 ||
      (error?.postOutputIdleStall === true && hasVisibleText)
    );
  }
  const usableTimeout =
    error?.code === 'NATIVE_TURN_TIMEOUT' &&
    (callCount > 0 || (error.postOutputIdleStall === true && hasVisibleText));
  const salvageValidatedCalls = Boolean(
    salvageToolErrors && callCount > 0 && typeof error?.code === 'string' && toolErrors?.has(error.code),
  );
  return usableTimeout || salvageValidatedCalls;
}
