/** Outbound helpers for Google requests. Proxy selection is handled by the Magpie plugin host
 * (it wraps global fetch/http2.connect); this module only keeps User-Agent selection and thin wrappers.
 */
import http2 from 'node:http2';
import { bestEffort } from '../best-effort.ts';

export const DEFAULT_OUTBOUND_USER_AGENT = 'node';
const VALID_USER_AGENT_RE = /^[\x21-\x7e](?:[\x20-\x7e]{0,254}[\x21-\x7e])?$/;
let warnedInvalidUserAgent = false;

/** Single source of truth for Google outbound User-Agent (HTTP/2 gRPC, media, OAuth, ToS).
 * Defaults to Node's built-in runtime token ('node'); operators may set printable-ASCII GEMINI_USER_AGENT.
 */
/** 输入：环境变量映射；输出：已校验 User-Agent；行为：非法值回退默认值并最多警告一次。 */
export interface OutboundEnv {
  [key: string]: string | undefined;
}
export function resolveOutboundUserAgent(env: OutboundEnv | null | undefined = process.env, { warn = env === process.env }: { warn?: boolean } = {}): string {
  const raw = env?.GEMINI_USER_AGENT;
  if (typeof raw !== 'string') return DEFAULT_OUTBOUND_USER_AGENT;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_OUTBOUND_USER_AGENT;
  if (trimmed.length > 256 || !VALID_USER_AGENT_RE.test(trimmed)) {
    if (warn && !warnedInvalidUserAgent) {
      warnedInvalidUserAgent = true;
      bestEffort(() => { process.stderr.write('[gemini-app2api] Invalid GEMINI_USER_AGENT; using default User-Agent.\n'); });
    }
    return DEFAULT_OUTBOUND_USER_AGENT;
  }
  return trimmed;
}
/** 输入：origin 与会话选项；输出：HTTP/2 客户端会话；行为：委托 Magpie 宿主的 http2.connect 代理包装。 */
export type Http2ConnectOptions = http2.SecureClientSessionOptions;
export function connectHttp2(origin: string | URL, options: Http2ConnectOptions = {}): http2.ClientHttp2Session {
  return http2.connect(origin, options);
}

/** 输入：HeadersInit/普通对象；输出：普通头映射；行为：支持元组数组并保留原 forEach/对象分支语义。 */
function normalizeHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (Array.isArray(headers)) {
    for (const entry of headers as unknown[]) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[1] !== undefined) {
        out[entry[0]] = String(entry[1]);
      }
    }
    return out;
  }
  const forEachMethod = (headers as { forEach?: unknown }).forEach;
  if (typeof forEachMethod === 'function') {
    (forEachMethod as (callback: (value: string, key: string) => void) => void).call(headers, (value: string, key: string) => { out[key] = value; });
    return out;
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (value !== undefined) out[key] = value as string;
  }
  return out;
}

function ensureOutboundUserAgentHeader(headers: Record<string, string>, env: OutboundEnv | null | undefined): Record<string, string> {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'user-agent') return headers;
  }
  headers['user-agent'] = resolveOutboundUserAgent(env);
  return headers;
}

/** 输入：URL/fetch init；输出：Response；行为：仅补 User-Agent，代理交给 Magpie 宿主包装的 fetch。 */
export type ProxyFetchImpl = (url: string | URL, init?: RequestInit) => Promise<Response>;
export interface FetchWithProxyOptions {
  env?: OutboundEnv | null | undefined;
  fetchImpl?: ProxyFetchImpl | undefined;
}
export async function fetchWithProxy(url: string | URL, init: RequestInit = {}, { env = process.env, fetchImpl = fetch }: FetchWithProxyOptions = {}): Promise<Response> {
  const headers = ensureOutboundUserAgentHeader(normalizeHeaders(init.headers), env);
  return fetchImpl(url, { ...init, headers });
}

/** Build standard HTTP/2 gRPC request headers for Robin RPC calls. */
export function buildGrpcRequestHeaders({
  rpcPath,
  accessToken,
  timeoutMs,
  userAgent = resolveOutboundUserAgent(),
}: {
  rpcPath: string;
  accessToken: string;
  timeoutMs: number;
  userAgent?: string | undefined;
}): http2.OutgoingHttpHeaders {
  return {
    ':method': 'POST',
    ':path': rpcPath,
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/grpc',
    te: 'trailers',
    'grpc-timeout': `${String(timeoutMs)}m`,
    'user-agent': userAgent,
  };
}

/** Graceful HTTP/2 session shutdown that flushes RST_STREAM before hard-destroying after 250ms. */
export function closeHttp2SessionGracefully(
  session: http2.ClientHttp2Session | null | undefined,
  onDestroy?: () => void,
): void {
  const destroy = (): void => {
    onDestroy?.();
    bestEffort(() => { session?.destroy(); });
  };
  if (typeof session?.close !== 'function' || session.closed || session.destroyed) {
    destroy();
    return;
  }
  bestEffort(() => { session.socket.unref(); });
  const cleanup = setTimeout(destroy, 250);
  cleanup.unref();
  bestEffort(() => { session.once('close', () => { clearTimeout(cleanup); }); });
  try {
    session.close();
  } catch {
    clearTimeout(cleanup);
    destroy();
  }
}
