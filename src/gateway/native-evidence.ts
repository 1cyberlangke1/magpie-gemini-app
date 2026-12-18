// Bounded admin diagnostics. Upstream error headers are text, never executable HTML.
import { NATIVE_RESPONSE_LIMITS } from './native-response-limits.ts';
import { bestEffortValue } from '../best-effort.ts';
import { hasNonWhitespaceControlChars, stripControlChars } from '../text-guards.ts';
import { parse as parseProto } from '../../native-wire/protobuf.ts';
/** 输入：任意值与数值区间；输出：区间内整数或 null；行为：不做类型强制转换。 */
export const bounded = (value: unknown, min: number, max: number): number | null =>
  Number.isSafeInteger(value) && typeof value === 'number' && value >= min && value <= max ? value : null;
// Fixed protocol reason strings only; arbitrary GOAWAY opaque data is never retained.
export const KNOWN_GOAWAY_REASONS = new Set(['too_many_pings']);
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
const TOOL_PROTOCOL_REASONS = new Set([
  'opening_fence',
  'closing_fence',
  'hallucinated_caller_result',
  'multiple_root_values',
  'raw_newline_in_string',
  'control_char_in_string',
  'invalid_escape',
  'unexpected_token_after_string',
  'trailing_comma',
  'unterminated_json',
  'duplicate_key',
  'nonfinite_number',
  'invalid_surrogate',
  'limit_exceeded',
  'invalid_syntax',
]);
const phases = new Set([
  "auth",
  "upload",
  "open",
  "read",
  "decode",
  "end",
  "validate",
  "output",
]);
/** 输入：任意上游文本；输出：脱敏后字符串或 null；行为：截断并_redact URL/邮箱/凭据。 */
export interface SafeNativeEvidence {
  phase: string | null;
  upstreamHttpStatus: number | null;
  grpcStatus: number | null;
  wireEnded: boolean;
  modelCompleted: boolean;
  frameCount: number | null;
  receivedBytes: number | null;
  observedMode: number | null;
  observedThinking: number | null;
  fallback?: number;
  downgradeReason?: number;
  nativeResponseLimitReason?: string;
  outputFailureReason?: string;
  outputFailureSource?: string;
  outputToolCalls?: number;
  nativeCompletenessState?: number;
  toolProtocolReason?: string;
  toolErrorEarlyStop?: boolean;
  emptyResponseReason?: string;
  nativeTextBytes?: number;
  nativeShareableTextBytes?: number;
  nativeThoughtBytes?: number;
  nativeResponseRevisions?: number;
  nativeResponseIdentityVerified?: boolean;
  nonMonotonicSite?: string;
  sameResponseIdentity?: boolean;
  nativeThoughtsPresent?: boolean;
  nativeStructuredOutputPresent?: boolean;
  nativeRefusalPresent?: boolean;
  snapshotPriorBytes?: number;
  snapshotNextBytes?: number;
  snapshotCommonPrefixBytes?: number;
  publishedBytes?: number;
  toolCallCount?: number;
  upstreamMessage?: string;
  http2ResetCode?: number;
  http2GoawayCode?: number;
  http2GoawayReason?: string;
  http2FailureScope?: 'session' | 'stream' | 'connection';
  pingSentCount?: number;
  lastApplicationDataAgoMs?: number;
  transportElapsedMs?: number;
  connectionEndObserved?: boolean;
  streamCloseCode?: number;
  [key: string]: unknown;
}
export function sanitizeUpstreamMessage(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const text = stripControlChars(value
    .slice(0, 16384)
    .replace(/https?:\/\/[^\s<>"']+/gi, "[URL redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email redacted]")
    .replace(
      /\b(?:ya29\.[A-Za-z0-9._-]+|GOCSPX-[A-Za-z0-9_-]+|Bearer\s+\S+)|1\/\/[A-Za-z0-9._-]+/gi,
      "[credential redacted]",
    )
    .replace(
      /\b(?:sk-|gsk_|gw_|gk_|gapi_)[A-Za-z0-9_-]{16,}|\b[0-9]{7,}\b|\b[A-Za-z0-9_-]{64,}\b/g,
      "[identifier redacted]",
    ));
  return text.length > 2048 ? text.slice(0, 2036) + "\n[truncated]" : text;
}
/** 输入：错误对象与单行选项；输出：安全上游消息或 null；行为：优先 nativeEvidence 文本。 */
export function extractSafeUpstreamMessage(error: unknown, { singleLine = false }: { singleLine?: boolean } = {}): string | null {
  const source: Record<string, unknown> = isRecord(error) ? error : {};
  const nested: Record<string, unknown> = isRecord(source.nativeEvidence) ? source.nativeEvidence : {};
  const raw =
    typeof nested.upstreamMessage === "string" &&
    nested.upstreamMessage.length > 0
      ? nested.upstreamMessage
      : typeof source.upstreamMessage === "string" &&
          source.upstreamMessage.length > 0
        ? source.upstreamMessage
        : null;
  if (!raw) return null;
  const clean = sanitizeUpstreamMessage(raw);
  if (!clean) return null;
  return singleLine ? clean.replace(/[\t\n]+/g, " ").replace(/\s{2,}/g, " ").trim() || null : clean;
}
/** 输入：gRPC 消息文本；输出：脱敏文本或 null；行为：先尝试 URI 解码。 */
export function decodeGrpcMessage(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 32768) return null;
  const decoded = bestEffortValue(() => decodeURIComponent(value));
  return sanitizeUpstreamMessage(decoded ?? value);
}
const OPTIONAL_BOUNDED_EVIDENCE: ReadonlyArray<readonly [keyof SafeNativeEvidence, number, number]> = [
  ['fallback', 0, 1],
  ['downgradeReason', 0, 0x7fffffff],
  ['outputToolCalls', 0, 32],
  ['nativeCompletenessState', 0, 0x7fffffff],
  ['nativeTextBytes', 0, 8 * 1024 * 1024],
  ['nativeShareableTextBytes', 0, 8 * 1024 * 1024],
  ['nativeThoughtBytes', 0, 8 * 1024 * 1024],
  ['nativeResponseRevisions', 0, 4096],
  ['snapshotPriorBytes', 0, 8 * 1024 * 1024],
  ['snapshotNextBytes', 0, 8 * 1024 * 1024],
  ['snapshotCommonPrefixBytes', 0, 8 * 1024 * 1024],
  ['publishedBytes', 0, 8 * 1024 * 1024],
  ['toolCallCount', 0, 32],
  ['http2ResetCode', 1, 0xffffffff],
  ['http2GoawayCode', 0, 0xffffffff],
  ['pingSentCount', 0, 1_000_000],
  ['lastApplicationDataAgoMs', 0, 86_400_000],
  ['transportElapsedMs', 0, 86_400_000],
  ['streamCloseCode', 1, 0xffffffff],
];
const OPTIONAL_BOOL_EVIDENCE: ReadonlyArray<keyof SafeNativeEvidence> = [
  'nativeResponseIdentityVerified',
  'sameResponseIdentity',
  'nativeThoughtsPresent',
  'nativeStructuredOutputPresent',
  'nativeRefusalPresent',
  'connectionEndObserved',
];
const EMPTY_RESPONSE_REASONS = new Set(['no_text', 'whitespace_only', 'thoughts_only', 'post_parse_empty']);
const NON_MONOTONIC_SITES = new Set(['provider_publish', 'snapshot_stream', 'snapshot_identity', 'delivery_reset', 'delivery_final']);
/** 输入：任意证据对象；输出：白名单清洗后证据或 null；行为：未知字段整体丢弃。 */
export function safeNativeEvidence(value: unknown): SafeNativeEvidence | null {
  if (!isRecord(value)) return null;
  const out: SafeNativeEvidence = {
    phase: typeof value.phase === 'string' && phases.has(value.phase) ? value.phase : null,
    upstreamHttpStatus: bounded(value.upstreamHttpStatus, 100, 599),
    grpcStatus: bounded(value.grpcStatus, 0, 16),
    wireEnded: value.wireEnded === true,
    modelCompleted: value.modelCompleted === true,
    frameCount: bounded(value.frameCount, 0, 4097),
    receivedBytes: bounded(value.receivedBytes, 0, NATIVE_RESPONSE_LIMITS.wireBytes + NATIVE_RESPONSE_LIMITS.queuedBytes),
    observedMode: bounded(value.observedMode, 0, 64),
    observedThinking: bounded(value.observedThinking, 0, 4),
  };
  const target = out as unknown as Record<string, unknown>;
  for (const [key, min, max] of OPTIONAL_BOUNDED_EVIDENCE) {
    const n = bounded(value[key], min, max);
    if (n !== null) target[key] = n;
  }
  for (const key of OPTIONAL_BOOL_EVIDENCE) {
    if (typeof value[key] === 'boolean') target[key] = value[key];
  }
  if (value.toolErrorEarlyStop === true) out.toolErrorEarlyStop = true;
  if (typeof value.toolProtocolReason === 'string' && TOOL_PROTOCOL_REASONS.has(value.toolProtocolReason)) out.toolProtocolReason = value.toolProtocolReason;
  if (typeof value.emptyResponseReason === 'string' && EMPTY_RESPONSE_REASONS.has(value.emptyResponseReason)) out.emptyResponseReason = value.emptyResponseReason;
  if (value.nativeResponseLimitReason === 'frame_count' || value.nativeResponseLimitReason === 'wire_bytes') out.nativeResponseLimitReason = value.nativeResponseLimitReason;
  if (value.outputFailureReason === 'generic_error_offer') out.outputFailureReason = value.outputFailureReason;
  if (value.outputFailureSource === 'exact_text_signature') out.outputFailureSource = value.outputFailureSource;
  if (typeof value.nonMonotonicSite === 'string' && NON_MONOTONIC_SITES.has(value.nonMonotonicSite)) out.nonMonotonicSite = value.nonMonotonicSite;
  const upstreamMessage = sanitizeUpstreamMessage(value.upstreamMessage);
  if (upstreamMessage) out.upstreamMessage = upstreamMessage;
  if (typeof value.http2GoawayReason === 'string' && KNOWN_GOAWAY_REASONS.has(value.http2GoawayReason)) out.http2GoawayReason = value.http2GoawayReason;
  if (value.http2FailureScope === 'session' || value.http2FailureScope === 'stream' || value.http2FailureScope === 'connection') out.http2FailureScope = value.http2FailureScope;
  return out;
}
const MAX_THOUGHT_SUMMARY_BYTES = 16384;
const strictThoughtUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Gemini 4 Neon emits non-tool thought-summary entries on field 6/8 when answering
// without invoking a tool: strictly { 1: <utf8 text>, 6: { 1: <identical utf8 text> } }
// with no field-2 ToolInvocation. Recognize only that exact benign shape.
export function isThoughtSummaryStatus(statusFields: readonly ReturnType<typeof parseProto>[number][]): boolean {
  if (statusFields.length !== 2) return false;
  const label = statusFields.find((field) => field.number === 1 && field.wire === 2);
  const wrapper = statusFields.find((field) => field.number === 6 && field.wire === 2);
  if (
    !label ||
    !wrapper ||
    label.payload.length === 0 ||
    label.payload.length > MAX_THOUGHT_SUMMARY_BYTES ||
    wrapper.payload.length > label.payload.length + 16 ||
    (label.payload.length >= 3 && label.payload[0] === 0xef && label.payload[1] === 0xbb && label.payload[2] === 0xbf)
  ) {
    return false;
  }
  try {
    const text = strictThoughtUtf8.decode(label.payload);
    if (
      !text.trim() ||
      hasNonWhitespaceControlChars(text) ||
      !/[^\s\p{Cf}]/u.test(text)
    ) {
      return false;
    }
    const wrapped = parseProto(wrapper.payload);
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
