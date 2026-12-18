import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openDirectTurn, type OpenDirectTurnDeps } from '../src/gateway/native-transport.ts';
import { NativeTurnEventQueue, type NativeTransportEvent } from '../src/gateway/native-transport-queue.ts';
import { fault } from '../src/gateway/oauth-client-defaults.ts';
import { automaticRecoveryKind, toolRecoveryInstruction } from '../src/gateway/automatic-recovery.ts';
import { createOpenCodeAuthHook, type OpenCodeAuthHookDeps, type StoredAuthRecord } from '../extensions/opencode/auth.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import {
  createMagpieToolAuth,
  type MagpieStoredAuthRecord,
  type MagpieToolAuthClient,
} from '../extensions/opencode/tool-auth.ts';
import { asParam } from './gateway-fixture-types.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asyncFromSync, must, runAsync } from './strict-helpers.ts';

type ConnectFn = NonNullable<OpenDirectTurnDeps['connect']>;

const BASE_NOW = 1_800_000_000_000;

interface ChatCompletionBody {
  choices: Array<{ message: { content: string }; finish_reason: string }>;
}

void describe('Wave 8 Bug 1: Post-end session/stream error must not fail an already-completed turn', () => {
  void it('openDirectTurn completes cleanly when client emits error after stream end before draining events', async () => {
    const socket = Object.assign(new EventEmitter(), {
      setKeepAlive: () => undefined,
      unref: () => undefined,
    });
    const reqStream = Object.assign(new EventEmitter(), {
      rstCode: 0,
      close: () => undefined,
      end: () => undefined,
    });
    const client = Object.assign(new EventEmitter(), {
      closed: false,
      destroyed: false,
      connecting: false,
      socket,
      ping: () => true,
      close: () => undefined,
      destroy: () => undefined,
      request: () => reqStream,
    });

    const turn = openDirectTurn(
      'synthetic-token',
      {
        messages: [{ role: 'user', content: 'hello' }],
        timeoutMs: 10_000,
      },
      { connect: asParam<ConnectFn>(() => client) },
    );

    reqStream.emit('response', { ':status': '200', 'content-type': 'application/grpc' });
    reqStream.emit('trailers', { 'grpc-status': '0' });
    reqStream.emit('end');
    // Post-end transport/session error (e.g. peer TCP reset during closeSession) before consumer drains events.
    client.emit('error', new Error('ECONNRESET'));

    const events: NativeTransportEvent[] = [];
    for await (const ev of turn.events) {
      events.push(ev);
    }

    assert.equal(turn.getSafeStatus().ended, true);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], { type: 'end', httpStatus: 200, grpcStatus: 0 });
  });

  void it('NativeTurnEventQueue ignores fail() after markEnded()', async () => {
    const queue = new NativeTurnEventQueue(1024, { onReturn: () => undefined });
    assert.equal(queue.push({ type: 'end', httpStatus: 200, grpcStatus: 0 }), true);
    queue.markEnded();
    queue.fail(fault('NATIVE_CONNECTION_FAILED', 502));

    const events: NativeTransportEvent[] = [];
    for await (const ev of queue) {
      events.push(ev);
    }

    assert.equal(queue.error, null);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], { type: 'end', httpStatus: 200, grpcStatus: 0 });
  });
});

void describe('Wave 8 Bug 2: Prototype key collision on MODEL_MODE_BY_ID in automaticRecoveryKind()', () => {
  void it('returns null for Object.prototype property names like constructor and toString', () => {
    assert.equal(automaticRecoveryKind({ code: 'OAUTH_REFRESH_FAILED', status: 502 }, 'constructor'), null);
    assert.equal(automaticRecoveryKind({ code: 'OAUTH_REFRESH_FAILED', status: 502 }, 'toString'), null);
    assert.equal(automaticRecoveryKind({ code: 'OAUTH_REFRESH_FAILED', status: 502 }, 'gemini-neon'), 'transport');
  });
});

void describe('Wave 8 Bug 3: Prototype key collision on JSON_REASON_HINTS in toolRecoveryInstruction()', () => {
  void it('falls back to default JSON hint without [native code] for constructor and toString', () => {
    const toStringHint = toolRecoveryInstruction('INVALID_TOOL_JSON', 'toString');
    const constructorHint = toolRecoveryInstruction('INVALID_TOOL_JSON', 'constructor');

    assert.ok(typeof toStringHint === 'string');
    assert.ok(typeof constructorHint === 'string');
    assert.match(toStringHint, /The previous tool_call block failed strict JSON parsing/);
    assert.match(constructorHint, /The previous tool_call block failed strict JSON parsing/);
    assert.doesNotMatch(toStringHint, /\[native code\]/);
    assert.doesNotMatch(constructorHint, /\[native code\]/);
  });
});

void describe('Wave 8 Bug 4: Refresh-token rotation does not clobber liveCred/tierState or falsely bump accountEpoch', () => {
  void it('concurrent request during pending client.auth.set with R1 -> R2 does not bump accountEpoch, clobber liveCred, or fail subsequent retry', async () => {
    let storedAuth: StoredAuthRecord = {
      type: 'oauth',
      refresh: 'R1',
      access: 'A1-expired',
      expires: BASE_NOW - 10_000,
    };
    const refreshInputs: string[] = [];
    const seenTokens: string[] = [];
    let setStartedResolve: (() => void) | undefined;
    const setStarted = new Promise<void>((resolve) => {
      setStartedResolve = resolve;
    });
    let releaseSetResolve: (() => void) | undefined;
    const releaseSet = new Promise<void>((resolve) => {
      releaseSetResolve = resolve;
    });
    let setCalls = 0;
    let firstReqAttempt = 0;

    const hook = createOpenCodeAuthHook({
      now: () => BASE_NOW,
      client: {
        auth: {
          set: async (req) => {
            setCalls++;
            if (setCalls === 1) {
              setStartedResolve?.();
              await releaseSet;
            }
            storedAuth = req.body;
          },
        },
      },
      refreshNativeCredential: (_cfg, refreshTok) =>
        runAsync(() => {
          refreshInputs.push(refreshTok);
          if (refreshTok === 'R1') {
            return { accessToken: 'A2', refreshToken: 'R2', expiresInSeconds: 3600 };
          }
          return { accessToken: 'A3', refreshToken: 'R3', expiresInSeconds: 3600 };
        }),
      fetchGoogleSubscription: () => runAsync(() => ({ payload: new Uint8Array(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: asParam<OpenCodeAuthHookDeps['openTurn']>(
        (accessToken: string, opts: { messages?: Array<{ content?: string }> }) => {
          seenTokens.push(accessToken);
          const content = opts.messages?.[0]?.content ?? '';
          if (content.includes('req-1')) {
            firstReqAttempt++;
            if (firstReqAttempt === 1) {
              // Trigger 401 auth retry in createOpenCodeFetch after set resolves.
              return {
                cancel() {},
                getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
                events: asyncFromSync(
                  (function* () {
                    yield { type: 'end' as const, httpStatus: 401, grpcStatus: 16 };
                  })(),
                ),
              };
            }
          }
          return {
            cancel() {},
            getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
            events: asyncFromSync(
              (function* () {
                yield { type: 'frame' as const, bytes: makeFrame(`ok:${accessToken}`, { mode: 3, thinking: 2 }) };
                yield { type: 'end' as const, httpStatus: 200, grpcStatus: 0 };
              })(),
            ),
          };
        },
      ),
    });

    const loaded = await hook.auth.loader(() => runAsync(() => ({ ...storedAuth })));
    const fetchFn = must(loaded.fetch);

    const req1Promise = fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'req-1' }] }),
    });

    await setStarted;

    // Concurrent request arrives while client.auth.set is still pending (disk still has R1).
    const req2Promise = fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'req-2' }] }),
    });

    // Yield microtasks so req2 runs getAuth() and enters resolveAccessToken before set finishes.
    await new Promise((r) => setTimeout(r, 10));
    releaseSetResolve?.();

    const [res1, res2] = await Promise.all([req1Promise, req2Promise]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);

    const body1 = (await res1.json()) as ChatCompletionBody;
    const body2 = (await res2.json()) as ChatCompletionBody;
    assert.equal(must(body1.choices[0]).message.content, 'ok:A3');
    assert.equal(must(body2.choices[0]).message.content, 'ok:A2');
    // Req1 and Req2 coalesced on R1 -> R2; then Req1's 401 retry refreshed using R2 (not clobbered back to R1).
    assert.deepEqual(refreshInputs, ['R1', 'R2']);
    assert.equal(seenTokens.includes('A2'), true);
    assert.equal(seenTokens.includes('A3'), true);
  });

  void it('reuses valid in-memory A2 without bumping accountEpoch when client.auth.set throws during R1 -> R2 rotation', async () => {
    const storedAuth: StoredAuthRecord = {
      type: 'oauth',
      refresh: 'R1',
      access: 'A1-expired',
      expires: BASE_NOW - 10_000,
    };
    const refreshInputs: string[] = [];
    const seenTokens: string[] = [];
    let tierProbeCalls = 0;

    const hook = createOpenCodeAuthHook({
      now: () => BASE_NOW,
      client: {
        auth: {
          set: () => Promise.reject(new Error('disk write failed')),
        },
      },
      refreshNativeCredential: (_cfg, refreshTok) =>
        runAsync(() => {
          refreshInputs.push(refreshTok);
          return { accessToken: 'A2', refreshToken: 'R2', expiresInSeconds: 3600 };
        }),
      fetchGoogleSubscription: () => runAsync(() => ({ payload: new Uint8Array(0) })),
      decodeSubscription: () => {
        tierProbeCalls++;
        // First probe returns unknown so second request must run resolveTierForIdentity against diskRefresh.
        return { tier: tierProbeCalls === 1 ? 'unknown' : 'pro' };
      },
      openTurn: asParam<OpenCodeAuthHookDeps['openTurn']>((accessToken: string) => {
        seenTokens.push(accessToken);
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
          events: asyncFromSync(
            (function* () {
              yield { type: 'frame' as const, bytes: makeFrame(`ok:${accessToken}`, { mode: 3, thinking: 2 }) };
              yield { type: 'end' as const, httpStatus: 200, grpcStatus: 0 };
            })(),
          ),
        };
      }),
    });

    const loaded = await hook.auth.loader(() => runAsync(() => ({ ...storedAuth })));
    const fetchFn = must(loaded.fetch);

    const res1 = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'first' }] }),
    });
    assert.equal(res1.status, 200);

    // Second request: disk still has R1 because set threw; must reuse valid in-memory A2 without re-refreshing or OAUTH_ACCOUNT_CHANGED.
    const res2 = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'second' }] }),
    });
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as ChatCompletionBody;
    assert.equal(must(body2.choices[0]).message.content, 'ok:A2');
    assert.deepEqual(refreshInputs, ['R1']);
    assert.deepEqual(seenTokens, ['A2', 'A2']);
  });

  void it('reuses valid in-memory A2 without bumping accountEpoch when client.auth.set is undefined during R1 -> R2 rotation', async () => {
    const storedAuth: StoredAuthRecord = {
      type: 'oauth',
      refresh: 'R1',
      access: 'A1-expired',
      expires: BASE_NOW - 10_000,
    };
    const refreshInputs: string[] = [];
    let req2Attempts = 0;

    const hook = createOpenCodeAuthHook({
      now: () => BASE_NOW,
      client: { auth: {} },
      refreshNativeCredential: (_cfg, refreshTok) =>
        runAsync(() => {
          refreshInputs.push(refreshTok);
          if (refreshTok === 'R1') {
            return { accessToken: 'A2', refreshToken: 'R2', expiresInSeconds: 3600 };
          }
          return { accessToken: 'A3', refreshToken: 'R3', expiresInSeconds: 3600 };
        }),
      fetchGoogleSubscription: () => runAsync(() => ({ payload: new Uint8Array(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: asParam<OpenCodeAuthHookDeps['openTurn']>(
        (accessToken: string, opts: { messages?: Array<{ content?: string }> }) => {
          const content = opts.messages?.[0]?.content ?? '';
          if (content.includes('second-with-401-retry')) {
            req2Attempts++;
            if (req2Attempts === 1) {
              return {
                cancel() {},
                getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
                events: asyncFromSync(
                  (function* () {
                    yield { type: 'end' as const, httpStatus: 401, grpcStatus: 16 };
                  })(),
                ),
              };
            }
          }
          return {
            cancel() {},
            getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
            events: asyncFromSync(
              (function* () {
                yield { type: 'frame' as const, bytes: makeFrame(`ok:${accessToken}`, { mode: 3, thinking: 2 }) };
                yield { type: 'end' as const, httpStatus: 200, grpcStatus: 0 };
              })(),
            ),
          };
        },
      ),
    });

    const loaded = await hook.auth.loader(() => runAsync(() => ({ ...storedAuth })));
    const fetchFn = must(loaded.fetch);

    const res1 = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'first' }] }),
    });
    assert.equal(res1.status, 200);

    // Second request reuses A2, then gets 401 and retries with forceRefresh=true; must NOT trigger OAUTH_ACCOUNT_CHANGED.
    const res2 = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        messages: [{ role: 'user', content: 'second-with-401-retry' }],
      }),
    });
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as ChatCompletionBody;
    assert.equal(must(body2.choices[0]).message.content, 'ok:A3');
    assert.deepEqual(refreshInputs, ['R1', 'R2']);
  });
});

void describe('Wave 8 Bug 5: createMagpieToolAuth does not advance currentIdentity when client.auth.set is absent', () => {
  void it('does not throw OAUTH_ACCOUNT_CHANGED on forceRefresh retry after R1 -> R2 rotation when auth.set is undefined', async () => {
    const stored: MagpieStoredAuthRecord = {
      type: 'oauth',
      refresh: 'R1',
      access: 'A1-expired',
      expires: BASE_NOW - 10_000,
    };
    const client: MagpieToolAuthClient = {
      auth: {
        lock: (_req, fn) => runAsync(async () => await fn(structuredClone(stored))),
        // set intentionally undefined
      },
    };
    let refreshCount = 0;
    const toolAuth = createMagpieToolAuth(client, {
      now: () => BASE_NOW,
      refreshNativeCredential: () =>
        runAsync(() => {
          refreshCount++;
          return {
            accessToken: refreshCount === 1 ? 'A2' : 'A3',
            refreshToken: refreshCount === 1 ? 'R2' : 'R3',
            expiresInSeconds: 3600,
          };
        }),
      fetchGoogleSubscription: () => runAsync(() => ({ payload: new Uint8Array(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
    });

    const first = await toolAuth.getValidCredential({});
    assert.equal(first.accountEpoch, 1);
    assert.equal(first.access, 'A2');
    assert.equal(first.refresh, 'R2');

    const second = await toolAuth.getValidCredential({ forceRefresh: true, expectedAccountEpoch: 1 });
    assert.equal(second.accountEpoch, 1);
    assert.equal(second.access, 'A3');
    assert.equal(second.refresh, 'R3');
  });
});
