import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { bestEffort } from '../../src/best-effort.ts';

// 输入：桥接令牌请求头；输出：不可猜测的本地桥接凭据名；预期：与原 v2.ts 的公开导出一致。
export const BRIDGE_TOKEN_HEADER = 'x-gemini-app-bridge-token';

export const MAX_BRIDGE_BODY_BYTES = 64 * 1024 * 1024;
export const MAX_BRIDGE_TOTAL_BODY_BYTES = 128 * 1024 * 1024;
export const BRIDGE_TIMEOUT_MS = 300_000;
const BRIDGE_CANONICAL_CHAT_URL = 'http://127.0.0.1/v1/chat/completions';

// 输入：两个任意值；输出：是否均为相等字符串；预期：非字符串返回 false。
function timingSafeEqualString(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// 输入：Node 请求与字节预算回调；输出：完整 body 与已保留字节数；预期：超限或中止时拒绝并释放预算。
function readNodeRequestBody(
  req: http.IncomingMessage,
  { maxBytes, reserveBytes, releaseBytes }: {
    maxBytes: number;
    reserveBytes: (n: number) => boolean;
    releaseBytes: (n: number) => void;
  },
): Promise<{ buffer: Buffer; reserved: number }> {
  return new Promise<{ buffer: Buffer; reserved: number }>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      if (total > 0) {
        releaseBytes(total);
        total = 0;
      }
      reject(err);
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      const nextTotal = total + chunk.length;
      if (nextTotal > maxBytes) {
        req.pause();
        fail(Object.assign(new Error('Request body too large'), { code: 'PAYLOAD_TOO_LARGE', status: 413 }));
        return;
      }
      if (!reserveBytes(chunk.length)) {
        req.pause();
        fail(
          Object.assign(new Error('Bridge request memory budget exceeded'), {
            code: 'PAYLOAD_TOO_LARGE',
            status: 413,
          }),
        );
        return;
      }
      total = nextTotal;
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const buffer = Buffer.concat(chunks);
      chunks.length = 0;
      resolve({ buffer, reserved: total });
    };

    const onError = (err: Error) => { fail(err); };
    const onAborted = () => {
      fail(Object.assign(new Error('Client aborted request'), { code: 'CLIENT_ABORTED', status: 499 }));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

// 输入：请求/响应与错误字段；输出：无；预期：头已发送时不重复写，并按需关闭连接。
function writeJsonError(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  code: unknown,
  message: unknown,
  { forceClose = false }: { forceClose?: boolean | undefined } = {},
): void {
  if (res.headersSent || res.writableEnded) return;
  const shouldClose = forceClose || !req.complete;
  const headers = {
    'content-type': 'application/json',
    ...(shouldClose ? { connection: 'close' } : {}),
  };
  res.writeHead(status, headers);
  res.end(
    JSON.stringify({
      error: {
        message,
        type: status === 401 ? 'authentication_error' : status >= 500 ? 'server_error' : 'invalid_request_error',
        code,
      },
    }),
  );
  if (shouldClose) {
    res.once('finish', () => {
      bestEffort(() => { req.destroy(); });
    });
  }
}

// 输入：被桥接的 fetch 与正文上限；输出：本地桥接句柄；预期：仅回环监听且校验令牌后转发。
export interface OpenCodeV2BridgeHandle {
  token: string;
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startOpenCodeV2Bridge({
  openCodeFetch,
  maxBodyBytes = MAX_BRIDGE_BODY_BYTES,
  maxTotalBodyBytes = Math.max(maxBodyBytes, MAX_BRIDGE_TOTAL_BODY_BYTES),
}: {
  openCodeFetch: (input: string, init: RequestInit) => Promise<Response>;
  maxBodyBytes?: number | undefined;
  maxTotalBodyBytes?: number | undefined;
}): Promise<OpenCodeV2BridgeHandle> {
  const token = crypto.randomBytes(32).toString('hex');
  const activeControllers = new Set<AbortController>();
  let inflightBodyBytes = 0;

  const reserveBytes = (n: number): boolean => {
    if (inflightBodyBytes + n > maxTotalBodyBytes) return false;
    inflightBodyBytes += n;
    return true;
  };
  const releaseBytes = (n: number): void => {
    inflightBodyBytes = Math.max(0, inflightBodyBytes - n);
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const providedToken = typeof req.headers[BRIDGE_TOKEN_HEADER] === 'string'
      ? req.headers[BRIDGE_TOKEN_HEADER]
      : '';
    if (!timingSafeEqualString(providedToken, token)) {
      writeJsonError(req, res, 401, 'BRIDGE_UNAUTHORIZED', 'Missing or invalid bridge token', { forceClose: !req.complete });
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      writeJsonError(req, res, 400, 'INVALID_URL', 'Invalid request URL', { forceClose: !req.complete });
      return;
    }

    if (req.method !== 'POST' || (pathname !== '/v1/chat/completions' && pathname !== '/chat/completions')) {
      writeJsonError(req, res, 404, 'NOT_FOUND', 'Unsupported bridge endpoint', { forceClose: !req.complete });
      return;
    }

    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      writeJsonError(req, res, 413, 'PAYLOAD_TOO_LARGE', 'Request body too large', { forceClose: true });
      return;
    }

    const abortController = new AbortController();
    activeControllers.add(abortController);
    const isResWritableEnded = (): boolean => res.writableEnded;
    const isResDestroyed = (): boolean => res.destroyed;
    const isAborted = (): boolean => abortController.signal.aborted;
    const onDisconnect = () => {
      if (!isResWritableEnded()) {
        abortController.abort(new Error('OpenCode client disconnected'));
      }
    };
    req.on('aborted', onDisconnect);
    res.on('close', onDisconnect);

    let reservedBodyBytes = 0;
    const releaseReserved = () => {
      if (reservedBodyBytes > 0) {
        releaseBytes(reservedBodyBytes);
        reservedBodyBytes = 0;
      }
    };

    try {
      const { buffer: bodyBuffer, reserved } = await readNodeRequestBody(req, {
        maxBytes: maxBodyBytes,
        reserveBytes,
        releaseBytes,
      });
      reservedBodyBytes = reserved;

      // On Bun's node:http, pre-header client aborts after body completion fire a second 'close' on req
      // rather than req 'aborted' or res 'close'. Do NOT attach this on Node, where req 'close' fires
      // normally on body completion.
      if (process.versions.bun) {
        req.on('close', onDisconnect);
      }

      const fetchPromise = openCodeFetch(BRIDGE_CANONICAL_CHAT_URL, {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type'] || 'application/json' },
        body: new Uint8Array(bodyBuffer),
        signal: abortController.signal,
      });
      // Release body byte accounting once passed into openCodeFetch (which parses JSON immediately).
      releaseReserved();

      const response = await fetchPromise;

      if (isResWritableEnded() || isResDestroyed() || isAborted()) {
        const responseBody = response.body;
        if (responseBody) await responseBody.cancel().catch(() => {});
        return;
      }

      const outHeaders: Record<string, string> = {};
      for (const [key, value] of response.headers.entries()) {
        const lower = key.toLowerCase();
        if (lower === 'transfer-encoding' || lower === 'content-length') continue;
        outHeaders[key] = value;
      }
      if (!outHeaders['content-type']) {
        outHeaders['content-type'] = 'application/json';
      }
      res.writeHead(response.status, outHeaders);
      res.flushHeaders();

      if (!response.body) {
        res.end();
        return;
      }

      const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (isResWritableEnded() || isResDestroyed() || isAborted()) {
            await reader.cancel().catch(() => {});
            break;
          }
          const ok = res.write(Buffer.from(value));
          if (!ok && !isResDestroyed() && !isAborted()) {
            try {
              await once(res, 'drain', { signal: abortController.signal });
            } catch {
              await reader.cancel().catch(() => {});
              break;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (!isResWritableEnded() && !isResDestroyed()) {
        res.end();
      }
    } catch (err) {
      releaseReserved();
      if (abortController.signal.aborted || res.destroyed) {
        if (!res.writableEnded) {
          bestEffort(() => { res.end(); });
        }
        return;
      }
      const errView = err as { status?: unknown; code?: unknown; message?: unknown } | null;
      const status = Number.isInteger(errView?.status) && (errView?.status as number) >= 400 && (errView?.status as number) < 600 ? (errView?.status as number) : 502;
      if (!res.headersSent) {
        writeJsonError(req, res, status, errView?.code || 'BRIDGE_ERROR', errView?.message || 'Bridge request failed', {
          forceClose: status === 413 || !req.complete,
        });
      } else if (!res.writableEnded) {
        // After SSE headers are sent, abort the socket rather than sending a clean EOF
        // so downstream clients observe a stream error instead of silent truncation.
        const safeError = err instanceof Error ? err : Object.assign(new Error('Bridge stream error'), { cause: err });
        bestEffort(() => { res.destroy(safeError); });
      }
    } finally {
      releaseReserved();
      activeControllers.delete(abortController);
      req.off('aborted', onDisconnect);
      req.off('close', onDisconnect);
      res.off('close', onDisconnect);
    }
  };
  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(undefined);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
  server.unref();

  const address = server.address();
  if (!address || typeof address === 'string' || !Number.isInteger(address.port)) {
    server.close();
    throw new Error('Failed to bind OpenCode V2 loopback bridge port');
  }

  let closePromise: Promise<void> | null = null;
  return {
    token,
    port: address.port,
    baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        for (const ctrl of [...activeControllers]) {
          bestEffort(() => { ctrl.abort(new Error('OpenCode V2 bridge closing')); });
        }
        await new Promise<void>((resolve) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(fallbackTimer);
            resolve(undefined);
          };
          const fallbackTimer = setTimeout(finish, 2000);
          fallbackTimer.unref();
          try {
            server.close(finish);
            server.closeIdleConnections();
            server.closeAllConnections();
          } catch {
            finish();
          }
        });
      })();
      return closePromise;
    },
  };
}
