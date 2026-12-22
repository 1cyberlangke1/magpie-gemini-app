import test from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m, parse, varintField as v } from '../native-wire/protobuf.ts';
import { MAX_NATIVE_TOOL_STATUS_REPORTS } from '../native-wire/robin-current.ts';
import {
  decodeGeneratedVideosDetailed,
  decodeConversationTurnVideosDetailed,
} from '../native-wire/robin-video.ts';
import {
  NATIVE_MODELS,
  NativeDirectProvider,
  normalizeChatRequest,
  writeChatResponse,
} from '../src/native-provider.ts';
import {
  FREE_TIER_MODELS,
  MODEL_ALIASES,
} from '../src/openai-models.ts';
import {
  DEFAULT_POST_COMPLETE_GRACE_MS,
  DEFAULT_MEDIA_CONTINUATION_POST_COMPLETE_GRACE_MS,
  resolvePostCompleteGraceMs,
} from '../src/native-idle-deadline.ts';
import { decodeUsageInfo } from '../src/gateway/quota.ts';
import { buildContinuationPlan } from '../src/gateway/continuation-cache.ts';
import { refreshNativeCredential } from '../native-wire/oauth-loopback.ts';
import { response } from './openai-contract-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, runAsync } from './strict-helpers.ts';

void test('v1.19.0 models: gemini-auto promoted, legacy aliases, null thinking header, and temporaryChat policyHash', () => {
  assert.deepEqual(NATIVE_MODELS, ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
  assert.deepEqual(FREE_TIER_MODELS, ['gemini-auto']);
  assert.equal(MODEL_ALIASES['gemini-helium-low'], 'gemini-auto');
  assert.equal(MODEL_ALIASES['gemini-flash-lite'], 'gemini-auto');

  const req = normalizeChatRequest({
    model: 'gemini-auto',
    reasoning_effort: 'high',
    messages: [{ role: 'user', content: 'hello' }],
  });
  assert.equal(req.model, 'gemini-auto');
  assert.equal(req.thinking_level, null);

  const res = response();
  writeChatResponse(res, {
    id: 'chatcmpl-auto',
    model: 'gemini-auto',
    created: 100,
    content: 'hi',
    calls: [],
    thinkingLevel: null,
    requestedThinkingLevel: null,
    continued: false,
  });
  assert.equal(res.headers['X-Requested-Thinking-Level'], undefined);

  const planAuto = buildContinuationPlan({
    model: 'gemini-auto',
    messages: [
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: 'reply 1' },
      { role: 'user', content: 'turn 2' },
    ],
  });
  assert.equal(planAuto.eligible, true);
  assert.equal(planAuto.canHit, true);
  const planNeon = buildContinuationPlan({
    model: 'gemini-neon',
    messages: [
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: 'reply 1' },
      { role: 'user', content: 'turn 2' },
    ],
  });
  assert.equal(planNeon.eligible, true);
  assert.notEqual(planAuto.prefixHash, planNeon.prefixHash);
});

void test('v1.19.0 quota: decodeUsageInfo sorts usageRows deterministically (Current usage -> Weekly limit -> other)', () => {
  const row = (label: string) => m(2, m(3, Buffer.from(label, 'utf8')));
  const payload = m(3, Buffer.concat([
    v(1, 1),
    row('Extra bucket'),
    row('Weekly limit'),
    row('Current usage'),
  ]));
  const decoded = decodeUsageInfo(payload);
  assert.equal(decoded.usageRows.length, 3);
  assert.deepEqual(
    decoded.usageRows.map((r) => r.label),
    ['Current usage', 'Weekly limit', 'Extra bucket'],
  );
});

void test('v1.19.0 implicit read-only Google reports: tolerated on ordinary turns while foreign tools fail closed', async () => {
  assert.equal(MAX_NATIVE_TOOL_STATUS_REPORTS, 256);

  const makeToolReport = (toolId: string) => m(8, m(2, Buffer.concat([
    m(1, Buffer.from(toolId, 'utf8')),
    v(3, 1),
  ])));

  const makeTurnFrame = (report: Buffer) => m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([m(1, Buffer.from('resp-1')), m(2, m(1, Buffer.from('Grounded answer')))])),
    report,
    v(9, 1),
    m(30, Buffer.from('Used 4 Neon High model')),
    v(41, 3),
    v(42, 2),
  ])));

  const providerOk = new NativeDirectProvider(
    asParam<ConstructorParameters<typeof NativeDirectProvider>[0]>({ getValidAccessToken: () => runAsync(() => 'tok') }),
    asParam<ConstructorParameters<typeof NativeDirectProvider>[1]>({
      openTurn: () => ({
        cancel() {},
        events: asyncFromSync((function* () {
          yield { type: 'frame', bytes: makeTurnFrame(makeToolReport('google')) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()),
      }),
    }),
  );
  const okResult = await providerOk.runTurn('acct', normalizeChatRequest({
    model: 'gemini-neon',
    messages: [{ role: 'user', content: 'latest news' }],
  }));
  assert.equal(okResult.content, 'Grounded answer');

  const providerBad = new NativeDirectProvider(
    asParam<ConstructorParameters<typeof NativeDirectProvider>[0]>({ getValidAccessToken: () => runAsync(() => 'tok') }),
    asParam<ConstructorParameters<typeof NativeDirectProvider>[1]>({
      openTurn: () => ({
        cancel() {},
        events: asyncFromSync((function* () {
          yield { type: 'frame', bytes: makeTurnFrame(makeToolReport('workspace_gmail')) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()),
      }),
    }),
  );
  await assert.rejects(
    () => providerBad.runTurn('acct', normalizeChatRequest({
      model: 'gemini-neon',
      messages: [{ role: 'user', content: 'check mail' }],
    })),
    (err: unknown) => (err as Error).message === 'Native response failed verification',
  );
});

void test('v1.20.0 post-complete grace: 2s default vs 15s for continuation turns', () => {
  assert.equal(DEFAULT_POST_COMPLETE_GRACE_MS, 2_000);
  assert.equal(DEFAULT_MEDIA_CONTINUATION_POST_COMPLETE_GRACE_MS, 15_000);
  assert.equal(resolvePostCompleteGraceMs({ captureContinuation: false, hasImages: true }), 2_000);
  assert.equal(resolvePostCompleteGraceMs({ captureContinuation: true, hasImages: false }), 15_000);
  assert.equal(resolvePostCompleteGraceMs({ captureContinuation: true, hasImages: true }), 15_000);
  assert.equal(resolvePostCompleteGraceMs({ configuredGraceMs: 2_000, hasExplicitConfig: true, captureContinuation: true, hasImages: true }), 2_000);
  assert.equal(resolvePostCompleteGraceMs({ configuredGraceMs: 4_500, captureContinuation: true, hasImages: true }), 4_500);
});

void test('v1.19.1 OAuth transport & invalid JSON error classification via refreshNativeCredential', async () => {
  const oauthCfg = {
    clientId: '1234567890-abcdef.apps.googleusercontent.com',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
    scopes: ['openid'],
  };

  await assert.rejects(
    () => refreshNativeCredential(oauthCfg, 'rt-1', {
      fetchImpl: () => Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })),
    }),
    (err: unknown) => (err as { code?: string }).code === 'OAUTH_TIMEOUT',
  );

  await assert.rejects(
    () => refreshNativeCredential(oauthCfg, 'rt-1', {
      fetchImpl: () => Promise.reject(new Error('PROXY_CONNECT_FAILED')),
    }),
    (err: unknown) => (err as { code?: string }).code === 'OAUTH_PROXY_ERROR',
  );

  await assert.rejects(
    () => refreshNativeCredential(oauthCfg, 'rt-1', {
      fetchImpl: () => Promise.reject(Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
      })),
    }),
    (err: unknown) => (err as { code?: string }).code === 'OAUTH_NETWORK_ERROR',
  );

  await assert.rejects(
    () => refreshNativeCredential(oauthCfg, 'rt-1', {
      fetchImpl: () => Promise.resolve(new Response('<html>502 Bad Gateway</html>', { status: 200 })),
    }),
    (err: unknown) => (err as { code?: string }).code === 'OAUTH_INVALID_RESPONSE',
  );
});

void test('v1.19.0-v1.19.1 Veo wire evidence: ToolReport quota limit detected on live and saved turn formats', () => {
  const innerQuota = m(2, Buffer.concat([
    m(1, Buffer.from('veo', 'utf8')),
    v(3, 4),
    m(4, m(2, m(9, v(1, 1)))),
  ]));
  const liveFields = parse(Buffer.concat([m(8, innerQuota), v(9, 1)]));
  const liveDecoded = decodeGeneratedVideosDetailed(liveFields, { saved: false });
  assert.equal(liveDecoded.errors.some((e) => e.errorName === 'OUT_OF_QUOTA'), true);
  assert.equal(liveDecoded.hasCommittedVideoEvidence, false);
  assert.equal(liveDecoded.hasTerminalVideoEvidence, false);

  const savedTurn = m(1, m(4, Buffer.concat([
    m(6, innerQuota),
  ])));
  const savedDecoded = decodeConversationTurnVideosDetailed(savedTurn);
  assert.equal(savedDecoded.errors.some((e) => e.errorName === 'OUT_OF_QUOTA'), true);
});
