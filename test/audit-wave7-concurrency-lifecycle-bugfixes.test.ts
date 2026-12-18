import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { ContinuationCache } from '../src/gateway/continuation-cache.ts';
import {
  downloadCommittedMediaWithAuthRetry,
  type SameAccountTokenRefresher,
} from '../src/gateway/native-media-common.ts';

type MediaGenerationError = ReturnType<
  Parameters<typeof downloadCommittedMediaWithAuthRetry>[0]['ensureCommittedError']
>;
import { asParam } from './gateway-fixture-types.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asyncFromSync } from './strict-helpers.ts';

interface ErrorJsonBody {
  error: {
    code?: string;
    message?: string;
    type?: string;
  };
}

void describe('Bug 1: opencode/fetch resolveAccessToken preserves valid HTTP status and avoids mutating signal.reason', () => {
  void it('preserves REQUEST_CANCELLED (499) without mutating frozen signal.reason in place', async () => {
    const frozenReason = Object.freeze(
      Object.assign(new Error('Client disconnected during token refresh'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        publicMessage: 'Request was cancelled by caller',
      }),
    );

    const fetchFn = createOpenCodeFetch({
      resolveAccessToken: () => Promise.reject(frozenReason),
      getSubscriptionTier: () => 'pro',
      prefixCacheEnabled: false,
    });

    const res = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    assert.equal(res.status, 499);
    const body = (await res.json()) as ErrorJsonBody;
    assert.equal(body.error.code, 'REQUEST_CANCELLED');
    assert.notEqual(body.error.type, 'authentication_error');
    assert.equal(frozenReason.status, 499);
    assert.equal(frozenReason.code, 'REQUEST_CANCELLED');
  });

  void it('preserves NATIVE_TURN_TIMEOUT (504) and does not mutate original error object', async () => {
    const timeoutErr = Object.assign(new Error('Token refresh timed out'), {
      code: 'NATIVE_TURN_TIMEOUT',
      status: 504,
      publicMessage: 'Timed out waiting for token',
    });

    const fetchFn = createOpenCodeFetch({
      resolveAccessToken: () => Promise.reject(timeoutErr),
      getSubscriptionTier: () => 'pro',
      prefixCacheEnabled: false,
    });

    const res = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    assert.equal(res.status, 504);
    const body = (await res.json()) as ErrorJsonBody;
    assert.equal(body.error.code, 'NATIVE_TURN_TIMEOUT');
    assert.equal(body.error.type, 'server_error');
    assert.equal(timeoutErr.status, 504);
  });
});

void describe('Bug 2: opencode/fetch authRefreshed does not force forceRefresh on subsequent non-auth retries', () => {
  void it('passes forceRefresh=true only on the auth retry and resets to false on subsequent tool_protocol recovery', async () => {
    const toolDef = [{
      type: 'function',
      function: {
        name: 'lookup',
        description: 'Lookup key',
        parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
      },
    }];
    const badCall = '```tool_call\n{"name":"lookup","arguments":{"key":"line1\nline2"}}\n```\n';
    const validCall = '```tool_call\n{"name":"lookup","arguments":{"key":"ok"}}\n```\n';

    const forceRefreshCalls: boolean[] = [];
    let turnAttempt = 0;

    const fetchFn = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
      resolveAccessToken: ({ forceRefresh }: { forceRefresh?: boolean }) => {
        forceRefreshCalls.push(Boolean(forceRefresh));
        return Promise.resolve({
          accessToken: forceRefresh ? 'tok-refreshed' : 'tok-cached',
          subscriptionTier: 'pro',
          accountEpoch: 1,
          accountKey: 'acct-1',
        });
      },
      getSubscriptionTier: () => 'pro',
      prefixCacheEnabled: false,
      openTurn: () => {
        turnAttempt++;
        if (turnAttempt === 1) {
          return {
            cancel() {},
            events: {
              [Symbol.asyncIterator]() {
                return {
                  next: () =>
                    Promise.reject(
                      Object.assign(new Error('Auth expired'), {
                        code: 'NATIVE_PERMISSION_OR_AUTH',
                        status: 401,
                      }),
                    ),
                };
              },
            },
          };
        }
        const reply = turnAttempt === 2 ? badCall : validCall;
        return {
          cancel() {},
          events: asyncFromSync((function* () {
            yield { type: 'frame', bytes: makeFrame(reply) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })()),
        };
      },
    }));

    const res = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        tools: toolDef,
        messages: [{ role: 'user', content: 'Run lookup' }],
      }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(forceRefreshCalls, [false, true, false]);
  });
});

void describe('Bug 3: ContinuationCache.commitSeed preserves existing entries on leased conflict or capacity failure', () => {
  void it('does not delete existingConv when existingKey is leased', () => {
    const cache = new ContinuationCache({ maxEntries: 4, maxEntriesPerOwner: 4 });
    const guard = cache.captureGuard('owner-1', 'acct-1');

    assert.equal(
      cache.commitSeed({
        owner: 'owner-1',
        partition: 'p1',
        accountId: 'acct-1',
        nextPrefixHash: 'hash-a',
        contBytes: Buffer.from('cont-a'),
        convId: 'c_conv_a',
        guard,
      }),
      true,
    );
    assert.equal(
      cache.commitSeed({
        owner: 'owner-1',
        partition: 'p1',
        accountId: 'acct-1',
        nextPrefixHash: 'hash-b',
        contBytes: Buffer.from('cont-b'),
        convId: 'c_conv_b',
        guard,
      }),
      true,
    );

    // Lease hash-b (existingKey) while c_conv_a (existingConv) remains unleased.
    const leaseB = cache.acquireLease({
      owner: 'owner-1',
      partition: 'p1',
      prefixHash: 'hash-b',
      availableAccountIds: new Set(['acct-1']),
    });
    assert.ok(leaseB);

    // Attempt to commitSeed colliding with unleased existingConv (c_conv_a) and leased existingKey (hash-b).
    const committed = cache.commitSeed({
      owner: 'owner-1',
      partition: 'p1',
      accountId: 'acct-1',
      nextPrefixHash: 'hash-b',
      contBytes: Buffer.from('cont-new'),
      convId: 'c_conv_a',
      guard,
    });
    assert.equal(committed, false);

    // c_conv_a / hash-a must still exist and be peekable/leasable.
    assert.equal(cache.peekAccountId('owner-1', 'p1', 'hash-a'), 'acct-1');
    leaseB.releaseWithoutCommit();
  });

  void it('does not delete existingConv when owner capacity cannot be satisfied due to leased entries', () => {
    const cache = new ContinuationCache({ maxEntries: 4, maxEntriesPerOwner: 1 });
    const guardA = cache.captureGuard('owner-a', 'acct-1');
    const guardB = cache.captureGuard('owner-b', 'acct-1');

    // owner-a fills its single slot and leases it.
    assert.equal(
      cache.commitSeed({
        owner: 'owner-a',
        partition: 'p1',
        accountId: 'acct-1',
        nextPrefixHash: 'hash-a1',
        contBytes: Buffer.from('cont-a1'),
        convId: 'c_conv_a1',
        guard: guardA,
      }),
      true,
    );
    const leaseA = cache.acquireLease({
      owner: 'owner-a',
      partition: 'p1',
      prefixHash: 'hash-a1',
      availableAccountIds: new Set(['acct-1']),
    });
    assert.ok(leaseA);

    // owner-b has an unleased entry with convId c_conv_b1.
    assert.equal(
      cache.commitSeed({
        owner: 'owner-b',
        partition: 'p1',
        accountId: 'acct-1',
        nextPrefixHash: 'hash-b1',
        contBytes: Buffer.from('cont-b1'),
        convId: 'c_conv_b1',
        guard: guardB,
      }),
      true,
    );

    // owner-a attempts commitSeed reusing convId c_conv_b1 (owned by owner-b, unleased).
    // owner-a is at maxEntriesPerOwner (1) and its only entry is leased, so eviction must fail
    // WITHOUT deleting owner-b's existingConv (c_conv_b1).
    const committed = cache.commitSeed({
      owner: 'owner-a',
      partition: 'p1',
      accountId: 'acct-1',
      nextPrefixHash: 'hash-a2',
      contBytes: Buffer.from('cont-a2'),
      convId: 'c_conv_b1',
      guard: guardA,
    });
    assert.equal(committed, false);

    // owner-b's entry must remain intact.
    assert.equal(cache.peekAccountId('owner-b', 'p1', 'hash-b1'), 'acct-1');
    leaseA.releaseWithoutCommit();
  });
});

void describe('Bug 4: downloadCommittedMediaWithAuthRetry honors acceptCommittedPermissionAuth on post-refresh retry', () => {
  void it('maps post-refresh NATIVE_PERMISSION_OR_AUTH (generationCommitted=true) to failedErrorCode (502)', async () => {
    let downloadCalls = 0;
    let refreshCalls = 0;

    const tokenRefresher: SameAccountTokenRefresher = {
      getToken: () => 'tok-initial',
      canRefresh: () => true,
      isRefreshed: () => refreshCalls > 0,
      refreshOnce: () => {
        refreshCalls++;
        return Promise.resolve('tok-refreshed');
      },
    };

    const makePermissionErr = (): MediaGenerationError =>
      Object.assign(new Error('Permission denied on download'), {
        code: 'NATIVE_PERMISSION_OR_AUTH',
        status: 401,
        generationCommitted: true,
      }) as MediaGenerationError;

    await assert.rejects(
      () =>
        downloadCommittedMediaWithAuthRetry({
          mediaLabel: 'image',
          effectiveDeadlineAt: Date.now() + 60_000,
          downloadTimeoutMs: 10_000,
          tokenRefresher,
          download: () => {
            downloadCalls++;
            return Promise.reject(makePermissionErr());
          },
          authErrorCode: 'NATIVE_IMAGE_DOWNLOAD_AUTH',
          acceptCommittedPermissionAuth: true,
          timeoutErrorCode: 'NATIVE_IMAGE_TIMEOUT',
          failedErrorCode: 'NATIVE_IMAGE_GENERATION_FAILED',
          authUnavailableMessage: 'Auth unavailable',
          ensureCommittedError: (err) => err as MediaGenerationError,
        }),
      (err: unknown) => {
        const e = err as MediaGenerationError;
        assert.equal(e.code, 'NATIVE_IMAGE_GENERATION_FAILED');
        assert.equal(e.status, 502);
        assert.equal(e.generationCommitted, true);
        assert.match(e.publicMessage ?? '', /Google rejected OAuth authorization on download retry/);
        return true;
      },
    );

    assert.equal(downloadCalls, 2);
    assert.equal(refreshCalls, 1);
  });
});
