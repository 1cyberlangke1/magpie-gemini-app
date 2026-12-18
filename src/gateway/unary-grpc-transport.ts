// Shared read-only unary gRPC-over-HTTP/2 transport helper (no retries or redirects).
import http2 from 'node:http2';
import { GrpcMessageReader, frameGrpcMessage } from '../../native-wire/robin-current.ts';
import { connectHttp2, resolveOutboundUserAgent } from './outbound-proxy.ts';
import { bestEffort } from '../best-effort.ts';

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

const MAX_GRPC_MESSAGE_BYTES = 512 * 1024;
const MAX_RAW_RESPONSE_BYTES = 1024 * 1024;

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
  const failure = (code: string, status: number = 502): TError =>
    Object.assign(new Error(code), { code, status }) as TError;
  const code = (suffix: string): string => `${errorPrefix}_${suffix}`;

  if (typeof accessToken !== 'string' || !accessToken || accessToken.length > 65536 || /\s/.test(accessToken)) {
    throw failure(code('CREDENTIAL_REQUIRED'), 401);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) {
    throw failure(`INVALID_${errorPrefix}_TIMEOUT`, 400);
  }
  if (signal?.aborted) {
    throw failure(code('CANCELLED'), 499);
  }

  return new Promise((resolve, reject) => {
    let client: http2.ClientHttp2Session | undefined;
    let request: http2.ClientHttp2Stream | undefined;
    let settled = false;
    let httpStatus: number | null = null;
    let grpcStatus: number | null = null;
    let received = 0;
    const payloads: Buffer[] = [];
    const reader = new GrpcMessageReader({ maxBytes: MAX_GRPC_MESSAGE_BYTES });

    const finish = (error: TError | null, result?: UnaryGrpcResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      bestEffort(() => {
        request?.close(error ? http2.constants.NGHTTP2_CANCEL : http2.constants.NGHTTP2_NO_ERROR);
      });
      const session = client;
      if (session) {
        const destroySession = (): void => { bestEffort(() => { session.destroy(); }); };
        bestEffort(() => { session.socket.unref(); });
        const cleanup = setTimeout(destroySession, 250);
        cleanup.unref();
        bestEffort(() => { session.once('close', () => { clearTimeout(cleanup); }); });
        try {
          if (typeof session.close === 'function') session.close();
          else { clearTimeout(cleanup); destroySession(); }
        } catch {
          clearTimeout(cleanup);
          destroySession();
        }
      }
      if (error) {
        attachEvidence?.(error, { httpStatus, grpcStatus });
        reject(error);
      } else {
        resolve(result as UnaryGrpcResult);
      }
    };

    const abort = (): void => { finish(failure(code('CANCELLED'), 499)); };
    const reset = (): boolean => {
      const rstCode = request?.rstCode;
      if (Number.isInteger(rstCode) && typeof rstCode === 'number' && rstCode > 0) {
        finish(failure(code('STREAM_RESET')));
        return true;
      }
      return false;
    };

    const status = (headers: Record<string, string | string[] | undefined>): void => {
      if (headers[':status'] !== undefined) {
        httpStatus = Number(headers[':status']);
        if (httpStatus === 429) { finish(failure(code('RATE_LIMITED'), 429)); return; }
        if (httpStatus === 401 || httpStatus === 403) { finish(failure(code('AUTH_REJECTED'), httpStatus)); return; }
        if (httpStatus !== 200) { finish(failure(code('HTTP_REJECTED'))); return; }
      }
      if (headers['grpc-status'] !== undefined) {
        const raw = String(headers['grpc-status']);
        if (!/^\d{1,2}$/.test(raw) || Number(raw) > 16) { finish(failure(code('INVALID_STATUS'))); return; }
        grpcStatus = Number(raw);
        if (grpcStatus === 8) { finish(failure(code('RATE_LIMITED'), 429)); return; }
        if (grpcStatus === 7 || grpcStatus === 16) { finish(failure(code('AUTH_REJECTED'), 403)); return; }
        if (grpcStatus !== 0) {
          finish(failure(code(grpcStatus === 9 ? 'PRECONDITION_REQUIRED' : 'UPSTREAM_REJECTED')));
          return;
        }
      }
    };

    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { finish(failure(code('TIMEOUT'), 504)); }, timeoutMs);
    timer.unref();
    try {
      client = connect(origin);
      client.on('error', () => { finish(failure(code('CONNECTION_FAILED'))); });
      request = client.request({
        ':method': 'POST',
        ':path': rpcPath,
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/grpc',
        te: 'trailers',
        'grpc-timeout': `${String(timeoutMs)}m`,
        'user-agent': resolveOutboundUserAgent(),
      });
      request.on('response', status);
      request.on('trailers', status);
      request.on('data', chunk => {
        if (settled) return;
        received += chunk.length;
        if (received > MAX_RAW_RESPONSE_BYTES) { finish(failure(code('RESPONSE_TOO_LARGE'))); return; }
        try {
          payloads.push(...reader.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          if (payloads.length > 1) finish(failure(code('INVALID_RESPONSE')));
        } catch {
          finish(failure(code('INVALID_RESPONSE')));
        }
      });
      request.on('error', () => { if (!settled && !reset()) finish(failure(code('STREAM_FAILED'))); });
      request.on('close', () => { if (!settled && !reset()) finish(failure(code('STREAM_CLOSED_EARLY'))); });
      request.on('end', () => {
        if (settled || reset()) return;
        try {
          reader.finish();
          if (httpStatus !== 200 || grpcStatus !== 0 || payloads.length !== 1) {
            finish(failure(code('INCOMPLETE_RESPONSE')));
            return;
          }
          finish(null, {
            payload: payloads[0] as Buffer,
            observedAt: new Date().toISOString(),
            httpStatus,
            grpcStatus,
          });
        } catch {
          finish(failure(code('INVALID_RESPONSE')));
        }
      });
      request.end(frameGrpcMessage(typeof requestPayload === 'function' ? requestPayload() : requestPayload));
    } catch {
      finish(failure(code('CONNECTION_FAILED')));
    }
  });
}
