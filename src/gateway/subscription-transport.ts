// Read-only GetUserStatus tier lookup. No generation, quota mutation, terms acceptance or retry.
import http2 from 'node:http2';
import { GrpcMessageReader, frameGrpcMessage } from '../../native-wire/robin-current.ts';
import { buildSubscriptionRequest } from './subscription.ts';
import { connectHttp2, resolveOutboundUserAgent } from './outbound-proxy.ts';
import { bestEffort } from '../best-effort.ts';
export const SUBSCRIPTION_ORIGIN = 'https://robinfrontend-pa.googleapis.com';
export const SUBSCRIPTION_RPC = '/assistant.mobile.robin.RobinService/GetUserStatus';
/** 输入：错误码与状态；输出：订阅传输错误；行为：仅作结算拒绝原因。 */
export interface SubscriptionFailure extends Error { code: string; status: number }
export interface SubscriptionTransportResult {
  payload: Buffer;
  observedAt: string;
  httpStatus: number | null;
  grpcStatus: number | null;
}
export interface FetchGoogleSubscriptionOptions {
  signal?: AbortSignal | null | undefined;
  timeoutMs?: number | undefined;
  connect?: typeof connectHttp2 | undefined;
}
const failure = (code: string, status: number = 502): SubscriptionFailure => Object.assign(new Error(code), { code, status });
export async function fetchGoogleSubscription(accessToken: string, { signal, timeoutMs = 10000, connect = connectHttp2 }: FetchGoogleSubscriptionOptions = {}): Promise<SubscriptionTransportResult> {
  if (typeof accessToken !== 'string' || !accessToken || accessToken.length > 65536 || /\s/.test(accessToken)) throw failure('SUBSCRIPTION_CREDENTIAL_REQUIRED', 401);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) throw failure('INVALID_SUBSCRIPTION_TIMEOUT', 400);
  if (signal?.aborted) throw failure('SUBSCRIPTION_CANCELLED', 499);
  const payload = buildSubscriptionRequest();
  return new Promise((resolve, reject) => {
    let client: http2.ClientHttp2Session | undefined, request: http2.ClientHttp2Stream | undefined, settled = false, httpStatus: number | null = null, grpcStatus: number | null = null, received = 0;
    const messages: Buffer[] = [], reader = new GrpcMessageReader({ maxBytes: 512 * 1024 });
    const finish = (error: SubscriptionFailure | null, result?: SubscriptionTransportResult) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      bestEffort(() => { request?.close(error ? http2.constants.NGHTTP2_CANCEL : http2.constants.NGHTTP2_NO_ERROR); });
      const session = client;
      if (session) {
        const destroySession = (): void => { bestEffort(() => { session.destroy(); }); };
        bestEffort(() => { session.socket.unref(); });
        const cleanup = setTimeout(destroySession, 250); cleanup.unref();
        session.once('close', () => { clearTimeout(cleanup); });
        try { if (typeof session.close === 'function') session.close(); else { clearTimeout(cleanup); destroySession(); } }
        catch { clearTimeout(cleanup); destroySession(); }
      }
      if (error) reject(error); else resolve(result as SubscriptionTransportResult);
    };
    const abort = (): void => { finish(failure('SUBSCRIPTION_CANCELLED', 499)); };
    const reset = (): boolean => {
      const rstCode = request?.rstCode;
      if (Number.isInteger(rstCode) && typeof rstCode === 'number' && rstCode > 0) { finish(failure('SUBSCRIPTION_STREAM_RESET')); return true; }
      return false;
    };
    const status = (headers: Record<string, string | string[] | undefined>): void => {
      if (headers[':status'] !== undefined) {
        httpStatus = Number(headers[':status']);
        if (httpStatus === 429) { finish(failure('SUBSCRIPTION_RATE_LIMITED', 429)); return; }
        if ([401, 403].includes(httpStatus)) { finish(failure('SUBSCRIPTION_AUTH_REJECTED', httpStatus)); return; }
        if (httpStatus !== 200) { finish(failure('SUBSCRIPTION_HTTP_REJECTED')); return; }
      }
      if (headers['grpc-status'] !== undefined) {
        const raw = String(headers['grpc-status']);
        if (!/^\d{1,2}$/.test(raw) || Number(raw) > 16) { finish(failure('SUBSCRIPTION_INVALID_STATUS')); return; }
        grpcStatus = Number(raw);
        if (grpcStatus === 8) { finish(failure('SUBSCRIPTION_RATE_LIMITED', 429)); return; }
        if ([7, 16].includes(grpcStatus)) { finish(failure('SUBSCRIPTION_AUTH_REJECTED', 403)); return; }
        if (grpcStatus !== 0) { finish(failure(grpcStatus === 9 ? 'SUBSCRIPTION_PRECONDITION_REQUIRED' : 'SUBSCRIPTION_UPSTREAM_REJECTED')); return; }
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { finish(failure('SUBSCRIPTION_TIMEOUT', 504)); }, timeoutMs);
    try {
      client = connect(SUBSCRIPTION_ORIGIN); client.on('error', () => { finish(failure('SUBSCRIPTION_CONNECTION_FAILED')); });
      request = client.request({ ':method': 'POST', ':path': SUBSCRIPTION_RPC, authorization: 'Bearer ' + accessToken,
        'content-type': 'application/grpc', te: 'trailers', 'grpc-timeout': `${String(timeoutMs)}m`, 'user-agent': resolveOutboundUserAgent() });
      request.on('response', status); request.on('trailers', status);
      request.on('data', chunk => {
        if (settled) return;
        received += chunk.length;
        if (received > 1024 * 1024) { finish(failure('SUBSCRIPTION_RESPONSE_TOO_LARGE')); return; }
        try { messages.push(...reader.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))); if (messages.length > 1) finish(failure('SUBSCRIPTION_INVALID_RESPONSE')); }
        catch { finish(failure('SUBSCRIPTION_INVALID_RESPONSE')); }
      });
      request.on('error', () => { if (!settled && !reset()) finish(failure('SUBSCRIPTION_STREAM_FAILED')); });
      request.on('close', () => { if (!settled && !reset()) finish(failure('SUBSCRIPTION_STREAM_CLOSED_EARLY')); });
      request.on('end', () => {
        if (settled || reset()) return;
        try {
          reader.finish();
          if (httpStatus !== 200 || grpcStatus !== 0 || messages.length !== 1) { finish(failure('SUBSCRIPTION_INCOMPLETE_RESPONSE')); return; }
          finish(null, { payload: messages[0] as Buffer, observedAt: new Date().toISOString(), httpStatus, grpcStatus });
        } catch { finish(failure('SUBSCRIPTION_INVALID_RESPONSE')); }
      });
      request.end(frameGrpcMessage(payload));
    } catch { finish(failure('SUBSCRIPTION_CONNECTION_FAILED')); }
  });
}
