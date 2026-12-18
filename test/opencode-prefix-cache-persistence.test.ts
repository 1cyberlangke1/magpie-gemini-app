import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { lengthDelimited as m } from '../native-wire/protobuf.ts';
import { ContinuationCache, buildContinuationPlan } from '../src/gateway/continuation-cache.ts';
import type { ContinuationBodyView } from '../src/gateway/continuation-cache.ts';
import { createContinuationStore } from '../src/gateway/continuation-store.ts';
import { createImageBlobCache } from '../src/gateway/image-upload.ts';
import { CANONICAL_BUILT, normalizeChatRequest } from '../src/openai-contract.ts';
import { compileToolPolicy, getCompiledSerializedTools } from '../src/tool-protocol.ts';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import type { StoredAuthRecord } from '../extensions/opencode/auth.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, must, parseJson, runAsync } from './strict-helpers.ts';

interface ChatBody {
  choices?: Array<{ message?: { content?: string | null } }>;
  [key: string]: unknown;
}

interface TurnOpts {
  messages?: Array<{ role?: string; content?: unknown }>;
  continuation?: Buffer;
  [key: string]: unknown;
}

const contFrame = (convId: string, token = 'tok_opaque_1') =>
  m(1014, m(1, Buffer.concat([
    m(1, Buffer.from(convId, 'utf8')),
    m(2, Buffer.from(token, 'utf8')),
  ])));

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'magpie-prefix-cache-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

void test('ContinuationCache persists seeds and commits across simulated process restarts', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'prefix-cache.v1.json');
    let now = 10_000;

    const store1 = createContinuationStore({ filePath, debounceMs: 0 });
    const store2 = createContinuationStore({ filePath, debounceMs: 0 });
    const store3 = createContinuationStore({ filePath, debounceMs: 0 });

    try {
      const cache1 = new ContinuationCache({ store: store1, now: () => now });
      const seeded = cache1.commitSeed({
        owner: 'gemini-app',
        partition: 'sess-restart',
        accountId: 'acc-1',
        nextPrefixHash: 'hash-turn-1',
        convId: 'conv-persist-1',
        contBytes: Buffer.from('cursor-turn-1', 'utf8'),
        enabledEpoch: cache1.epoch,
      });
      assert.equal(seeded, true);
      await cache1.flushPersistence();

      // Simulated restart #1: new ContinuationCache loads persisted seed and commits turn 2.
      now += 1_000;
      const cache2 = new ContinuationCache({ store: store2, now: () => now });
      const lease2 = cache2.acquireLease({
        owner: 'gemini-app',
        partition: 'sess-restart',
        prefixHash: 'hash-turn-1',
        availableAccountIds: new Set(['acc-1']),
      });
      assert.ok(lease2 !== null, 'expected hit after first restart');
      assert.equal(lease2.accountId, 'acc-1');
      assert.equal(lease2.convId, 'conv-persist-1');
      assert.equal(lease2.contBytes.toString('utf8'), 'cursor-turn-1');
      assert.equal(lease2.turns, 1);

      const committed = lease2.commit({
        nextPrefixHash: 'hash-turn-2',
        nextConvId: 'conv-persist-1',
        nextContBytes: Buffer.from('cursor-turn-2', 'utf8'),
        savedWireBytes: 512,
      });
      assert.equal(committed, true);
      await cache2.flushPersistence();

      // Simulated restart #2: third instance sees updated turn-2 cursor and rejects stale turn-1 hash.
      now += 1_000;
      const cache3 = new ContinuationCache({ store: store3, now: () => now });
      const staleMiss = cache3.acquireLease({
        owner: 'gemini-app',
        partition: 'sess-restart',
        prefixHash: 'hash-turn-1',
        availableAccountIds: new Set(['acc-1']),
      });
      assert.equal(staleMiss, null);

      const lease3 = cache3.acquireLease({
        owner: 'gemini-app',
        partition: 'sess-restart',
        prefixHash: 'hash-turn-2',
        availableAccountIds: new Set(['acc-1']),
      });
      assert.ok(lease3 !== null, 'expected hit after second restart');
      assert.equal(lease3.convId, 'conv-persist-1');
      assert.equal(lease3.contBytes.toString('utf8'), 'cursor-turn-2');
      assert.equal(lease3.turns, 2);

      // Invalidate stale handle and verify removal is persisted across restart #3.
      lease3.invalidate();
      await cache3.flushPersistence();

      const store4 = createContinuationStore({ filePath, debounceMs: 0 });
      try {
        const cache4 = new ContinuationCache({ store: store4, now: () => now });
        assert.equal(
          cache4.acquireLease({
            owner: 'gemini-app',
            partition: 'sess-restart',
            prefixHash: 'hash-turn-2',
            availableAccountIds: new Set(['acc-1']),
          }),
          null,
          'invalidated handle must not resurrect after restart',
        );
      } finally {
        store4.dispose();
      }
    } finally {
      store1.dispose();
      store2.dispose();
      store3.dispose();
    }
  });
});

void test('ContinuationCache gracefully handles corrupted JSON on disk and skips expired entries on load', async () => {
  await withTempDir(async (dir) => {
    // 1. Corrupted JSON file must not throw and should allow fresh seeding.
    const corruptPath = path.join(dir, 'corrupt.json');
    await fsp.writeFile(corruptPath, '{not valid json!!!', 'utf8');
    const corruptStore = createContinuationStore({ filePath: corruptPath, debounceMs: 0 });
    try {
      const cache = new ContinuationCache({ store: corruptStore, now: () => 50_000 });
      assert.equal(cache.snapshot({ enabled: true }).entries, 0);
      const ok = cache.commitSeed({
        owner: 'gemini-app',
        partition: 'sess-recover',
        accountId: 'acc-1',
        nextPrefixHash: 'hash-recover',
        convId: 'conv-recover',
        contBytes: Buffer.from('recovered-cursor', 'utf8'),
        enabledEpoch: cache.epoch,
      });
      assert.equal(ok, true);
      await cache.flushPersistence();
    } finally {
      corruptStore.dispose();
    }

    // 2. Expired entries on disk must be skipped during load.
    const ttlPath = path.join(dir, 'expired.json');
    let now = 100_000;
    const writeStore = createContinuationStore({ filePath: ttlPath, debounceMs: 0 });
    const readStore = createContinuationStore({ filePath: ttlPath, debounceMs: 0 });
    try {
      const writer = new ContinuationCache({
        store: writeStore,
        idleTtlMs: 5_000,
        maxAgeMs: 20_000,
        now: () => now,
      });
      assert.equal(
        writer.commitSeed({
          owner: 'gemini-app',
          partition: 'sess-old',
          accountId: 'acc-1',
          nextPrefixHash: 'hash-old',
          convId: 'conv-old',
          contBytes: Buffer.from('old-cursor', 'utf8'),
          enabledEpoch: writer.epoch,
        }),
        true,
      );
      now += 4_000;
      assert.equal(
        writer.commitSeed({
          owner: 'gemini-app',
          partition: 'sess-fresh',
          accountId: 'acc-1',
          nextPrefixHash: 'hash-fresh',
          convId: 'conv-fresh',
          contBytes: Buffer.from('fresh-cursor', 'utf8'),
          enabledEpoch: writer.epoch,
        }),
        true,
      );
      await writer.flushPersistence();

      // Advance clock so sess-old exceeds idleTtlMs (6_000 > 5_000) while sess-fresh is still valid (2_000 <= 5_000).
      now += 2_000;
      const reader = new ContinuationCache({
        store: readStore,
        idleTtlMs: 5_000,
        maxAgeMs: 20_000,
        now: () => now,
      });
      assert.equal(reader.snapshot({ enabled: true }).entries, 1);
      assert.equal(
        reader.acquireLease({
          owner: 'gemini-app',
          partition: 'sess-old',
          prefixHash: 'hash-old',
          availableAccountIds: new Set(['acc-1']),
        }),
        null,
      );
      const freshLease = reader.acquireLease({
        owner: 'gemini-app',
        partition: 'sess-fresh',
        prefixHash: 'hash-fresh',
        availableAccountIds: new Set(['acc-1']),
      });
      assert.ok(freshLease !== null);
      assert.equal(freshLease.convId, 'conv-fresh');
      freshLease.releaseWithoutCommit();
    } finally {
      writeStore.dispose();
      readStore.dispose();
    }
  });
});

void test('createImageBlobCache supports set/get, LRU eviction, TTL expiry, and deleteAccount', () => {
  let now = 1_000;
  const cache = createImageBlobCache({ maxEntries: 2, ttlMs: 5_000, now: () => now });

  const keyA1 = cache.keyOf('acc-a', 'image/png', Buffer.from('img-a1'));
  const keyA2 = cache.keyOf('acc-a', 'image/jpeg', Buffer.from('img-a2'));
  const keyB1 = cache.keyOf('acc-b', 'image/png', Buffer.from('img-b1'));

  cache.set(keyA1, { blobId: 'blob-a1', mimeType: 'image/png' });
  cache.set(keyA2, { blobId: 'blob-a2', mimeType: 'image/jpeg' });
  assert.equal(cache.size, 2);

  // Touch keyA1 so keyA2 becomes the least recently used entry.
  assert.deepEqual(cache.get(keyA1), { blobId: 'blob-a1', mimeType: 'image/png' });

  // Inserting keyB1 must evict keyA2 while keeping keyA1 and keyB1.
  cache.set(keyB1, { blobId: 'blob-b1', mimeType: 'image/png' });
  assert.equal(cache.size, 2);
  assert.equal(cache.get(keyA2), null);
  assert.deepEqual(cache.get(keyA1), { blobId: 'blob-a1', mimeType: 'image/png' });
  assert.deepEqual(cache.get(keyB1), { blobId: 'blob-b1', mimeType: 'image/png' });

  // deleteAccount removes only acc-a entries and leaves acc-b intact.
  cache.deleteAccount('acc-a');
  assert.equal(cache.get(keyA1), null);
  assert.deepEqual(cache.get(keyB1), { blobId: 'blob-b1', mimeType: 'image/png' });
  assert.equal(cache.size, 1);

  // TTL expiry with custom clock invalidates remaining entry.
  now += 5_001;
  assert.equal(cache.get(keyB1), null);
});

void test('prefix cache isolates continuation handles per account on the same session', async () => {
  let activeAccount: StoredAuthRecord = {
    type: 'oauth',
    refresh: 'refresh-account-a',
    access: 'access-account-a',
    expires: Date.now() + 3_600_000,
    accountId: 'alice@example.invalid',
  };

  const calls: Array<{ token: string; opts: TurnOpts }> = [];
  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    prefixCache: true,
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (token: string, opts: TurnOpts) => {
      calls.push({ token, opts });
      const convId = token === 'access-account-a' ? 'conv-acc-a' : 'conv-acc-b';
      const reply = opts.continuation !== undefined ? `Delta for ${token}` : `Seed for ${token}`;
      return {
        cancel() {},
        events: asyncFromSync((function* () {
          yield { type: 'frame', bytes: contFrame(convId, `tok-${convId}`) };
          yield { type: 'frame', bytes: makeFrame(reply, { convId }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()),
      };
    },
  }));

  const hooks = await plugin({});
  const loaded = await hooks.auth.loader(() => runAsync(() => activeAccount));
  const fetchFn = must(loaded.fetch);

  const send = (messages: Array<{ role: string; content: string }>) =>
    fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-session': 's1' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages }),
    });

  // 1. Account A seeds prefix cache on session s1.
  const seedA = await send([{ role: 'user', content: 'shared prompt' }]);
  assert.equal(seedA.status, 200);
  assert.equal(seedA.headers.get('x-gemini-prefix-cache'), 'seed');
  const seedABody = parseJson<ChatBody>(await seedA.text());
  assert.equal(seedABody.choices?.[0]?.message?.content, 'Seed for access-account-a');
  assert.equal(calls[0]?.opts.continuation, undefined);

  // 2. Switch to Account B on same session s1 with identical prefix -> must NOT hit Account A's handle.
  activeAccount = {
    type: 'oauth',
    refresh: 'refresh-account-b',
    access: 'access-account-b',
    expires: Date.now() + 3_600_000,
    accountId: 'bob@example.invalid',
  };
  const followUpMessages = [
    { role: 'user', content: 'shared prompt' },
    { role: 'assistant', content: 'Seed for access-account-a' },
    { role: 'user', content: 'follow up' },
  ];
  const turnB = await send(followUpMessages);
  assert.equal(turnB.status, 200);
  assert.equal(turnB.headers.get('x-gemini-prefix-cache'), 'miss');
  assert.equal(calls[1]?.token, 'access-account-b');
  assert.equal(must(calls[1]).opts.continuation, undefined);

  // 3. Switch back to Account A on session s1 -> must hit Account A's handle.
  activeAccount = {
    type: 'oauth',
    refresh: 'refresh-account-a',
    access: 'access-account-a',
    expires: Date.now() + 3_600_000,
    accountId: 'alice@example.invalid',
  };
  const hitA = await send(followUpMessages);
  assert.equal(hitA.status, 200);
  assert.equal(hitA.headers.get('x-gemini-prefix-cache'), 'hit');
  assert.equal(calls[2]?.token, 'access-account-a');
  assert.ok(Buffer.isBuffer(must(calls[2]).opts.continuation));
});

void test('resolveAccessToken write-back preserves metadata updated concurrently during refresh', async () => {
  let storedAuth: StoredAuthRecord = {
    type: 'oauth',
    refresh: 'refresh-meta-1',
    access: 'expired-token',
    expires: 1,
    accountId: 'old@example.invalid',
    customMeta: 'before',
  };
  const persisted: StoredAuthRecord[] = [];

  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    refreshNativeCredential: () => runAsync(() => {
      // Simulate another writer updating metadata on the same account during refresh.
      storedAuth = {
        ...storedAuth,
        accountId: 'updated@example.invalid',
        subscriptionTier: 'ultra',
        customMeta: 'concurrent-update',
      };
      return { accessToken: 'fresh-access-meta', refreshToken: 'refresh-meta-1', expiresInSeconds: 3600 };
    }),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'ultra' }),
    openTurn: () => ({
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: makeFrame('ok') };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    }),
  }));

  const hooks = await plugin({
    client: {
      auth: {
        set: ({ body }) => runAsync(() => {
          persisted.push(body);
          storedAuth = body;
        }),
      },
    },
  });

  const loaded = await hooks.auth.loader(() => runAsync(() => storedAuth));
  const res = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(persisted.length, 1);
  const saved = must(persisted[0]);
  assert.equal(saved.access, 'fresh-access-meta');
  assert.equal(saved.accountId, 'updated@example.invalid');
  assert.equal(saved.subscriptionTier, 'ultra');
  assert.equal(saved.customMeta, 'concurrent-update');
});

void test('auth.usage retries once with force-refresh on QUOTA_AUTH_REJECTED and skips write-back if account changed concurrently', async () => {
  // 1. QUOTA_AUTH_REJECTED triggers a single force-refresh retry and succeeds.
  let storedUsageAuth: StoredAuthRecord = {
    type: 'oauth',
    refresh: 'refresh-usage-1',
    access: 'stale-access-1',
    expires: Date.now() + 3_600_000,
    accountId: 'usage@example.invalid',
    subscriptionTier: 'pro',
  };
  const usagePersisted: StoredAuthRecord[] = [];
  const usageTokensSeen: string[] = [];
  let refreshCalls = 0;

  const retryPlugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    refreshNativeCredential: () => runAsync(() => {
      refreshCalls++;
      return { accessToken: 'refreshed-usage-access', refreshToken: 'refresh-usage-1', expiresInSeconds: 3600 };
    }),
    fetchUsageInfo: (accessToken: string) => {
      usageTokensSeen.push(accessToken);
      if (accessToken === 'stale-access-1') {
        return Promise.reject(Object.assign(new Error('auth rejected'), { code: 'QUOTA_AUTH_REJECTED', status: 401 }));
      }
      return runAsync(() => ({ payload: Buffer.from('ok') }));
    },
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Current usage', providerPercent: 25, providerTimestamp: '2026-12-18T00:00:00Z' }],
    }),
  }));

  const retryHooks = await retryPlugin({
    client: {
      auth: {
        set: ({ body }) => runAsync(() => {
          usagePersisted.push(body);
          storedUsageAuth = body;
        }),
      },
    },
  });

  const usageResult = await retryHooks.auth.usage(() => runAsync(() => storedUsageAuth));
  assert.equal(usageResult.signIn, 'kept');
  assert.equal(refreshCalls, 1);
  assert.deepEqual(usageTokensSeen, ['stale-access-1', 'refreshed-usage-access']);
  assert.equal(usageResult.windows.length, 1);
  const firstWindow = must(usageResult.windows[0]);
  assert.equal(firstWindow.name, '5 hours');
  assert.equal(firstWindow.used, 25);
  assert.equal(usagePersisted.length, 1);
  assert.equal(must(usagePersisted[0]).access, 'refreshed-usage-access');

  // 2. Concurrent account switch during usage refresh must skip auth.set so Account A never overwrites Account B.
  let switchedAuth: StoredAuthRecord = {
    type: 'oauth',
    refresh: 'refresh-acc-a',
    access: 'expired-acc-a',
    expires: 1,
    accountId: 'a@example.invalid',
  };
  const switchPersisted: StoredAuthRecord[] = [];

  const switchPlugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    refreshNativeCredential: () => runAsync(() => {
      // Account switches to B while Account A's refresh is in flight.
      switchedAuth = {
        type: 'oauth',
        refresh: 'refresh-acc-b',
        access: 'valid-acc-b',
        expires: Date.now() + 3_600_000,
        accountId: 'b@example.invalid',
      };
      return { accessToken: 'new-access-acc-a', refreshToken: 'refresh-acc-a', expiresInSeconds: 3600 };
    }),
    fetchUsageInfo: () => runAsync(() => ({ payload: Buffer.from('ok') })),
    decodeUsageInfo: () => ({ usageRows: [] }),
  }));

  const switchHooks = await switchPlugin({
    client: {
      auth: {
        set: ({ body }) => runAsync(() => {
          switchPersisted.push(body);
        }),
      },
    },
  });

  await switchHooks.auth.usage(() => runAsync(() => switchedAuth));
  assert.equal(switchPersisted.length, 0, 'usage() must not write back Account A token after concurrent switch to Account B');
});

void test('ContinuationCache defaults to pure LRU without wall-clock idle/age expiry', () => {
  let clock = 1_700_000_000_000;
  const cache = new ContinuationCache({ maxEntries: 2, now: () => clock });
  const seededA = cache.commitSeed({
    owner: 'sess-lru',
    partition: 'acct-1',
    accountId: 'acct-1',
    nextPrefixHash: 'hash-a',
    convId: 'c_lru_a',
    contBytes: Buffer.from('cont-a'),
    enabledEpoch: cache.epoch,
  });
  const seededB = cache.commitSeed({
    owner: 'sess-lru',
    partition: 'acct-1',
    accountId: 'acct-1',
    nextPrefixHash: 'hash-b',
    convId: 'c_lru_b',
    contBytes: Buffer.from('cont-b'),
    enabledEpoch: cache.epoch,
  });
  assert.equal(seededA, true);
  assert.equal(seededB, true);

  // Advance clock by 30 days: both entries must still be alive under default pure-LRU policy.
  clock += 30 * 24 * 60 * 60 * 1000;
  const leaseA = cache.acquireLease({ owner: 'sess-lru', partition: 'acct-1', prefixHash: 'hash-a' });
  assert.ok(leaseA, 'entry should not expire by wall-clock idle/maxAge by default');
  // Committing A promotes it to MRU so B becomes LRU.
  assert.equal(leaseA.commit({ nextPrefixHash: 'hash-a2', nextConvId: 'c_lru_a', nextContBytes: Buffer.from('cont-a2') }), true);

  // Adding C evicts LRU entry B while keeping MRU entry A.
  const seededC = cache.commitSeed({
    owner: 'sess-lru',
    partition: 'acct-1',
    accountId: 'acct-1',
    nextPrefixHash: 'hash-c',
    convId: 'c_lru_c',
    contBytes: Buffer.from('cont-c'),
    enabledEpoch: cache.epoch,
  });
  assert.equal(seededC, true);
  assert.equal(cache.peekAccountId('sess-lru', 'acct-1', 'hash-b'), null);
  assert.equal(cache.peekAccountId('sess-lru', 'acct-1', 'hash-a2'), 'acct-1');
  assert.equal(cache.peekAccountId('sess-lru', 'acct-1', 'hash-c'), 'acct-1');
});

void test('ContinuationCache persists cumulative stats across restarts and handles legacy or invalid stats safely', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'stats-cache.v1.json');
    const store1 = createContinuationStore({ filePath, debounceMs: 0 });
    const store2 = createContinuationStore({ filePath, debounceMs: 0 });
    try {
      const cache1 = new ContinuationCache({ store: store1, maxTurnsPerConversation: 2 });
      assert.equal(
        cache1.commitSeed({
          owner: 'gemini-app',
          partition: 'sess-stats',
          accountId: 'acc-1',
          accountLabel: 'user@example.com',
          nextPrefixHash: 'hash-s1',
          convId: 'conv-stats-1',
          contBytes: Buffer.from('cursor-1', 'utf8'),
          enabledEpoch: cache1.epoch,
        }),
        true,
      );
      // Trigger a miss, a hit + commit (which hits maxTurnsPerConversation=2 and persists savedWireBytes), fallback, and bypass.
      assert.equal(cache1.acquireLease({ owner: 'gemini-app', partition: 'sess-stats', prefixHash: 'missing' }), null);
      const lease = cache1.acquireLease({ owner: 'gemini-app', partition: 'sess-stats', prefixHash: 'hash-s1' });
      assert.ok(lease !== null);
      assert.equal(
        lease.commit({
          nextPrefixHash: 'hash-s2',
          nextConvId: 'conv-stats-1',
          nextContBytes: Buffer.from('cursor-2', 'utf8'),
          savedWireBytes: 4096,
        }),
        false,
        'reaching maxTurnsPerConversation evicts entry while still recording savedWireBytes',
      );
      cache1.recordFallback();
      cache1.recordBypass();
      await cache1.flushPersistence();

      const snap1 = cache1.snapshot({ enabled: true });
      assert.equal(snap1.seeds, 1);
      assert.equal(snap1.hits, 1);
      assert.equal(snap1.misses, 1);
      assert.equal(snap1.fallbacks, 1);
      assert.equal(snap1.bypasses, 1);
      assert.equal(snap1.evictions, 1);
      assert.equal(snap1.savedWireBytes, 4096);

      // Restart: reloaded instance must restore all persisted cumulative counters.
      const cache2 = new ContinuationCache({ store: store2, maxTurnsPerConversation: 2 });
      const snap2 = cache2.snapshot({ enabled: true });
      assert.deepEqual(
        {
          seeds: snap2.seeds,
          hits: snap2.hits,
          misses: snap2.misses,
          fallbacks: snap2.fallbacks,
          bypasses: snap2.bypasses,
          evictions: snap2.evictions,
          savedWireBytes: snap2.savedWireBytes,
        },
        {
          seeds: 1,
          hits: 1,
          misses: 1,
          fallbacks: 1,
          bypasses: 1,
          evictions: 1,
          savedWireBytes: 4096,
        },
      );
    } finally {
      store1.dispose();
      store2.dispose();
    }

    // Legacy v1 file without stats & file with malformed/negative stats must sanitize safely.
    const malformedPath = path.join(dir, 'malformed-stats.v1.json');
    await fsp.writeFile(
      malformedPath,
      JSON.stringify({
        version: 1,
        entries: [],
        stats: { hits: 7, misses: -3, seeds: 2.5, fallbacks: 'bad', bypasses: 3, evictions: null, savedWireBytes: 1024 },
      }),
      'utf8',
    );
    const malformedStore = createContinuationStore({ filePath: malformedPath, debounceMs: 0 });
    try {
      const cache3 = new ContinuationCache({ store: malformedStore });
      const snap3 = cache3.snapshot({ enabled: true });
      assert.equal(snap3.hits, 7);
      assert.equal(snap3.misses, 0);
      assert.equal(snap3.seeds, 0);
      assert.equal(snap3.fallbacks, 0);
      assert.equal(snap3.bypasses, 3);
      assert.equal(snap3.evictions, 0);
      assert.equal(snap3.savedWireBytes, 1024);
    } finally {
      malformedStore.dispose();
    }
  });
});

void test('buildContinuationPlan incremental hashing stays chain-consistent and idempotent on long histories', () => {
  const messages: Array<{ role: string; content: string }> = [{ role: 'system', content: 'Be concise.' }];
  for (let i = 0; i < 60; i++) {
    messages.push({ role: 'user', content: `Turn ${String(i)} user question `.repeat(10) });
    messages.push({ role: 'assistant', content: `Turn ${String(i)} assistant reply `.repeat(10) });
  }
  messages.push({ role: 'user', content: 'Final follow-up question' });

  const plan1 = buildContinuationPlan({ model: 'gemini-flash-lite', messages });
  assert.equal(plan1.eligible, true);
  assert.equal(plan1.canHit, true);
  assert.ok(plan1.prefixHash);

  const reply = { role: 'assistant', content: 'Final follow-up answer' };
  const nextHashA = plan1.computeNextPrefixHash(reply);
  const nextHashB = plan1.computeNextPrefixHash(reply);
  assert.ok(nextHashA);
  assert.equal(nextHashA, nextHashB, 'repeated computeNextPrefixHash calls must be idempotent');

  const plan2 = buildContinuationPlan({
    model: 'gemini-flash-lite',
    messages: [...messages, reply, { role: 'user', content: 'Next turn' }],
  });
  assert.equal(plan2.eligible, true);
  assert.equal(plan2.canHit, true);
  assert.equal(plan2.prefixHash, nextHashA, 'next turn prefixHash must match prior computeNextPrefixHash');
});

void test('ContinuationCache O(1) leased counter stays accurate across acquire, commit, release, invalidate, evict, and clear', () => {
  const cache = new ContinuationCache({ maxEntries: 10, maxEntriesPerOwner: 10 });
  for (let i = 1; i <= 4; i++) {
    assert.equal(
      cache.commitSeed({
        owner: `owner-${String(i)}`,
        partition: 'p',
        accountId: i <= 2 ? 'acc-a' : 'acc-b',
        nextPrefixHash: `h-${String(i)}`,
        convId: `conv-${String(i)}`,
        contBytes: Buffer.from(`c-${String(i)}`),
        enabledEpoch: cache.epoch,
      }),
      true,
    );
  }
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);

  const l1 = cache.acquireLease({ owner: 'owner-1', partition: 'p', prefixHash: 'h-1' });
  const l2 = cache.acquireLease({ owner: 'owner-2', partition: 'p', prefixHash: 'h-2' });
  const l3 = cache.acquireLease({ owner: 'owner-3', partition: 'p', prefixHash: 'h-3' });
  assert.ok(l1 && l2 && l3);
  assert.equal(cache.snapshot({ enabled: true }).leased, 3);

  l1.releaseWithoutCommit();
  assert.equal(cache.snapshot({ enabled: true }).leased, 2);

  assert.equal(
    l2.commit({ nextPrefixHash: 'h-2b', nextConvId: 'conv-2', nextContBytes: Buffer.from('c-2b') }),
    true,
  );
  assert.equal(cache.snapshot({ enabled: true }).leased, 1);

  l3.invalidate();
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);

  const l4 = cache.acquireLease({ owner: 'owner-4', partition: 'p', prefixHash: 'h-4' });
  assert.ok(l4);
  assert.equal(cache.snapshot({ enabled: true }).leased, 1);
  cache.evictByAccount('acc-b');
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);

  const l1Again = cache.acquireLease({ owner: 'owner-1', partition: 'p', prefixHash: 'h-1' });
  assert.ok(l1Again);
  assert.equal(cache.snapshot({ enabled: true }).leased, 1);
  cache.clear({ persist: false });
  assert.equal(cache.snapshot({ enabled: true }).leased, 0);
});

void test('buildContinuationPlan reuses built.policy from normalizeChatRequest without recompiling tools', () => {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file from disk',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    },
  ];
  const baseBody = {
    model: 'gemini-flash-lite',
    tools,
    tool_choice: 'auto',
    messages: [
      { role: 'user', content: 'Read README.md' },
      { role: 'assistant', content: 'Reading now.' },
      { role: 'user', content: 'Summarize it.' },
    ],
  };

  const canonical = normalizeChatRequest(baseBody, { allowAutoModel: false });
  const canonicalWithoutBuilt: ContinuationBodyView = {
    ...(canonical as ContinuationBodyView),
    [CANONICAL_BUILT]: undefined,
  };
  const planFromCanonical = buildContinuationPlan(canonical as ContinuationBodyView);
  const planFreshFromCanonical = buildContinuationPlan(canonicalWithoutBuilt);
  const planFresh = buildContinuationPlan(baseBody);
  assert.equal(planFromCanonical.eligible, true);
  assert.equal(planFromCanonical.canHit, true);
  assert.equal(planFromCanonical.prefixHash, planFreshFromCanonical.prefixHash);
  assert.equal(planFromCanonical.deltaPrompt, planFreshFromCanonical.deltaPrompt);
  const reply = { role: 'assistant', content: 'Summary done.' };
  assert.equal(planFromCanonical.computeNextPrefixHash(reply), planFreshFromCanonical.computeNextPrefixHash(reply));

  // Verify body.tools is never read when [CANONICAL_BUILT].policy is already compiled.
  let toolsGetterCalls = 0;
  const compiled = compileToolPolicy(tools, 'auto');
  const guardedBody: ContinuationBodyView = {
    model: 'gemini-flash-lite',
    tool_choice: 'auto',
    messages: baseBody.messages,
    [CANONICAL_BUILT]: { policy: compiled },
  };
  Object.defineProperty(guardedBody, 'tools', {
    enumerable: true,
    get() {
      toolsGetterCalls++;
      return tools;
    },
  });
  const planReused = buildContinuationPlan(guardedBody);
  assert.equal(toolsGetterCalls, 0, 'expected built.policy to be reused without touching body.tools');
  assert.equal(planReused.prefixHash, planFresh.prefixHash);
  assert.equal(planReused.deltaPrompt, planFresh.deltaPrompt);
});

void test('hashCanonicalJson clean-string fast path matches JSON.stringify SHA-256 across ASCII, Unicode, escapes, and lone surrogates', () => {
  const cases = [
    '',
    'plain ascii text 0123456789 /foo-bar_baz.ts',
    '你好世界 café 日本語 Ελληνικά — €100',
    'emoji 🚀 family 👨‍👩‍👧‍👦 music 𝄞',
    'quotes "inside" string',
    'backslashes C:\\Users\\test\\file',
    'controls \x00 \x08 \t \n \x0c \r \x1f end',
    'del \x7f and separators \u2028 \u2029',
    'lone high \uD800 surrogate',
    'lone low \uDC00 surrogate',
    'a'.repeat(65_536),
  ];

  const policy = compileToolPolicy([], 'auto');
  const policyHash = crypto.createHash('sha256')
    .update(JSON.stringify({
      model: 'gemini-flash-lite',
      thinkingLevel: null,
      parallelToolCalls: true,
      toolChoice: policy.choice,
      namespaces: null,
    }))
    .update('\0')
    .update(getCompiledSerializedTools(policy) ?? '[]')
    .digest('hex');

  for (const sample of cases) {
    const plan = buildContinuationPlan({
      model: 'gemini-flash-lite',
      messages: [
        { role: 'user', content: [{ type: 'custom_payload', value: sample }] },
        { role: 'assistant', content: 'ack' },
        { role: 'user', content: 'next' },
      ],
    });
    assert.equal(plan.eligible, true);
    assert.equal(plan.canHit, true);

    const expectedPartDigest = crypto
      .createHash('sha256')
      .update(`{"type":"custom_payload","value":${JSON.stringify(sample)}}`)
      .digest('hex');
    const expectedHash = crypto
      .createHash('sha256')
      .update('v1\0')
      .update(policyHash)
      .update('\0')
      .update(JSON.stringify({ role: 'user', content: [{ type: 'other', digest: expectedPartDigest }] }))
      .update('\0')
      .update(JSON.stringify({ role: 'assistant', content: 'ack' }))
      .digest('hex');

    assert.equal(plan.prefixHash, expectedHash, `hash mismatch for sample length ${String(sample.length)}`);
  }
});

void test('ContinuationCache contBytesBase64 cache preserves exact binary round-trip across seed, commit, and reload', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'binary-cont.v1.json');
    const store1 = createContinuationStore({ filePath, debounceMs: 0 });
    const store2 = createContinuationStore({ filePath, debounceMs: 0 });
    const store3 = createContinuationStore({ filePath, debounceMs: 0 });
    try {
      const seedBytes = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x0a, 0x42]);
      const commitBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x99, 0xaa]);

      const cache1 = new ContinuationCache({ store: store1 });
      assert.equal(
        cache1.commitSeed({
          owner: 'gemini-app',
          partition: 'bin-p',
          accountId: 'acc-bin',
          nextPrefixHash: 'hash-bin-1',
          convId: 'conv-bin-1',
          contBytes: seedBytes,
          enabledEpoch: cache1.epoch,
        }),
        true,
      );
      await cache1.flushPersistence();

      const persisted1 = parseJson<{ entries: Array<{ contBytes: string }> }>(await fsp.readFile(filePath, 'utf8'));
      assert.equal(must(persisted1.entries[0]).contBytes, seedBytes.toString('base64'));

      const cache2 = new ContinuationCache({ store: store2 });
      const lease = cache2.acquireLease({ owner: 'gemini-app', partition: 'bin-p', prefixHash: 'hash-bin-1' });
      assert.ok(lease !== null);
      assert.deepEqual(lease.contBytes, seedBytes);
      assert.equal(
        lease.commit({
          nextPrefixHash: 'hash-bin-2',
          nextConvId: 'conv-bin-1',
          nextContBytes: commitBytes,
        }),
        true,
      );
      await cache2.flushPersistence();

      const persisted2 = parseJson<{ entries: Array<{ contBytes: string }> }>(await fsp.readFile(filePath, 'utf8'));
      assert.equal(must(persisted2.entries[0]).contBytes, commitBytes.toString('base64'));

      const cache3 = new ContinuationCache({ store: store3 });
      const lease3 = cache3.acquireLease({ owner: 'gemini-app', partition: 'bin-p', prefixHash: 'hash-bin-2' });
      assert.ok(lease3 !== null);
      assert.deepEqual(lease3.contBytes, commitBytes);
      lease3.releaseWithoutCommit();
    } finally {
      store1.dispose();
      store2.dispose();
      store3.dispose();
    }
  });
});

void test('ContinuationCache purgeExpired, evictByAccount, and evictByOwner delete safely during Map iteration', () => {
  let now = 1_000;
  const cache = new ContinuationCache({
    maxEntries: 20,
    maxEntriesPerOwner: 20,
    idleTtlMs: 5_000,
    maxAgeMs: 50_000,
    now: () => now,
  });

  const seed = (owner: string, accountId: string, id: string) =>
    cache.commitSeed({
      owner,
      partition: 'p',
      accountId,
      nextPrefixHash: `h-${id}`,
      convId: `conv-${id}`,
      contBytes: Buffer.from(`bytes-${id}`),
      enabledEpoch: cache.epoch,
    });

  // Seed 3 early entries at t=1_000 (one will be leased so purgeExpired must skip it).
  assert.equal(seed('owner-1', 'acc-a', 'exp-1'), true);
  assert.equal(seed('owner-1', 'acc-b', 'exp-leased'), true);
  assert.equal(seed('owner-2', 'acc-a', 'exp-2'), true);

  const heldLease = cache.acquireLease({ owner: 'owner-1', partition: 'p', prefixHash: 'h-exp-leased' });
  assert.ok(heldLease !== null);

  // Advance clock and seed fresh entries interleaved across accounts and owners.
  now = 5_000;
  assert.equal(seed('owner-1', 'acc-a', 'fresh-1'), true);
  assert.equal(seed('owner-2', 'acc-b', 'fresh-2'), true);
  assert.equal(seed('owner-1', 'acc-a', 'fresh-3'), true);
  assert.equal(seed('owner-2', 'acc-a', 'fresh-4'), true);
  assert.equal(seed('owner-1', 'acc-b', 'fresh-5'), true);

  // Advance to t=7_000: exp-1 and exp-2 exceed idleTtlMs (6_000 > 5_000), while exp-leased is leased and fresh-* are valid.
  now = 7_000;
  assert.equal(cache.acquireLease({ owner: 'owner-1', partition: 'p', prefixHash: 'missing' }), null);
  assert.equal(cache.peekAccountId('owner-1', 'p', 'h-exp-1'), null);
  assert.equal(cache.peekAccountId('owner-2', 'p', 'h-exp-2'), null);
  assert.equal(cache.snapshot({ enabled: true }).leased, 1);
  assert.equal(cache.snapshot({ enabled: true }).entries, 6);

  heldLease.releaseWithoutCommit();

  // evictByAccount('acc-a') removes fresh-1, fresh-3, fresh-4 (3 entries) and keeps acc-b entries intact.
  const removedAccA = cache.evictByAccount('acc-a');
  assert.equal(removedAccA, 3);
  assert.equal(cache.peekAccountId('owner-1', 'p', 'h-fresh-1'), null);
  assert.equal(cache.peekAccountId('owner-1', 'p', 'h-fresh-3'), null);
  assert.equal(cache.peekAccountId('owner-2', 'p', 'h-fresh-4'), null);
  assert.equal(cache.peekAccountId('owner-2', 'p', 'h-fresh-2'), 'acc-b');
  assert.equal(cache.peekAccountId('owner-1', 'p', 'h-fresh-5'), 'acc-b');

  // evictByOwner('owner-1') removes remaining owner-1 entries (exp-leased + fresh-5) and keeps owner-2.
  const removedOwner1 = cache.evictByOwner('owner-1');
  assert.equal(removedOwner1, 2);
  assert.equal(cache.peekAccountId('owner-1', 'p', 'h-fresh-5'), null);
  assert.equal(cache.peekAccountId('owner-2', 'p', 'h-fresh-2'), 'acc-b');
  assert.equal(cache.snapshot({ enabled: true }).entries, 1);
});
