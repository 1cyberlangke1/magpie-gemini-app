import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { lengthDelimited as m } from '../native-wire/protobuf.ts';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { startPageServer, type RunningPageServer } from '../extensions/opencode/page-server.ts';
import { ContinuationCache, type ContinuationEntryView, type ContinuationSnapshot } from '../src/gateway/continuation-cache.ts';
import { asParam } from './gateway-fixture-types.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asyncFromSync, must, parseJson, runAsync } from './strict-helpers.ts';

const contFrame = (convId: string, token = 'tok_e2e_1') =>
  m(1014, m(1, Buffer.concat([
    m(1, Buffer.from(convId, 'utf8')),
    m(2, Buffer.from(token, 'utf8')),
  ])));

interface StreamPayload {
  snapshot: ContinuationSnapshot;
  entries: ContinuationEntryView[];
  updatedAt: number;
}

interface SseClient {
  nextEvent: (timeoutMs?: number) => Promise<StreamPayload>;
  close: () => Promise<void>;
}

// 输入：SSE 端点 URL；输出：按帧解析 `event: snapshot` 的测试客户端。
// 预期：支持等待下一帧推送并在关闭时彻底断开 TCP 连接以验证后端退订。
async function openSseClient(url: string): Promise<SseClient> {
  const queue: StreamPayload[] = [];
  const waiters: Array<(payload: StreamPayload) => void> = [];
  let buffer = '';

  const req = http.get(url);
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    req.once('response', resolve);
    req.once('error', reject);
  });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'] ?? '', /^text\/event-stream/i);
  res.setEncoding('utf8');
  res.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const sep = buffer.indexOf('\n\n');
      if (sep === -1) break;
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLine = frame
        .split('\n')
        .find((line) => line.startsWith('data:'));
      if (!dataLine) continue;
      const payload = parseJson<StreamPayload>(dataLine.slice(5).trim());
      const waiter = waiters.shift();
      if (waiter) waiter(payload);
      else queue.push(payload);
    }
  });

  return {
    nextEvent(timeoutMs = 3_000): Promise<StreamPayload> {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<StreamPayload>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onPayload);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for SSE snapshot after ${String(timeoutMs)}ms`));
        }, timeoutMs);
        const onPayload = (payload: StreamPayload): void => {
          clearTimeout(timer);
          resolve(payload);
        };
        waiters.push(onPayload);
      });
    },
    close(): Promise<void> {
      return new Promise<void>((resolve) => {
        res.once('close', () => {
          resolve();
        });
        req.destroy();
        res.destroy();
        setTimeout(resolve, 25);
      });
    },
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(predicate(), true);
}

async function waitForEventMatching(
  sse: SseClient,
  predicate: (payload: StreamPayload) => boolean,
  timeoutMs = 3_000,
): Promise<StreamPayload> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for matching SSE snapshot after ${String(timeoutMs)}ms`);
    }
    const payload = await sse.nextEvent(remaining);
    if (predicate(payload)) return payload;
  }
}

void test('Page server E2E: health endpoint, security gates, live LRU SSE updates, and zero-subscriber cleanup', async () => {
  const cache = new ContinuationCache({ maxEntries: 32 });
  const server = await startPageServer({
    cache,
    isPrefixCacheEnabled: () => true,
    port: 0,
    coalesceMs: 10,
  });

  try {
    // 1. Loopback port & /api/cache/health endpoint.
    assert.ok(server.port > 0 && server.port <= 65_535);
    const healthRes = await fetch(`${server.baseUrl}/api/cache/health`, {
      headers: { Origin: 'http://127.0.0.1:9178' },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('access-control-allow-origin'), 'http://127.0.0.1:9178');
    const health = parseJson<{ ok: boolean; plugin: string; port: number }>(await healthRes.text());
    assert.deepEqual(health, { ok: true, plugin: 'magpie-gemini-app', port: server.port });

    // 2. Static assets + Magpie bridge shim + CSP headers.
    for (const assetPath of ['/', '/index.html', '/app.js', '/style.css', '/icon.svg', '/_magpie/bridge.js']) {
      const res = await fetch(`${server.baseUrl}${assetPath}`);
      assert.equal(res.status, 200, `expected 200 for ${assetPath}`);
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /frame-ancestors \* wails:/);
      assert.match(csp, /connect-src 'self'/);
    }
    assert.equal((await fetch(`${server.baseUrl}/does-not-exist`)).status, 404);

    // 3. Security gates: Origin & HTTP method.
    assert.equal(
      (await fetch(`${server.baseUrl}/api/cache/stream`, {
        headers: { Origin: 'https://evil.example' },
      })).status,
      403,
    );
    assert.equal(
      (await fetch(`${server.baseUrl}/api/cache/health`, {
        headers: { Origin: 'https://evil.example' },
      })).status,
      403,
    );
    assert.equal((await fetch(`${server.baseUrl}/`, { method: 'POST' })).status, 405);

    // 4. Zero-overhead baseline before any SSE subscriber connects.
    assert.equal(server.subscriberCount(), 0);
    assert.equal(cache.listenerCount, 0);

    // 5. Connect SSE and verify initial snapshot + real-time MRU -> LRU push updates.
    const sse = await openSseClient(`${server.baseUrl}/api/cache/stream`);
    try {
      const initial = await sse.nextEvent();
      assert.equal(initial.snapshot.enabled, true);
      assert.equal(initial.snapshot.maxEntries, 32);
      assert.equal(initial.snapshot.entries, 0);
      assert.deepEqual(initial.entries, []);
      assert.equal(server.subscriberCount(), 1);
      assert.equal(cache.listenerCount, 1);

      // Seed account A.
      assert.equal(
        cache.commitSeed({
          owner: 'opencode',
          partition: 'gemini-neon:high',
          accountId: 'acct-alpha@example.invalid',
          nextPrefixHash: 'hash-alpha-turn-1',
          convId: 'c_e2e_alpha',
          contBytes: Buffer.from('opaque-secret-alpha'),
          enabledEpoch: cache.epoch,
        }),
        true,
      );
      const afterAlpha = await sse.nextEvent();
      assert.equal(afterAlpha.snapshot.entries, 1);
      assert.equal(afterAlpha.snapshot.seeds, 1);
      assert.equal(afterAlpha.entries.length, 1);
      assert.equal(must(afterAlpha.entries[0]).convId, 'c_e2e_alpha');
      assert.equal(must(afterAlpha.entries[0]).accountId, 'acct-alpha@example.invalid');
      assert.equal(must(afterAlpha.entries[0]).turns, 1);
      assert.equal('contBytes' in must(afterAlpha.entries[0]), false);

      // Seed account B -> becomes MRU (index 0), alpha moves to index 1.
      assert.equal(
        cache.commitSeed({
          owner: 'opencode',
          partition: 'gemini-carbon:high',
          accountId: 'acct-beta@example.invalid',
          nextPrefixHash: 'hash-beta-turn-1',
          convId: 'c_e2e_beta',
          contBytes: Buffer.from('opaque-secret-beta'),
          enabledEpoch: cache.epoch,
        }),
        true,
      );
      const afterBeta = await sse.nextEvent();
      assert.equal(afterBeta.entries.length, 2);
      assert.deepEqual(
        afterBeta.entries.map((entry) => entry.convId),
        ['c_e2e_beta', 'c_e2e_alpha'],
      );

      // Hit account A -> promotes alpha back to MRU (index 0) and records saved bytes.
      const lease = cache.acquireLease({
        owner: 'opencode',
        partition: 'gemini-neon:high',
        prefixHash: 'hash-alpha-turn-1',
      });
      assert.ok(lease, 'expected cache lease hit for account A');
      assert.equal(
        lease.commit({
          nextPrefixHash: 'hash-alpha-turn-2',
          nextConvId: 'c_e2e_alpha',
          nextContBytes: Buffer.from('opaque-secret-alpha-2'),
          savedWireBytes: 3584,
        }),
        true,
      );
      const afterHit = await waitForEventMatching(
        sse,
        (payload) => payload.snapshot.hits === 1 && payload.entries[0]?.turns === 2,
      );
      assert.equal(afterHit.snapshot.savedWireBytes, 3584);
      assert.deepEqual(
        afterHit.entries.map((entry) => entry.convId),
        ['c_e2e_alpha', 'c_e2e_beta'],
      );
      assert.equal(must(afterHit.entries[0]).leased, false);
    } finally {
      await sse.close();
    }

    // 6. Disconnecting SSE immediately unsubscribes from ContinuationCache (zero background overhead).
    await waitUntil(() => server.subscriberCount() === 0 && cache.listenerCount === 0);
    assert.equal(server.subscriberCount(), 0);
    assert.equal(cache.listenerCount, 0);
  } finally {
    await server.close();
  }
});

void test('Page server E2E: HEAD /api/cache/stream does not hang or leak subscribers, and abrupt SSE disconnect cleans up', async () => {
  const cache = new ContinuationCache({ maxEntries: 16 });
  const server = await startPageServer({
    cache,
    isPrefixCacheEnabled: () => true,
    port: 0,
    coalesceMs: 10,
  });

  try {
    // 1. HEAD /api/cache/stream returns 200 with empty body and zero leaked subscribers.
    const headStream = await fetch(`${server.baseUrl}/api/cache/stream`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(2_000),
    });
    assert.equal(headStream.status, 200);
    assert.match(headStream.headers.get('content-type') ?? '', /^text\/event-stream/i);
    assert.equal(await headStream.text(), '');
    assert.equal(server.subscriberCount(), 0);
    assert.equal(cache.listenerCount, 0);

    // 2. HEAD on static assets and health endpoint also return 200 with empty body.
    for (const target of ['/', '/app.js', '/api/cache/health', '/_magpie/bridge.js']) {
      const headRes = await fetch(`${server.baseUrl}${target}`, {
        method: 'HEAD',
        signal: AbortSignal.timeout(2_000),
      });
      assert.equal(headRes.status, 200, `expected 200 for HEAD ${target}`);
      assert.equal(await headRes.text(), '');
    }

    // 3. Two SSE clients connect; abrupt disconnect of one cleans up without affecting the other.
    const sse1 = await openSseClient(`${server.baseUrl}/api/cache/stream`);
    const sse2 = await openSseClient(`${server.baseUrl}/api/cache/stream`);
    try {
      await sse1.nextEvent();
      await sse2.nextEvent();
      assert.equal(server.subscriberCount(), 2);
      assert.equal(cache.listenerCount, 1);

      await sse1.close();
      await waitUntil(() => server.subscriberCount() === 1);

      // Mutate cache and verify remaining subscriber receives the update.
      assert.equal(
        cache.commitSeed({
          owner: 'opencode',
          partition: 'gemini-neon:high',
          accountId: 'acct-cleanup@example.invalid',
          nextPrefixHash: 'short-hash-12345',
          convId: 'c_cleanup_1',
          contBytes: Buffer.from('opaque-cleanup'),
          enabledEpoch: cache.epoch,
        }),
        true,
      );
      const update = await waitForEventMatching(sse2, (p) => p.entries.length === 1);
      assert.equal(must(update.entries[0]).convId, 'c_cleanup_1');
      assert.equal(server.subscriberCount(), 1);
    } finally {
      await sse1.close();
      await sse2.close();
    }

    await waitUntil(() => server.subscriberCount() === 0 && cache.listenerCount === 0);
    assert.equal(server.subscriberCount(), 0);
    assert.equal(cache.listenerCount, 0);
  } finally {
    await server.close();
  }
});

void test('Page server E2E: two concurrent servers on distinct ports run without conflict', async () => {
  const serverA = await startPageServer({
    cache: new ContinuationCache({ maxEntries: 16 }),
    isPrefixCacheEnabled: () => true,
    port: 0,
  });
  const serverB = await startPageServer({
    cache: new ContinuationCache({ maxEntries: 16 }),
    isPrefixCacheEnabled: () => true,
    port: 0,
  });

  try {
    assert.ok(serverA.port > 0);
    assert.ok(serverB.port > 0);
    assert.notEqual(serverA.port, serverB.port);
  } finally {
    await Promise.all([serverA.close(), serverB.close()]);
  }
});

void test('Plugin E2E: real OpenCode fetch seed and hit turns stream live updates to the page server', async () => {
  let resolveServer!: (server: RunningPageServer) => void;
  const serverReady = new Promise<RunningPageServer>((resolve) => {
    resolveServer = resolve;
  });

  const plugin = createGeminiAppOpenCodePlugin(
    asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      env: {},
      prefixCachePersist: false,
      startPageServer: true,
      pagePort: 0,
      onPageServerReady: (server: RunningPageServer) => {
        resolveServer(server);
      },
      refreshNativeCredential: () => runAsync(() => ({ accessToken: 'a-e2e', expiresInSeconds: 3600 })),
      fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: (_token: string, opts: { continuation?: Buffer }) => {
        const isDelta = opts.continuation !== undefined;
        return {
          cancel() {},
          events: asyncFromSync(
            (function* () {
              yield { type: 'frame', bytes: contFrame('c_live_turn_1', isDelta ? 'tok_e2e_2' : 'tok_e2e_1') };
              yield {
                type: 'frame',
                bytes: makeFrame(isDelta ? 'Second E2E reply' : 'Hello from E2E!', { convId: 'c_live_turn_1' }),
              };
              yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
            })(),
          ),
        };
      },
    }),
  );

  const hooks = await plugin({}, { prefixCacheMaxEntries: 64 });
  const server = await serverReady;
  try {
    const sse = await openSseClient(`${server.baseUrl}/api/cache/stream`);
    try {
      const initial = await sse.nextEvent();
      assert.equal(initial.snapshot.maxEntries, 64);
      assert.equal(initial.snapshot.entries, 0);

      const loaded = await hooks.auth.loader(() =>
        runAsync(() => ({
          type: 'oauth',
          refresh: 'r-e2e',
          access: 'a-e2e',
          expires: Date.now() + 600_000,
        })),
      );

      // Turn 1: seed
      const turn1 = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-e2e' },
        body: JSON.stringify({
          model: 'gemini-neon',
          stream: false,
          messages: [{ role: 'user', content: 'Ping E2E cache' }],
        }),
      });
      assert.equal(turn1.status, 200);
      assert.equal(turn1.headers.get('x-gemini-prefix-cache'), 'seed');
      const body1 = parseJson<{ choices: Array<{ message: { content: string } }> }>(await turn1.text());
      assert.equal(must(body1.choices[0]).message.content, 'Hello from E2E!');

      const afterSeed = await waitForEventMatching(
        sse,
        (payload) => payload.snapshot.seeds === 1 && payload.entries.length === 1,
      );
      assert.equal(must(afterSeed.entries[0]).convId, 'c_live_turn_1');
      assert.equal(must(afterSeed.entries[0]).turns, 1);

      // Turn 2: delta hit
      const turn2 = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-e2e' },
        body: JSON.stringify({
          model: 'gemini-neon',
          stream: false,
          messages: [
            { role: 'user', content: 'Ping E2E cache' },
            { role: 'assistant', content: 'Hello from E2E!' },
            { role: 'user', content: 'Follow-up turn' },
          ],
        }),
      });
      assert.equal(turn2.status, 200);
      assert.equal(turn2.headers.get('x-gemini-prefix-cache'), 'hit');
      const body2 = parseJson<{ choices: Array<{ message: { content: string } }> }>(await turn2.text());
      assert.equal(must(body2.choices[0]).message.content, 'Second E2E reply');

      const afterHit = await waitForEventMatching(
        sse,
        (payload) => payload.snapshot.hits === 1 && payload.entries[0]?.turns === 2,
      );
      assert.equal(must(afterHit.entries[0]).convId, 'c_live_turn_1');
      assert.ok(afterHit.snapshot.savedWireBytes > 0);
    } finally {
      await sse.close();
    }
  } finally {
    await server.close();
  }
});
