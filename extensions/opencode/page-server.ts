import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { ContinuationCache } from '../../src/gateway/continuation-cache.ts';
import { DEFAULT_PAGE_PORT } from './options.ts';

// 输入：缓存实例、监听端口与页面目录；输出：绑定 127.0.0.1:<port> 的只读 SSE 页面服务。
// 预期：Bun 下用原生 Bun.serve({ idleTimeout: 0 }) 彻底关闭空闲超时，Node 下用 http.createServer + closeAllConnections，无活跃订阅者时零推送开销。
export interface PageAccountPrivacyEntry {
  accountId: string;
  accountLabel: string;
  plan?: string | null | undefined;
  history: boolean | null;
  memory: boolean | null;
  watermark?: boolean | null | undefined;
  historyError?: string | null | undefined;
  memoryError?: string | null | undefined;
  watermarkError?: string | null | undefined;
}

export interface PageAccountPrivacyStatus {
  signedIn: boolean;
  accounts: PageAccountPrivacyEntry[];
}

export interface PageAccountConversationItem {
  conversationId: string;
  title: string | null;
  updatedAtMs: number | null;
}

export interface PageAccountConversationsResult {
  accountId: string;
  accountLabel: string;
  conversations: PageAccountConversationItem[];
  truncated: boolean;
}

export interface PageClearConversationsResult {
  ok: boolean;
  accountId: string;
  discovered: number;
  skippedActive: number;
  attempted: number;
  deleted: number;
  failed: number;
  remaining: number;
  verified: boolean;
  truncated: boolean;
  code?: string | null | undefined;
}

export interface PageAccountPrivacyAdapter {
  getStatus: () => Promise<PageAccountPrivacyStatus>;
  setHistory: (enabled: boolean, accountId?: string) => Promise<PageAccountPrivacyStatus>;
  setMemory: (enabled: boolean, accountId?: string) => Promise<PageAccountPrivacyStatus>;
  setWatermark?: ((enabled: boolean, accountId?: string) => Promise<PageAccountPrivacyStatus>) | undefined;
  listConversations?: ((accountId?: string) => Promise<PageAccountConversationsResult>) | undefined;
  clearAllConversations?: ((accountId?: string) => Promise<PageClearConversationsResult>) | undefined;
}

export interface PageServerOptions {
  cache: ContinuationCache;
  isPrefixCacheEnabled: () => boolean;
  resolveAccountLabel?: ((accountId: string) => string | undefined) | undefined;
  accountPrivacy?: PageAccountPrivacyAdapter | undefined;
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
  send: (chunk: Uint8Array) => void;
  close: () => void;
}

type ResolvedRoute =
  | { kind: 'response'; status: number; headers: Record<string, string>; body: string | Buffer | null }
  | { kind: 'sse'; headers: Record<string, string> };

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
  return (
    /^https?:\/\/(?:127\.0\.0\.1|localhost|wails\.localhost)(?::\d{1,5})?$/.test(origin) ||
    /^wails:\/\/(?:wails\.localhost|wails)(?::\d{1,5})?$/.test(origin)
  );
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

async function bindWithRetry<T>(
  attempts: number,
  delayMs: number,
  bindOnce: () => T | Promise<T>,
): Promise<T> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await bindOnce();
    } catch (err) {
      if (!isAddrInUseError(err) || attempt === attempts) throw err;
      await sleep(delayMs);
    }
  }
  throw new Error('Failed to bind page server');
}

const TEXT_PLAIN_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/plain; charset=utf-8',
};

const MAX_PRIVACY_BODY_BYTES = 1024;
const DEFAULT_SIGNED_OUT_PRIVACY: PageAccountPrivacyStatus = {
  signedIn: false,
  accounts: [],
};

function readPrivacyErrorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code)) return code;
  }
  return 'PRIVACY_REQUEST_FAILED';
}

function readPrivacyErrorStatus(err: unknown): number {
  if (err && typeof err === 'object') {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) return status;
  }
  return 502;
}

function readNodeBodyBounded(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        reject(Object.assign(new Error('Request body too large'), { code: 'PAYLOAD_TOO_LARGE', status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export async function startPageServer({
  cache,
  isPrefixCacheEnabled,
  resolveAccountLabel,
  accountPrivacy,
  port = DEFAULT_PAGE_PORT,
  pageDir = DEFAULT_PAGE_DIR,
  coalesceMs = 150,
  bindRetryAttempts,
  bindRetryDelayMs = 200,
}: PageServerOptions): Promise<RunningPageServer> {
  const maxBindAttempts = Math.max(1, bindRetryAttempts ?? (port === 0 ? 1 : 25));
  const subscribers = new Set<Subscriber>();
  const clearingAccounts = new Set<string>();
  const encoder = new TextEncoder();
  const staticAssetCache = new Map<string, Promise<Buffer | null>>();
  let unsubscribeCache: (() => void) | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let boundPort = port;
  let selfOrigin = `http://127.0.0.1:${String(boundPort)}`;
  let baseHeaders = buildBaseHeaders(selfOrigin);
  let cachedPayload: { enabled: boolean; json: string } | null = null;

  const setBoundPort = (nextPort: number): void => {
    boundPort = nextPort;
    selfOrigin = `http://127.0.0.1:${String(boundPort)}`;
    baseHeaders = buildBaseHeaders(selfOrigin);
  };

  const loadStaticAsset = (fileName: string): Promise<Buffer | null> => {
    let pending = staticAssetCache.get(fileName);
    if (!pending) {
      pending = fsp.readFile(path.join(pageDir, fileName)).catch(() => {
        staticAssetCache.delete(fileName);
        return null;
      });
      staticAssetCache.set(fileName, pending);
    }
    return pending;
  };

  const getPayload = (): string => {
    const enabled = isPrefixCacheEnabled();
    if (unsubscribeCache && cachedPayload && cachedPayload.enabled === enabled) {
      return cachedPayload.json;
    }
    const json = JSON.stringify({
      snapshot: cache.snapshot({ enabled }),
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
    if (unsubscribeCache) {
      cachedPayload = { enabled, json };
    }
    return json;
  };

  const buildInitialSseFrame = (): Uint8Array =>
    encoder.encode(`retry: 1000\nevent: snapshot\ndata: ${getPayload()}\n\n`);

  const stopCacheFeed = (): void => {
    cachedPayload = null;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (unsubscribeCache) {
      unsubscribeCache();
      unsubscribeCache = null;
    }
  };

  const removeSubscriber = (sub: Subscriber): void => {
    subscribers.delete(sub);
    if (subscribers.size === 0) stopCacheFeed();
  };

  const broadcast = (): void => {
    flushTimer = null;
    if (subscribers.size === 0) return;
    const frame = encoder.encode(`event: snapshot\ndata: ${getPayload()}\n\n`);
    for (const sub of [...subscribers]) {
      try {
        sub.send(frame);
      } catch {
        removeSubscriber(sub);
      }
    }
  };

  const scheduleBroadcast = (): void => {
    cachedPayload = null;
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
    stopCacheFeed();
    for (const sub of [...subscribers]) {
      try {
        sub.close();
      } catch {
        // Ignore close errors.
      }
    }
    subscribers.clear();
  };

  const resolveRequest = async (
    rawUrl: string,
    rawMethod: string | undefined,
    origin: string | undefined,
    readBody?: () => Promise<string>,
  ): Promise<ResolvedRoute> => {
    let url: URL;
    try {
      url = new URL(rawUrl, selfOrigin);
    } catch {
      return { kind: 'response', status: 400, headers: { ...TEXT_PLAIN_HEADERS }, body: 'Bad request' };
    }
    const isHealth = url.pathname === '/api/cache/health';
    const isPrivacy = url.pathname === '/api/privacy';
    const isPrivacyConversations = url.pathname === '/api/privacy/conversations';
    const isPrivacyClearConversations = url.pathname === '/api/privacy/conversations/clear';
    const isPrivacyRoute = isPrivacy || isPrivacyConversations || isPrivacyClearConversations;
    if (!isAllowedOrigin(origin, selfOrigin, isHealth || isPrivacyRoute)) {
      return { kind: 'response', status: 403, headers: { ...TEXT_PLAIN_HEADERS }, body: 'Forbidden origin' };
    }
    const method = rawMethod || 'GET';
    const corsOriginHeaders = origin ? { 'Access-Control-Allow-Origin': origin } : {};
    if (isPrivacyRoute && method === 'OPTIONS') {
      return {
        kind: 'response',
        status: 204,
        headers: {
          ...baseHeaders,
          ...corsOriginHeaders,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        },
        body: null,
      };
    }
    if (isPrivacy && method === 'POST') {
      const jsonHeaders = {
        ...baseHeaders,
        ...corsOriginHeaders,
        'Content-Type': 'application/json; charset=utf-8',
      };
      if (!accountPrivacy) {
        return {
          kind: 'response',
          status: 503,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'ACCOUNT_PRIVACY_UNAVAILABLE' }),
        };
      }
      let parsedBody: unknown;
      try {
        const rawBody = readBody ? await readBody() : '';
        parsedBody = JSON.parse(rawBody);
      } catch (err) {
        const status = readPrivacyErrorStatus(err);
        return {
          kind: 'response',
          status: status === 413 ? 413 : 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON_BODY' }),
        };
      }
      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        return {
          kind: 'response',
          status: 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'INVALID_PRIVACY_PAYLOAD' }),
        };
      }
      const { target, enabled, confirm, accountId } = parsedBody as {
        target?: unknown;
        enabled?: unknown;
        confirm?: unknown;
        accountId?: unknown;
      };
      if (confirm !== true) {
        return {
          kind: 'response',
          status: 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'EXPLICIT_CONFIRMATION_REQUIRED' }),
        };
      }
      if ((target !== 'memory' && target !== 'history' && target !== 'watermark') || typeof enabled !== 'boolean') {
        return {
          kind: 'response',
          status: 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'INVALID_PRIVACY_TARGET' }),
        };
      }
      if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) {
        return {
          kind: 'response',
          status: 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'INVALID_PRIVACY_ACCOUNT' }),
        };
      }
      const normalizedAccountId = typeof accountId === 'string' ? accountId.trim() : undefined;
      try {
        let status: PageAccountPrivacyStatus;
        if (target === 'memory') {
          status = await accountPrivacy.setMemory(enabled, normalizedAccountId);
        } else if (target === 'watermark') {
          const setWatermark = accountPrivacy.setWatermark;
          if (!setWatermark) {
            return {
              kind: 'response',
              status: 503,
              headers: jsonHeaders,
              body: JSON.stringify({ error: 'WATERMARK_PRIVACY_UNAVAILABLE' }),
            };
          }
          status = await setWatermark(enabled, normalizedAccountId);
        } else {
          status = await accountPrivacy.setHistory(enabled, normalizedAccountId);
        }
        return { kind: 'response', status: 200, headers: jsonHeaders, body: JSON.stringify(status) };
      } catch (err) {
        return {
          kind: 'response',
          status: readPrivacyErrorStatus(err),
          headers: jsonHeaders,
          body: JSON.stringify({ error: readPrivacyErrorCode(err) }),
        };
      }
    }
    if (isPrivacyClearConversations && method === 'POST') {
      const jsonHeaders = {
        ...baseHeaders,
        ...corsOriginHeaders,
        'Content-Type': 'application/json; charset=utf-8',
      };
      if (!accountPrivacy?.clearAllConversations) {
        return {
          kind: 'response',
          status: 503,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'ACCOUNT_PRIVACY_UNAVAILABLE' }),
        };
      }
      let parsedBody: unknown;
      try {
        const rawBody = readBody ? await readBody() : '';
        parsedBody = JSON.parse(rawBody);
      } catch (err) {
        const status = readPrivacyErrorStatus(err);
        return {
          kind: 'response',
          status: status === 413 ? 413 : 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON_BODY' }),
        };
      }
      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        return {
          kind: 'response',
          status: 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'INVALID_PRIVACY_PAYLOAD' }),
        };
      }
      const { confirm, accountId } = parsedBody as { confirm?: unknown; accountId?: unknown };
      if (confirm !== true) {
        return {
          kind: 'response',
          status: 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'EXPLICIT_CONFIRMATION_REQUIRED' }),
        };
      }
      if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) {
        return {
          kind: 'response',
          status: 400,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'INVALID_PRIVACY_ACCOUNT' }),
        };
      }
      const normalizedAccountId = typeof accountId === 'string' ? accountId.trim() : undefined;
      const lockKey = normalizedAccountId ?? '__default__';
      if (clearingAccounts.has(lockKey)) {
        return {
          kind: 'response',
          status: 409,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'CLEAR_ALREADY_IN_PROGRESS' }),
        };
      }
      clearingAccounts.add(lockKey);
      try {
        const result = await accountPrivacy.clearAllConversations(normalizedAccountId);
        return { kind: 'response', status: 200, headers: jsonHeaders, body: JSON.stringify(result) };
      } catch (err) {
        return {
          kind: 'response',
          status: readPrivacyErrorStatus(err),
          headers: jsonHeaders,
          body: JSON.stringify({ error: readPrivacyErrorCode(err) }),
        };
      } finally {
        clearingAccounts.delete(lockKey);
      }
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return { kind: 'response', status: 405, headers: { ...TEXT_PLAIN_HEADERS }, body: 'Method not allowed' };
    }
    const isHead = method === 'HEAD';
    if (isPrivacy) {
      const jsonHeaders = {
        ...baseHeaders,
        ...corsOriginHeaders,
        'Content-Type': 'application/json; charset=utf-8',
      };
      if (isHead) {
        return { kind: 'response', status: 200, headers: jsonHeaders, body: null };
      }
      try {
        const status = accountPrivacy ? await accountPrivacy.getStatus() : DEFAULT_SIGNED_OUT_PRIVACY;
        return { kind: 'response', status: 200, headers: jsonHeaders, body: JSON.stringify(status) };
      } catch (err) {
        return {
          kind: 'response',
          status: readPrivacyErrorStatus(err),
          headers: jsonHeaders,
          body: JSON.stringify({ error: readPrivacyErrorCode(err) }),
        };
      }
    }

    if (isPrivacyConversations) {
      const jsonHeaders = {
        ...baseHeaders,
        ...corsOriginHeaders,
        'Content-Type': 'application/json; charset=utf-8',
      };
      if (isHead) {
        return { kind: 'response', status: 200, headers: jsonHeaders, body: null };
      }
      if (!accountPrivacy?.listConversations) {
        return {
          kind: 'response',
          status: 503,
          headers: jsonHeaders,
          body: JSON.stringify({ error: 'ACCOUNT_PRIVACY_UNAVAILABLE' }),
        };
      }
      const rawAccountId = url.searchParams.get('accountId');
      const normalizedAccountId = rawAccountId && rawAccountId.trim() ? rawAccountId.trim() : undefined;
      try {
        const listed = await accountPrivacy.listConversations(normalizedAccountId);
        return { kind: 'response', status: 200, headers: jsonHeaders, body: JSON.stringify(listed) };
      } catch (err) {
        return {
          kind: 'response',
          status: readPrivacyErrorStatus(err),
          headers: jsonHeaders,
          body: JSON.stringify({ error: readPrivacyErrorCode(err) }),
        };
      }
    }

    if (url.pathname === '/_magpie/bridge.js') {
      return {
        kind: 'response',
        status: 200,
        headers: { ...baseHeaders, 'Content-Type': 'text/javascript; charset=utf-8' },
        body: isHead ? null : MAGPIE_BRIDGE_SHIM,
      };
    }
    if (isHealth) {
      const body = JSON.stringify({ ok: true, plugin: 'magpie-gemini-app', port: boundPort });
      return {
        kind: 'response',
        status: 200,
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json; charset=utf-8',
          ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
        },
        body: isHead ? null : body,
      };
    }
    if (url.pathname === '/api/cache/stream') {
      const headers: Record<string, string> = {
        ...baseHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...(origin ? { 'Access-Control-Allow-Origin': origin === 'null' ? 'null' : selfOrigin } : {}),
      };
      if (isHead) {
        return { kind: 'response', status: 200, headers, body: null };
      }
      return { kind: 'sse', headers };
    }
    const asset = STATIC_FILES[url.pathname];
    const data = asset ? await loadStaticAsset(asset.file) : null;
    if (!asset || !data) {
      return {
        kind: 'response',
        status: 404,
        headers: { ...baseHeaders, ...TEXT_PLAIN_HEADERS },
        body: isHead ? null : 'Not found',
      };
    }
    return {
      kind: 'response',
      status: 200,
      headers: { ...baseHeaders, 'Content-Type': asset.mime },
      body: isHead ? null : data,
    };
  };

  const bun = getBunRuntime();
  if (bun) {
    const fetchHandler = async (req: Request): Promise<Response> => {
      const origin = req.headers.get('origin') ?? undefined;
      const readBunBody = async (): Promise<string> => {
        const buf = Buffer.from(await req.arrayBuffer());
        if (buf.length > MAX_PRIVACY_BODY_BYTES) {
          throw Object.assign(new Error('Request body too large'), { code: 'PAYLOAD_TOO_LARGE', status: 413 });
        }
        return buf.toString('utf8');
      };
      const resolved = await resolveRequest(req.url, req.method, origin, readBunBody);
      if (resolved.kind === 'response') {
        return new Response(resolved.body, { status: resolved.status, headers: resolved.headers });
      }
      let activeSub: Subscriber | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (req.signal.aborted) {
            try {
              controller.close();
            } catch {
              // Ignore close errors.
            }
            return;
          }
          const sub: Subscriber = {
            send(chunk: Uint8Array) {
              controller.enqueue(chunk);
            },
            close() {
              controller.close();
            },
          };
          activeSub = sub;
          addSubscriber(sub);
          try {
            sub.send(buildInitialSseFrame());
          } catch {
            removeSubscriber(sub);
            activeSub = null;
            return;
          }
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
      return new Response(stream, { status: 200, headers: resolved.headers });
    };
    const bunServer = await bindWithRetry(maxBindAttempts, bindRetryDelayMs, () =>
      bun.serve({
        hostname: '127.0.0.1',
        port,
        idleTimeout: 0,
        fetch: fetchHandler,
      }),
    );
    setBoundPort(bunServer.port);
    bunServer.unref();
    return {
      port: boundPort,
      baseUrl: selfOrigin,
      subscriberCount: () => subscribers.size,
      close() {
        closeAllSubscribers();
        bunServer.stop(true);
        return Promise.resolve();
      },
    };
  }

  const server = http.createServer((req, res) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    void resolveRequest(req.url || '/', req.method, origin, () => readNodeBodyBounded(req, MAX_PRIVACY_BODY_BYTES))
      .then((resolved) => {
        if (res.destroyed || res.writableEnded) return;
        if (resolved.kind === 'response') {
          res.writeHead(resolved.status, resolved.headers);
          res.end(resolved.body ?? undefined);
          return;
        }
        req.socket.setTimeout(0);
        req.socket.setKeepAlive(true, 15_000);
        res.setTimeout(0);
        res.writeHead(200, resolved.headers);
        const sub: Subscriber = {
          send(chunk: Uint8Array) {
            if (res.destroyed || res.writableEnded) {
              removeSubscriber(sub);
              return;
            }
            res.write(chunk);
          },
          close() {
            if (!res.destroyed && !res.writableEnded) {
              res.end();
            }
          },
        };
        const cleanup = (): void => {
          removeSubscriber(sub);
        };
        res.once('close', cleanup);
        res.once('error', cleanup);
        req.once('close', cleanup);
        addSubscriber(sub);
        try {
          sub.send(buildInitialSseFrame());
        } catch {
          cleanup();
        }
      })
      .catch(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(500, TEXT_PLAIN_HEADERS);
          res.end('Internal server error');
        }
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
  setBoundPort(await bindWithRetry(maxBindAttempts, bindRetryDelayMs, listenOnce));
  server.unref();

  return {
    port: boundPort,
    baseUrl: selfOrigin,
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
