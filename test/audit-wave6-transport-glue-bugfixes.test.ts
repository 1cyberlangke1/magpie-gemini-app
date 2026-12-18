import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OUTBOUND_USER_AGENT,
  fetchWithProxy,
} from '../src/gateway/outbound-proxy.ts';
import { PrefixCacheAttempt } from '../src/gateway/app-prefix-cache.ts';
import type {
  ContinuationCache,
  ContinuationGuard,
  ContinuationLease,
  ContinuationPlan,
} from '../src/gateway/continuation-cache.ts';
import { createMcpDispatcher } from '../src/gateway/mcp-dispatcher.ts';
import { getRequestHeader } from '../extensions/opencode/fetch-request.ts';
import { asParam } from './gateway-fixture-types.ts';

function createMockPrefixCacheHarness(accountId = 'acct-1') {
  let commitCalls = 0;
  let invalidateCalls = 0;
  let releaseCalls = 0;
  let commitSeedCalls = 0;

  const lease: ContinuationLease = {
    accountId,
    convId: 'conv-initial',
    contBytes: Buffer.from('cont-initial'),
    turns: 1,
    epoch: 1,
    commit() {
      commitCalls++;
      return true;
    },
    invalidate() {
      invalidateCalls++;
    },
    releaseWithoutCommit() {
      releaseCalls++;
    },
  };

  const cache = asParam<ContinuationCache>({
    recordBypass() {},
    recordFallback() {},
    acquireLease() {
      return lease;
    },
    captureGuard(): ContinuationGuard {
      return { epoch: 1, ownerEpoch: 1, accountEpoch: 1 };
    },
    commitSeed() {
      commitSeedCalls++;
      return true;
    },
  });

  const plan: ContinuationPlan = {
    eligible: true,
    bypassReason: null,
    canHit: true,
    canSeed: true,
    lastAssistantIdx: 1,
    prefixHash: 'hash-initial',
    deltaMessages: [{ role: 'user', content: 'next' }],
    deltaPrompt: 'next',
    fullPromptChars: 100,
    deltaPromptChars: 4,
    deltaImageOffset: 0,
    deltaImageCount: 0,
    renderDeltaMessages: () => [{ role: 'user', content: 'next' }],
    computeNextPrefixHash: () => 'hash-next',
  };

  const guard: ContinuationGuard = { epoch: 1, ownerEpoch: 1, accountEpoch: 1 };

  const attempt = new PrefixCacheAttempt({
    cache,
    owner: 'owner-1',
    partition: 'part-1',
    active: true,
    plan,
    requestGuard: guard,
  });

  return {
    attempt,
    guard,
    counts: () => ({ commitCalls, invalidateCalls, releaseCalls, commitSeedCalls }),
  };
}

void describe('Bug 1: outbound-proxy normalizeHeaders with tuple-array HeadersInit', () => {
  void it('preserves [string, string][] tuple headers without numeric keys and respects existing User-Agent', async () => {
    let capturedHeaders: Record<string, string> | undefined;
    await fetchWithProxy(
      'https://example.test/api',
      {
        headers: [
          ['X-Custom', 'val-1'],
          ['User-Agent', 'custom-ua/1.0'],
        ],
      },
      {
        env: {},
        fetchImpl: (_url, init) => {
          capturedHeaders = init?.headers as Record<string, string>;
          return Promise.resolve(new Response('ok'));
        },
      },
    );

    assert.deepEqual(capturedHeaders, {
      'X-Custom': 'val-1',
      'User-Agent': 'custom-ua/1.0',
    });
  });

  void it('injects default User-Agent when [string, string][] tuple headers omit User-Agent', async () => {
    let capturedHeaders: Record<string, string> | undefined;
    await fetchWithProxy(
      'https://example.test/api',
      {
        headers: [['Authorization', 'Bearer tok']],
      },
      {
        env: {},
        fetchImpl: (_url, init) => {
          capturedHeaders = init?.headers as Record<string, string>;
          return Promise.resolve(new Response('ok'));
        },
      },
    );

    assert.deepEqual(capturedHeaders, {
      Authorization: 'Bearer tok',
      'user-agent': DEFAULT_OUTBOUND_USER_AGENT,
    });
  });
});

void describe('Bug 2: app-prefix-cache lease settlement on declined delta and finish()', () => {
  void it('releases lease without commit when onAttempt declines delta on same account due to recoveryCode or recoveryReason', () => {
    const h1 = createMockPrefixCacheHarness('acct-1');
    h1.attempt.begin(() => new Set(['acct-1']));
    assert.equal(h1.attempt.header, 'hit');
    const canUse1 = h1.attempt.onAttempt('acct-1', 'RETRY_RECOVERY', null);
    assert.equal(canUse1, false);
    assert.equal(h1.attempt.lease, null);
    assert.equal(h1.attempt.leaseSettled, true);
    assert.equal(h1.attempt.header, 'miss');
    assert.deepEqual(h1.counts(), {
      commitCalls: 0,
      invalidateCalls: 0,
      releaseCalls: 1,
      commitSeedCalls: 0,
    });

    const h2 = createMockPrefixCacheHarness('acct-1');
    h2.attempt.begin(() => new Set(['acct-1']));
    const canUse2 = h2.attempt.onAttempt('acct-1', null, 'forced full replay');
    assert.equal(canUse2, false);
    assert.equal(h2.attempt.lease, null);
    assert.equal(h2.attempt.leaseSettled, true);
    assert.equal(h2.attempt.header, 'miss');
    assert.deepEqual(h2.counts(), {
      commitCalls: 0,
      invalidateCalls: 0,
      releaseCalls: 1,
      commitSeedCalls: 0,
    });
  });

  void it('does not invalidate an unattempted lease in finish() and releases any remaining unsettled lease cleanly', () => {
    const h1 = createMockPrefixCacheHarness('acct-1');
    h1.attempt.begin(() => new Set(['acct-1']));
    h1.attempt.finish({ content: 'no-handle' }, 'acct-1', true);
    assert.equal(h1.attempt.leaseSettled, true);
    assert.equal(h1.attempt.lease, null);
    assert.deepEqual(h1.counts(), {
      commitCalls: 0,
      invalidateCalls: 0,
      releaseCalls: 1,
      commitSeedCalls: 0,
    });

    const h2 = createMockPrefixCacheHarness('acct-1');
    h2.attempt.begin(() => new Set(['acct-1']));
    h2.attempt.markFullReplay(h2.guard, true);
    h2.attempt.finish(
      {
        content: 'seeded-reply',
        continuationHandle: { bytes: Buffer.from('next-bytes'), conversationId: 'conv-next' },
      },
      'acct-1',
      true,
    );
    assert.equal(h2.attempt.leaseSettled, true);
    assert.equal(h2.attempt.lease, null);
    assert.deepEqual(h2.counts(), {
      commitCalls: 0,
      invalidateCalls: 0,
      releaseCalls: 1,
      commitSeedCalls: 1,
    });
  });
});

void describe('Bug 3: mcp-dispatcher inflight tracking with duplicate and null request IDs', () => {
  void it('keeps cancelling active concurrent request when an earlier request with the same id finishes', async () => {
    const resolvers: Array<() => void> = [];
    const signals: AbortSignal[] = [];

    const dispatcher = createMcpDispatcher({
      toolHandlers: {
        tools: [{ name: 'slow_tool', description: 'slow', inputSchema: { type: 'object', properties: {} } }],
        callTool: (_name, _args, { signal }) => {
          signals.push(signal);
          return new Promise((resolve) => {
            resolvers.push(() => { resolve({ content: [{ type: 'text', text: 'done' }] }); });
            signal.addEventListener('abort', () => { resolve({ content: [{ type: 'text', text: 'aborted' }] }); }, { once: true });
          });
        },
      },
    });

    const p1 = dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 'dup-1',
      method: 'tools/call',
      params: { name: 'slow_tool', arguments: {} },
    });
    const p2 = dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: 'dup-1',
      method: 'tools/call',
      params: { name: 'slow_tool', arguments: {} },
    });

    assert.equal(signals.length, 2);

    // Finish Request 1 first; Request 2 is still in flight with the same id.
    resolvers[0]?.();
    const r1 = await p1;
    assert.ok(r1 !== null);

    // Now cancel id 'dup-1' -> Request 2 must still be aborted.
    await dispatcher.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'dup-1', reason: 'client cancel' },
    });

    assert.equal(signals[1]?.aborted, true);
    const r2 = await p2;
    assert.equal(r2, null);
  });

  void it('cancelAll aborts all concurrent requests sharing id: null', async () => {
    const signals: AbortSignal[] = [];

    const dispatcher = createMcpDispatcher({
      toolHandlers: {
        tools: [{ name: 'slow_tool', description: 'slow', inputSchema: { type: 'object', properties: {} } }],
        callTool: (_name, _args, { signal }) => {
          signals.push(signal);
          return new Promise((resolve) => {
            signal.addEventListener('abort', () => { resolve({ content: [{ type: 'text', text: 'aborted' }] }); }, { once: true });
          });
        },
      },
    });

    const p1 = dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: null,
      method: 'tools/call',
      params: { name: 'slow_tool', arguments: {} },
    });
    const p2 = dispatcher.handleMessage({
      jsonrpc: '2.0',
      id: null,
      method: 'tools/call',
      params: { name: 'slow_tool', arguments: {} },
    });

    assert.equal(signals.length, 2);

    dispatcher.cancelAll();

    assert.equal(signals[0]?.aborted, true);
    assert.equal(signals[1]?.aborted, true);
    assert.equal(await p1, null);
    assert.equal(await p2, null);
  });
});

void describe('Bug 4: opencode fetch-request getRequestHeader replaces Request.headers when init.headers is defined', () => {
  void it('does not leak stale Request headers when init.headers is explicitly provided', () => {
    const req = new Request('https://example.test/v1/chat/completions', {
      headers: {
        'x-magpie-session': 'stale-session-id',
        'x-other': 'from-request',
      },
    });

    assert.equal(
      getRequestHeader(req, { headers: { 'content-type': 'application/json' } }, 'x-magpie-session'),
      '',
    );
    assert.equal(getRequestHeader(req, { headers: {} }, 'x-magpie-session'), '');
    assert.equal(getRequestHeader(req, { headers: new Headers() }, 'x-magpie-session'), '');
    assert.equal(getRequestHeader(req, { headers: [] }, 'x-magpie-session'), '');
    assert.equal(
      getRequestHeader(req, { headers: { 'x-magpie-session': 'fresh-session-id' } }, 'x-magpie-session'),
      'fresh-session-id',
    );
    assert.equal(getRequestHeader(req, undefined, 'x-magpie-session'), 'stale-session-id');
    assert.equal(getRequestHeader(req, { method: 'POST' }, 'x-magpie-session'), 'stale-session-id');
  });
});
