import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { lengthDelimited as m } from '../native-wire/protobuf.ts';
import { ContinuationCache } from '../src/gateway/continuation-cache.ts';
import { createContinuationStore } from '../src/gateway/continuation-store.ts';
import { createImageBlobCache } from '../src/gateway/image-upload.ts';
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
