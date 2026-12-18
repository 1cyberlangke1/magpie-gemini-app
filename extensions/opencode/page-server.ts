import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { ContinuationCache } from '../../src/gateway/continuation-cache.ts';
import { DEFAULT_PAGE_PORT } from './options.ts';

// 输入：缓存实例、监听端口与页面目录；输出：绑定 127.0.0.1:<port> 的只读 SSE 页面服务。
// 预期：Bun 下用原生 Bun.serve({ idleTimeout: 0 }) 彻底关闭空闲超时，Node 下用 http.createServer + closeAllConnections，无活跃订阅者时零推送开销。
export interface PageServerOptions {
  cache: ContinuationCache;
  isPrefixCacheEnabled: () => boolean;
  resolveAccountLabel?: ((accountId: string) => string | undefined) | undefined;
  port?: number | undefined;
  pageDir?: string | undefined;
  coalesceMs?: number | undefined;
  bindRetryAttempts?: number | undefined;
  bindRetryDelayMs?: number | undefined;
}

export interface RunningPageServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly subscriberCount: () => number;
  close: () => Promise<void>;
}

interface Subscriber {
  send: (chunk: string) => void;
  close: () => void;
}

interface BunServerLike {
  readonly port: number;
  stop(closeActiveConnections?: boolean): void;
  unref(): void;
}

interface BunRuntimeLike {
  serve(options: {
    hostname: string;
    port: number;
    idleTimeout: number;
    fetch: (req: Request) => Response | Promise<Response>;
  }): BunServerLike;
}

const DEFAULT_PAGE_DIR = fileURLToPath(new URL('../../page', import.meta.url));
const STATIC_FILES: Readonly<Record<string, { file: string; mime: string }>> = {
  '/': { file: 'index.html', mime: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', mime: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', mime: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', mime: 'text/css; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', mime: 'image/svg+xml' },
};

// 当 iframe 导航到本机临时端口视图时，由本地服务提供同协议的 Magpie postMessage 桥接。
const MAGPIE_BRIDGE_SHIM = `(() => {
  if (window.magpie) return;
  const waiting = new Map();
  let next = 0;
  const themed = [];
  const watched = [];
  function call(method, params) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ magpie: 1, id, method, params }, '*');
      } else {
        waiting.delete(id);
        reject(new Error('Not hosted inside Magpie'));
      }
    });
  }
  function paint(theme) {
    if (!theme || typeof theme !== 'object') return;
    const root = document.documentElement;
    root.dataset.theme = theme.dark ? 'dark' : 'light';
    root.style.colorScheme = theme.dark ? 'dark' : 'light only';
    root.lang = theme.lang || 'zh';
    root.toggleAttribute('data-magpie-wall', Boolean(theme.wall));
    for (const [k, v] of Object.entries(theme.tokens || {})) {
      root.style.setProperty('--magpie-' + k, String(v));
    }
  }
  addEventListener('message', (e) => {
    if (e.source !== window.parent) return;
    const m = e.data;
    if (!m || m.magpie !== 1) return;
    if (m.event === 'theme') {
      api.theme = m.data;
      paint(m.data);
      for (const fn of themed) { try { fn(m.data); } catch {} }
      return;
    }
    if (m.event === 'visibility') {
      api.visible = Boolean(m.data && m.data.visible);
      for (const fn of watched) { try { fn(api.visible); } catch {} }
      return;
    }
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.error) w.reject(Object.assign(new Error(m.error), typeof m.code === 'string' ? { code: m.code } : {}));
    else w.resolve(m.result);
  });
  const api = {
    theme: null,
    context: {},
    service: '',
    visible: true,
    onTheme(fn) { themed.push(fn); },
    onVisibility(fn) { watched.push(fn); },
    options: {
      get: () => call('options.get'),
      set: (options) => call('options.set', { options }),
    },
    read: (name, params) => call('read', { name, params }),
    copy: (text) => call('text.copy', { text }),
  };
  api.ready = call('hello').then(({ context, visible, ...theme }) => {
    api.theme = theme;
    if (visible === false) api.visible = false;
    api.context = context || {};
    paint(theme);
    return theme;
  }).catch(() => ({ dark: false, lang: navigator.language || 'zh', tokens: {}, wall: false }));
  const base = document.createElement('style');
  base.dataset.magpie = 'base';
  base.textContent = 'html[data-magpie-wall], html[data-magpie-wall] > body { background: transparent; }';
  (document.head || document.documentElement).prepend(base);
  window.magpie = api;
})();
`;

function isLoopbackOrigin(origin: string): boolean {
  return /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin);
}

function isAllowedOrigin(origin: string | undefined, selfOrigin: string, allowLoopback: boolean): boolean {
  if (!origin || origin === 'null' || origin === selfOrigin) return true;
  if (allowLoopback && isLoopbackOrigin(origin)) return true;
  return false;
}

function getBunRuntime(): BunRuntimeLike | null {
  const maybeBun = (globalThis as { Bun?: unknown }).Bun;
  if (maybeBun && typeof maybeBun === 'object' && typeof (maybeBun as BunRuntimeLike).serve === 'function') {
    return maybeBun as BunRuntimeLike;
  }
  return null;
}

function buildBaseHeaders(selfOrigin: string): Record<string, string> {
  return {
    'Content-Security-Policy':
      `default-src 'none'; script-src 'self' ${selfOrigin}; style-src 'self' ${selfOrigin} 'unsafe-inline'; img-src 'self' ${selfOrigin} data:; connect-src 'self' ${selfOrigin} http://127.0.0.1:*; frame-ancestors * wails:`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
}

function isAddrInUseError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'EADDRINUSE') return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === 'string' && /EADDRINUSE|port .* in use|address already in use/i.test(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export async function startPageServer({
  cache,
  isPrefixCacheEnabled,
  resolveAccountLabel,
  port = DEFAULT_PAGE_PORT,
  pageDir = DEFAULT_PAGE_DIR,
  coalesceMs = 150,
  bindRetryAttempts,
  bindRetryDelayMs = 200,
}: PageServerOptions): Promise<RunningPageServer> {
  const maxBindAttempts = Math.max(1, bindRetryAttempts ?? (port === 0 ? 1 : 25));
  const subscribers = new Set<Subscriber>();
  let unsubscribeCache: (() => void) | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let boundPort = port;

  const buildPayload = (): string =>
    JSON.stringify({
      snapshot: cache.snapshot({ enabled: isPrefixCacheEnabled() }),
      entries: cache.listEntries().map((e) => {
        const accountLabel = e.accountLabel || resolveAccountLabel?.(e.accountId);
        return {
          key: e.key.length > 20 ? `${e.key.slice(0, 12)}…${e.key.slice(-6)}` : e.key,
          partition: e.partition,
          accountId: e.accountId,
          ...(accountLabel ? { accountLabel } : {}),
          convId: e.convId,
          turns: e.turns,
          createdAt: e.createdAt,
          lastUsedAt: e.lastUsedAt,
          leased: e.leased,
        };
      }),
      updatedAt: Date.now(),
    });

  const removeSubscriber = (sub: Subscriber): void => {
    subscribers.delete(sub);
    if (subscribers.size === 0) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (unsubscribeCache) {
        unsubscribeCache();
        unsubscribeCache = null;
      }
    }
  };

  const broadcast = (): void => {
    flushTimer = null;
    if (subscribers.size === 0) return;
    const frame = `event: snapshot\ndata: ${buildPayload()}\n\n`;
    for (const sub of [...subscribers]) {
      try {
        sub.send(frame);
      } catch {
        removeSubscriber(sub);
      }
    }
  };

  const scheduleBroadcast = (): void => {
    if (subscribers.size === 0 || flushTimer) return;
    if (coalesceMs <= 0) {
      broadcast();
      return;
    }
    flushTimer = setTimeout(broadcast, coalesceMs);
    flushTimer.unref();
  };

  const addSubscriber = (sub: Subscriber): void => {
    subscribers.add(sub);
    if (!unsubscribeCache) {
      unsubscribeCache = cache.subscribe(scheduleBroadcast);
    }
  };

  const closeAllSubscribers = (): void => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (unsubscribeCache) {
      unsubscribeCache();
      unsubscribeCache = null;
    }
    for (const sub of [...subscribers]) {
      try {
        sub.close();
      } catch {
        // Ignore close errors.
      }
    }
    subscribers.clear();
  };

  const bun = getBunRuntime();
  if (bun) {
    const encoder = new TextEncoder();
    const fetchHandler = async (req: Request): Promise<Response> => {
        const selfOrigin = `http://127.0.0.1:${String(boundPort)}`;
        const method = req.method || 'GET';
        let url: URL;
        try {
          url = new URL(req.url, selfOrigin);
        } catch {
          return new Response('Bad request', { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }
        const isHealth = url.pathname === '/api/cache/health';
        const origin = req.headers.get('origin') ?? undefined;
        if (!isAllowedOrigin(origin, selfOrigin, isHealth)) {
          return new Response('Forbidden origin', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }
        if (method !== 'GET' && method !== 'HEAD') {
          return new Response('Method not allowed', { status: 405, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }

        const baseHeaders = buildBaseHeaders(selfOrigin);
        if (url.pathname === '/_magpie/bridge.js') {
          return new Response(method === 'HEAD' ? null : MAGPIE_BRIDGE_SHIM, {
            status: 200,
            headers: { ...baseHeaders, 'Content-Type': 'text/javascript; charset=utf-8' },
          });
        }
        if (isHealth) {
          const body = JSON.stringify({ ok: true, plugin: 'magpie-gemini-app', port: boundPort });
          return new Response(method === 'HEAD' ? null : body, {
            status: 200,
            headers: {
              ...baseHeaders,
              'Content-Type': 'application/json; charset=utf-8',
              ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
            },
          });
        }
        if (url.pathname === '/api/cache/stream') {
          let activeSub: Subscriber | null = null;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const sub: Subscriber = {
                send(chunk: string) {
                  controller.enqueue(encoder.encode(chunk));
                },
                close() {
                  controller.close();
                },
              };
              activeSub = sub;
              sub.send(`retry: 1000\nevent: snapshot\ndata: ${buildPayload()}\n\n`);
              addSubscriber(sub);
              req.signal.addEventListener(
                'abort',
                () => {
                  removeSubscriber(sub);
                },
                { once: true },
              );
            },
            cancel() {
              if (activeSub) removeSubscriber(activeSub);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              ...baseHeaders,
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
              ...(origin ? { 'Access-Control-Allow-Origin': origin === 'null' ? 'null' : selfOrigin } : {}),
            },
          });
        }
        const asset = STATIC_FILES[url.pathname];
        if (!asset) {
          return new Response('Not found', { status: 404, headers: { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' } });
        }
        try {
          const data = await fsp.readFile(path.join(pageDir, asset.file));
          return new Response(method === 'HEAD' ? null : data, {
            status: 200,
            headers: { ...baseHeaders, 'Content-Type': asset.mime },
          });
        } catch {
          return new Response('Not found', { status: 404, headers: { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' } });
        }
    };
    let bunServer: BunServerLike | null = null;
    for (let attempt = 1; attempt <= maxBindAttempts; attempt += 1) {
      try {
        bunServer = bun.serve({
          hostname: '127.0.0.1',
          port,
          idleTimeout: 0,
          fetch: fetchHandler,
        });
        break;
      } catch (err) {
        if (!isAddrInUseError(err) || attempt === maxBindAttempts) throw err;
        await sleep(bindRetryDelayMs);
      }
    }
    if (!bunServer) {
      throw new Error(`Failed to bind page server on 127.0.0.1:${String(port)}`);
    }
    boundPort = bunServer.port;
    bunServer.unref();
    return {
      port: boundPort,
      baseUrl: `http://127.0.0.1:${String(boundPort)}`,
      subscriberCount: () => subscribers.size,
      close() {
        closeAllSubscribers();
        bunServer.stop(true);
        return Promise.resolve();
      },
    };
  }

  const server = http.createServer((req, res) => {
    const selfOrigin = `http://127.0.0.1:${String(boundPort)}`;
    let url: URL;
    try {
      url = new URL(req.url || '/', selfOrigin);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }

    const isHealth = url.pathname === '/api/cache/health';
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!isAllowedOrigin(origin, selfOrigin, isHealth)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden origin');
      return;
    }

    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method not allowed');
      return;
    }

    const baseHeaders = buildBaseHeaders(selfOrigin);

    if (url.pathname === '/_magpie/bridge.js') {
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : MAGPIE_BRIDGE_SHIM);
      return;
    }

    if (isHealth) {
      const body = JSON.stringify({ ok: true, plugin: 'magpie-gemini-app', port: boundPort });
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    if (url.pathname === '/api/cache/stream') {
      req.socket.setTimeout(0);
      req.socket.setKeepAlive(true, 15_000);
      res.setTimeout(0);
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...(origin ? { 'Access-Control-Allow-Origin': origin === 'null' ? 'null' : selfOrigin } : {}),
      });
      const sub: Subscriber = {
        send(chunk: string) {
          res.write(chunk);
        },
        close() {
          res.end();
        },
      };
      sub.send(`retry: 1000\nevent: snapshot\ndata: ${buildPayload()}\n\n`);
      addSubscriber(sub);
      req.on('close', () => {
        removeSubscriber(sub);
      });
      return;
    }

    const asset = STATIC_FILES[url.pathname];
    if (!asset) {
      res.writeHead(404, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const filePath = path.join(pageDir, asset.file);
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Type': asset.mime });
      res.end(method === 'HEAD' ? undefined : data);
    });
  });

  server.timeout = 0;
  server.keepAliveTimeout = 0;
  server.requestTimeout = 0;
  const listenOnce = (): Promise<number> =>
    new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address() as AddressInfo | null;
        resolve(addr?.port ?? 0);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
  for (let attempt = 1; attempt <= maxBindAttempts; attempt += 1) {
    try {
      boundPort = await listenOnce();
      break;
    } catch (err) {
      if (!isAddrInUseError(err) || attempt === maxBindAttempts) throw err;
      await sleep(bindRetryDelayMs);
    }
  }
  server.unref();

  return {
    port: boundPort,
    baseUrl: `http://127.0.0.1:${String(boundPort)}`,
    subscriberCount: () => subscribers.size,
    async close() {
      closeAllSubscribers();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}
