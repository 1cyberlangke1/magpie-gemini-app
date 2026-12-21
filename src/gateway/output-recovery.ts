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

const thoughtUtf8 = new TextDecoder('utf-8', { fatal: true });
// eslint-disable-next-line no-control-regex
const DISALLOWED_THOUGHT_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const hasDisallowedThoughtControl = (text: string): boolean => DISALLOWED_THOUGHT_CONTROL_RE.test(text);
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
export function decodeThoughtPayloadWithMeta(
  payload: unknown,
  { preferWrapped = false }: { preferWrapped?: boolean | undefined } = {},
): { text: string; wrapped: boolean } | null {
  if (!Buffer.isBuffer(payload) || payload.length === 0) return null;
  const first = preferWrapped ? decodeWrappedThought12_1_1(payload) : decodePlainThoughtUtf8(payload);
  if (first !== null) return { text: first, wrapped: preferWrapped };
  const second = preferWrapped ? decodePlainThoughtUtf8(payload) : decodeWrappedThought12_1_1(payload);
  return second !== null ? { text: second, wrapped: !preferWrapped } : null;
}
export interface InspectNativeOutputOptions {
  includeThoughts?: boolean | undefined;
  preferWrappedThought?: boolean | undefined;
  onThoughtText?: ((value: string, meta: { wrapped: boolean }) => void) | null | undefined;
}
const invalidNativeResponse = (): never => { throw protocolError('INVALID_NATIVE_RESPONSE', 502); };
function safeParse(bytes: Buffer): ProtoField[] {
  try { return parse(bytes); } catch { return invalidNativeResponse(); }
}
export function inspectNativeOutput(
  fields: ProtoField[],
  preParsedModelFields: ProtoField[] | null = null,
  { includeThoughts = false, preferWrappedThought = false, onThoughtText = null }: InspectNativeOutputOptions = {},
): NativeOutputInspection {
  let model: ProtoField | undefined, refusal13: ProtoField | undefined, refusal17: ProtoField | undefined, refusal17Invalid = false;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f === undefined) continue;
    if (f.number === 1) { if (f.wire !== 2 || model !== undefined) invalidNativeResponse(); model = f; }
    else if (f.number === 13) { if (f.wire !== 2 || refusal13 !== undefined) invalidNativeResponse(); refusal13 = f; }
    else if (f.number === 17) { if (f.wire !== 2 || refusal17 !== undefined) refusal17Invalid = true; else refusal17 = f; }
  }
  if (refusal13 === undefined && refusal17Invalid) invalidNativeResponse();
  const mf = model ? (Array.isArray(preParsedModelFields) ? preParsedModelFields : safeParse(model.payload)) : [];
  let shareable: ProtoField | undefined, thoughts: ProtoField | undefined, structuredThoughtHeaderBytes = 0;
  let completenessField: ProtoField | undefined, completenessCount = 0, structured = false;
  for (let i = 0; i < mf.length; i++) {
    const f = mf[i];
    if (f === undefined) continue;
    switch (f.number) {
      case 7: if (f.wire !== 2 || shareable !== undefined) invalidNativeResponse(); shareable = f; break;
      case 12: if (f.wire !== 2 || thoughts !== undefined) invalidNativeResponse(); thoughts = f; break;
      case 16: if (f.wire === 2 && f.payload.length > 0) structuredThoughtHeaderBytes += f.payload.length; break;
      case 19: completenessCount++; completenessField = f; break;
      case 4: case 5: case 13: case 21: case 23: case 24: case 25: if (f.payload.length > 0) structured = true; break;
    }
  }
  let thoughtText: ProtoField | undefined, thoughtBytes = 0;
  if (thoughts) {
    const tf = safeParse(thoughts.payload);
    for (let i = 0; i < tf.length; i++) {
      const f = tf[i];
      if (f === undefined) continue;
      if (f.number === 1) { if (f.wire !== 2 || thoughtText !== undefined) invalidNativeResponse(); thoughtText = f; thoughtBytes += f.payload.length; }
      else if (f.number === 3 && f.wire === 2 && f.payload.length > 0) thoughtBytes += f.payload.length;
    }
    if (includeThoughts && typeof onThoughtText === 'function' && thoughtText?.payload.length) {
      const decodedThought = decodeThoughtPayloadWithMeta(thoughtText.payload, { preferWrapped: preferWrappedThought });
      if (decodedThought !== null) onThoughtText(decodedThought.text, { wrapped: decodedThought.wrapped });
    }
  }
  let completenessState: number | null = null;
  if (completenessCount === 1 && completenessField !== undefined && completenessField.wire === 0 && completenessField.payload.length <= 5) {
    let val = 0, mult = 1;
    for (let i = 0; i < completenessField.payload.length; i++) { val += ((completenessField.payload[i] as number) & 127) * mult; mult *= 128; }
    completenessState = val;
  }
  return {
    nativeShareableTextBytes: shareable?.payload.length ?? 0,
    nativeThoughtsPresent: thoughtBytes > 0,
    nativeThoughtBytes: thoughtBytes + structuredThoughtHeaderBytes,
    nativeStructuredOutputPresent: structured,
    nativeRefusalPresent: refusal13 !== undefined || refusal17 !== undefined,
    ...(completenessState !== null && Number.isSafeInteger(completenessState) && completenessState >= 0 && completenessState <= 0x7fffffff ? { nativeCompletenessState: completenessState } : {}),
  };
}
export function isExpectedObservedMode(mode: unknown, expected: number | undefined, isAuto: boolean): boolean {
  return isAuto
    ? (mode === null || mode === undefined || (Number.isSafeInteger(mode) && (mode as number) >= 0 && (mode as number) <= 64))
    : (expected !== undefined && mode === expected);
}
export function hasNoFallbackOrDowngrade(e: NativeEvidenceView): boolean {
  return (e.fallback === undefined || e.fallback === 0) && (e.downgradeReason === undefined || e.downgradeReason === 0);
}
export function isVerifiedEmptyResponse(error: CodedErrorView | null | undefined, model: unknown, { allowAutoModel = true }: { allowAutoModel?: boolean | undefined } = {}): boolean {
  const resolvedModel = canonicalModel(model);
  const e = error?.nativeEvidence;
  const isAuto = allowAutoModel ? resolvedModel === 'gemini-auto' : resolvedModel === 'gemini-auto';
  const expected = Object.hasOwn(MODEL_MODE_BY_ID, resolvedModel) ? MODEL_MODE_BY_ID[resolvedModel] : undefined;
  return error?.status === 502 && error.code === 'EMPTY_NATIVE_RESPONSE' &&
    e?.phase === 'validate' && e.upstreamHttpStatus === 200 && e.grpcStatus === 0 &&
    e.wireEnded === true && e.modelCompleted === true && isExpectedObservedMode(e.observedMode, expected, isAuto) &&
    EMPTY_REASON_VALUES.includes(e.emptyResponseReason) &&
    Number.isSafeInteger(e.nativeTextBytes) && (e.nativeTextBytes as number) >= 0 && (e.nativeTextBytes as number) <= 8 * 1024 * 1024 &&
    (e.emptyResponseReason === 'whitespace_only' ? (e.nativeTextBytes as number) > 0 : e.nativeTextBytes === 0) &&
    typeof e.nativeThoughtsPresent === 'boolean' && (e.emptyResponseReason !== 'thoughts_only' || e.nativeThoughtsPresent) &&
    e.nativeShareableTextBytes === 0 && e.nativeStructuredOutputPresent === false && e.nativeRefusalPresent === false &&
    e.http2ResetCode === undefined && (isAuto || hasNoFallbackOrDowngrade(e));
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
