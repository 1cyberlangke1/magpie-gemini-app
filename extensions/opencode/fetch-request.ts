import { TOOL_ERRORS } from '../../src/gateway/automatic-recovery.ts';
import { extractSafeUpstreamMessage } from '../../src/gateway/native-evidence.ts';
import {
  formatUnsupportedNativeToolGuidance,
  isUnsupportedNativeToolCode,
  normalizeNativeToolReportReason,
} from '../../src/gateway/native-tool-guidance.ts';
import { formatQuotaAuthRejectedGuidance, formatQuotaResetDisplay } from '../../src/gateway/quota.ts';
import { QUOTA_DOWNGRADE_REASONS, quotaDowngradeCode } from '../../src/gateway/quota-failover.ts';
import { REASONING_EFFORT_LEVELS, isSynchronousThinkingLevel } from '../../src/openai-contract.ts';

// 输入：fetch 桥接请求体；输出：Chat 形态的记录视图；预期：字段按需读取且不改原对象。
export type ChatBodyRecord = Record<string, unknown>;

// 输入：上游错误任意值；输出：可安全读取 code/status/message 的视图；预期：非对象值视为空视图。
export interface CodedErrorView {
  code?: unknown;
  status?: unknown;
  message?: unknown;
  param?: unknown;
  nativeToolTurn?: unknown;
  nativeToolReportReason?: unknown;
  recoveryExhausted?: unknown;
  providerAttempts?: unknown;
  retryAfterSeconds?: unknown;
  resetAt?: unknown;
  toolProtocolReason?: unknown;
  nativeEvidence?: { toolProtocolReason?: unknown; downgradeReason?: unknown } | null;
}

// 输入：任意错误值；输出：CodedErrorView；预期：不抛错、非对象返回空对象。
export function codedErrorView(error: unknown): CodedErrorView {
  return error && typeof error === 'object' ? error : {};
}

const NON_RETRYABLE_ERROR_CODES = new Set([
  'NATIVE_PRECONDITION_REQUIRED',
  'MODEL_DOWNGRADE_REJECTED',
  'NATIVE_RESPONSE_REFUSED',
  'NATIVE_ASYNC_RESPONSE_UNSUPPORTED',
  'NATIVE_DEEP_THINK_UNSUPPORTED',
  'UNSUPPORTED_NATIVE_TOOL_REPORT',
  'UNSUPPORTED_NATIVE_TOOL_EVENT',
  'OAUTH_LOGGED_OUT',
  'OAUTH_REFRESH_FAILED',
  'OAUTH_ACCOUNT_CHANGED',
]);

const QUOTA_RATE_LIMIT_CODES = new Set([
  'NATIVE_QUOTA_EXHAUSTED',
  'NATIVE_QUOTA_INSUFFICIENT',
  'NATIVE_RATE_LIMITED',
]);

function formatDurationShort(seconds: number): string {
  const clamped = Math.max(1, Math.ceil(seconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hours > 0 && minutes > 0) return `${String(hours)}h ${String(minutes)}m`;
  if (hours > 0) return `${String(hours)}h`;
  if (minutes > 0) return `${String(minutes)}m`;
  return `${String(secs)}s`;
}

function resolveRetryAfterInfo(
  error: unknown,
  nowMs: number = Date.now(),
): { retryAfterSeconds: number; resetAt: string; resetEpochSeconds: number } | null {
  const view = codedErrorView(error);
  if (typeof view.resetAt === 'string' && view.resetAt.trim()) {
    const parsedMs = Date.parse(view.resetAt);
    if (Number.isFinite(parsedMs) && parsedMs > nowMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((parsedMs - nowMs) / 1000));
      return {
        retryAfterSeconds,
        resetAt: new Date(parsedMs).toISOString(),
        resetEpochSeconds: Math.ceil(parsedMs / 1000),
      };
    }
  }
  if (typeof view.retryAfterSeconds === 'number' && Number.isFinite(view.retryAfterSeconds) && view.retryAfterSeconds > 0) {
    const retryAfterSeconds = Math.max(1, Math.ceil(view.retryAfterSeconds));
    const resetMs = nowMs + retryAfterSeconds * 1000;
    return {
      retryAfterSeconds,
      resetAt: new Date(resetMs).toISOString(),
      resetEpochSeconds: Math.ceil(resetMs / 1000),
    };
  }
  return null;
}

const TOOL_JSON_REASONS = new Set([
  'multiple_root_values',
  'raw_newline_in_string',
  'control_char_in_string',
  'invalid_escape',
  'unexpected_token_after_string',
  'trailing_comma',
  'unterminated_json',
  'duplicate_key',
  'limit_exceeded',
  'invalid_syntax',
  'hallucinated_caller_result',
]);

function explainOpenCodeError(code: string, view: CodedErrorView): string | null {
  switch (code) {
    case 'NATIVE_QUOTA_INSUFFICIENT':
      return 'Google rejected this request because the account does not have enough quota for the requested model or tier.';
    case 'NATIVE_QUOTA_EXHAUSTED':
      return 'Google quota for this account is exhausted; wait for reset or switch accounts.';
    case 'NATIVE_RATE_LIMITED':
    case 'RATE_LIMITED':
      return 'Google temporarily rate-limited this account; wait a moment before retrying.';
    case 'NATIVE_RESPONSE_REFUSED':
      return 'Google refused to answer this request.';
    case 'NATIVE_TURN_TIMEOUT':
    case 'REQUEST_DEADLINE':
      return 'Google did not finish the response before the request deadline.';
    case 'EMPTY_NATIVE_RESPONSE':
      return 'Google returned an empty response with no text or tool calls.';
    case 'INCOMPLETE_NATIVE_RESPONSE':
      return 'Google ended the stream before completing the response.';
    case 'NATIVE_SOFT_ERROR_RESPONSE':
      return 'Google returned a soft error response instead of model output.';
    case 'NATIVE_UPSTREAM_UNAVAILABLE':
      return 'Google Gemini upstream is temporarily unavailable.';
    default:
      break;
  }
  if (TOOL_ERRORS.has(code)) {
    const rawReason = view.toolProtocolReason ?? view.nativeEvidence?.toolProtocolReason;
    if (typeof rawReason === 'string' && TOOL_JSON_REASONS.has(rawReason)) {
      return `Model emitted a malformed or disallowed tool call (${rawReason}) and automatic recovery could not repair it.`;
    }
    return 'Model violated the tool-call protocol and automatic recovery could not repair it.';
  }
  return null;
}

// 输入：错误码、错误对象与可选上游安全消息；输出：面向 OpenCode/Magpie 的可读错误信息。
export function formatOpenCodeErrorMessage(
  code: string,
  error: unknown,
  upstreamMessage: string | null = extractSafeUpstreamMessage(error, { singleLine: true }),
): string {
  const view = codedErrorView(error);
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    return `[${code}] Google rejected this request as a precondition failure${upstreamMessage ? ` (upstream: ${upstreamMessage})` : ''}. Try gemini-app/gemini-auto to check whether an explicit model mode is restricted, or if native Gemini Terms of Service have not been accepted, run /connect again (with GEMINI_OPENCODE_ACCEPT_TERMS unset or 1) or accept terms in the official Gemini mobile app.`;
  }
  if (code === 'MODEL_DOWNGRADE_REJECTED') {
    return `[${code}] Google downgraded the requested model to Auto${upstreamMessage ? ` (upstream: ${upstreamMessage})` : ''}. Ensure Gemini History is enabled at https://myactivity.google.com/product/gemini (Google forces Auto when History is off), check account plan eligibility, or switch to gemini-app/gemini-auto.`;
  }
  if (isUnsupportedNativeToolCode(code)) {
    return `[${code}] ${formatUnsupportedNativeToolGuidance('opencode', {
      nativeToolTurn: view.nativeToolTurn === true,
      reportReason: view.nativeToolReportReason,
    })}`;
  }
  if (code === 'QUOTA_AUTH_REJECTED') {
    return `[${code}] ${formatQuotaAuthRejectedGuidance('/connect')}`;
  }
  const explained = explainOpenCodeError(code, view);
  const fallback = typeof view.message === 'string' && view.message.trim() ? view.message.trim() : '';
  const detail = explained || (fallback && fallback !== code ? fallback : '');
  let baseMessage: string;
  if (detail) {
    const withCode = detail.startsWith(`[${code}]`) ? detail : `[${code}] ${detail}`;
    baseMessage = upstreamMessage && !withCode.includes(upstreamMessage)
      ? `${withCode} (upstream: ${upstreamMessage})`
      : withCode;
  } else {
    baseMessage = upstreamMessage ? `[${code}] (upstream: ${upstreamMessage})` : `[${code}]`;
  }
  if (QUOTA_RATE_LIMIT_CODES.has(code)) {
    const retryInfo = resolveRetryAfterInfo(error);
    if (retryInfo) {
      const localHint = formatQuotaResetDisplay(retryInfo.resetAt).trim();
      return `${baseMessage} Quota resets at ${retryInfo.resetAt} (in ~${formatDurationShort(retryInfo.retryAfterSeconds)}).${localHint ? ` ${localHint}.` : ''}`;
    }
  }
  return baseMessage;
}

const MAGPIE_EFFORT_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  off: 'none',
  max: 'xhigh',
});

// 将 Magpie 请求头 x-magpie-effort（含 off/max 别名）与大小写变体规范化到 reasoning_effort。
export function applyReasoningEffortInput(rawBody: ChatBodyRecord, magpieEffort: string): void {
  if (typeof rawBody.reasoning_effort === 'string') {
    const normalized = rawBody.reasoning_effort.trim().toLowerCase();
    if (Object.hasOwn(MAGPIE_EFFORT_ALIASES, normalized)) {
      rawBody.reasoning_effort = MAGPIE_EFFORT_ALIASES[normalized];
    } else if (Object.hasOwn(REASONING_EFFORT_LEVELS, normalized)) {
      rawBody.reasoning_effort = normalized;
    }
  }
  if (typeof rawBody.reasoningEffort === 'string') {
    const normalized = rawBody.reasoningEffort.trim().toLowerCase();
    const mapped = Object.hasOwn(MAGPIE_EFFORT_ALIASES, normalized)
      ? (MAGPIE_EFFORT_ALIASES[normalized] as string)
      : normalized;
    if (typeof rawBody.reasoning_effort !== 'string' || !rawBody.reasoning_effort.trim()) {
      rawBody.reasoning_effort = mapped;
    }
    delete rawBody.reasoningEffort;
  }
  const reasoningObj = rawBody.reasoning;
  if (reasoningObj && typeof reasoningObj === 'object' && !Array.isArray(reasoningObj)) {
    const rec = reasoningObj as Record<string, unknown>;
    if (typeof rec.effort === 'string') {
      const normalized = rec.effort.trim().toLowerCase();
      if (Object.hasOwn(MAGPIE_EFFORT_ALIASES, normalized)) {
        rec.effort = MAGPIE_EFFORT_ALIASES[normalized];
      } else if (Object.hasOwn(REASONING_EFFORT_LEVELS, normalized)) {
        rec.effort = normalized;
      }
    }
  }
  const rawHeaderEffort = typeof magpieEffort === 'string' ? magpieEffort.trim().toLowerCase() : '';
  const effort = Object.hasOwn(MAGPIE_EFFORT_ALIASES, rawHeaderEffort)
    ? (MAGPIE_EFFORT_ALIASES[rawHeaderEffort] as string)
    : rawHeaderEffort;
  if (effort) {
    if (!Object.hasOwn(REASONING_EFFORT_LEVELS, effort)) {
      throw Object.assign(new Error('Invalid reasoning effort'), {
        code: 'INVALID_REASONING_EFFORT',
        status: 400,
      });
    }
    rawBody.reasoning_effort = effort;
    if (reasoningObj && typeof reasoningObj === 'object' && !Array.isArray(reasoningObj)) {
      delete (reasoningObj as Record<string, unknown>).effort;
    }
    if (isSynchronousThinkingLevel(rawBody.thinking_level)) {
      delete rawBody.thinking_level;
    }
  }
}

// 输入：任意错误值；输出：OpenAI 风格 JSON 错误响应；预期：状态码按错误码映射且不泄露不安全正文。
export function jsonErrorResponse(error: unknown): Response {
  const view = codedErrorView(error);
  const code = typeof view.code === 'string' && view.code ? view.code : 'UPSTREAM_ERROR';
  // Standalone OpenCode bridge maps deterministic precondition failures to 412 and
  // unsupported native-tool rejections to 422 so AI SDK does not waste retries on 5xx.
  const status = code === 'NATIVE_PRECONDITION_REQUIRED'
    ? 412
    : isUnsupportedNativeToolCode(code)
      ? 422
      : Number.isInteger(view.status) && (view.status as number) >= 400 && (view.status as number) < 600
        ? (view.status as number)
        : code === 'NATIVE_PERMISSION_OR_AUTH' ||
            code === 'OAUTH_REFRESH_FAILED' ||
            code === 'OAUTH_LOGGED_OUT' ||
            code === 'OAUTH_ACCOUNT_CHANGED'
          ? 401
          : code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'NATIVE_QUOTA_INSUFFICIENT'
            ? 429
            : 502;
  const type = status === 429
    ? 'rate_limit_error'
    : status === 401 || status === 403
      ? 'authentication_error'
      : status >= 500
        ? 'server_error'
        : 'invalid_request_error';
  const reason = view.nativeEvidence?.downgradeReason;
  const quotaReason =
    status === 429 &&
    (code === 'NATIVE_QUOTA_EXHAUSTED' || code === 'NATIVE_QUOTA_INSUFFICIENT') &&
    quotaDowngradeCode(reason) === code &&
    typeof reason === 'number'
      ? (QUOTA_DOWNGRADE_REASONS as Record<number, string>)[reason] ?? null
      : null;
  const message = formatOpenCodeErrorMessage(code, error);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (status === 413 || NON_RETRYABLE_ERROR_CODES.has(code) || view.recoveryExhausted === true) {
    headers['x-should-retry'] = 'false';
  }
  if (status === 429) {
    const retryInfo = resolveRetryAfterInfo(error);
    if (retryInfo) {
      headers['retry-after'] = String(retryInfo.retryAfterSeconds);
      headers['x-ratelimit-reset'] = String(retryInfo.resetEpochSeconds);
    }
  }
  if (typeof view.providerAttempts === 'number' && Number.isSafeInteger(view.providerAttempts) && view.providerAttempts > 0) {
    headers['x-gemini-provider-attempts'] = String(view.providerAttempts);
  }
  const nativeToolReportReason =
    code === 'UNSUPPORTED_NATIVE_TOOL_REPORT'
      ? normalizeNativeToolReportReason(view.nativeToolReportReason)
      : null;
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        code,
        param: view.param ?? null,
        ...(quotaReason ? { quota_reason: quotaReason } : {}),
        ...(nativeToolReportReason ? { native_tool_report_reason: nativeToolReportReason } : {}),
      },
    }),
    {
      status,
      headers,
    },
  );
}

function measureMessageChars(rawMessage: unknown): number {
  const m = rawMessage as { content?: unknown; tool_calls?: unknown } | null;
  let total = 0;
  if (typeof m?.content === 'string') total += Buffer.byteLength(m.content, 'utf8');
  else if (Array.isArray(m?.content)) {
    for (const rawPart of m.content as unknown[]) {
      const p = rawPart as { text?: unknown } | null;
      if (typeof p?.text === 'string') total += Buffer.byteLength(p.text, 'utf8');
    }
  }
  if (Array.isArray(m?.tool_calls)) {
    total += Buffer.byteLength(JSON.stringify(m.tool_calls), 'utf8');
  }
  return total;
}

// 输入：Chat 请求体；输出：文本与工具调用的 UTF-8 字节数估算；预期：非数组字段按 0 计。
export function measurePromptChars(payload: ChatBodyRecord): number {
  if (!Array.isArray(payload.messages)) return 0;
  let total = 0;
  for (const rawMessage of payload.messages as unknown[]) {
    total += measureMessageChars(rawMessage);
  }
  if (Array.isArray(payload.tools) && payload.tools.length) {
    total += Buffer.byteLength(JSON.stringify(payload.tools), 'utf8');
  }
  return total;
}

// 输入：Chat 请求体与前缀缓存命中的最后一条助手消息下标；输出：与 measurePromptChars 同口径的已缓存字节数；预期：不超过总 prompt 字节数。
export function measureCachedPromptChars(payload: ChatBodyRecord, lastAssistantIdx: number): number {
  if (!Array.isArray(payload.messages) || !Number.isInteger(lastAssistantIdx) || lastAssistantIdx < 0) return 0;
  const end = Math.min(lastAssistantIdx, payload.messages.length - 1);
  let total = 0;
  for (let i = 0; i <= end; i++) {
    total += measureMessageChars(payload.messages[i]);
  }
  if (Array.isArray(payload.tools) && payload.tools.length) {
    total += Buffer.byteLength(JSON.stringify(payload.tools), 'utf8');
  }
  return total;
}

// 输入：fetch 输入与 init；输出：解析后的 JSON 值；预期：无 JSON body 时抛 INVALID_JSON。
export async function readRequestJson(input: string | URL | Request, init: RequestInit | undefined): Promise<unknown> {
  if (typeof init?.body === 'string') return JSON.parse(init.body);
  if (init?.body instanceof Uint8Array) {
    return JSON.parse(
      Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength).toString('utf8'),
    );
  }
  if (init?.body instanceof ArrayBuffer) return JSON.parse(Buffer.from(init.body).toString('utf8'));
  if (input instanceof Request) return await input.clone().json();
  throw Object.assign(new Error('Expected JSON request body'), { code: 'INVALID_JSON', status: 400 });
}

// 输入：fetch 输入；输出：请求 URL 字符串；预期：无法识别时返回空字符串。
export function getRequestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (typeof input.url === 'string') return input.url;
  return '';
}

// 输入：fetch 输入与 init；输出：指定请求头（不区分大小写，init.headers 定义时覆盖 Request.headers）；预期：缺失返回空字符串。
export function getRequestHeader(input: string | URL | Request, init: RequestInit | undefined, name: string): string {
  const wanted = name.toLowerCase();
  const read = (headers: unknown): string => {
    if (!headers) return '';
    if (headers instanceof Headers) return headers.get(wanted) ?? '';
    if (Array.isArray(headers)) {
      for (const entry of headers as unknown[]) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string' && entry[0].toLowerCase() === wanted) {
          return entry[1];
        }
      }
      return '';
    }
    if (typeof headers === 'object') {
      for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
        if (key.toLowerCase() === wanted && typeof value === 'string') return value;
      }
    }
    return '';
  };
  if (init?.headers !== undefined) return read(init.headers);
  if (input instanceof Request) return input.headers.get(wanted) ?? '';
  return '';
}

// 输入：fetch 输入与 init；输出：调用方 AbortSignal（若有）；预期：init.signal 优先。
export function getRequestSignal(input: string | URL | Request, init: RequestInit | undefined): AbortSignal | undefined {
  return init?.signal ?? (input instanceof Request ? input.signal : undefined);
}
