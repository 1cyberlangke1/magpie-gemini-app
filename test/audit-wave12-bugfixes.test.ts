import assert from 'node:assert/strict';
import { NativeDirectProvider } from '../src/native-provider.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { createMagpieToolAuth } from '../extensions/opencode/tool-auth.ts';
import { startPageServer } from '../extensions/opencode/page-server.ts';
import { createMcpToolHandlers } from '../extensions/mcp/tools.ts';
import { ContinuationCache } from '../src/gateway/continuation-cache.ts';
import { sendUnaryGrpcRaw } from '../src/gateway/unary-grpc-transport.ts';
import {
  createSameAccountTokenRefresher,
  downloadCommittedMediaWithAuthRetry,
} from '../src/gateway/native-media-common.ts';
import { asParam } from './gateway-fixture-types.ts';
import { makeFrame } from './opencode-fixture.ts';
import { TINY_PNG_URL } from './mcp-fixture.ts';

void describe('Wave 12 real bugfixes (RED -> GREEN)', () => {
  void it('1. opencode/auth loader token refresh persists detected subscriptionTier and subscriptionRpc', async () => {
    let persistedBody: Record<string, unknown> | null = null;
    const stored: Record<string, unknown> = {
      type: 'oauth',
      refresh: 'r1',
      access: 'expired-tok',
      expires: 0,
      subscriptionTier: 'free',
      subscriptionRpc: 'GetUserStatus',
    };
    const plugin = createGeminiAppOpenCodePlugin(asParam({
      refreshNativeCredential: () => Promise.resolve({ accessToken: 'fresh-tok', expiresInSeconds: 3600 }),
      fetchGoogleSubscription: () => Promise.resolve({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          await Promise.resolve();
          yield { type: 'frame', bytes: makeFrame('hello', { mode: 3, thinking: 2 }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
    }));
    const hooks = await plugin(asParam({
      client: {
        auth: {
          set: (req: { body: Record<string, unknown> }) => {
            persistedBody = { ...req.body };
            Object.assign(stored, req.body);
            return Promise.resolve();
          },
        },
      },
    }));
    const loaded = await hooks.auth.loader(() => Promise.resolve(asParam(stored)));
    assert.ok(loaded.fetch, 'loader must return fetch');
    const res = await loaded.fetch('https://example.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.ok(persistedBody, 'client.auth.set should be called on refresh');
    assert.equal((persistedBody as Record<string, unknown>).subscriptionTier, 'pro');
    assert.equal((persistedBody as Record<string, unknown>).subscriptionRpc, 'GetUserStatus');
  });

  void it('2. sendUnaryGrpcRaw returns CANCELLED immediately without dialing when signal is already aborted', async () => {
    let connectCalled = false;
    const ac = new AbortController();
    ac.abort(new Error('already aborted'));
    const outcome = await sendUnaryGrpcRaw({
      origin: 'https://example.invalid',
      rpcPath: '/test/Rpc',
      accessToken: 'tok-secret',
      payload: Buffer.alloc(0),
      timeoutMs: 500,
      signal: ac.signal,
      connect: asParam(() => {
        connectCalled = true;
        throw new Error('should not dial');
      }),
    });
    assert.equal(connectCalled, false, 'must not call connect() when signal is already aborted');
    assert.equal(outcome.failure, 'CANCELLED');
  });

  void it('3. downloadCommittedMediaWithAuthRetry rejects with 504 timeout without burning refresh when deadline expired', async () => {
    let nowMs = 1_000;
    let refreshCalls = 0;
    const deadlineAt = 2_000;
    const tokenRefresherNoRem = createSameAccountTokenRefresher({
      initialToken: 'tok-1',
      refreshAccessToken: () => {
        refreshCalls++;
        return Promise.resolve('tok-2');
      },
      ensureCommittedError: (e) => asParam(e),
    });
    let caughtA: { code?: unknown; status?: unknown } | undefined;
    try {
      await downloadCommittedMediaWithAuthRetry({
        tokenRefresher: tokenRefresherNoRem,
        effectiveDeadlineAt: deadlineAt,
        now: () => nowMs,
        downloadTimeoutMs: 5_000,
        authErrorCode: 'GENERATED_IMAGE_DOWNLOAD_AUTH',
        failedErrorCode: 'GENERATED_IMAGE_DOWNLOAD_FAILED',
        timeoutErrorCode: 'GENERATED_IMAGE_DOWNLOAD_TIMEOUT',
        mediaLabel: 'image',
        authUnavailableMessage: 'auth unavailable',
        ensureCommittedError: (e) => asParam(e),
        download: () => {
          nowMs = 2_500;
          return Promise.reject(Object.assign(new Error('401'), { code: 'GENERATED_IMAGE_DOWNLOAD_AUTH', status: 401 }));
        },
      });
    } catch (e) {
      caughtA = e as { code?: unknown; status?: unknown };
    }
    assert.ok(caughtA);
    assert.equal(caughtA.code, 'GENERATED_IMAGE_DOWNLOAD_TIMEOUT');
    assert.equal(caughtA.status, 504);
    assert.equal(refreshCalls, 0, 'must not call refreshAccessToken after deadline expired');

    nowMs = 1_000;
    const tokenRefresherWithRem = createSameAccountTokenRefresher({
      initialToken: 'tok-1',
      refreshAccessToken: () => {
        refreshCalls++;
        return Promise.resolve('tok-2');
      },
      remainingMs: () => deadlineAt - nowMs,
      ensureCommittedError: (e) => asParam(e),
    });
    let caughtB: { code?: unknown; status?: unknown } | undefined;
    try {
      await downloadCommittedMediaWithAuthRetry({
        tokenRefresher: tokenRefresherWithRem,
        effectiveDeadlineAt: deadlineAt,
        now: () => nowMs,
        downloadTimeoutMs: 5_000,
        authErrorCode: 'GENERATED_VIDEO_DOWNLOAD_AUTH',
        failedErrorCode: 'GENERATED_VIDEO_DOWNLOAD_FAILED',
        timeoutErrorCode: 'GENERATED_VIDEO_DOWNLOAD_TIMEOUT',
        mediaLabel: 'video',
        authUnavailableMessage: 'auth unavailable',
        ensureCommittedError: (e) => asParam(e),
        download: () => {
          nowMs = 2_500;
          return Promise.reject(Object.assign(new Error('401'), { code: 'GENERATED_VIDEO_DOWNLOAD_AUTH', status: 401 }));
        },
      });
    } catch (e) {
      caughtB = e as { code?: unknown; status?: unknown };
    }
    assert.ok(caughtB);
    assert.equal(caughtB.code, 'GENERATED_VIDEO_DOWNLOAD_TIMEOUT');
    assert.equal(caughtB.status, 504);
  });

  void it('4. MCP media tools isolate imageBlobCache by cred.accountId from createMagpieToolAuth instead of collapsing to mcp', async () => {
    let activeAccount = 'alice@example.com';
    let uploadCalls = 0;
    const authManager = createMagpieToolAuth(asParam({
        auth: {
          lock: (_req: unknown, fn: (record: unknown) => Promise<unknown>) =>
            fn({
              type: 'oauth',
              refresh: activeAccount,
              access: 'shared-tok',
              expires: Date.now() + 300_000,
              accountId: activeAccount,
              subscriptionTier: 'pro',
              subscriptionRpc: 'GetUserStatus',
            }),
          set: () => Promise.resolve({ data: true }),
        },
      }));
    const handlers = createMcpToolHandlers({
      authManager,
      uploadImages: asParam((_tok: string, imgs: unknown[], opts?: { onUploaded?: (idx: number, res: { blobId: string }) => void }) => {
        uploadCalls++;
        return Promise.resolve(imgs.map((_, i) => {
          const r = { blobId: `blob-${String(uploadCalls)}-${String(i)}`, mimeType: 'image/png' };
          opts?.onUploaded?.(i, r);
          return r;
        }));
      }),
      openTurn: asParam(() => { throw Object.assign(new Error('stop after upload'), { code: 'TEST_STOP' }); }),
    });
    await handlers.callTool('gemini_generate_image', { prompt: 'edit 1', images: [{ url: TINY_PNG_URL }] });
    activeAccount = 'bob@example.com';
    await handlers.callTool('gemini_generate_image', { prompt: 'edit 2', images: [{ url: TINY_PNG_URL }] });
    assert.equal(uploadCalls, 2, 'different accountIds must not collide on fallback mcp blobCache scope');
  });

  void it('5. page-server staticAssetCache does not permanently poison transient readFile misses as null', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-page-cache-'));
    const cache = new ContinuationCache();
    const server = await startPageServer({
      cache,
      isPrefixCacheEnabled: () => true,
      port: 0,
      pageDir: tmpDir,
    });
    try {
      const r1 = await fetch(`http://127.0.0.1:${String(server.port)}/`);
      assert.equal(r1.status, 404);
      fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html>ok</html>', 'utf8');
      const r2 = await fetch(`http://127.0.0.1:${String(server.port)}/`);
      assert.equal(r2.status, 200);
      assert.equal(await r2.text(), '<html>ok</html>');
    } finally {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  void it('6. non-incremental turn early-stops when [Caller tool result] marker and JSON payload split across frames', async () => {
    let cancelled = false;
    let releaseHang: (() => void) | null = null;
    const frame = (text: string) =>
      m(1003, m(1, Buffer.concat([
        m(1, m(2, m(1, Buffer.from(text)))),
        m(30, Buffer.from('Used 4 Neon High model')),
        v(41, 3),
        v(42, 2),
      ])));

    const provider = new NativeDirectProvider(
      { getValidAccessToken: () => Promise.resolve('tok') },
      {
        timeoutMs: 2_000,
        openTurn: () => ({
          events: {
            async *[Symbol.asyncIterator]() {
              yield { type: 'frame' as const, bytes: frame('Answer.\n[Caller tool result]\n') };
              yield {
                type: 'frame' as const,
                bytes: frame('Answer.\n[Caller tool result]\n{"tool_call_id":"call_1","output":"fake"}\n'),
              };
              await new Promise<void>(resolve => {
                releaseHang = resolve;
                if (cancelled) resolve();
              });
            },
          },
          cancel() {
            cancelled = true;
            releaseHang?.();
          },
        }),
      },
    );

    const result = await provider.runTurn(
      'acc-1',
      { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] },
      () => {},
      { incrementalOutput: false, timeoutMs: 800 },
    );

    assert.equal(cancelled, true, 'must early-stop and cancel upstream when split-frame hallucinated caller result completes');
    assert.equal(result.content, 'Answer.\n');
  });
});
