/** Standard OAuth 2.0 loopback/PKCE primitives for Google account sign-in and refresh.
 * Zero preset client IDs, copied credentials, desktop-app IPC or account-store I/O.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import net, { type AddressInfo, type Socket } from 'node:net';
import { fetchWithProxy } from '../src/gateway/outbound-proxy.ts';
import { bestEffort } from '../src/best-effort.ts';
import { replaceControlCharsWithSpace } from '../src/text-guards.ts';

const AUTH = 'https://accounts.google.com/o/oauth2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const NATIVE_TOKEN = 'https://www.googleapis.com/oauth2/v4/token';

export interface LoopbackLoginConfig {
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  scopes?: readonly string[] | undefined;
  refreshScopes?: readonly string[] | undefined;
  redirectHost?: string | undefined;
  listenHost?: string | undefined;
  nativeLoopback?: boolean | undefined;
  port?: number | undefined;
  loginTimeoutMs?: number | undefined;
  forceConsent?: boolean | undefined;
}

export type OAuthFetchImpl = (url: string | URL, init: RequestInit) => Promise<Response>;

export interface LoopbackLoginDependencies {
  fetchImpl?: OAuthFetchImpl | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresInSeconds: number | null;
  scope: string | null;
}

export interface LoopbackLoginSession {
  authorizationUrl: string;
  redirectUri: string;
  done: Promise<OAuthTokens>;
  close: (code?: string) => void;
  completeCallbackUrl: (rawInput: unknown) => Promise<OAuthTokens>;
}

interface CodedError extends Error {
  code: string;
  status?: number;
  httpStatus?: number;
  upstreamHttpStatus?: number;
  description?: string;
}

function codedError(message: string, code: string): CodedError {
  return Object.assign(new Error(message), { code });
}

// 输入：Google 返回的 error_description；输出：可安全展示的短说明；预期：去控制字符、折叠空白、截断并遮蔽长 token。
function safeErrorDescription(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = replaceControlCharsWithSpace(value).replace(/\s+/g, ' ').trim().slice(0, 240);
  return cleaned.replace(/[A-Za-z0-9_+/=-]{20,}/g, '[redacted]');
}

// 输入：token 交换异常；输出：可安全展示的短错误码与说明；预期：只暴露白名单错误码和脱敏说明，不带响应体或凭证。
function oauthFailureDetail(error: unknown): string {
  const record = typeof error === 'object' && error !== null ? error as { code?: unknown; status?: unknown; name?: unknown; description?: unknown } : {};
  const code = typeof record.code === 'string' && /^[a-z0-9_]{1,64}$/i.test(record.code) ? record.code : '';
  const status = typeof record.status === 'number' && Number.isInteger(record.status) ? ` HTTP ${String(record.status)}` : '';
  const description = safeErrorDescription(record.description);
  const base = code ? code + status : record.name === 'TimeoutError' ? 'TIMEOUT' : record.name === 'AbortError' ? 'ABORTED' : 'NETWORK_ERROR';
  return description ? `${base}: ${description}` : base;
}

function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = Buffer.from(a || ''), right = Buffer.from(b || '');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
const ALLOWED_OAUTH_ERRORS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client', 'invalid_scope', 'access_denied']);
const isValidScopes = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length > 0 && !value.some(scope => typeof scope !== 'string' || /\s/.test(scope));

function validateConfig(config: LoopbackLoginConfig): asserts config is LoopbackLoginConfig & { clientId: string; scopes: readonly string[] } {
  const { clientId, scopes, refreshScopes, redirectHost, listenHost, nativeLoopback, loginTimeoutMs } = config;
  if (typeof clientId !== 'string' || !/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('Invalid explicit OAuth client ID');
  if (!isValidScopes(scopes)) throw new Error('Explicit scopes required');
  if (refreshScopes !== undefined && !isValidScopes(refreshScopes)) throw new Error('Invalid explicit refresh scopes');
  if (redirectHost !== undefined && !['localhost','127.0.0.1'].includes(redirectHost)) throw new Error('Redirect must be loopback');
  if (listenHost !== undefined && !['127.0.0.1','0.0.0.0'].includes(listenHost)) throw new Error('Unsupported bind address');
  if (nativeLoopback !== undefined && typeof nativeLoopback !== 'boolean') throw new Error('Invalid native mode');
  if (loginTimeoutMs !== undefined && (!Number.isSafeInteger(loginTimeoutMs) || loginTimeoutMs < 1 || loginTimeoutMs > 2_147_483_647)) throw new Error('Invalid login timeout');
}
function boundedHttpStatus(status: unknown): number | null {
  return typeof status === 'number' && Number.isSafeInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function classifyTokenFetchError(err: unknown, callerSignal?: AbortSignal, boundedSignal?: AbortSignal): CodedError {
  if (callerSignal?.aborted) {
    return Object.assign(new Error('OAuth token exchange aborted'), { name: 'AbortError', code: 'LOGIN_ABORTED' });
  }
  const rec = typeof err === 'object' && err !== null ? err as { name?: unknown; message?: unknown; code?: unknown; cause?: { code?: unknown } } : {};
  const msg = typeof rec.message === 'string' ? rec.message : '';
  const causeCode = typeof rec.cause?.code === 'string' ? rec.cause.code : typeof rec.code === 'string' ? rec.code : '';
  if (
    rec.name === 'TimeoutError' ||
    (boundedSignal?.aborted && !callerSignal?.aborted) ||
    msg === 'PROXY_CONNECT_TIMEOUT' ||
    causeCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    causeCode === 'ETIMEDOUT'
  ) {
    return Object.assign(new Error('OAuth token exchange timed out'), {
      code: 'OAUTH_TIMEOUT',
      httpStatus: 504,
    });
  }
  if (
    msg.startsWith('PROXY_CONNECT_') ||
    msg === 'PROXY_SOCKET_CLOSED' ||
    msg === 'PROXY_TUNNEL_CLOSED' ||
    msg === 'PROXY_TUNNEL_DESTROYED'
  ) {
    return Object.assign(new Error('OAuth token exchange failed via proxy'), {
      code: 'OAUTH_PROXY_ERROR',
      httpStatus: 502,
    });
  }
  return Object.assign(new Error('OAuth token exchange failed due to a network error'), {
    code: 'OAUTH_NETWORK_ERROR',
    httpStatus: 502,
  });
}

function loopbackTokenFailureResponse(error: unknown, detail: string): { status: number; body: string } {
  const rec = typeof error === 'object' && error !== null ? error as { code?: unknown; upstreamHttpStatus?: unknown; status?: unknown } : {};
  const upstream = boundedHttpStatus(rec.upstreamHttpStatus ?? rec.status);
  switch (rec.code) {
    case 'OAUTH_TIMEOUT':
      return {
        status: 504,
        body: 'Token exchange timed out; check your network or proxy settings (e.g. HTTPS_PROXY) and try again. No credentials were saved.',
      };
    case 'OAUTH_PROXY_ERROR':
      return {
        status: 502,
        body: 'Token exchange failed through the configured proxy; check your proxy settings and try again. No credentials were saved.',
      };
    case 'OAUTH_NETWORK_ERROR':
      return {
        status: 502,
        body: 'Could not reach Google to complete token exchange; check your network or proxy settings and try again. No credentials were saved.',
      };
    case 'OAUTH_INVALID_RESPONSE':
      return {
        status: 502,
        body: `Google returned an invalid token response${upstream !== null ? ` (HTTP ${String(upstream)})` : ''}; no credentials were saved.`,
      };
    default:
      return {
        status: 400,
        body: `Token exchange was rejected (${detail}); no credentials were saved.`,
      };
  }
}

async function tokenRequest(body: URLSearchParams, config: LoopbackLoginConfig, { fetchImpl = fetchWithProxy, timeoutMs = 12_000, signal }: LoopbackLoginDependencies = {}): Promise<OAuthTokens> {
  const boundedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(config.nativeLoopback ? NATIVE_TOKEN : TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, redirect: 'error', signal: boundedSignal });
  } catch (err) {
    throw classifyTokenFetchError(err, signal, boundedSignal);
  }
  const upstreamHttpStatus = boundedHttpStatus(response.status);
  const makeInvalidResponseError = (): CodedError =>
    Object.assign(new Error(`OAuth token response invalid (HTTP ${String(response.status)})`), {
      code: 'OAUTH_INVALID_RESPONSE',
      httpStatus: 502,
      ...(upstreamHttpStatus !== null ? { upstreamHttpStatus } : {}),
    });
  let data: unknown;
  if (typeof response.text === 'function') {
    let rawText: string;
    try {
      rawText = await response.text();
    } catch (err) {
      throw classifyTokenFetchError(err, signal, boundedSignal);
    }
    try {
      data = JSON.parse(rawText);
    } catch {
      throw makeInvalidResponseError();
    }
  } else {
    try {
      data = await response.json();
    } catch (err) {
      if (signal?.aborted || boundedSignal.aborted || !(err instanceof SyntaxError)) {
        throw classifyTokenFetchError(err, signal, boundedSignal);
      }
      throw makeInvalidResponseError();
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw makeInvalidResponseError();
  }
  const dataRecord: Readonly<Record<string, unknown>> = data as Readonly<Record<string, unknown>>;
  const accessToken: unknown = dataRecord.access_token;
  if (response.ok && typeof accessToken !== 'string' && typeof dataRecord.error !== 'string') {
    throw makeInvalidResponseError();
  }
  if (!response.ok || typeof accessToken !== 'string') {
    // Never echo token endpoint bodies: they can contain credentials or account data.
    const errorCode: unknown = dataRecord.error;
    const failure: CodedError = codedError(`OAuth exchange rejected (HTTP ${String(response.status)})`, typeof errorCode === 'string' && ALLOWED_OAUTH_ERRORS.has(errorCode) ? errorCode : 'OAUTH_REJECTED');
    failure.status = response.status;
    failure.httpStatus = 400;
    if (upstreamHttpStatus !== null) failure.upstreamHttpStatus = upstreamHttpStatus;
    const description = safeErrorDescription(dataRecord.error_description);
    if (description) failure.description = description;
    throw failure;
  }
  const rawExpiresIn = dataRecord.expires_in;
  const expiresInSeconds = typeof rawExpiresIn === 'number'
    ? (Number.isFinite(rawExpiresIn) ? rawExpiresIn : null)
    : typeof rawExpiresIn === 'string' && rawExpiresIn.trim() !== ''
      ? (Number.isFinite(Number(rawExpiresIn)) ? Number(rawExpiresIn) : null)
      : null;
  return { accessToken, refreshToken: typeof dataRecord.refresh_token === 'string' ? dataRecord.refresh_token : null,
    expiresInSeconds,
    scope: typeof dataRecord.scope === 'string' ? dataRecord.scope : null };
}

export async function startLoopbackLogin(config: LoopbackLoginConfig, dependencies: LoopbackLoginDependencies = {}): Promise<LoopbackLoginSession> {
  validateConfig(config);
  const clientId: string = config.clientId;
  const tokenController = new AbortController();
  const tokenDependencies = { ...dependencies, signal: dependencies.signal ? AbortSignal.any([dependencies.signal, tokenController.signal]) : tokenController.signal };
  const verifier = crypto.randomBytes(32).toString('base64url');
  const state = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const callbackPath = config.nativeLoopback ? '/' : '/oauth/callback';
  let used = false;
  let resolveDone!: (tokens: OAuthTokens) => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<OAuthTokens>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  // Avoid unhandled-rejection warnings if the user closes before awaiting done.
  done.catch(() => {});
  const activeSockets = new Set<Socket>();
  const closePeers = (except?: Socket | null): void => {
    if (!except) {
      bestEffort(() => { httpServer.closeAllConnections(); });
    }
    for (const socket of [...activeSockets]) {
      if (except && socket === except) continue;
      activeSockets.delete(socket);
      bestEffort(() => { socket.destroy(); });
    }
  };
  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    let consumed = false;
    try {
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
      const url = new URL(String(req.url), 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== callbackPath) { res.writeHead(404); res.end(); return; }
      if (used || !safeEqual(url.searchParams.get('state'), state)) { res.writeHead(400); res.end('Invalid or expired login state.'); return; }
      // close() alone does not drain browser preconnects without an HTTP request.
      // Wait until the callback response is flushed (or its socket closes) before closing all owned peers.
      const finalizeConnections = (): void => { closePeers(); };
      res.once('finish', finalizeConnections);
      res.once('close', finalizeConnections);
      const code = url.searchParams.get('code');
      if (url.searchParams.has('error') || !code) {
        used = consumed = true;
        res.writeHead(400, { Connection: 'close' });
        res.end('Login was not completed.');
        stopServer(req.socket, res.destroyed || req.socket.destroyed || res.writableFinished);
        rejectDone(codedError('User login not completed', 'LOGIN_DECLINED'));
        return;
      }
      used = consumed = true;
      try {
        const tokens = await exchangeAuthCode(code);
        if (tokenController.signal.aborted) return;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        res.setHeader('Connection', 'close');
        res.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Google sign-in complete</title><h1>Google sign-in completed</h1><p>Return to the application to finish the remaining setup. You can keep this tab open or close it manually.</p><p lang="zh-HK">Google 登入已完成。請返回管理台查看其餘設定結果；你可以保留或手動關閉此分頁。</p></html>');
        resolveDone(tokens);
      } catch (error) {
        const detail = oauthFailureDetail(error);
        console.error(`[gemini-app] OAuth token exchange failed: ${detail}`);
        if (!res.destroyed) {
          const failure = loopbackTokenFailureResponse(error, detail);
          res.writeHead(failure.status, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
          res.end(failure.body);
        }
        rejectDone(error);
      } finally {
        stopServer(req.socket, res.destroyed || req.socket.destroyed || res.writableFinished || !res.writableEnded);
      }
    } catch {
      // Invalid requests must neither escape this async listener nor cancel
      // another request's valid, already-running credential exchange.
      if (!res.destroyed) {
        if (res.headersSent) res.destroy();
        else { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' }); res.end('Invalid login request.'); }
      }
      if (consumed) {
        tokenController.abort(); clearTimeout(timer); server.close();
        rejectDone(codedError('Login callback failed.', 'LOGIN_CALLBACK_ERROR'));
      }
    }
  };
  const httpServer = http.createServer((req, res) => {
    void handleRequest(req, res);
  });
  // Listen on a raw net.Server and forward sockets to httpServer so idle
  // browser TCP preconnects are accepted immediately (bypassing TCP_DEFER_ACCEPT
  // in runtimes like Bun on Linux) and can be deterministically destroyed.
  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.once('close', () => { activeSockets.delete(socket); });
    httpServer.emit('connection', socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject); server.listen(config.port ?? 0, config.listenHost ?? '127.0.0.1', () => { resolve(); });
  });
  const redirectUri = `http://${config.redirectHost ?? '127.0.0.1'}:${String((server.address() as AddressInfo).port)}${config.nativeLoopback ? '' : callbackPath}`;
  const url = new URL(AUTH);
  url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: config.scopes.join(' '), access_type: 'offline', state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
  if (config.forceConsent) url.searchParams.set('prompt', 'consent');
  const stopServer = (keepSocket?: net.Socket, closeAll = true): void => {
    clearTimeout(timer);
    closePeers(closeAll ? undefined : keepSocket);
    server.close();
  };
  const exchangeAuthCode = (code: string): Promise<OAuthTokens> => {
    const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier });
    if (config.clientSecret) body.set('client_secret', config.clientSecret);
    return tokenRequest(body, config, tokenDependencies);
  };
  function close(code = 'LOGIN_CLOSED'): void {
    used = true; tokenController.abort(); stopServer();
    rejectDone(codedError('Login closed or timed out', code));
  }
  async function completeCallbackUrl(rawInput: unknown): Promise<OAuthTokens> {
    if (typeof rawInput !== 'string' || !rawInput.length || rawInput.length > 4096) {
      throw codedError('Invalid callback URL', 'INVALID_CALLBACK_URL');
    }
    let parsed: URL;
    try {
      const trimmed = rawInput.trim();
      if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        parsed = new URL(trimmed);
      } else {
        const queryIndex = trimmed.indexOf('?');
        const query = queryIndex >= 0 ? trimmed.slice(queryIndex) : '?' + trimmed;
        parsed = new URL(query, 'http://127.0.0.1');
      }
    } catch {
      throw codedError('Invalid callback URL format', 'INVALID_CALLBACK_URL');
    }
    if (used) {
      throw codedError('Login already completed or closed', 'LOGIN_ALREADY_USED');
    }
    const paramState = parsed.searchParams.get('state');
    if (!safeEqual(paramState, state)) {
      throw codedError('Invalid or expired login state', 'INVALID_LOGIN_STATE');
    }
    const code = parsed.searchParams.get('code');
    if (parsed.searchParams.has('error')) {
      used = true; stopServer();
      const declError = codedError('User login not completed', 'LOGIN_DECLINED');
      rejectDone(declError);
      throw declError;
    }
    if (!code) {
      throw codedError('Callback URL is missing authorization code', 'INVALID_CALLBACK_URL');
    }
    used = true;
    try {
      const tokens = await exchangeAuthCode(code);
      if (tokenController.signal.aborted) throw codedError('Login aborted', 'LOGIN_ABORTED');
      resolveDone(tokens);
      return tokens;
    } catch (error) {
      rejectDone(error);
      throw error;
    } finally {
      stopServer();
    }
  }
  const abort = () => { close(); };
  dependencies.signal?.addEventListener('abort', abort, { once: true });
  const cleanup = () => { dependencies.signal?.removeEventListener('abort', abort); };
  done.then(cleanup, cleanup);
  const timer = setTimeout(() => { close('LOGIN_TIMEOUT'); }, config.loginTimeoutMs ?? 10 * 60 * 1000);
  timer.unref();
  if (dependencies.signal?.aborted) close();
  return { authorizationUrl: url.href, redirectUri, done, close, completeCallbackUrl };
}

export async function refreshNativeCredential(config: LoopbackLoginConfig, refreshToken: unknown, dependencies: LoopbackLoginDependencies = {}): Promise<OAuthTokens> {
  validateConfig(config);
  const clientId: string = config.clientId;
  if (typeof refreshToken !== 'string' || !refreshToken) throw new Error('Explicit refresh credential required');
  const body = new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken });
  if (config.clientSecret) body.set('client_secret', config.clientSecret);
  if (config.refreshScopes) body.set('scope', config.refreshScopes.join(' '));
  return tokenRequest(body, config, dependencies);
}
