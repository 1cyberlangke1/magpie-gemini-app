import { decodeGrpcMessage, KNOWN_GOAWAY_REASONS } from "./native-evidence.ts";
/** Product-only native HTTP2 transport. No App, IPC, research ledger or retry.
 * Prompt tools finish one generation; caller results are new checked API turns.
 */
import http2 from "node:http2";
import type net from "node:net";
import crypto from "node:crypto";
import { buildConsumerToolInitial } from "../../native-wire/consumer-tool-codec.ts";
import {
  GrpcMessageReader,
} from "../../native-wire/robin-current.ts";
import {
  buildGzipTurnWire,
  buildTurnWire,
  DEFAULT_HTTP2_PING_TIMEOUT_MS,
  NATIVE_ORIGIN,
  NATIVE_RPC,
  NATIVE_COMPATIBILITY_VERSION,
  resolveConnectTimeoutMs,
  resolveHttp2PingIntervalMs,
  resolveRequestGzip,
} from './native-transport-wire.ts';
export { DEFAULT_HTTP2_PING_INTERVAL_MS, DEFAULT_HTTP2_PING_TIMEOUT_MS, MAX_HTTP2_PING_INTERVAL_MS, MIN_HTTP2_PING_INTERVAL_MS, HTTP2_PING_INTERVAL_ENV, parseHttp2PingIntervalEnv, resolveHttp2PingIntervalMs, MIN_CONNECT_ATTEMPT_TIMEOUT_MS, NATIVE_ORIGIN, NATIVE_RPC, NATIVE_COMPATIBILITY_VERSION, ensureConnectAttemptTimeout } from './native-transport-wire.ts';
import { fault } from "./oauth-client-defaults.ts";
import type { ConsumerToolInitialOptions } from "../../native-wire/consumer-tool-codec.ts";
import type tls from "node:tls";
import { PROMPT_MAX_BYTES, temporaryChatForMode } from "../openai-contract.ts";
import { bestEffort, observeNative } from '../best-effort.ts';
import { NATIVE_RESPONSE_LIMITS as RESPONSE_LIMITS } from './native-response-limits.ts';
import { NativeTurnEventQueue } from './native-transport-queue.ts';
import { NativePingWatchdog } from './native-transport-ping.ts';
import type { NativeTransportEvent, NativeTransportEventIterator } from './native-transport-queue.ts';
import { buildGrpcRequestHeaders, closeHttp2SessionGracefully, connectHttp2 } from './outbound-proxy.ts';
import { isValidUnaryAccessToken } from './unary-grpc-transport.ts';
/** 输入：单条用户消息与生成选项；输出：事件迭代器与安全状态；行为：单次请求不重试。 */
export interface NativeTurnMessage {
  role: string;
  content: string;
  [key: string]: unknown;
}
const VALID_CLIENT_INSTANCE_ID_RE = /^[\x21-\x7e]{1,128}$/;

export function normalizeClientInstanceId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed && VALID_CLIENT_INSTANCE_ID_RE.test(trimmed) ? trimmed : null;
}

export interface OpenDirectTurnOptions {
  messages?: NativeTurnMessage[] | undefined;
  images?: ConsumerToolInitialOptions['images'] | undefined;
  modeCategory?: number | null | undefined;
  thinkingLevel?: number | null | undefined;
  smartModelSelection?: boolean | undefined;
  temporaryChat?: boolean | undefined;
  continuation?: Buffer | undefined;
  timeoutMs?: number | undefined;
  connectTimeoutMs?: number | null | undefined;
  requestGzip?: boolean | null | undefined;
  pingIntervalMs?: number | undefined;
  pingTimeoutMs?: number | undefined;
  signal?: AbortSignal | null | undefined;
  allowNativeTools?: boolean | undefined;
  nativeToolMode?: string | null | undefined;
  videoAspectRatio?: string | undefined;
  videoFormat?: string | undefined;
  clientInstanceId?: string | null | undefined;
  emitHeaders?: boolean | undefined;
  diagnostic?: unknown;
  onHeaders?: (() => void) | undefined;
}
export interface OpenDirectTurnDeps {
  connect?: typeof connectHttp2 | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}
export type { NativeTransportEvent, NativeTransportEventIterator } from './native-transport-queue.ts';
export interface NativeTransportSafeStatus {
  httpStatus: number | null;
  grpcStatus: number | null;
  grpcMessage?: string;
  http2ResetCode?: number;
  http2GoawayCode?: number;
  http2GoawayReason?: string;
  http2FailureScope?: 'session' | 'stream' | 'connection';
  connectionEndObserved?: boolean;
  streamCloseCode?: number;
  pingSentCount: number;
  lastApplicationDataAgoMs: number;
  transportElapsedMs: number;
  ended: boolean;
  receivedBytes: number;
  requestBytes: number;
}
export interface NativeTransportTurn {
  events: AsyncIterable<NativeTransportEvent>;
  cancel: () => void;
  getSafeStatus: () => NativeTransportSafeStatus;
  [key: string]: unknown;
}
export function openDirectTurn(
  token: unknown,
  {
    messages,
    images = [],
    modeCategory = 3,
    thinkingLevel = 2,
    smartModelSelection = false,
    temporaryChat = temporaryChatForMode(modeCategory),
    continuation,
    timeoutMs = 180000,
    connectTimeoutMs,
    requestGzip,
    pingIntervalMs,
    pingTimeoutMs = DEFAULT_HTTP2_PING_TIMEOUT_MS,
    signal,
    allowNativeTools = false,
    nativeToolMode = null,
    videoAspectRatio = "16:9",
    videoFormat = "mp4",
    clientInstanceId,
    emitHeaders = false,
    diagnostic,
    onHeaders,
  }: OpenDirectTurnOptions = {},
  { connect = connectHttp2, env = process.env }: OpenDirectTurnDeps = {},
): NativeTransportTurn {
  if (!isValidUnaryAccessToken(token)) throw fault("NATIVE_CREDENTIAL_REQUIRED", 503);
  const firstMessage = Array.isArray(messages) ? messages[0] : undefined;
  if (
    !Array.isArray(messages) ||
    messages.length !== 1 ||
    !firstMessage ||
    firstMessage.role !== "user" ||
    typeof firstMessage.content !== "string" ||
    !firstMessage.content
  )
    throw fault("INVALID_NATIVE_INPUT");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000)
    throw fault("INVALID_TIMEOUT");
  const resolvedConnectTimeoutMs = resolveConnectTimeoutMs(connectTimeoutMs, env);
  const resolvedRequestGzip = resolveRequestGzip(requestGzip, env);
  // Resolved lazily so the transport keeps a single keepalive policy source while
  // callers (and tests) may still pass an explicit cadence.
  const resolvedPingIntervalMs = pingIntervalMs === undefined ? resolveHttp2PingIntervalMs(env) : pingIntervalMs;
  if (signal?.aborted) throw fault("REQUEST_CANCELLED", 499);
  const text = firstMessage.content;
  if (Buffer.byteLength(text, "utf8") > PROMPT_MAX_BYTES) throw fault("PROMPT_TOO_LARGE", 413);
  const textBytes = Buffer.from(text, "utf8");
  const initial = buildConsumerToolInitial({
    userText: text,
    userTextBytes: textBytes,
    images,
    modeCategory,
    thinkingLevel,
    smartModelSelection,
    temporaryChat,
    continuation,
    allowNativeTools,
    nativeToolMode,
    videoAspectRatio,
    videoFormat,
    clientMetadata: {
      clientType: 21,
      languageCode: "en",
      interfaceLanguageCode: "en",
      clientVersion: NATIVE_COMPATIBILITY_VERSION,
      clientInstanceId: normalizeClientInstanceId(clientInstanceId) ?? crypto.randomUUID(),
      triggerType: 1,
      uiSource: 1,
    },
  }, { maxInputBytes: PROMPT_MAX_BYTES });
  const uncompressedWire = resolvedRequestGzip ? null : buildTurnWire(initial, textBytes);
  let requestBytes = uncompressedWire ? uncompressedWire.length : initial.length + textBytes.length;
  const note = (name: string, values?: Record<string, unknown>): void => { observeNative(diagnostic, 'event', name, values); };
  note('transport_open', { mode: modeCategory, thinking: thinkingLevel, timeoutMs, connectTimeoutMs: resolvedConnectTimeoutMs, requestGzip: resolvedRequestGzip, bytes: requestBytes });
  let client: http2.ClientHttp2Session | undefined,
    socket: net.Socket | tls.TLSSocket | null | undefined,
    connectionEnd: { rstCode: number } | null = null,
    streamCloseCode: number | null = null,
    request: http2.ClientHttp2Stream | undefined,
    ended = false,
    httpStatus: number | null = null,
    grpcStatus: number | null = null,
    grpcMessage: string | null = null,
    http2ResetCode: number | null = null,
    goawayCode: number | null = null,
    goawayReason: string | null = null,
    goawayUnprocessed = false,
    received = 0;
  const transportStartedAt = Date.now();
  let pingWatchdog: NativePingWatchdog | null = null;
  const reader = new GrpcMessageReader({ maxBytes: RESPONSE_LIMITS.frameBytes, maxDecodedBytes: RESPONSE_LIMITS.queuedBytes });
  const queue = new NativeTurnEventQueue(RESPONSE_LIMITS.queuedBytes, { onReturn: () => { cancel(); } });
  const detachSocketListeners = (): void => {
    const current = socket;
    socket = null;
    if (!current) return;
    bestEffort(() => { current.removeListener('end', socketEnd); });
    bestEffort(() => { current.removeListener('close', socketClose); });
  };
  const connectionEnded = (kind: string): void => {
    if (queue.closed || ended || connectionEnd) return;
    // Node's socketOnClose() locally closes unfinished streams with CANCEL.
    // Capture the code BEFORE that handler so its synthetic 8 is not peer RST evidence.
    const code = request?.rstCode;
    connectionEnd = { rstCode: typeof code === 'number' && Number.isInteger(code) ? code : 0 };
    note(`peer_connection_${kind}`, { rstCode: connectionEnd.rstCode });
    if (kind === 'close') detachSocketListeners();
  };
  const socketEnd = (): void => { connectionEnded('end'); };
  const socketClose = (): void => { connectionEnded('close'); };
  let sessionClosed = false;
  const closeSession = (): void => {
    if (sessionClosed) return;
    sessionClosed = true;
    closeHttp2SessionGracefully(client, () => { note('local_session_destroy'); });
  };
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  const clearConnectTimer = (): void => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };
  const releaseTimersAndListeners = (): void => {
    clearTimeout(timer);
    clearConnectTimer();
    pingWatchdog?.stop();
    signal?.removeEventListener("abort", abort);
    detachSocketListeners();
  };
  const stop = (): void => {
    releaseTimersAndListeners();
    note('local_stream_close', { requestedCode: ended ? 0 : 8, rstCode: request?.rstCode });
    bestEffort(() => {
      request?.close(ended ? http2.constants.NGHTTP2_NO_ERROR : http2.constants.NGHTTP2_CANCEL);
    });
    closeSession();
  };
  const push = (event: NativeTransportEvent): void => {
    if (queue.closed) return;
    if (!queue.push(event)) fail("NATIVE_RECEIVE_LIMIT");
  };
  const fail = (code: string, status: number = 502): void => {
    if (queue.closed || ended) return;
    note('transport_failure', { code });
    queue.fail(fault(code, status));
    stop();
  };
  const abort = (): void => { note('local_signal_abort'); fail("REQUEST_CANCELLED", 499); };
  const events: NativeTransportEventIterator = queue;
  const cancel = (): void => {
    if (queue.closed) return;
    queue.cancel(() => { if (!ended) note('local_cancel'); });
    stop();
  };
  const rejectPeerReset = (): boolean => {
    // Sample before our own stop()/cancel(); local cleanup must not become upstream evidence.
    if (queue.closed) return false;
    const code = request?.rstCode;
    if (typeof code !== 'number' || !Number.isInteger(code) || code <= 0 || code > 0xffffffff) return false;
    if (connectionEnd?.rstCode === 0) {
      streamCloseCode = code;
      fail("NATIVE_STREAM_CLOSED_EARLY");
      return true;
    }
    http2ResetCode = code;
    note('peer_reset', { rstCode: code });
    fail("NATIVE_STREAM_RESET");
    return true;
  };
  const status = (headers: Record<string, string | string[] | undefined>): void => {
    if (headers["grpc-message"] !== undefined)
      grpcMessage = decodeGrpcMessage(headers["grpc-message"]);
    if (headers[":status"] !== undefined)
      httpStatus = Number(headers[":status"]);
    if (headers["grpc-status"] !== undefined) {
      const rawStatus = Array.isArray(headers["grpc-status"])
        ? (headers["grpc-status"].length === 1 ? headers["grpc-status"][0] : undefined)
        : headers["grpc-status"];
      const trimmed = typeof rawStatus === "string" ? rawStatus.trim() : "";
      if (!/^\d{1,2}$/.test(trimmed)) { fail("NATIVE_INVALID_STATUS"); return; }
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 16) { fail("NATIVE_INVALID_STATUS"); return; }
      grpcStatus = parsed;
    }
    if (httpStatus === 429 || grpcStatus === 8) { fail("NATIVE_QUOTA_EXHAUSTED", 429); return; }
    const httpAuthRejected = httpStatus === 401 || httpStatus === 403;
    if (httpAuthRejected || grpcStatus === 7 || grpcStatus === 16) {
      fail(
        "NATIVE_PERMISSION_OR_AUTH",
        httpAuthRejected ? (httpStatus as number) : 403,
      );
      return;
    }
    if (httpStatus === 503) {
      if (grpcStatus !== null && grpcStatus !== 0 && grpcStatus !== 14) { fail("NATIVE_TURN_FAILED"); return; }
      fail("NATIVE_UPSTREAM_UNAVAILABLE", 503);
      return;
    }
    if (httpStatus !== null && httpStatus !== 200) { fail("NATIVE_HTTP_REJECTED"); return; }
  };
  const timer = setTimeout(() => { note('transport_deadline'); fail("NATIVE_TRANSPORT_TIMEOUT"); }, timeoutMs);
  timer.unref();
  if (resolvedConnectTimeoutMs > 0 && resolvedConnectTimeoutMs < timeoutMs) {
    connectTimer = setTimeout(() => {
      connectTimer = null;
      note('transport_connect_timeout', { connectTimeoutMs: resolvedConnectTimeoutMs });
      fail("NATIVE_CONNECTION_FAILED");
    }, resolvedConnectTimeoutMs);
    connectTimer.unref();
  }
  signal?.addEventListener("abort", abort, { once: true });
  const dispatchRequest = (wireToSend: Buffer, compressed: boolean): void => {
    if (queue.closed || ended || !client) return;
    requestBytes = wireToSend.length;
    const headers = buildGrpcRequestHeaders({ rpcPath: NATIVE_RPC, accessToken: token, timeoutMs });
    if (compressed) {
      headers["grpc-encoding"] = "gzip";
    }
    request = client.request(headers);
    request.on("response", headersRes => {
      clearConnectTimer();
      if (!queue.closed) pingWatchdog?.noteApplicationInbound();
      else pingWatchdog?.noteInbound();
      note('peer_headers', { httpStatus: Number(headersRes[':status']), grpcStatus: Number(headersRes['grpc-status']) });
      if (typeof onHeaders === 'function') bestEffort(() => { onHeaders(); });
      status(headersRes);
      if (emitHeaders && !queue.closed && httpStatus === 200) push({ type: 'headers', httpStatus });
    });
    request.on("trailers", headersRes => { pingWatchdog?.noteInbound(); note('peer_trailers', { grpcStatus: Number(headersRes['grpc-status']) }); status(headersRes); });
    request.on("error", () => {
      note('stream_error', { rstCode: request?.rstCode });
      if (!rejectPeerReset()) fail("NATIVE_STREAM_FAILED");
    });
    request.on("close", () => {
      note('stream_close', { rstCode: request?.rstCode });
      if (!ended && !queue.closed && !rejectPeerReset())
        fail("NATIVE_STREAM_CLOSED_EARLY");
    });
    request.on("data", (chunk) => {
      if (queue.closed) return;
      pingWatchdog?.noteApplicationInbound();
      note('peer_data', { bytes: chunk.length });
      try {
        received += chunk.length;
        if (received > RESPONSE_LIMITS.wireBytes) { fail("NATIVE_RECEIVE_LIMIT"); return; }
        for (const bytes of reader.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))) {
          observeNative(diagnostic, 'frame', bytes);
          push({ type: "frame", bytes });
        }
      } catch {
        fail("NATIVE_FRAME_REJECTED");
      }
    });
    request.on("end", () => {
      pingWatchdog?.noteInbound();
      note('stream_end', { rstCode: request?.rstCode });
      if (queue.closed) return;
      // Node may emit readable 'end' for RST_STREAM(CANCEL). That is not a successful end.
      if (rejectPeerReset()) return;
      try {
        reader.finish();
        push({ type: "end", httpStatus, grpcStatus });
        ended = true;
        queue.markEnded();
        releaseTimersAndListeners();
        closeSession();
      } catch {
        fail("NATIVE_FRAME_REJECTED");
      }
    });
    note('local_half_close', { bytes: requestBytes, compressed });
    request.end(wireToSend);
  };
  try {
    client = connect(NATIVE_ORIGIN);
    client.once("connect", () => { clearConnectTimer(); });
    try {
      socket = client.socket;
      socket.setKeepAlive(true, 15_000);
      socket.prependOnceListener('end', socketEnd);
      socket.prependOnceListener('close', socketClose);
    } catch {
      detachSocketListeners();
    }
    client.on("error", () => { fail("NATIVE_CONNECTION_FAILED"); });
    // Record GOAWAY unconditionally: Node forwards a non-zero session error code
    // into request.rstCode, so without this a session GOAWAY is indistinguishable
    // from a peer RST_STREAM on the admin surface.
    client.on("goaway", (code, lastStreamID, opaqueData) => {
      note('peer_goaway', { goawayCode: code });
      // A GOAWAY observed after this turn already settled is teardown noise, not
      // peer evidence for the recorded failure.
      if (queue.closed || ended) return;
      if (typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 0xffffffff) goawayCode = code;
      if (Number.isInteger(lastStreamID) && Number.isInteger(request?.id) && (request?.id as number) > lastStreamID) goawayUnprocessed = true;
      if (Buffer.isBuffer(opaqueData) && opaqueData.length > 0 && opaqueData.length <= 64) {
        const reason = opaqueData.toString("utf8");
        if (KNOWN_GOAWAY_REASONS.has(reason)) goawayReason = reason;
      }
    });
    pingWatchdog = new NativePingWatchdog(client, {
      intervalMs: resolvedPingIntervalMs,
      timeoutMs: pingTimeoutMs,
      isStopped: () => queue.closed || ended,
      onFailure: () => { note('transport_ping_timeout'); fail('NATIVE_CONNECTION_FAILED'); },
    });
    pingWatchdog.start();
    if (uncompressedWire) {
      dispatchRequest(uncompressedWire, false);
    } else {
      void buildGzipTurnWire(initial, textBytes).then(
        ({ wire: gzWire, compressed }) => {
          try {
            dispatchRequest(gzWire, compressed);
          } catch {
            fail("NATIVE_CONNECTION_FAILED");
          }
        },
        () => {
          fail("NATIVE_CONNECTION_FAILED");
        },
      );
    }
  } catch {
    fail("NATIVE_CONNECTION_FAILED");
  }
  return {
    events,
    cancel,
    getSafeStatus: () => {
      const now = Date.now();
      // Provenance: Node forwards a non-zero session GOAWAY code into request.rstCode,
      // and a GOAWAY(0) whose lastStreamID excludes our stream also fails it
      // (REFUSED_STREAM). Both are session-level, not per-stream resets.
      const sessionGoawayFailed = goawayCode !== null && (goawayCode !== 0 || goawayUnprocessed);
      const failureScope: 'session' | 'stream' | 'connection' | null =
        sessionGoawayFailed
          ? "session"
          : http2ResetCode !== null
            ? "stream"
            : streamCloseCode !== null || connectionEnd
              ? "connection"
              : null;
      const lastAppAt = pingWatchdog?.getLastApplicationInboundAt() ?? transportStartedAt;
      return {
        httpStatus,
        grpcStatus,
        ...(grpcMessage ? { grpcMessage } : {}),
        ...(http2ResetCode !== null ? { http2ResetCode } : {}),
        ...(goawayCode !== null ? { http2GoawayCode: goawayCode } : {}),
        ...(goawayReason ? { http2GoawayReason: goawayReason } : {}),
        ...(failureScope ? { http2FailureScope: failureScope } : {}),
        ...(connectionEnd ? { connectionEndObserved: true } : {}),
        ...(streamCloseCode !== null ? { streamCloseCode } : {}),
        pingSentCount: pingWatchdog?.getPingSentCount() ?? 0,
        lastApplicationDataAgoMs: Math.max(0, now - lastAppAt),
        transportElapsedMs: Math.max(0, now - transportStartedAt),
        ended,
        receivedBytes: received,
        requestBytes,
      };
    },
  };
}
