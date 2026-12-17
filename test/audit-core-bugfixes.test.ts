import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fsp from 'node:fs/promises';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { frameGrpcMessage } from '../native-wire/robin-current.ts';
import { normalizeChatRequest } from '../src/openai-contract.ts';
import { NativeDirectProvider } from '../src/native-provider.ts';
import { executeNativeTurn } from '../src/native-turn-executor.ts';
import { protocolError } from '../src/tool-protocol.ts';
import { createImageBlobCache, resolveNativeImageAttachments } from '../src/gateway/image-upload.ts';
import { openDirectTurn } from '../src/gateway/native-transport.ts';
import { createContinuationStore } from '../src/gateway/continuation-store.ts';
import { ContinuationCache } from '../src/gateway/continuation-cache.ts';
import { createOpenCodeFetch, type OpenTurnFunction } from '../extensions/opencode/fetch.ts';
import { createOpenCodeAuthHook, type StoredAuthRecord } from '../extensions/opencode/auth.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, pendingAsyncIterable, responseJson, runAsync, textValue } from './strict-helpers.ts';

const CHAT_URL = `${VIRTUAL_BASE_URL}/chat/completions`;

const contFrame = (convId: string, token = 'tok_opaque_1') =>
  m(1014, m(1, Buffer.concat([
    m(1, Buffer.from(convId, 'utf8')),
    m(2, Buffer.from(token, 'utf8')),
  ])));

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-audit-bugfixes-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

async function http2ServerFor(
  t: TestContext,
  handler: (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => void,
) {
  const server = http2.createServer();
  server.on('stream', handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => { resolve(); }));
  t.after(() => new Promise<void>((resolve) => server.close(() => { resolve(); })));
  return () => http2.connect(`http://127.0.0.1:${textValue((server.address() as AddressInfo).port)}`);
}

// Bug 1a: OpenCode stream timeout returns HTTP 504 + NATIVE_TURN_TIMEOUT (not 499 / NATIVE_TURN_ABORTED)
void test('Bug 1a: OpenCode stream timeout returns HTTP 504 and NATIVE_TURN_TIMEOUT', async () => {
  let hangTimer: ReturnType<typeof setTimeout> | undefined;
  const openTurn = asParam<OpenTurnFunction>(() => {
    hangTimer = setTimeout(() => {}, 2_000);
    return {
      events: pendingAsyncIterable(),
      cancel: () => { if (hangTimer) clearTimeout(hangTimer); },
      getSafeStatus: () => ({ httpStatus: null, grpcStatus: null, ended: false, receivedBytes: 0, requestBytes: 0 }),
    };
  });

  const fetcher = createOpenCodeFetch({
    resolveAccessToken: () => Promise.resolve({ accessToken: 'tok-timeout', subscriptionTier: 'pro', accountEpoch: 1 }),
    openTurn,
    timeoutMs: 40,
    prefixCacheEnabled: false,
    prefixCachePersist: false,
  });

  const res = await fetcher(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });

  assert.equal(res.status, 504, `expected HTTP 504 on stream timeout, got ${String(res.status)}`);
  const body = await responseJson<{ error?: { code?: string } }>(res);
  assert.equal(body.error?.code, 'NATIVE_TURN_TIMEOUT');
});

// Bug 1b: Aborting executeNativeTurn outside bounded(...) does not emit unhandledRejection
void test('Bug 1b: aborting executeNativeTurn outside bounded() does not emit unhandledRejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);

  try {
    const ac = new AbortController();
    const provider = new NativeDirectProvider(
      {
        getValidAccessToken: () => {
          // Abort synchronously before bounded() attaches to the deadline promise, then throw.
          ac.abort();
          throw protocolError('NATIVE_PERMISSION_OR_AUTH', 401);
        },
      },
      {
        openTurn: asParam<NonNullable<ConstructorParameters<typeof NativeDirectProvider>[1]>['openTurn']>(() => ({
          events: asyncFromSync([]),
          cancel: () => {},
          getSafeStatus: () => ({ httpStatus: null, grpcStatus: null, ended: false, receivedBytes: 0, requestBytes: 0 }),
        })),
        modelAlias: 'gemini-neon',
        allowAutoModel: false,
        timeoutMs: 5_000,
      },
    );

    const body = normalizeChatRequest({
      model: 'gemini-neon',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });

    await assert.rejects(() => executeNativeTurn(provider, 'acc-1', body, () => {}, { signal: ac.signal, timeoutMs: 5_000 }));

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(unhandled.length, 0, `expected 0 unhandledRejections, got ${String(unhandled.length)}`);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

// Bug 2: blobCache.deleteAccount('acc-1') evicts entries written by resolveNativeImageAttachments
void test('Bug 2: blobCache.deleteAccount evicts entries written by resolveNativeImageAttachments', async () => {
  const blobCache = createImageBlobCache();
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  const uploadImages = () => Promise.resolve([{ blobId: 'blob-1', mimeType: 'image/png' }]);

  await resolveNativeImageAttachments('tok-a', [{ data: pngBytes, mimeType: 'image/png' }], {
    accountId: 'acc-1',
    blobCache,
    uploadImages,
  });
  await resolveNativeImageAttachments('tok-b', [{ data: pngBytes, mimeType: 'image/png' }], {
    accountId: 'acc-10',
    blobCache,
    uploadImages,
  });
  assert.equal(blobCache.size, 2);

  blobCache.deleteAccount('acc-1');
  assert.equal(blobCache.size, 1, 'expected acc-1 entry to be evicted while keeping acc-10');
});

// Bug 3a: openDirectTurn rejects empty grpc-status: "" with NATIVE_INVALID_STATUS
void test('Bug 3a: openDirectTurn rejects empty grpc-status header with NATIVE_INVALID_STATUS', async (t) => {
  const connect = await http2ServerFor(t, (stream) => {
    stream.resume();
    stream.on('end', () => {
      stream.respond(
        { ':status': 200, 'content-type': 'application/grpc' },
        { waitForTrailers: true },
      );
      stream.on('wantTrailers', () => {
        stream.sendTrailers({ 'grpc-status': '' });
      });
      stream.end(frameGrpcMessage(m(1003, m(1, Buffer.concat([v(9, 1), v(41, 3)])))));
    });
  });

  const turn = openDirectTurn(
    'synthetic-token',
    { messages: [{ role: 'user', content: 'hello' }], modeCategory: 3, thinkingLevel: 2 },
    { connect },
  );

  await assert.rejects(
    async () => {
      for await (const event of turn.events) {
        if (event.type === 'end') break;
      }
    },
    (err: unknown) => (err as { code?: unknown } | null)?.code === 'NATIVE_INVALID_STATUS',
  );
  turn.cancel();
});

// Bug 3b: openDirectTurn cleans up signal abort listener on clean stream end
void test('Bug 3b: openDirectTurn removes signal abort listener on clean stream end', async (t) => {
  const connect = await http2ServerFor(t, (stream) => {
    stream.resume();
    stream.on('end', () => {
      stream.respond(
        { ':status': 200, 'content-type': 'application/grpc' },
        { waitForTrailers: true },
      );
      stream.on('wantTrailers', () => {
        stream.sendTrailers({ 'grpc-status': '0' });
      });
      stream.end(frameGrpcMessage(m(1003, m(1, Buffer.concat([v(9, 1), v(41, 3)])))));
    });
  });

  const ac = new AbortController();
  const turn = openDirectTurn(
    'synthetic-token',
    { messages: [{ role: 'user', content: 'hello' }], modeCategory: 3, thinkingLevel: 2, signal: ac.signal },
    { connect },
  );
  try {
    let sawEnd = false;
    for await (const event of turn.events) {
      if (event.type === 'end') sawEnd = true;
    }
    assert.equal(sawEnd, true);

    assert.equal(
      getEventListeners(ac.signal, 'abort').length,
      0,
      'expected abort listener to be removed on clean stream end without calling cancel()',
    );
  } finally {
    turn.cancel();
  }
});

// Bug 4a: Request 1 aborting during shared inflightRefresh does NOT fail Request 2
void test('Bug 4a: Request 1 aborting during shared inflightRefresh does not fail Request 2', async () => {
  let refreshStartedResolve: () => void = () => {};
  const refreshStarted = new Promise<void>((resolve) => { refreshStartedResolve = resolve; });
  let releaseRefreshResolve: () => void = () => {};
  const releaseRefresh = new Promise<void>((resolve) => { releaseRefreshResolve = resolve; });
  let refreshCalls = 0;

  const authRecord: StoredAuthRecord = {
    type: 'oauth',
    refresh: 'ref-shared',
    access: 'expired-tok',
    expires: 1,
  };

  const hook = createOpenCodeAuthHook({
    env: { GEMINI_OAUTH_CLIENT_ID: 'cid-1' },
    prefixCache: false,
    prefixCachePersist: false,
    now: () => 10_000,
    refreshNativeCredential: async (_config, _refreshToken, deps) => {
      refreshCalls++;
      refreshStartedResolve();
      return await new Promise((resolve, reject) => {
        const onAbort = () => { reject(new Error('refresh aborted by caller signal')); };
        if (deps?.signal?.aborted) { onAbort(); return; }
        deps?.signal?.addEventListener('abort', onAbort, { once: true });
        void releaseRefresh.then(() => {
          deps?.signal?.removeEventListener('abort', onAbort);
          resolve({ accessToken: 'fresh-tok', refreshToken: 'ref-shared', expiresInSeconds: 3600 });
        });
      });
    },
    fetchGoogleSubscription: () => Promise.resolve({ payload: new Uint8Array([1]) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: asParam<OpenTurnFunction>(() => ({
      events: asyncFromSync([
        { type: 'frame', bytes: makeFrame('ok-reply', { mode: 3, thinking: 2 }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]),
      cancel: () => {},
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 32, requestBytes: 32 }),
    })),
  });

  const loaded = await hook.auth.loader(() => Promise.resolve(authRecord));
  assert.ok(loaded.fetch);

  const ac1 = new AbortController();
  const req1 = loaded.fetch(CHAT_URL, {
    method: 'POST',
    signal: ac1.signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'req1' }] }),
  });

  await refreshStarted;

  const req2 = loaded.fetch(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'req2' }] }),
  });

  // Abort Request 1 while shared inflightRefresh is pending.
  ac1.abort(new Error('req1 cancelled'));
  releaseRefreshResolve();

  const [res1, res2] = await Promise.all([req1, req2]);
  assert.equal(refreshCalls, 1);
  assert.notEqual(res1.status, 200);
  assert.equal(res2.status, 200, `expected Request 2 to succeed with HTTP 200, got ${String(res2.status)}`);
});

// Bug 4b: Transient tier-probe failure returning 'unknown' is NOT permanently cached
void test('Bug 4b: transient tier-probe failure returning unknown is re-probed on next request', async () => {
  let probeCalls = 0;
  const authRecord: StoredAuthRecord = {
    type: 'oauth',
    refresh: 'ref-tier-retry',
    access: 'valid-tok',
    expires: Date.now() + 3_600_000,
  };

  const hook = createOpenCodeAuthHook({
    env: { GEMINI_OAUTH_CLIENT_ID: 'cid-1' },
    prefixCache: false,
    prefixCachePersist: false,
    fetchGoogleSubscription: () => {
      probeCalls++;
      if (probeCalls === 1) return Promise.reject(new Error('transient network error'));
      return Promise.resolve({ payload: new Uint8Array([1]) });
    },
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: asParam<OpenTurnFunction>(() => ({
      events: asyncFromSync([
        { type: 'frame', bytes: makeFrame('ok', { mode: 3, thinking: 2 }) },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]),
      cancel: () => {},
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 32, requestBytes: 32 }),
    })),
  });

  const loaded = await hook.auth.loader(() => Promise.resolve(authRecord));
  assert.ok(loaded.fetch);

  const res1 = await loaded.fetch(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'turn 1' }] }),
  });
  assert.equal(res1.status, 200);
  assert.equal(probeCalls, 1);
  assert.equal(hook.getSubscriptionTier(), 'unknown');

  const res2 = await loaded.fetch(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'turn 2' }] }),
  });
  assert.equal(res2.status, 200);
  assert.equal(probeCalls, 2, 'expected second request to re-probe subscription tier after unknown');
  assert.equal(hook.getSubscriptionTier(), 'pro');
});

// Bug 5a: Flipping prefixCacheEnabled to false clears in-memory cache without wiping persisted disk file
void test('Bug 5a: disabling prefixCacheEnabled clears memory without wiping persisted disk file', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'prefix-cache.v1.json');
    const store = createContinuationStore({ filePath, debounceMs: 0 });
    let enabled = true;

    try {
      const fetcher = createOpenCodeFetch({
        resolveAccessToken: () => Promise.resolve({ accessToken: 'tok-1', subscriptionTier: 'pro', accountKey: 'acct-1' }),
        prefixCacheEnabled: () => enabled,
        prefixCacheStore: store,
        openTurn: asParam<OpenTurnFunction>(() => ({
          events: asyncFromSync([
            { type: 'frame', bytes: contFrame('conv-keep-disk', 'cursor-1') },
            { type: 'frame', bytes: makeFrame('reply 1', { mode: 3, thinking: 2, convId: 'conv-keep-disk' }) },
            { type: 'end', httpStatus: 200, grpcStatus: 0 },
          ]),
          cancel: () => {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 32, requestBytes: 32 }),
        })),
      });

      const res1 = await fetcher(CHAT_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-a' },
        body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hello' }] }),
      });
      assert.equal(res1.status, 200);
      await store.flush();
      assert.equal(store.loadSync().length, 1);

      // Flip prefixCacheEnabled to false and issue another request.
      enabled = false;
      const res2 = await fetcher(CHAT_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-a' },
        body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hello 2' }] }),
      });
      assert.equal(res2.status, 200);
      await store.flush();

      assert.equal(
        store.loadSync().length,
        1,
        'persisted disk entries must not be wiped when prefixCacheEnabled flips to false',
      );
    } finally {
      store.dispose();
    }
  });
});

// Bug 5b: Pre-output delta failure with NATIVE_PERMISSION_OR_AUTH releases lease without invalidating cached handle
void test('Bug 5b: pre-output delta failure with NATIVE_PERMISSION_OR_AUTH preserves cached handle', async () => {
  let forceRefreshFail = true;
  let observedTurn3Continuation: unknown = null;
  let callNum = 0;

  const fetcher = createOpenCodeFetch({
    resolveAccessToken: ({ forceRefresh }) => {
      if (forceRefresh && forceRefreshFail) {
        return runAsync(() => {
          throw Object.assign(new Error('transient refresh outage'), { code: 'OAUTH_REFRESH_FAILED', status: 401 });
        });
      }
      return Promise.resolve({ accessToken: 'tok-auth', subscriptionTier: 'pro', accountKey: 'acct-auth' });
    },
    prefixCacheEnabled: true,
    prefixCachePersist: false,
    openTurn: asParam<OpenTurnFunction>((_token: string, opts: Record<string, unknown>) => {
      callNum++;
      if (callNum === 1) {
        return {
          events: asyncFromSync([
            { type: 'frame', bytes: contFrame('conv-auth-preserve', 'cursor-auth-1') },
            { type: 'frame', bytes: makeFrame('answer 1', { mode: 3, thinking: 2, convId: 'conv-auth-preserve' }) },
            { type: 'end', httpStatus: 200, grpcStatus: 0 },
          ]),
          cancel: () => {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 32, requestBytes: 32 }),
        };
      }
      if (callNum === 2) {
        assert.ok(Buffer.isBuffer(opts.continuation), 'turn 2 should attempt delta with cached continuation');
        throw protocolError('NATIVE_PERMISSION_OR_AUTH', 401);
      }
      observedTurn3Continuation = opts.continuation;
      return {
        events: asyncFromSync([
          { type: 'frame', bytes: contFrame('conv-auth-preserve', 'cursor-auth-2') },
          { type: 'frame', bytes: makeFrame('answer 2', { mode: 3, thinking: 2, convId: 'conv-auth-preserve' }) },
          { type: 'end', httpStatus: 200, grpcStatus: 0 },
        ]),
        cancel: () => {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true, receivedBytes: 32, requestBytes: 32 }),
      };
    }),
  });

  const res1 = await fetcher(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-auth' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'q1' }] }),
  });
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('x-gemini-prefix-cache'), 'seed');

  const turn2Messages = [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'answer 1' },
    { role: 'user', content: 'q2' },
  ];
  const res2 = await fetcher(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-auth' },
    body: JSON.stringify({ model: 'gemini-neon', messages: turn2Messages }),
  });
  assert.equal(res2.status, 401);

  // Next request with working auth must still hit the cached handle instead of missing.
  forceRefreshFail = false;
  const res3 = await fetcher(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-auth' },
    body: JSON.stringify({ model: 'gemini-neon', messages: turn2Messages }),
  });
  assert.equal(res3.status, 200);
  assert.equal(res3.headers.get('x-gemini-prefix-cache'), 'hit', 'expected cached handle to remain valid after NATIVE_PERMISSION_OR_AUTH');
  assert.ok(Buffer.isBuffer(observedTurn3Continuation));
});

// Bug 5c: Deleting the cache directory after first write recovers automatically on next write
void test('Bug 5c: deleting cache directory after first write recovers automatically on next write', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'nested-cache');
    const filePath = path.join(cacheDir, 'prefix-cache.v1.json');
    const store = createContinuationStore({ filePath, debounceMs: 0 });
    try {
      const cache = new ContinuationCache({ store, now: () => 10_000 });
      assert.equal(
        cache.commitSeed({
          owner: 'gemini-app',
          partition: 'p1',
          accountId: 'acc-1',
          nextPrefixHash: 'h1',
          convId: 'c1',
          contBytes: Buffer.from('b1', 'utf8'),
          enabledEpoch: cache.epoch,
        }),
        true,
      );
      await cache.flushPersistence();
      assert.equal(store.loadSync().length, 1);

      // Delete the cache directory completely after first write.
      await fsp.rm(cacheDir, { recursive: true, force: true });

      // Next write recovers automatically after dir deletion.
      assert.equal(
        cache.commitSeed({
          owner: 'gemini-app',
          partition: 'p2',
          accountId: 'acc-1',
          nextPrefixHash: 'h2',
          convId: 'c2',
          contBytes: Buffer.from('b2', 'utf8'),
          enabledEpoch: cache.epoch,
        }),
        true,
      );
      await cache.flushPersistence();

      assert.equal(
        cache.commitSeed({
          owner: 'gemini-app',
          partition: 'p3',
          accountId: 'acc-1',
          nextPrefixHash: 'h3',
          convId: 'c3',
          contBytes: Buffer.from('b3', 'utf8'),
          enabledEpoch: cache.epoch,
        }),
        true,
      );
      await cache.flushPersistence();

      const reloaded = store.loadSync();
      assert.equal(reloaded.length, 3, 'expected store to recreate directory and persist entries after dir deletion');
    } finally {
      store.dispose();
    }
  });
});
