// Bounded admin diagnostics. Upstream error headers are text, never executable HTML.
import { NATIVE_RESPONSE_LIMITS } from './native-response-limits.ts';
import { NATIVE_MODELS } from '../openai-contract.ts';
import { bestEffortValue } from '../best-effort.ts';
import { hasNonWhitespaceControlChars, stripControlChars } from '../text-guards.ts';
import { parse as parseProto } from '../../native-wire/protobuf.ts';
/** 输入：任意值与数值区间；输出：区间内整数或 null；行为：不做类型强制转换。 */
const bounded = (value: unknown, min: number, max: number): number | null =>
  Number.isSafeInteger(value) && typeof value === 'number' && value >= min && value <= max ? value : null;
// Fixed protocol reason strings only; arbitrary GOAWAY opaque data is never retained.
export const KNOWN_GOAWAY_REASONS = new Set(['too_many_pings']);
function isRecord(value: unknown): value is Record<string, unknown> {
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
export interface SafeAccountError {
  at: number;
  status: number;
  code: string;
  model?: string;
  nativeEvidence: SafeNativeEvidence;
  [key: string]: unknown;
}
export interface UpstreamMessageSource {
  nativeEvidence?: { upstreamMessage?: unknown } | null;
  upstreamMessage?: unknown;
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
/** 输入：任意账户错误；输出：安全错误摘要或 null；行为：证据不完整直接丢弃。 */
export function safeAccountError(value: unknown): SafeAccountError | null {
  if (!isRecord(value)) return null;
  const at = bounded(value.at, 1, 8640000000000000);
  const status = bounded(value.status, 400, 599);
  if (!at || !status) return null;
  const nativeEvidence = safeNativeEvidence(value.nativeEvidence);
  if (!nativeEvidence) return null;
  const model = value.model;
  return {
    at,
    status,
    code:
      typeof value.code === "string" && /^[A-Z0-9_]{1,80}$/.test(value.code)
        ? value.code
        : "NATIVE_TURN_FAILED",
    ...(typeof model === "string" && (NATIVE_MODELS.includes(model) || model === "gemini-argon" || model === "gemini-flash")
      ? { model }
      : {}),
    nativeEvidence,
  };
}
/** 输入：任意证据对象；输出：白名单清洗后证据或 null；行为：未知字段整体丢弃。 */
export function safeNativeEvidence(value: unknown): SafeNativeEvidence | null {
  if (!isRecord(value)) return null;
  const upstreamMessage = sanitizeUpstreamMessage(value.upstreamMessage);
  const http2ResetCode = bounded(value.http2ResetCode, 1, 0xffffffff);
  const streamCloseCode = bounded(value.streamCloseCode, 1, 0xffffffff);
  // Session-level GOAWAY vs stream-level reset provenance plus keepalive timing.
  const http2GoawayCode = bounded(value.http2GoawayCode, 0, 0xffffffff);
  const pingSentCount = bounded(value.pingSentCount, 0, 1_000_000);
  const lastApplicationDataAgoMs = bounded(value.lastApplicationDataAgoMs, 0, 86_400_000);
  const transportElapsedMs = bounded(value.transportElapsedMs, 0, 86_400_000);
  const fallback = bounded(value.fallback, 0, 1);
  const downgradeReason = bounded(value.downgradeReason, 0, 0x7fffffff);
  const toolProtocolReason = typeof value.toolProtocolReason === 'string' && TOOL_PROTOCOL_REASONS.has(value.toolProtocolReason) ? value.toolProtocolReason : null;
  const emptyResponseReason = typeof value.emptyResponseReason === 'string' && ['no_text', 'whitespace_only', 'thoughts_only', 'post_parse_empty'].includes(value.emptyResponseReason) ? value.emptyResponseReason : null;
  const phase = typeof value.phase === 'string' && phases.has(value.phase) ? value.phase : null;
  const nativeResponseLimitReason = value.nativeResponseLimitReason === 'frame_count' || value.nativeResponseLimitReason === 'wire_bytes' ? value.nativeResponseLimitReason : null;
  const outputFailureReason = value.outputFailureReason === 'generic_error_offer' ? value.outputFailureReason : null;
  const outputFailureSource = value.outputFailureSource === 'exact_text_signature' ? value.outputFailureSource : null;
  const outputToolCalls = bounded(value.outputToolCalls, 0, 32);
  const nonMonotonicSite = value.nonMonotonicSite === 'provider_publish' || value.nonMonotonicSite === 'snapshot_stream' || value.nonMonotonicSite === 'snapshot_identity' || value.nonMonotonicSite === 'delivery_reset' || value.nonMonotonicSite === 'delivery_final' ? value.nonMonotonicSite : null;
  const snapshotPriorBytes = bounded(value.snapshotPriorBytes, 0, 8 * 1024 * 1024);
  const snapshotNextBytes = bounded(value.snapshotNextBytes, 0, 8 * 1024 * 1024);
  const snapshotCommonPrefixBytes = bounded(value.snapshotCommonPrefixBytes, 0, 8 * 1024 * 1024);
  const publishedBytes = bounded(value.publishedBytes, 0, 8 * 1024 * 1024);
  const toolCallCount = bounded(value.toolCallCount, 0, 32);
  const nativeTextBytes = bounded(value.nativeTextBytes, 0, 8 * 1024 * 1024);
  const nativeShareableTextBytes = bounded(value.nativeShareableTextBytes, 0, 8 * 1024 * 1024);
  const nativeThoughtBytes = bounded(value.nativeThoughtBytes, 0, 8 * 1024 * 1024);
  const nativeResponseRevisions = bounded(value.nativeResponseRevisions, 0, 4096);
  const nativeCompletenessState = bounded(value.nativeCompletenessState, 0, 0x7fffffff);
  return {
    phase,
    upstreamHttpStatus: bounded(value.upstreamHttpStatus, 100, 599),
    grpcStatus: bounded(value.grpcStatus, 0, 16),
    wireEnded: value.wireEnded === true,
    modelCompleted: value.modelCompleted === true,
    frameCount: bounded(value.frameCount, 0, 4097),
    receivedBytes: bounded(value.receivedBytes, 0, NATIVE_RESPONSE_LIMITS.wireBytes + NATIVE_RESPONSE_LIMITS.queuedBytes),
    observedMode: bounded(value.observedMode, 0, 64),
    observedThinking: bounded(value.observedThinking, 0, 4),
    ...(fallback !== null ? { fallback } : {}),
    ...(downgradeReason !== null ? { downgradeReason } : {}),
    ...(nativeResponseLimitReason ? { nativeResponseLimitReason } : {}),
    ...(outputFailureReason ? { outputFailureReason } : {}),
    ...(outputFailureSource ? { outputFailureSource } : {}),
    ...(outputToolCalls !== null ? { outputToolCalls } : {}),
    ...(nativeCompletenessState !== null ? { nativeCompletenessState } : {}),
    ...(toolProtocolReason ? { toolProtocolReason } : {}),
    ...(value.toolErrorEarlyStop === true ? { toolErrorEarlyStop: true } : {}),
    ...(emptyResponseReason ? { emptyResponseReason } : {}),
    ...(nativeTextBytes !== null ? { nativeTextBytes } : {}),
    ...(nativeShareableTextBytes !== null ? { nativeShareableTextBytes } : {}),
    ...(nativeThoughtBytes !== null ? { nativeThoughtBytes } : {}),
    ...(nativeResponseRevisions !== null ? { nativeResponseRevisions } : {}),
    ...(typeof value.nativeResponseIdentityVerified === 'boolean' ? { nativeResponseIdentityVerified: value.nativeResponseIdentityVerified } : {}),
    ...(nonMonotonicSite ? { nonMonotonicSite } : {}),
    ...(typeof value.sameResponseIdentity === 'boolean' ? { sameResponseIdentity: value.sameResponseIdentity } : {}),
    ...(snapshotPriorBytes !== null ? { snapshotPriorBytes } : {}),
    ...(snapshotNextBytes !== null ? { snapshotNextBytes } : {}),
    ...(snapshotCommonPrefixBytes !== null ? { snapshotCommonPrefixBytes } : {}),
    ...(publishedBytes !== null ? { publishedBytes } : {}),
    ...(toolCallCount !== null ? { toolCallCount } : {}),
    ...Object.fromEntries(['nativeThoughtsPresent', 'nativeStructuredOutputPresent', 'nativeRefusalPresent']
      .filter(key => typeof value[key] === 'boolean').map(key => [key, value[key]])),
    ...(upstreamMessage ? { upstreamMessage } : {}),
    ...(http2ResetCode !== null ? { http2ResetCode } : {}),
    ...(http2GoawayCode !== null ? { http2GoawayCode } : {}),
    ...(typeof value.http2GoawayReason === 'string' && KNOWN_GOAWAY_REASONS.has(value.http2GoawayReason) ? { http2GoawayReason: value.http2GoawayReason } : {}),
    ...(value.http2FailureScope === 'session' || value.http2FailureScope === 'stream' || value.http2FailureScope === 'connection' ? { http2FailureScope: value.http2FailureScope } : {}),
    ...(pingSentCount !== null ? { pingSentCount } : {}),
    ...(lastApplicationDataAgoMs !== null ? { lastApplicationDataAgoMs } : {}),
    ...(transportElapsedMs !== null ? { transportElapsedMs } : {}),
    ...(typeof value.connectionEndObserved === 'boolean' ? { connectionEndObserved: value.connectionEndObserved } : {}),
    ...(streamCloseCode !== null ? { streamCloseCode } : {}),
  };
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
