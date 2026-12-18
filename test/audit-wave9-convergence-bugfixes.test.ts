import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isVerifiedEmptyResponse } from '../src/gateway/output-recovery.ts';
import { automaticRecoveryKind } from '../src/gateway/automatic-recovery.ts';
import {
  ConsumerToolError,
  compileConsumerTools,
  decodeClientFunctionCallArgs,
  decodeConsumerOperation,
} from '../native-wire/consumer-tool-codec.ts';
import { lengthDelimited as m } from '../native-wire/protobuf.ts';
import { createOpenCodeAuthHook, type OpenCodeAuthHookDeps, type StoredAuthRecord } from '../extensions/opencode/auth.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { asParam } from './gateway-fixture-types.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asyncFromSync, must, runAsync } from './strict-helpers.ts';

const BASE_NOW = 1_800_000_000_000;

interface ChatCompletionBody {
  choices: Array<{ message: { content: string }; finish_reason: string }>;
}

function assertConsumerTool502(fn: () => unknown, expectedCode: 'INVALID_NATIVE_TOOL_EVENT' | 'INVALID_NATIVE_ARGUMENTS'): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof ConsumerToolError, `Expected ConsumerToolError, got ${String(err)}`);
    assert.equal(err.status, 502);
    assert.equal(err.code, expectedCode);
    return true;
  });
}

void describe('Wave 9 Bug 1: Prototype key collision on MODEL_MODE_BY_ID in isVerifiedEmptyResponse()', () => {
  void it('returns false / null for Object.prototype property names even when observedMode matches inherited method', () => {
    const err = {
      code: 'EMPTY_NATIVE_RESPONSE',
      status: 502,
      nativeEvidence: {
        phase: 'validate',
        upstreamHttpStatus: 200,
        grpcStatus: 0,
        observedMode: Reflect.get(Object.prototype, 'toString') as unknown,
        wireEnded: true,
        modelCompleted: true,
        emptyResponseReason: 'no_text',
        nativeTextBytes: 0,
        nativeThoughtsPresent: false,
        nativeShareableTextBytes: 0,
        nativeStructuredOutputPresent: false,
        nativeRefusalPresent: false,
      },
    };

    assert.equal(isVerifiedEmptyResponse(err, 'toString'), false);
    assert.equal(automaticRecoveryKind(err, 'toString'), null);
  });
});

void describe('Wave 9 Bug 2: Malformed protobuf bytes in consumer-tool-codec throw coded 502 ConsumerToolError', () => {
  const registry = compileConsumerTools([
    {
      type: 'function',
      function: {
        name: 'ping',
        parameters: {
          type: 'object',
          properties: {
            a: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  ]);

  void it('decodeClientFunctionCallArgs and decodeConsumerOperation reject truncated envelopes with INVALID_NATIVE_TOOL_EVENT (502)', () => {
    const truncated = Buffer.from([0x0a, 0xff]);
    assertConsumerTool502(() => decodeClientFunctionCallArgs(truncated, registry), 'INVALID_NATIVE_TOOL_EVENT');
    assertConsumerTool502(() => decodeConsumerOperation(truncated, registry), 'INVALID_NATIVE_TOOL_EVENT');
  });

  void it('truncated Struct, Value, and ListValue payloads throw ConsumerToolError with INVALID_NATIVE_ARGUMENTS (502)', () => {
    const truncated = Buffer.from([0x0a, 0xff]);

    const badStructCall = m(
      1,
      Buffer.concat([m(1, Buffer.from('ping')), m(2, Buffer.from('call-struct')), m(3, truncated)]),
    );
    assertConsumerTool502(() => decodeClientFunctionCallArgs(badStructCall, registry), 'INVALID_NATIVE_ARGUMENTS');

    const badValueStruct = m(1, Buffer.concat([m(1, Buffer.from('a')), m(2, truncated)]));
    const badValueCall = m(
      1,
      Buffer.concat([m(1, Buffer.from('ping')), m(2, Buffer.from('call-value')), m(3, badValueStruct)]),
    );
    assertConsumerTool502(() => decodeClientFunctionCallArgs(badValueCall, registry), 'INVALID_NATIVE_ARGUMENTS');

    const badListValue = m(6, truncated);
    const badListStruct = m(1, Buffer.concat([m(1, Buffer.from('a')), m(2, badListValue)]));
    const badListCall = m(
      1,
      Buffer.concat([m(1, Buffer.from('ping')), m(2, Buffer.from('call-list')), m(3, badListStruct)]),
    );
    assertConsumerTool502(() => decodeClientFunctionCallArgs(badListCall, registry), 'INVALID_NATIVE_ARGUMENTS');
  });
});

void describe('Wave 9 Bug 3: In-flight client.auth.set refresh rotation visible to getAuth() does not trigger OAUTH_ACCOUNT_CHANGED', () => {
  void it('concurrent resolveAccessToken seeing rotated R2 before client.auth.set resolves succeeds without bumping accountEpoch', async () => {
    let storedAuth: StoredAuthRecord = {
      type: 'oauth',
      refresh: 'R1',
      access: 'A1-expired',
      expires: BASE_NOW - 10_000,
    };

    let setWroteResolve: (() => void) | undefined;
    const setWrote = new Promise<void>((resolve) => {
      setWroteResolve = resolve;
    });
    let releaseSetResolve: (() => void) | undefined;
    const releaseSet = new Promise<void>((resolve) => {
      releaseSetResolve = resolve;
    });
    let req2ObservedR2Resolve: (() => void) | undefined;
    const req2ObservedR2 = new Promise<void>((resolve) => {
      req2ObservedR2Resolve = resolve;
    });

    const refreshInputs: string[] = [];
    const seenTokens: string[] = [];

    const hook = createOpenCodeAuthHook({
      now: () => BASE_NOW,
      client: {
        auth: {
          set: async (req) => {
            // Persist R2 immediately before the Promise settles.
            storedAuth = req.body;
            setWroteResolve?.();
            await releaseSet;
          },
        },
      },
      refreshNativeCredential: (_cfg, refreshTok) =>
        runAsync(() => {
          refreshInputs.push(refreshTok);
          return { accessToken: 'A2', refreshToken: 'R2', expiresInSeconds: 3600 };
        }),
      fetchGoogleSubscription: () => runAsync(() => ({ payload: new Uint8Array(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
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

    const loaded = await hook.auth.loader(() =>
      runAsync(() => {
        const snapshot = { ...storedAuth };
        if (snapshot.refresh === 'R2') {
          req2ObservedR2Resolve?.();
        }
        return snapshot;
      }),
    );
    const fetchFn = must(loaded.fetch);

    const req1Promise = fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'req-1' }] }),
    });

    await setWrote;

    const req2Promise = fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'req-2' }] }),
    });

    await req2ObservedR2;
    await new Promise((r) => setTimeout(r, 10));
    releaseSetResolve?.();

    const [res1, res2] = await Promise.all([req1Promise, req2Promise]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);

    const body1 = (await res1.json()) as ChatCompletionBody;
    const body2 = (await res2.json()) as ChatCompletionBody;
    assert.equal(must(body1.choices[0]).message.content, 'ok:A2');
    assert.equal(must(body2.choices[0]).message.content, 'ok:A2');
    assert.deepEqual(refreshInputs, ['R1']);
    assert.deepEqual(seenTokens, ['A2', 'A2']);
    assert.equal(hook.getSubscriptionTier(), 'pro');
  });
});

void describe('Wave 9 Bug 4: resolveTierForIdentity does not falsely throw OAUTH_ACCOUNT_CHANGED on same-account forceRefresh rotation', () => {
  void it('request awaiting slow detectSubscriptionTier(A1) succeeds after concurrent forceRefresh rotates R1 -> R2 on same account', async () => {
    let storedAuth: StoredAuthRecord = {
      type: 'oauth',
      refresh: 'R1',
      access: 'A1',
      expires: BASE_NOW + 3_600_000,
    };

    let req1TierStartedResolve: (() => void) | undefined;
    const req1TierStarted = new Promise<void>((resolve) => {
      req1TierStartedResolve = resolve;
    });
    let releaseReq1TierResolve: (() => void) | undefined;
    const releaseReq1Tier = new Promise<void>((resolve) => {
      releaseReq1TierResolve = resolve;
    });
    let req2TurnEnteredResolve: (() => void) | undefined;
    const req2TurnEntered = new Promise<void>((resolve) => {
      req2TurnEnteredResolve = resolve;
    });

    let subProbeCalls = 0;
    let req2Attempts = 0;
    const refreshInputs: string[] = [];

    const hook = createOpenCodeAuthHook({
      now: () => BASE_NOW,
      client: {
        auth: {
          set: (req) =>
            runAsync(() => {
              storedAuth = req.body;
            }),
        },
      },
      refreshNativeCredential: (_cfg, refreshTok) =>
        runAsync(() => {
          refreshInputs.push(refreshTok);
          return { accessToken: 'A2', refreshToken: 'R2', expiresInSeconds: 3600 };
        }),
      fetchGoogleSubscription: async (accessToken) => {
        subProbeCalls++;
        if (subProbeCalls === 1) {
          // Request 2's initial probe returns unknown so tierState stays unknown and req-2 enters openTurn(A1).
          return { payload: new Uint8Array([0]) };
        }
        if (accessToken === 'A1' && subProbeCalls === 2) {
          // Request 1's slow detectSubscriptionTier('A1').
          req1TierStartedResolve?.();
          await releaseReq1Tier;
          return { payload: new Uint8Array([1]) };
        }
        // Request 2's forceRefresh probe on A2.
        return { payload: new Uint8Array([2]) };
      },
      decodeSubscription: (payload) => {
        if (payload[0] === 0) return { tier: 'unknown' };
        return { tier: 'pro' };
      },
      openTurn: asParam<OpenCodeAuthHookDeps['openTurn']>(
        (accessToken: string, opts: { messages?: Array<{ content?: string }> }) => {
          const content = opts.messages?.[0]?.content ?? '';
          if (content.includes('req-2')) {
            req2Attempts++;
            if (req2Attempts === 1) {
              req2TurnEnteredResolve?.();
              return {
                cancel() {},
                getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
                events: (async function* () {
                  // Wait until Request 1 is blocked inside detectSubscriptionTier('A1'), then trigger forceRefresh retry.
                  await req1TierStarted;
                  yield { type: 'end' as const, httpStatus: 401, grpcStatus: 16 };
                })(),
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

    // Start Request 2 first so it reaches openTurn('A1') while tierState is still 'unknown'.
    const req2Promise = fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'req-2' }] }),
    });

    await req2TurnEntered;

    // Now start Request 1 on cached valid 'A1' awaiting slow detectSubscriptionTier('A1').
    const req1Promise = fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'req-1' }] }),
    });

    // Wait for Request 2's forceRefresh (R1 -> R2) to complete while Request 1 is still awaiting detectSubscriptionTier('A1').
    const res2 = await req2Promise;
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as ChatCompletionBody;
    assert.equal(must(body2.choices[0]).message.content, 'ok:A2');
    assert.deepEqual(refreshInputs, ['R1']);
    assert.equal(storedAuth.refresh, 'R2');

    // Now resolve Request 1's slow detectSubscriptionTier('A1').
    releaseReq1TierResolve?.();

    const res1 = await req1Promise;
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as ChatCompletionBody;
    assert.equal(must(body1.choices[0]).message.content, 'ok:A1');
    assert.equal(hook.getSubscriptionTier(), 'pro');
  });
});
