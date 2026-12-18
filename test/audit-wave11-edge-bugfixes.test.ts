import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createMcpToolHandlers } from '../extensions/mcp/tools.ts';
import { saveGeneratedMediaFile } from '../extensions/mcp/media-attachments.ts';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.ts';
import { ContinuationCache } from '../src/gateway/continuation-cache.ts';
import { decodeNativeSearchMetadata } from '../src/gateway/native-search-metadata.ts';
import { lengthDelimited as m } from '../native-wire/protobuf.ts';
import { asParam } from './gateway-fixture-types.ts';
import { makeFrame } from './opencode-fixture.ts';

void describe('Wave 11 edge-case bugfixes & hot-path guards', () => {
  void it('1. ContinuationCache.acquireLease notifies subscribers and schedules persistence on misses and TTL evictions', () => {
    let nowMs = 1_000_000;
    let savedSnapshots = 0;
    let lastSavedMisses = -1;
    let lastSavedEvictions = -1;
    let notifications = 0;

    const cache = new ContinuationCache({
      now: () => nowMs,
      idleTtlMs: 1_000,
      store: {
        filePath: '/tmp/mock-cache.json',
        loadSync: () => [],
        loadStateSync: () => ({ entries: [] }),
        scheduleSave: (getState) => {
          savedSnapshots++;
          const st = getState();
          if (!Array.isArray(st) && st.stats) {
            lastSavedMisses = st.stats.misses;
            lastSavedEvictions = st.stats.evictions;
          }
        },
        flush: () => Promise.resolve(),
        dispose: () => {},
      },
    });
    cache.subscribe(() => { notifications++; });

    // 1a. Plain miss must notify and schedule persistence
    const miss1 = cache.acquireLease({ owner: 'owner-1', prefixHash: 'missing-hash' });
    assert.equal(miss1, null);
    assert.ok(notifications >= 1, 'miss should notify subscribers');
    assert.ok(savedSnapshots >= 1, 'miss should schedule persistence');
    assert.equal(lastSavedMisses, 1);

    // 1b. Seed then expire via idleTtlMs -> acquireLease must persist eviction + miss
    assert.equal(cache.commitSeed({
      owner: 'owner-1',
      accountId: 'acct-1',
      nextPrefixHash: 'hash-1',
      contBytes: Buffer.from('cont-1'),
      convId: 'conv-1',
      enabledEpoch: cache.epoch,
    }), true);
    const notifBefore = notifications;
    const savedBefore = savedSnapshots;
    nowMs += 5_000;
    const miss2 = cache.acquireLease({ owner: 'owner-1', prefixHash: 'hash-1' });
    assert.equal(miss2, null);
    assert.ok(notifications > notifBefore, 'TTL eviction miss should notify subscribers');
    assert.ok(savedSnapshots > savedBefore, 'TTL eviction miss should schedule persistence');
    assert.equal(lastSavedMisses, 2);
    assert.equal(lastSavedEvictions, 1);
  });

  void it('2. saveGeneratedMediaFile falls back to .bin for Object.prototype mimeType keys', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-wave11-mime-'));
    try {
      const saved = await saveGeneratedMediaFile(Buffer.from('payload'), 'toString', null, tmpDir);
      assert.equal(path.extname(saved), '.bin');
      assert.equal(fs.readFileSync(saved, 'utf8'), 'payload');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  void it('3. decodeNativeSearchMetadata rejects array passed as options instead of bypassing protobuf parsing', () => {
    assert.throws(
      () => decodeNativeSearchMetadata(Buffer.from([0xff, 0xff, 0xff]), []),
      (err: unknown) => {
        const e = err as { code?: unknown };
        assert.equal(e.code, 'MALFORMED_SEARCH_METADATA');
        return true;
      },
    );
  });

  void it('4. MCP media tool handlers return [INVALID_ARGUMENTS] instead of raw TypeError for null args', async () => {
    const handlers = createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
      authManager: {},
    }));
    for (const toolName of ['gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video']) {
      const res = await handlers.callTool(toolName, asParam(null));
      assert.equal(res.isError, true, `${toolName} should return isError: true`);
      const first = res.content[0];
      const text = first && first.type === 'text' ? (first.text ?? '') : '';
      assert.match(text, /\[INVALID_ARGUMENTS\]/, `${toolName} returned raw error: ${text}`);
    }
  });

  void it('5. ContinuationCache.commitSeed rejects immediately-expired entries when maxTurnsPerConversation <= 1', () => {
    const cache = new ContinuationCache({ maxTurnsPerConversation: 1 });
    const ok = cache.commitSeed({
      owner: 'owner-1',
      accountId: 'acct-1',
      nextPrefixHash: 'hash-1',
      contBytes: Buffer.from('cont-1'),
      convId: 'conv-1',
      enabledEpoch: cache.epoch,
    });
    assert.equal(ok, false);
    assert.equal(cache.snapshot().entries, 0);
  });

  void it('6. createOpenCodeFetch avoids redundant continuationCache.clear() SSE broadcasts when disabled and already empty', async () => {
    const cache = new ContinuationCache();
    let notifications = 0;
    cache.subscribe(() => { notifications++; });

    const fetchFn = createOpenCodeFetch({
      resolveAccessToken: () => Promise.resolve({ accessToken: 'tok-1', identity: 'acct-1', tier: 'pro', accountEpoch: 0 }),
      continuationCache: cache,
      prefixCacheEnabled: () => false,
      openTurn: asParam(() => Promise.reject(Object.assign(new Error('stop'), { code: 'NATIVE_UPSTREAM_UNAVAILABLE', status: 503 }))),
    });

    await fetchFn('https://example.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', messages: [] }),
    });
    assert.equal(notifications, 0, 'already-empty disabled cache should not emit clear() notifications');
  });

  void it('7. disabling prefixCacheEnabled while empty invalidates in-flight seed commits', async () => {
    const cache = new ContinuationCache();
    let enabled = true;
    let callCount = 0;
    let firstTurnStarted!: () => void;
    const firstTurnStartedPromise = new Promise<void>((resolve) => { firstTurnStarted = resolve; });
    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => { releaseFirstTurn = resolve; });

    const contBytes = m(1014, m(1, Buffer.concat([
      m(1, Buffer.from('conv-stale-seed', 'utf8')),
      m(2, Buffer.from('cursor-1', 'utf8')),
    ])));

    const fetchFn = createOpenCodeFetch({
      resolveAccessToken: () => Promise.resolve({ accessToken: 'tok-1', subscriptionTier: 'pro', accountKey: 'acct-1' }),
      continuationCache: cache,
      prefixCacheEnabled: () => enabled,
      openTurn: asParam(() => {
        const idx = ++callCount;
        return {
          cancel() {},
          events: (async function* () {
            if (idx === 1) {
              firstTurnStarted();
              await firstTurnGate;
              yield { type: 'frame', bytes: contBytes };
              yield { type: 'frame', bytes: makeFrame('reply 1', { mode: 3, thinking: 2 }) };
            } else {
              yield { type: 'frame', bytes: makeFrame('reply 2', { mode: 3, thinking: 2 }) };
            }
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      }),
    });

    const req1 = fetchFn('https://example.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-a' },
      body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'turn 1' }] }),
    });
    await firstTurnStartedPromise;
    assert.equal(cache.snapshot().entries, 0);

    enabled = false;
    const res2 = await fetchFn('https://example.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-a' },
      body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'turn 2' }] }),
    });
    assert.equal(res2.status, 200);

    releaseFirstTurn();
    const res1 = await req1;
    assert.equal(res1.status, 200);
    assert.equal(cache.snapshot().entries, 0, 'in-flight seed started before disable must not commit into disabled cache');
  });
});
