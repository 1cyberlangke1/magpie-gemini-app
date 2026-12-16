/** Zero-dependency outbound HTTP(S) proxy helper for Node HTTP/2 and HTTPS fetch.
 * Respects HTTPS_PROXY / HTTP_PROXY / ALL_PROXY and NO_PROXY without logging proxy credentials.
 */
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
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
import { Duplex, Readable } from 'node:stream';

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function defaultPort(protocol: string): string {
  return protocol === 'https:' ? '443' : '80';
}

function isBypassed(target: URL, noProxyRaw: unknown): boolean {
  if (typeof noProxyRaw !== 'string' || !noProxyRaw.trim()) return false;
  const host = stripBrackets(target.hostname).toLowerCase();
  const port = target.port || defaultPort(target.protocol);
  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let entryHost = entry;
    let entryPort = null;
    if (entry.startsWith('[')) {
      const end = entry.indexOf(']');
      if (end < 0) continue;
      entryHost = entry.slice(1, end);
      if (entry[end + 1] === ':') entryPort = entry.slice(end + 2);
    } else {
      const colon = entry.lastIndexOf(':');
      if (colon > 0 && /^\d+$/.test(entry.slice(colon + 1))) {
        entryHost = entry.slice(0, colon);
        entryPort = entry.slice(colon + 1);
      }
    }
    if (entryPort && entryPort !== port) continue;
    const normalized = entryHost.startsWith('.') ? entryHost.slice(1) : entryHost;
    if (!normalized) continue;
    if (host === normalized || host.endsWith('.' + normalized)) return true;
  }
  return false;
}

/** 输入：目标 URL 与环境；输出：代理 URL 或 null；行为：尊重 NO_PROXY 与协议选择。 */
export function resolveOutboundProxy(targetUrl: string | URL, env: OutboundEnv | null = process.env): URL | null {
  if (!env || typeof env !== 'object') return null;
  let target;
  try { target = targetUrl instanceof URL ? targetUrl : new URL(targetUrl); } catch { return null; }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return null;
  if (isBypassed(target, env.NO_PROXY ?? env.no_proxy ?? '')) return null;
  const raw = target.protocol === 'https:'
    ? (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '')
    : (env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '');
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  let proxy;
  try { proxy = new URL(trimmed); } catch { return null; }
  if ((proxy.protocol !== 'http:' && proxy.protocol !== 'https:') || !proxy.hostname) return null;
  return proxy;
}

function formatAuthority(host: string, port: number): string {
  const bare = stripBrackets(host);
  return bare.includes(':') ? `[${bare}]:${String(port)}` : `${bare}:${String(port)}`;
}

/** 输入：代理/目标/超时与信号；输出：CONNECT 隧道 Duplex；行为：连接前写入排队，失败统一销毁。 */
export interface CreateConnectTunnelOptions {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | null | undefined;
  rejectUnauthorized?: boolean | undefined;
  ca?: tls.SecureContextOptions['ca'] | undefined;
}
interface PendingTunnelWrite {
  chunk: string | Buffer;
  encoding: BufferEncoding;
  callback: (err?: Error | null) => void;
}
type TunnelWriteCallback = (err?: Error | null) => void;
export function createConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  { timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, signal, rejectUnauthorized = true, ca }: CreateConnectTunnelOptions = {},
): Duplex {
  const authority = formatAuthority(targetHost, targetPort);
  const headers: Record<string, string> = { Host: authority };
  if (proxyUrl.username || proxyUrl.password) {
    const user = decodeURIComponent(proxyUrl.username || '');
    const pass = decodeURIComponent(proxyUrl.password || '');
    headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
  }
  let rawSocket: net.Socket | null = null;
  let connected = false;
  let finished = false;
  let finalCallback: TunnelWriteCallback | null = null;
  const pendingWrites: PendingTunnelWrite[] = [];

  const failPending = (err: Error): void => {
    while (pendingWrites.length) {
      const item = pendingWrites.shift();
      if (!item) break;
      bestEffort(() => { item.callback(err); });
    }
    if (finalCallback) {
      const cb = finalCallback;
      finalCallback = null;
      bestEffort(() => { cb(err); });
    }
  };

  const tunnel = new Duplex({
    read() {
      rawSocket?.resume();
    },
    write(chunk: unknown, encoding: BufferEncoding, callback: TunnelWriteCallback) {
      let data: string | Buffer;
      if (typeof chunk === 'string') data = chunk;
      else if (Buffer.isBuffer(chunk)) data = chunk;
      else if (chunk instanceof Uint8Array) data = Buffer.from(chunk);
      else { callback(new Error('PROXY_TUNNEL_INVALID_CHUNK')); return; }
      if (connected && rawSocket) {
        if (rawSocket.destroyed) { callback(new Error('PROXY_TUNNEL_CLOSED')); return; }
        if (typeof data === 'string') rawSocket.write(data, encoding, callback);
        else rawSocket.write(data, callback);
        return;
      }
      pendingWrites.push({ chunk: data, encoding, callback });
    },
    final(callback) {
      finished = true;
      if (connected && rawSocket) {
        rawSocket.end(callback);
        return;
      }
      finalCallback = callback;
    },
    destroy(err, callback) {
      signal?.removeEventListener('abort', onAbort);
      bestEffort(() => { req.destroy(); });
      bestEffort(() => { rawSocket?.destroy(); });
      failPending(err || new Error('PROXY_TUNNEL_DESTROYED'));
      callback(err);
    },
  });

  const onAbort = () => tunnel.destroy(new Error('PROXY_CONNECT_ABORTED'));
  signal?.addEventListener('abort', onAbort, { once: true });

  const transport = proxyUrl.protocol === 'https:' ? https : http;
  const proxyHost = stripBrackets(proxyUrl.hostname);
  const req = transport.request({
    host: proxyHost,
    port: Number(proxyUrl.port) || Number(defaultPort(proxyUrl.protocol)),
    method: 'CONNECT',
    path: authority,
    headers,
    timeout: timeoutMs,
    ...(proxyUrl.protocol === 'https:'
      ? {
          agent: false,
          // TLS to an https:// proxy must validate against the proxy host, never the
          // CONNECT authority carried in headers.Host. Empty string disables SNI for IP
          // literals per RFC 6066 while still validating against `host`.
          servername: net.isIP(proxyHost) ? '' : proxyHost,
          rejectUnauthorized,
          ...(ca ? { ca } : {}),
        }
      : {}),
  });

  req.on('connect', (res, socket, head) => {
    signal?.removeEventListener('abort', onAbort);
    if (tunnel.destroyed) {
      bestEffort(() => { socket.destroy(); });
      return;
    }
    if (res.statusCode !== 200) {
      bestEffort(() => { socket.destroy(); });
      tunnel.destroy(new Error(`PROXY_CONNECT_REJECTED_${String(res.statusCode || 0)}`));
      return;
    }
    rawSocket = socket;
    connected = true;
    bestEffort(() => { socket.setKeepAlive(true, 15_000); });
    bestEffort(() => { socket.setNoDelay(true); });
    socket.on('data', (chunk) => {
      if (!tunnel.destroyed && !tunnel.push(chunk)) socket.pause();
    });
    socket.on('end', () => {
      if (!tunnel.destroyed) tunnel.push(null);
    });
    socket.on('error', (err) => {
      if (!tunnel.destroyed) tunnel.destroy(err);
    });
    socket.on('close', () => {
      if (!tunnel.destroyed) tunnel.destroy();
    });
    if (head.length > 0 && !tunnel.push(head)) socket.pause();
    while (pendingWrites.length) {
      const item = pendingWrites.shift();
      if (!item) break;
      if (typeof item.chunk === 'string') socket.write(item.chunk, item.encoding, item.callback);
      else socket.write(item.chunk, item.callback);
    }
    if (finished) {
      const cb = finalCallback;
      finalCallback = null;
      socket.end(cb || undefined);
    }
  });

  req.on('response', (res) => {
    res.resume();
    if (!tunnel.destroyed) tunnel.destroy(new Error(`PROXY_CONNECT_REJECTED_${String(res.statusCode || 0)}`));
  });
  req.on('timeout', () => {
    req.destroy();
    if (!tunnel.destroyed) tunnel.destroy(new Error('PROXY_CONNECT_TIMEOUT'));
  });
  req.on('error', (err) => {
    if (!tunnel.destroyed) tunnel.destroy(err);
  });
  req.end();

  return tunnel;
}

/** 输入：origin 与会话选项；输出：HTTP/2 客户端会话；行为：HTTPS 目标走代理隧道时启用 TLS。 */
export interface Http2ConnectOptions extends http2.SecureClientSessionOptions {
  proxyRejectUnauthorized?: boolean | undefined;
  proxyCa?: tls.SecureContextOptions['ca'] | undefined;
}
export function connectHttp2(origin: string | URL, options: Http2ConnectOptions = {}, { env = process.env }: { env?: OutboundEnv | null | undefined } = {}): http2.ClientHttp2Session {
  const proxyUrl = resolveOutboundProxy(origin, env);
  if (!proxyUrl) return http2.connect(origin, options);
  const target = origin instanceof URL ? origin : new URL(origin);
  if (target.protocol !== 'https:') return http2.connect(origin, options);
  const targetHost = stripBrackets(target.hostname);
  const targetPort = Number(target.port) || 443;
  return http2.connect(origin, {
    ...options,
    createConnection: () => {
      const tunnel = createConnectTunnel(proxyUrl, targetHost, targetPort, {
        rejectUnauthorized: options.proxyRejectUnauthorized ?? true,
        ...(options.proxyCa ? { ca: options.proxyCa } : {}),
      });
      return tls.connect({
        socket: tunnel,
        servername: net.isIP(targetHost) ? undefined : targetHost,
        ALPNProtocols: ['h2'],
        rejectUnauthorized: options.rejectUnauthorized ?? true,
        ...(options.ca ? { ca: options.ca } : {}),
      });
    },
  });
}

/** 输入：fetch body；输出：Buffer 或 null；行为：其余类型按字符串编码保持旧语义。 */
function normalizeRequestBody(body: unknown): Buffer | null {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (typeof body === 'number' || typeof body === 'boolean' || typeof body === 'bigint' || typeof body === 'symbol') {
    return Buffer.from(String(body), 'utf8');
  }
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return Buffer.from(JSON.stringify(body), 'utf8');
}

/** 输入：HeadersInit/普通对象；输出：普通头映射；行为：保留原 forEach 分支语义。 */
function normalizeHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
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

/** 输入：URL/fetch init/代理环境；输出：Response；行为：无代理直连，有代理走 CONNECT+TLS。 */
export interface ProxyTlsOptions {
  rejectUnauthorized?: boolean | undefined;
  proxyRejectUnauthorized?: boolean | undefined;
  ca?: tls.SecureContextOptions['ca'] | undefined;
  proxyCa?: tls.SecureContextOptions['ca'] | undefined;
}
export type ProxyFetchImpl = (url: string | URL, init?: RequestInit) => Promise<Response>;
export interface FetchWithProxyOptions {
  env?: OutboundEnv | null | undefined;
  fetchImpl?: ProxyFetchImpl | undefined;
  tlsOptions?: ProxyTlsOptions | undefined;
}
export async function fetchWithProxy(url: string | URL, init: RequestInit = {}, { env = process.env, fetchImpl = fetch, tlsOptions = {} }: FetchWithProxyOptions = {}): Promise<Response> {
  const headers = ensureOutboundUserAgentHeader(normalizeHeaders(init.headers), env);
  const effectiveInit = { ...init, headers };
  const proxyUrl = fetchImpl === fetch ? resolveOutboundProxy(url, env) : null;
  if (!proxyUrl) return fetchImpl(url, effectiveInit);
  const target = url instanceof URL ? url : new URL(url);
  if (target.protocol !== 'https:') return fetchImpl(url, effectiveInit);
  const targetHost = stripBrackets(target.hostname);
  const targetPort = Number(target.port) || 443;
  const body = normalizeRequestBody(init.body);
  if (body && headers['content-length'] === undefined && headers['Content-Length'] === undefined) {
    headers['Content-Length'] = String(body.length);
  }
  if (init.signal?.aborted) throw init.signal.reason || new DOMException('Aborted', 'AbortError');
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let responseStream: http.IncomingMessage | null = null;
    let transportClosed = false;
    const closeTransport = () => {
      if (transportClosed) return;
      transportClosed = true;
      init.signal?.removeEventListener('abort', onAbort);
      bestEffort(() => { socket.destroy(); });
      bestEffort(() => { tunnel.destroy(); });
    };
    const done = (err: unknown, value?: Response): void => {
      if (settled) return;
      settled = true;
      if (err) {
        closeTransport();
        reject(err instanceof Error ? err : new Error('Proxy fetch failed'));
      } else {
        resolve(value as Response);
      }
    };
    const tunnel = createConnectTunnel(proxyUrl, targetHost, targetPort, {
      signal: init.signal,
      rejectUnauthorized: tlsOptions.proxyRejectUnauthorized ?? true,
      ...(tlsOptions.proxyCa ? { ca: tlsOptions.proxyCa } : {}),
    });
    const socket = tls.connect({
      socket: tunnel,
      servername: net.isIP(targetHost) ? undefined : targetHost,
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
      ...(tlsOptions.ca ? { ca: tlsOptions.ca } : {}),
    });
    tunnel.on('error', (err) => { done(err); });
    socket.on('error', (err) => { done(err); });
    socket.on('close', () => {
      if (!settled) done(new Error('PROXY_SOCKET_CLOSED'));
    });
    // Omit `agent` so Node uses `createConnection` directly instead of constructing a per-request Agent that ignores it.
    const req = https.request({
      host: targetHost,
      port: targetPort,
      path: target.pathname + target.search,
      method: init.method || 'GET',
      headers,
      createConnection: () => socket,
    }, (res) => {
      responseStream = res;
      const status = res.statusCode || 502;
      if (init.redirect === 'error' && status >= 300 && status < 400 && res.headers.location) {
        res.destroy();
        done(new TypeError('Unexpected redirect'));
        return;
      }
      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) for (const item of v) responseHeaders.append(k, item);
        else responseHeaders.set(k, v);
      }
      try {
        if (status === 204 || status === 205 || status === 304 || init.method === 'HEAD') {
          const response = new Response(null, { status, headers: responseHeaders });
          bestEffort(() => { res.destroy(); });
          closeTransport();
          done(null, response);
          return;
        }
        res.once('close', closeTransport);
        res.once('end', closeTransport);
        res.once('error', closeTransport);
        const nodeBody = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        const reader = nodeBody.getReader();
        // 输入：Node 网络响应流；输出：标准 Web ReadableStream；预期：与 Response 的 BodyInit 类型兼容且保持流式转发。
        const webBody = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const { done: streamDone, value } = await reader.read();
            if (streamDone) controller.close();
            else controller.enqueue(value);
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
        });
        done(null, new Response(webBody, { status, headers: responseHeaders }));
      } catch (err) {
        bestEffort(() => { res.destroy(); });
        done(err);
      }
    });
    const onAbort = () => {
      const rawReason: unknown = init.signal?.reason;
      const reason = rawReason instanceof Error ? rawReason : new DOMException('Aborted', 'AbortError');
      bestEffort(() => { responseStream?.destroy(reason); });
      bestEffort(() => { req.destroy(reason); });
      closeTransport();
      done(reason);
    };
    init.signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      done(err);
    });
    if (body) req.write(body);
    req.end();
  });
}
