import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SYNCHRONOUS_THINKING_LEVELS,
  isSynchronousThinkingLevel,
  REASONING_EFFORT_LEVELS,
  NATIVE_SEARCH_THINKING_LEVELS,
  NATIVE_YOUTUBE_THINKING_LEVELS,
  normalizeChatRequest,
} from '../src/openai-contract.ts';
import {
  DEFAULT_CONTINUATION_POST_COMPLETE_GRACE_MS,
  DEFAULT_POST_COMPLETE_GRACE_MS,
  resolvePostCompleteGraceMs,
  selectIdleDeadline,
} from '../src/native-idle-deadline.ts';
import { normalizeClientInstanceId } from '../src/gateway/native-transport.ts';
import {
  isUnsupportedNativeToolCode,
  formatUnsupportedNativeToolGuidance,
} from '../src/gateway/native-tool-guidance.ts';
import { NativeDirectProvider, type NativeTurnEvent } from '../src/native-provider.ts';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.ts';
import { applyReasoningEffortInput, jsonErrorResponse } from '../extensions/opencode/fetch-request.ts';
import { createOpenCodeAuthHook } from '../extensions/opencode/auth.ts';
import { ContinuationCache, resolvePrefixCacheTtlEnv } from '../src/gateway/continuation-cache.ts';
import {
  extractEarliestQuotaReset,
  formatQuotaAuthRejectedGuidance,
  formatQuotaResetDisplay,
} from '../src/gateway/quota.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';

function makeNeonSuccessFrame(text: string, { completed = true }: { completed?: boolean } = {}): Buffer {
  const model = Buffer.concat([
    m(1, Buffer.from('r_v120')),
    m(2, m(1, Buffer.from(text))),
  ]);
  const root = Buffer.concat([
    m(1, model),
    ...(completed ? [v(9, 1)] : []),
    v(11, 0),
    m(30, Buffer.from('Used 4 Neon High model')),
    v(41, 3),
  ]);
  return m(1003, m(1, root));
}

function makeFakeTurn(events: NativeTurnEvent[]) {
  return {
    events: (async function* () {
      for (const ev of events) {
        await Promise.resolve();
        yield ev;
      }
    })(),
    cancel: () => {},
  };
}

void test('v1.20.0 thinking levels: medium maps to 4, synchronous levels include 4, YouTube/Search allow 4', () => {
  assert.deepEqual(SYNCHRONOUS_THINKING_LEVELS, [0, 1, 2, 4]);
  assert.equal(isSynchronousThinkingLevel(0), true);
  assert.equal(isSynchronousThinkingLevel(1), true);
  assert.equal(isSynchronousThinkingLevel(2), true);
  assert.equal(isSynchronousThinkingLevel(4), true);
  assert.equal(isSynchronousThinkingLevel(3), false);
  assert.equal(REASONING_EFFORT_LEVELS.medium, 4);
  assert.deepEqual(NATIVE_SEARCH_THINKING_LEVELS['gemini-neon'], [0, 1, 2, 4]);
  assert.deepEqual(NATIVE_YOUTUBE_THINKING_LEVELS['gemini-neon'], [2, 4]);
  assert.deepEqual(NATIVE_YOUTUBE_THINKING_LEVELS['gemini-helium'], [0, 1, 2, 4]);

  const normalized = normalizeChatRequest({
    model: 'gemini-neon',
    reasoning_effort: 'medium',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(normalized.thinking_level, 4);
});

void test('v1.20.0 Magpie x-magpie-effort header aliases: off -> none (0), max -> xhigh (2), invalid -> 400', async () => {
  const offBody: Record<string, unknown> = { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] };
  applyReasoningEffortInput(offBody, 'off');
  assert.equal(offBody.reasoning_effort, 'none');

  const maxBody: Record<string, unknown> = { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] };
  applyReasoningEffortInput(maxBody, 'max');
  assert.equal(maxBody.reasoning_effort, 'xhigh');

  const seenLevels: unknown[] = [];
  const bridgeFetch = createOpenCodeFetch({
    resolveAccessToken: () => Promise.resolve({ accessToken: 'tok-1', subscriptionTier: 'pro' }),
    openTurn: (_token, req) => {
      seenLevels.push(req.thinkingLevel);
      return makeFakeTurn([
        { type: 'frame', bytes: makeNeonSuccessFrame('ok') },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]) as unknown as Promise<unknown>;
    },
    prefixCacheEnabled: false,
  });

  const resOff = await bridgeFetch('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-effort': 'off' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(resOff.status, 200);
  assert.equal(seenLevels[0], 0);

  const resMax = await bridgeFetch('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-effort': 'max' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(resMax.status, 200);
  assert.equal(seenLevels[1], 2);

  const resBad = await bridgeFetch('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-effort': 'turbo-invalid' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(resBad.status, 400);
  const badJson = await resBad.json() as { error?: { code?: string } };
  assert.equal(badJson.error?.code, 'INVALID_REASONING_EFFORT');
});

void test('v1.20.0 UNSUPPORTED_NATIVE_TOOL_REPORT/EVENT return 422 + x-should-retry: false + actionable guidance', async () => {
  assert.equal(isUnsupportedNativeToolCode('UNSUPPORTED_NATIVE_TOOL_REPORT'), true);
  assert.equal(isUnsupportedNativeToolCode('UNSUPPORTED_NATIVE_TOOL_EVENT'), true);
  assert.equal(isUnsupportedNativeToolCode('NATIVE_TURN_FAILED'), false);

  const textGuidance = formatUnsupportedNativeToolGuidance('opencode');
  assert.match(textGuidance, /Do not retry the same prompt/);
  assert.match(textGuidance, /gemini_generate_image/);

  const dedicatedGuidance = formatUnsupportedNativeToolGuidance('opencode', { nativeToolTurn: true });
  assert.match(dedicatedGuidance, /dedicated tool request/);
  assert.match(dedicatedGuidance, /Do not retry unchanged/);

  const res = jsonErrorResponse(Object.assign(new Error('raw'), { code: 'UNSUPPORTED_NATIVE_TOOL_REPORT', status: 502 }));
  assert.equal(res.status, 422);
  assert.equal(res.headers.get('x-should-retry'), 'false');
  const body = await res.json() as { error?: { code?: string; message?: string } };
  assert.ok(body.error);
  assert.equal(body.error.code, 'UNSUPPORTED_NATIVE_TOOL_REPORT');
  assert.match(body.error.message ?? '', /Do not retry the same prompt/);
});

void test('v1.20.0 clientInstanceId: normalizeClientInstanceId, provider passthrough, and stable per-account UUID in auth hook', async () => {
  const validUuid = '550e8400-e29b-41d4-a716-446655440000';
  assert.equal(normalizeClientInstanceId(`  ${validUuid}  `), validUuid);
  assert.equal(normalizeClientInstanceId('bad\nvalue'), null);
  assert.equal(normalizeClientInstanceId('   '), null);

  let capturedInstanceId: unknown = null;
  const provider = new NativeDirectProvider(
    { getValidAccessToken: () => Promise.resolve('tok-1') },
    {
      openTurn: (_token, req) => {
        capturedInstanceId = req.clientInstanceId;
        return makeFakeTurn([
          { type: 'frame', bytes: makeNeonSuccessFrame('hello') },
          { type: 'end', httpStatus: 200, grpcStatus: 0 },
        ]);
      },
      clientInstanceId: validUuid,
    },
  );
  await provider.runTurn('acct-1', { model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(capturedInstanceId, validUuid);

  // Per-account stability & tier TTL in createOpenCodeAuthHook
  let nowMs = 1_000_000;
  let tierProbes = 0;
  const capturedIds: string[] = [];
  let activeRefresh = 'refresh-account-a';
  const hook = createOpenCodeAuthHook({
    now: () => nowMs,
    fetchGoogleSubscription: () => {
      tierProbes++;
      return Promise.resolve({ payload: Buffer.alloc(0) });
    },
    decodeSubscription: () => ({ tier: tierProbes >= 2 ? 'ultra' : 'pro' }),
    openTurn: (_token, req) => {
      capturedIds.push(typeof req.clientInstanceId === 'string' ? req.clientInstanceId : '');
      return makeFakeTurn([
        { type: 'frame', bytes: makeNeonSuccessFrame('ok') },
        { type: 'end', httpStatus: 200, grpcStatus: 0 },
      ]) as unknown as Promise<unknown>;
    },
    prefixCache: false,
  });

  const loaded = await hook.auth.loader(() => Promise.resolve({
    type: 'oauth',
    refresh: activeRefresh,
    access: 'access-a',
    expires: nowMs + 3_600_000,
    accountId: activeRefresh === 'refresh-account-a' ? 'a@example.com' : 'b@example.com',
  }));
  assert.ok(loaded.fetch);

  // Turn 1 & Turn 2 for Account A: same UUID, tier cached (1 probe)
  await loaded.fetch('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: '1' }] }),
  });
  nowMs += 5 * 60_000;
  await loaded.fetch('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: '2' }] }),
  });
  assert.equal(tierProbes, 1);
  assert.ok(normalizeClientInstanceId(capturedIds[0]) !== null);
  assert.equal(capturedIds[0], capturedIds[1]);

  // After 31 minutes: tier TTL expires and re-probes, UUID still stable for Account A
  nowMs += 31 * 60_000;
  await loaded.fetch('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: '3' }] }),
  });
  assert.equal(tierProbes, 2);
  assert.equal(capturedIds[0], capturedIds[2]);

  // Switch to Account B: gets a distinct stable UUID
  activeRefresh = 'refresh-account-b';
  await loaded.fetch('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: '4' }] }),
  });
  assert.ok(normalizeClientInstanceId(capturedIds[3]) !== null);
  assert.notEqual(capturedIds[0], capturedIds[3]);
});

void test('v1.20.0 post-complete grace widening & turnDeadlineAt clamping in selectIdleDeadline', () => {
  assert.equal(DEFAULT_POST_COMPLETE_GRACE_MS, 2_000);
  assert.equal(DEFAULT_CONTINUATION_POST_COMPLETE_GRACE_MS, 15_000);
  assert.equal(resolvePostCompleteGraceMs({ captureContinuation: true }), 15_000);
  assert.equal(resolvePostCompleteGraceMs({ captureContinuation: true, hasExplicitConfig: true }), 2_000);

  const now = 10_000;
  // Auto-widened 15s grace clamped to turnDeadlineAt - 250ms (floor = baseGrace 2000ms)
  const clamped = selectIdleDeadline({
    verified: true,
    modelComplete: true,
    hasText: true,
    modelCompleteAt: now,
    postCompleteGraceMs: 15_000,
    postCompleteAutoWidened: true,
    postCompleteBaseGraceMs: 2_000,
    turnDeadlineAt: now + 5_000,
  }, now);
  assert.equal(clamped.kind, 'post_complete');
  assert.equal(clamped.ms, 4_750);

  // Required tool unsatisfied caps post_complete wait to postToolErrorCompleteCapMs (2000ms)
  const capped = selectIdleDeadline({
    verified: true,
    modelComplete: true,
    hasText: true,
    requiredToolUnsatisfied: true,
    modelCompleteAt: now,
    postCompleteGraceMs: 15_000,
    postCompleteAutoWidened: true,
    postCompleteBaseGraceMs: 2_000,
    postToolErrorCompleteCapMs: 2_000,
    turnDeadlineAt: now + 60_000,
  }, now);
  assert.equal(capped.kind, 'post_complete');
  assert.equal(capped.ms, 2_000);
});

void test('v1.20.1 #66: resolvePrefixCacheTtlEnv validation and ContinuationCache retirements counters', () => {
  assert.deepEqual(resolvePrefixCacheTtlEnv({}), {});
  assert.deepEqual(
    resolvePrefixCacheTtlEnv({
      GEMINI_PREFIX_CACHE_IDLE_TTL_MINUTES: '30',
      GEMINI_PREFIX_CACHE_MAX_AGE_MINUTES: '120',
    }),
    { idleTtlMs: 30 * 60_000, maxAgeMs: 120 * 60_000 },
  );
  assert.throws(
    () => resolvePrefixCacheTtlEnv({ GEMINI_PREFIX_CACHE_IDLE_TTL_MINUTES: '0' }),
    (err: unknown) => (err as { code?: string }).code === 'INVALID_PREFIX_CACHE_IDLE_TTL_MINUTES',
  );
  assert.throws(
    () => resolvePrefixCacheTtlEnv({ GEMINI_PREFIX_CACHE_MAX_AGE_MINUTES: '2000' }),
    (err: unknown) => (err as { code?: string }).code === 'INVALID_PREFIX_CACHE_MAX_AGE_MINUTES',
  );
  assert.throws(
    () => resolvePrefixCacheTtlEnv({
      GEMINI_PREFIX_CACHE_IDLE_TTL_MINUTES: '120',
      GEMINI_PREFIX_CACHE_MAX_AGE_MINUTES: '60',
    }),
    (err: unknown) => (err as { code?: string }).code === 'INVALID_PREFIX_CACHE_TTL_RANGE',
  );

  let nowMs = 1_000_000;
  const cache = new ContinuationCache({
    idleTtlMs: 60_000,
    maxAgeMs: 180_000,
    maxTurnsPerConversation: 2,
    now: () => nowMs,
  });
  const seedOk = cache.commitSeed({
    owner: 'o1',
    partition: 'p1',
    accountId: 'a1',
    nextPrefixHash: 'h1',
    contBytes: Buffer.from('cont-1'),
    convId: 'c_1234567890abcdef',
    guard: cache.captureGuard(),
  });
  assert.equal(seedOk, true);
  nowMs += 61_000;
  assert.equal(cache.purgeExpired(nowMs), 1);
  assert.deepEqual(cache.snapshot({ enabled: true }).retirements, { idle: 1, maxAge: 0, maxTurns: 0 });
});

void test('v1.20.1 #64/#65: formatQuotaResetDisplay and extractEarliestQuotaReset prioritize exhausted rows and refills', () => {
  const nowMs = Date.parse('2026-12-23T12:00:00.000Z');
  assert.match(formatQuotaResetDisplay('2026-12-23T11:55:00.000Z', nowMs), /reset time passed/);
  assert.match(formatQuotaResetDisplay('2026-12-23T12:00:30.000Z', nowMs), /resetting soon/);
  assert.match(formatQuotaResetDisplay('2026-12-23T14:15:00.000Z', nowMs), /resets in 2h 15m/);

  const exhaustedPreferred = extractEarliestQuotaReset({
    usageRows: [
      { label: 'Weekly limit', providerPercent: 100, providerTimestamp: '2026-12-24T12:00:00.000Z' },
      { label: 'Current usage', providerPercent: 40, providerTimestamp: '2026-12-23T14:00:00.000Z' },
    ],
  }, nowMs);
  assert.equal(exhaustedPreferred?.resetAtIso, '2026-12-24T12:00:00.000Z');

  const refillFallback = extractEarliestQuotaReset({
    refills: [{ refillAt: '2026-12-23T13:30:00.000Z' }],
  }, nowMs);
  assert.equal(refillFallback?.resetAtIso, '2026-12-23T13:30:00.000Z');
});

void test('v1.20.1 #63: QUOTA_AUTH_REJECTED guidance and 403/gRPC-7 refresh guard in auth.usage()', async () => {
  assert.match(formatQuotaAuthRejectedGuidance('/connect'), /Google Workspace or managed accounts/);
  const errRes = jsonErrorResponse(Object.assign(new Error('raw'), { code: 'QUOTA_AUTH_REJECTED', status: 403 }));
  const errJson = await errRes.json() as { error?: { message?: string } };
  assert.match(errJson.error?.message ?? '', /Google Workspace or managed accounts/);

  let refreshCalls = 0;
  const hook403 = createOpenCodeAuthHook({
    fetchUsageInfo: () => Promise.reject(Object.assign(new Error('forbidden'), {
      code: 'QUOTA_AUTH_REJECTED',
      status: 403,
      quotaEvidence: { httpStatus: 403, grpcStatus: 7 },
    })),
    refreshNativeCredential: () => {
      refreshCalls += 1;
      return Promise.resolve({ accessToken: 'new-tok', refreshToken: 'r1', expiresInSeconds: 3600 });
    },
  });
  const usage403 = await hook403.auth.usage(() => Promise.resolve({
    type: 'oauth',
    refresh: 'r1',
    access: 'valid-tok',
    expires: Date.now() + 600_000,
  }));
  assert.equal(usage403.error, 'QUOTA_AUTH_REJECTED');
  assert.equal(refreshCalls, 0, 'HTTP 403 / gRPC 7 quota denial must not trigger futile OAuth refresh');
});

void test('v1.20.1 #65: passive quotaInfo avoids extra RPC and NATIVE_QUOTA_INSUFFICIENT falls back to Retry-After: 5', async () => {
  let probeCalls = 0;
  const futureIso = new Date(Date.now() + 90 * 60_000).toISOString();
  const bridgeFetchPassive = createOpenCodeFetch({
    resolveAccessToken: () => Promise.resolve({ accessToken: 'tok-1', subscriptionTier: 'pro', accountKey: 'acct-1' }),
    resolveQuotaResetAt: () => {
      probeCalls += 1;
      return Promise.resolve(futureIso);
    },
    openTurn: () => {
      throw Object.assign(new Error('exhausted'), {
        code: 'NATIVE_QUOTA_EXHAUSTED',
        status: 429,
        quotaInfo: { refills: [{ refillAt: futureIso }] },
      });
    },
    prefixCacheEnabled: false,
  });
  const resPassive = await bridgeFetchPassive('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(resPassive.status, 429);
  assert.equal(probeCalls, 0, 'passive quotaInfo avoids GetUsageInfo RPC');
  assert.ok(Number(resPassive.headers.get('retry-after')) > 5000);

  const bridgeFetchInsufficient = createOpenCodeFetch({
    resolveAccessToken: () => Promise.resolve({ accessToken: 'tok-2', subscriptionTier: 'pro', accountKey: 'acct-2' }),
    resolveQuotaResetAt: () => Promise.resolve(null),
    openTurn: () => {
      throw Object.assign(new Error('transient'), {
        code: 'NATIVE_QUOTA_INSUFFICIENT',
        status: 429,
      });
    },
    prefixCacheEnabled: false,
  });
  const resInsuff = await bridgeFetchInsufficient('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(resInsuff.status, 429);
  assert.equal(resInsuff.headers.get('retry-after'), '5');
});

