// Shared unary gRPC-over-HTTP/2 transport helpers (no retries or redirects).
import http2 from 'node:http2';
import { GrpcMessageReader, frameGrpcMessage } from '../../native-wire/robin-current.ts';
import { buildGrpcRequestHeaders, closeHttp2SessionGracefully, connectHttp2, resolveOutboundUserAgent } from './outbound-proxy.ts';
import { decodeGrpcMessage } from './native-evidence.ts';
import { fault } from './oauth-client-defaults.ts';
import { bestEffort } from '../best-effort.ts';

export const ROBIN_ORIGIN = 'https://robinfrontend-pa.googleapis.com';

export interface UnaryGrpcCallOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
}

export function isValidUnaryAccessToken(token: unknown): token is string {
  return typeof token === 'string' && token.length > 0 && token.length <= 65536 && !/\s/.test(token);
}

export function isValidUnaryTimeoutMs(timeoutMs: unknown): timeoutMs is number {
  return typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 15000;
}

export interface UnaryGrpcError extends Error {
  code: string;
  status: number;
}

export interface UnaryGrpcEvidence {
  httpStatus: number | null;
  grpcStatus: number | null;
}

export interface UnaryGrpcResult {
  payload: Buffer;
  observedAt: string;
  httpStatus: number | null;
  grpcStatus: number | null;
}

export type UnaryGrpcRawFailureKind =
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'CONNECTION_FAILED'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_FRAME'
  | 'MULTIPLE_FRAMES'
  | 'STREAM_ABORTED'
  | 'STREAM_FAILED'
  | 'STREAM_RESET'
  | 'STREAM_CLOSED_EARLY'
  | 'STATUS_REJECTED';

export interface UnaryGrpcRawOutcome {
  failure: UnaryGrpcRawFailureKind | null;
  cause?: unknown;
  httpStatus: number | null;
  grpcStatus: number | null;
  grpcMessage: string | null;
  invalidStatus: boolean;
  rstCode: number | null;
  frame: Buffer | null;
}

export interface SendUnaryGrpcRawOptions {
  origin: string;
  rpcPath: string;
  accessToken: string;
  payload: Buffer;
  timeoutMs: number;
  maxMessageBytes?: number | undefined;
  maxRawBytes?: number | undefined;
  signal?: AbortSignal | null | undefined;
  connect?: typeof connectHttp2 | undefined;
  userAgent?: string | undefined;
  failFastStatus?: boolean | undefined;
  settleOnClose?: boolean | undefined;
  gracefulClose?: boolean | undefined;
  watchSocketEarlyClose?: boolean | undefined;
}

const DEFAULT_MAX_GRPC_MESSAGE_BYTES = 512 * 1024;
const DEFAULT_MAX_RAW_RESPONSE_BYTES = 1024 * 1024;

/** Low-level bounded unary gRPC-over-HTTP/2 call with idempotent settlement and cleanup. */
export function sendUnaryGrpcRaw({
  origin,
  rpcPath,
  accessToken,
  payload,
  timeoutMs,
  maxMessageBytes = DEFAULT_MAX_GRPC_MESSAGE_BYTES,
  maxRawBytes = DEFAULT_MAX_RAW_RESPONSE_BYTES,
  signal,
  connect = connectHttp2,
  userAgent = resolveOutboundUserAgent(),
  failFastStatus = false,
  settleOnClose = false,
  gracefulClose = false,
  watchSocketEarlyClose = false,
}: SendUnaryGrpcRawOptions): Promise<UnaryGrpcRawOutcome> {
  return new Promise((resolve) => {
    let client: http2.ClientHttp2Session | undefined;
    let request: http2.ClientHttp2Stream | undefined;
    let settled = false;
    let httpStatus: number | null = null;
    let grpcStatus: number | null = null;
    let grpcMessage: string | null = null;
    let invalidStatus = false;
    let rstCode: number | null = null;
    let transportClosedEarly = false;
    let receivedBytes = 0;
    let frameCount = 0;
    let firstFrame: Buffer | null = null;
    let ended = false;
    const reader = new GrpcMessageReader({ maxBytes: maxMessageBytes });
    let timer: ReturnType<typeof setTimeout> | null = null;
    type CloseWatchableSocket = { prependOnceListener?: unknown; removeListener?: unknown };
    let watchedSocket: CloseWatchableSocket | null = null;
    const onSocketClose = (): void => { if (!settled) transportClosedEarly = true; };
    const onClientConnect = (_session: unknown, socket: CloseWatchableSocket): void => { watchSocket(socket); };

    const finish = (failure: UnaryGrpcRawFailureKind | null, cause?: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (watchedSocket && typeof watchedSocket.removeListener === 'function') {
        const currentSocket = watchedSocket;
        watchedSocket = null;
        bestEffort(() => {
          (currentSocket.removeListener as (event: string, listener: () => void) => void)('close', onSocketClose);
        });
      }
      if (watchSocketEarlyClose && client) {
        bestEffort(() => { client?.removeListener('connect', onClientConnect); });
      }
      bestEffort(() => {
        if (gracefulClose) {
          request?.close(failure ? http2.constants.NGHTTP2_CANCEL : http2.constants.NGHTTP2_NO_ERROR);
        } else {
          request?.close();
        }
      });
      const session = client;
      if (session) {
        if (gracefulClose) {
          closeHttp2SessionGracefully(session);
        } else {
          bestEffort(() => { session.destroy(); });
        }
      }
      resolve({
        failure,
        ...(cause !== undefined ? { cause } : {}),
        httpStatus,
        grpcStatus,
        grpcMessage,
        invalidStatus,
        rstCode,
        frame: firstFrame,
      });
    };

    const onAbort = (): void => { finish('CANCELLED'); };

    const watchSocket = (socket: CloseWatchableSocket | null | undefined): void => {
      if (!watchSocketEarlyClose || !socket || socket === watchedSocket || typeof socket.prependOnceListener !== 'function') return;
      watchedSocket = socket;
      (socket.prependOnceListener as (event: string, listener: () => void) => void)('close', onSocketClose);
    };

    const checkReset = (): boolean => {
      if (transportClosedEarly) {
        finish('STREAM_CLOSED_EARLY');
        return true;
      }
      const code = request?.rstCode;
      if (typeof code === 'number' && Number.isInteger(code) && code > 0) {
        rstCode = code;
        finish('STREAM_RESET');
        return true;
      }
      return false;
    };

    const onHeaders = (headers: Record<string, string | string[] | undefined>): void => {
      if (settled) return;
      if (headers['grpc-message'] !== undefined) {
        grpcMessage = decodeGrpcMessage(String(headers['grpc-message']));
      }
      if (headers[':status'] !== undefined) {
        const parsed = Number(headers[':status']);
        if (Number.isInteger(parsed)) httpStatus = parsed;
        else invalidStatus = true;
        if (failFastStatus && (invalidStatus || httpStatus !== 200)) {
          finish('STATUS_REJECTED');
          return;
        }
      }
      if (headers['grpc-status'] !== undefined) {
        const raw = String(headers['grpc-status']);
        if (/^\d{1,2}$/.test(raw) && Number(raw) <= 16) grpcStatus = Number(raw);
        else invalidStatus = true;
        if (failFastStatus && (invalidStatus || grpcStatus !== 0)) {
          finish('STATUS_REJECTED');
          return;
        }
      }
    };

    const finalizeStream = (): void => {
      if (settled || checkReset()) return;
      try {
        reader.finish();
      } catch (err) {
        finish('INVALID_FRAME', err);
        return;
      }
      finish(null);
    };

    if (signal?.aborted) { finish('CANCELLED'); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => { finish('TIMEOUT'); }, timeoutMs);

    try {
      client = connect(origin);
      watchSocket(client.socket);
      if (watchSocketEarlyClose) {
        client.once('connect', onClientConnect);
      }
      client.on('error', (err) => { finish('CONNECTION_FAILED', err); });
      if (settleOnClose) {
        client.on('close', () => {
          if (!settled && !ended && !checkReset()) finish('STREAM_CLOSED_EARLY');
        });
      }
      request = client.request(buildGrpcRequestHeaders({ rpcPath, accessToken, timeoutMs, userAgent }));
      request.on('response', onHeaders);
      request.on('trailers', onHeaders);
      request.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        receivedBytes += buf.length;
        if (receivedBytes > maxRawBytes) {
          finish('RESPONSE_TOO_LARGE');
          return;
        }
        try {
          for (const frame of reader.push(buf)) {
            frameCount++;
            if (frameCount > 1) {
              finish('MULTIPLE_FRAMES');
              return;
            }
            firstFrame = frame;
          }
        } catch (err) {
          finish('INVALID_FRAME', err);
        }
      });
      request.on('aborted', () => { if (!settled && !checkReset()) finish('STREAM_ABORTED'); });
      request.on('error', (err) => { if (!settled && !checkReset()) finish('STREAM_FAILED', err); });
      request.on('end', () => {
        ended = true;
        if (!settleOnClose) finalizeStream();
      });
      request.on('close', () => {
        if (settled || checkReset()) return;
        if (settleOnClose && ended) finalizeStream();
        else finish('STREAM_CLOSED_EARLY');
      });
      request.end(frameGrpcMessage(payload));
    } catch (err) {
      finish('CONNECTION_FAILED', err);
    }
  });
}

/** Map a raw unary gRPC outcome into a coded `{ suffix, status }` failure, or null when valid. */
export function classifyUnaryGrpcOutcome(
  outcome: UnaryGrpcRawOutcome,
): { suffix: string; status: number } | null {
  switch (outcome.failure) {
    case 'CANCELLED': return { suffix: 'CANCELLED', status: 499 };
    case 'TIMEOUT': return { suffix: 'TIMEOUT', status: 504 };
    case 'CONNECTION_FAILED': return { suffix: 'CONNECTION_FAILED', status: 502 };
    case 'RESPONSE_TOO_LARGE': return { suffix: 'RESPONSE_TOO_LARGE', status: 502 };
    case 'INVALID_FRAME':
    case 'MULTIPLE_FRAMES': return { suffix: 'INVALID_RESPONSE', status: 502 };
    case 'STREAM_RESET': return { suffix: 'STREAM_RESET', status: 502 };
    case 'STREAM_FAILED':
    case 'STREAM_ABORTED': return { suffix: 'STREAM_FAILED', status: 502 };
    case 'STREAM_CLOSED_EARLY': return { suffix: 'STREAM_CLOSED_EARLY', status: 502 };
    case 'STATUS_REJECTED': {
      if (outcome.httpStatus !== null && outcome.httpStatus !== 200) {
        if (outcome.httpStatus === 429) return { suffix: 'RATE_LIMITED', status: 429 };
        if (outcome.httpStatus === 401 || outcome.httpStatus === 403) return { suffix: 'AUTH_REJECTED', status: outcome.httpStatus };
        return { suffix: 'HTTP_REJECTED', status: 502 };
      }
      if (outcome.invalidStatus) return { suffix: 'INVALID_STATUS', status: 502 };
      if (outcome.grpcStatus === 8) return { suffix: 'RATE_LIMITED', status: 429 };
      if (outcome.grpcStatus === 7 || outcome.grpcStatus === 16) return { suffix: 'AUTH_REJECTED', status: 403 };
      if (outcome.grpcStatus === 9) return { suffix: 'PRECONDITION_REQUIRED', status: 502 };
      return { suffix: 'UPSTREAM_REJECTED', status: 502 };
    }
    case null:
      if (outcome.httpStatus !== 200 || outcome.grpcStatus !== 0 || !outcome.frame) {
        return { suffix: 'INCOMPLETE_RESPONSE', status: 502 };
      }
      return null;
  }
}

export interface UnaryGrpcOptions<TError extends UnaryGrpcError = UnaryGrpcError> {
  origin: string;
  rpcPath: string;
  accessToken: string;
  errorPrefix: string;
  requestPayload?: Buffer | (() => Buffer) | undefined;
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
  attachEvidence?: ((error: TError, evidence: UnaryGrpcEvidence) => void) | undefined;
}

export async function callUnaryGrpc<TError extends UnaryGrpcError = UnaryGrpcError>({
  origin,
  rpcPath,
  accessToken,
  errorPrefix,
  requestPayload = Buffer.alloc(0),
  signal,
  timeoutMs = 10000,
  connect = connectHttp2,
  attachEvidence,
}: UnaryGrpcOptions<TError>): Promise<UnaryGrpcResult> {
  const failure = (code: string, status: number = 502): TError => fault(code, status) as TError;
  const code = (suffix: string): string => `${errorPrefix}_${suffix}`;

  if (!isValidUnaryAccessToken(accessToken)) {
    throw failure(code('CREDENTIAL_REQUIRED'), 401);
  }
  if (!isValidUnaryTimeoutMs(timeoutMs)) {
    throw failure(`INVALID_${errorPrefix}_TIMEOUT`, 400);
  }
  if (signal?.aborted) {
    throw failure(code('CANCELLED'), 499);
  }

  let payload: Buffer;
  try {
    payload = typeof requestPayload === 'function' ? requestPayload() : requestPayload;
  } catch {
    const err = failure(code('CONNECTION_FAILED'));
    attachEvidence?.(err, { httpStatus: null, grpcStatus: null });
    throw err;
  }

  const outcome = await sendUnaryGrpcRaw({
    origin,
    rpcPath,
    accessToken,
    payload,
    timeoutMs,
    signal,
    connect,
    failFastStatus: true,
    gracefulClose: true,
  });

  const classified = classifyUnaryGrpcOutcome(outcome);
  if (classified) {
    const err = failure(code(classified.suffix), classified.status);
    attachEvidence?.(err, { httpStatus: outcome.httpStatus, grpcStatus: outcome.grpcStatus });
    throw err;
  }

  return {
    payload: outcome.frame as Buffer,
    observedAt: new Date().toISOString(),
    httpStatus: outcome.httpStatus,
    grpcStatus: outcome.grpcStatus,
  };
}
