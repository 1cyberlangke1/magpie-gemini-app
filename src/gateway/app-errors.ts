// Shared gateway error payload construction (input: unknown thrown value; output: public error body).
import { QUOTA_DOWNGRADE_REASONS, quotaDowngradeCode, isExplicitQuotaFailure } from "./quota-failover.ts";

// Terminal operation failure after bounded provider recovery, never an input limit.
export const NO_OUTPUT_FAILURES = new Set(['NATIVE_STREAM_CLOSED_EARLY', 'NATIVE_TURN_TIMEOUT',
  'NATIVE_STREAM_RESET', 'NATIVE_CONNECTION_FAILED', 'NATIVE_STREAM_FAILED',
  'INCOMPLETE_NATIVE_RESPONSE', 'EMPTY_NATIVE_RESPONSE']);
export interface GatewayErrorView {
  code?: unknown;
  status?: unknown;
  param?: unknown;
  publicMessage?: unknown;
  previousErrorCode?: unknown;
  previousRequestId?: unknown;
  terminalNoOutput?: unknown;
  upstreamCode?: unknown;
  upstreamStatus?: unknown;
  toolProtocolReason?: unknown;
  nativeEvidence?: { downgradeReason?: unknown; toolProtocolReason?: unknown } | null | undefined;
  [key: string]: unknown;
}

export interface ErrorPayloadBody {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string;
    terminal?: boolean | undefined;
    retryable?: boolean | undefined;
    client_action?: string | undefined;
    upstream_code?: unknown;
    upstream_status?: unknown;
    previous_code?: string | undefined;
    previous_request_id?: string | undefined;
    quota_fallback?: boolean | undefined;
    quota_reason?: unknown;
    tool_protocol_reason?: string | undefined;
  };
}

export function errorPayload(errorInput: unknown): ErrorPayloadBody {
  const error = errorInput as GatewayErrorView | null | undefined;
  const code =
    typeof error?.code === "string" && /^[A-Z0-9_]{1,80}$/.test(error.code)
      ? error.code
      : "INTERNAL_ERROR";
  const reason = error?.nativeEvidence?.downgradeReason;
  const quotaReason = isExplicitQuotaFailure(error) && quotaDowngradeCode(reason) === code
    ? (QUOTA_DOWNGRADE_REASONS as Record<string, unknown>)[reason as string] : null;
  const previousCode = typeof error?.previousErrorCode === "string" && /^[A-Z0-9_]{1,80}$/.test(error.previousErrorCode) ? error.previousErrorCode : null;
  const previousRequestId = typeof error?.previousRequestId === "string" && /^req_[A-Za-z0-9_-]{1,80}$/.test(error.previousRequestId) ? error.previousRequestId : null;
  const toolReason = error?.nativeEvidence?.toolProtocolReason ?? error?.toolProtocolReason;
  const toolProtocolReason = (code === 'MALFORMED_TOOL_CALL' || previousCode === 'MALFORMED_TOOL_CALL') &&
    ['opening_fence', 'closing_fence', 'hallucinated_caller_result'].includes(toolReason as string) ? toolReason as string : null;
  const terminal = code === 'GENERATION_FAILED' && error?.terminalNoOutput === true;
  const param =
    typeof error?.param === "string" &&
    /^[A-Za-z0-9_.\[\]-]{1,160}$/.test(error.param)
      ? error.param
      : null;
  const statusValue = typeof error?.status === 'number' ? error.status : undefined;
  return {
    error: {
      message: terminal ? 'Generation ended without output. Gateway recovery is exhausted; this turn has failed.'
        : code === 'MALFORMED_TOOL_CALL' && toolProtocolReason === 'hallucinated_caller_result' ? `${code}: upstream emitted a synthetic caller tool result marker. No tool call was released.`
        : code === 'MALFORMED_TOOL_CALL' && toolProtocolReason ? `${code}: invalid ${toolProtocolReason} layout. No tool call was released.`
        : code === 'UNSUPPORTED_PARAMETER' && param ? `UNSUPPORTED_PARAMETER: ${param}`
        : code === 'UNSUPPORTED_MODEL' ? (typeof error?.publicMessage === 'string' && error.publicMessage.length > 0 ? `${code}: ${error.publicMessage}` : 'UNSUPPORTED_MODEL: supported models are gemini-neon, gemini-carbon, gemini-hydrogen, gemini-flash-lite (alias: gemini-argon -> gemini-neon)')
        : code === 'NATIVE_UPSTREAM_UNAVAILABLE' ? 'NATIVE_UPSTREAM_UNAVAILABLE: upstream Google service temporarily unavailable (HTTP 503 / gRPC UNAVAILABLE)'
        : code === 'SERVER_SHUTDOWN' ? 'SERVER_SHUTDOWN: gateway is restarting; retry the request'
        : code === 'IMAGE_COUNT_EXCEEDED' ? 'IMAGE_COUNT_EXCEEDED: Request exceeds the context window image/media attachment limit (context_length_exceeded). Reduce attached files or compact conversation history, or raise maxRequestImages in gateway settings.'
        : code === 'IMAGES_TOO_LARGE' ? 'IMAGES_TOO_LARGE: Request exceeds the context window image/media payload limit (context_length_exceeded). Reduce attached files or compact conversation history.'
        : code === 'PROMPT_TOO_LARGE' ? 'PROMPT_TOO_LARGE: Request exceeds the context window limit (context_length_exceeded). Compact conversation history or reduce prompt size.'
        : code === 'PROMPT_SIZE_LIMIT' ? 'PROMPT_SIZE_LIMIT: Request exceeds the context window prompt size limit (context_length_exceeded). Compact conversation history or raise maxPromptBytes in gateway settings.'
        : code === 'REQUEST_TOO_LARGE' ? 'REQUEST_TOO_LARGE: Request exceeds the context window payload limit (context_length_exceeded). Compact conversation history or reduce request size.'
        : code === 'NATIVE_YOUTUBE_DISABLED' ? 'NATIVE_YOUTUBE_DISABLED: Native YouTube analysis is disabled in gateway settings. Enable nativeYoutubeEnabled in Admin Settings, set GATEWAY_NATIVE_YOUTUBE=1, or run gemini-gateway native-youtube on.'
        : code === 'NATIVE_YOUTUBE_URL_REQUIRED' ? 'NATIVE_YOUTUBE_URL_REQUIRED: native_youtube requests must include a public YouTube video URL (youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/..., or youtube.com/live/...).'
        : typeof error?.publicMessage === 'string' && error.publicMessage.length > 0 ? `${code}: ${error.publicMessage}`
        : code,
      type:
        terminal ? "server_error" : statusValue === 401
          ? "authentication_error"
          : statusValue === 429 ? "rate_limit_error"
          : statusValue !== undefined && statusValue < 500
            ? "invalid_request_error"
            : "server_error",
      param,
      code,
      ...(terminal ? { terminal: true, retryable: false, client_action: 'stop_turn',
        upstream_code: error.upstreamCode, upstream_status: error.upstreamStatus } : {}),
      ...(previousCode ? { previous_code: previousCode } : {}),
      ...(previousRequestId ? { previous_request_id: previousRequestId } : {}),
      ...(quotaReason ? { quota_fallback: true, quota_reason: quotaReason } : {}),
      ...(toolProtocolReason ? { tool_protocol_reason: toolProtocolReason } : {}),
    },
  };
}

export function errorFieldOf(error: unknown, key: string): unknown {
  return typeof error === 'object' && error !== null ? (error as Record<string, unknown>)[key] : undefined;
}

export function errorStatusOf(error: unknown): number {
  const status = errorFieldOf(error, 'status');
  return Number.isInteger(status) && (status as number) >= 400 && (status as number) <= 599 ? (status as number) : 502;
}
