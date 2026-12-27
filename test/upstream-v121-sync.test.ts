import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

import { couldBeSoftErrorPrefix } from '../src/gateway/soft-error.ts';
import { buildGzipTurnWire, resolveConnectTimeoutMs, resolveRequestGzip } from '../src/gateway/native-transport-wire.ts';
import { buildContinuationPlan } from '../src/gateway/continuation-cache.ts';
import { buildCanonicalPrompt, CANONICAL_BUILT } from '../src/openai-contract.ts';
import { formatUnsupportedNativeToolGuidance, normalizeNativeToolReportReason } from '../src/gateway/native-tool-guidance.ts';
import { inspectNativeToolReports } from '../native-wire/robin-current.ts';
import { frameInfo } from '../src/native-response-frame.ts';
import { lengthDelimited, parse, varintField } from '../native-wire/protobuf.ts';
import { buildOpenCodeProviderConfig, mergeOpenCodeConfig, VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { createOpenCodeAuthHook } from '../extensions/opencode/auth.ts';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { jsonErrorResponse } from '../extensions/opencode/fetch-request.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, must, runAsync } from './strict-helpers.ts';

function encodeUsageRowsPayload(rows: Array<{ label: string; pct: number; ts?: string }>): Buffer {
  return Buffer.concat(
    rows.map((r) => {
      const inner = Buffer.concat([
        lengthDelimited(1, Buffer.from(r.label, 'utf8')),
        varintField(2, r.pct),
        ...(r.ts ? [lengthDelimited(3, Buffer.from(r.ts, 'utf8'))] : []),
      ]);
      return lengthDelimited(1, inner);
    }),
  );
}

void test('v1.21 #67: couldBeSoftErrorPrefix and holdSoftErrorPrefix prevent premature SSE leakage of soft errors', async () => {
  assert.equal(couldBeSoftErrorPrefix('I seem to be'), true);
  assert.equal(couldBeSoftErrorPrefix('  I   seem   to  be  '), true);
  assert.equal(couldBeSoftErrorPrefix('Hello world, here is your answer.'), false);
  assert.equal(couldBeSoftErrorPrefix('a'.repeat(1025)), false);

  let attempts = 0;
  const plugin = createGeminiAppOpenCodePlugin(
    asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      refreshNativeCredential: () => runAsync(() => ({ accessToken: 'tok-67', expiresInSeconds: 3600 })),
      fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => {
        attempts++;
        const attempt = attempts;
        return {
          cancel() {},
          events: asyncFromSync(
            (function* () {
              if (attempt === 1) {
                yield { type: 'frame' as const, bytes: makeFrame('I seem to be encountering') };
                yield { type: 'frame' as const, bytes: makeFrame('I seem to be encountering an error. Can I try something else for you?') };
                yield { type: 'end' as const, httpStatus: 200, grpcStatus: 0 };
                return;
              }
              yield { type: 'frame' as const, bytes: makeFrame('Recovered clean response') };
              yield { type: 'end' as const, httpStatus: 200, grpcStatus: 0 };
            })(),
          ),
        };
      },
    }),
  );
  const loaded = await (await plugin({})).auth.loader(() =>
    runAsync(() => ({ type: 'oauth', refresh: 'r-67', access: 'tok-67', expires: Date.now() + 600_000 })),
  );
  const res = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(attempts, 2);
  const wire = await res.text();
  assert.match(wire, /Recovered clean response/);
  assert.doesNotMatch(wire, /I seem to be/);
});

void test('v1.21 #68: OpenCode SSE prefix buffering resets uncommitted attempt text on retry', async () => {
  let calls = 0;
  const plugin = createGeminiAppOpenCodePlugin(
    asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      refreshNativeCredential: () => runAsync(() => ({ accessToken: 'tok-68', expiresInSeconds: 3600 })),
      fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => {
        calls++;
        const attempt = calls;
        return {
          cancel() {},
          events: asyncFromSync(
            (function* () {
              if (attempt === 1) {
                yield { type: 'frame' as const, bytes: makeFrame('stale prefix ') };
                throw Object.assign(new Error('reset'), { code: 'NATIVE_CONNECTION_FAILED', retryable: true });
              }
              yield { type: 'frame' as const, bytes: makeFrame('clean final answer') };
              yield { type: 'end' as const, httpStatus: 200, grpcStatus: 0 };
            })(),
          ),
        };
      },
    }),
  );
  const loaded = await (await plugin({})).auth.loader(() =>
    runAsync(() => ({ type: 'oauth', refresh: 'r-68', access: 'tok-68', expires: Date.now() + 600_000 })),
  );
  const res = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-gemini-provider-attempts'), '2');
  const wire = await res.text();
  assert.match(wire, /clean final answer/);
  assert.doesNotMatch(wire, /stale prefix/);
});

void test('v1.21 #69: resolveConnectTimeoutMs, resolveRequestGzip, and buildGzipTurnWire', async () => {
  assert.equal(resolveConnectTimeoutMs(undefined, {}), 10_000);
  assert.equal(resolveConnectTimeoutMs(5_000, {}), 5_000);
  assert.equal(resolveConnectTimeoutMs(undefined, { GEMINI_CONNECT_TIMEOUT_MS: '8000' }), 8_000);
  assert.equal(resolveRequestGzip(undefined, {}), false);
  assert.equal(resolveRequestGzip(undefined, { GEMINI_REQUEST_GZIP: '1' }), true);
  assert.equal(resolveRequestGzip(undefined, { OPENCODE_GEMINI_REQUEST_GZIP: 'true' }), true);

  const initial = Buffer.from([0x08, 0x01]);
  const textBytes = Buffer.from('hello '.repeat(500), 'utf8');
  const gz = await buildGzipTurnWire(initial, textBytes);
  assert.equal(gz.compressed, true);
  // Frame 1 (initial) is < 1024 bytes -> flag 0
  assert.equal(gz.wire[0], 0);
  const f1Len = gz.wire.readUInt32BE(1);
  const f2Offset = 5 + f1Len;
  // Frame 2 (textBytes) is >= 1024 bytes and compressible -> flag 1
  assert.equal(gz.wire[f2Offset], 1);
  const f2Len = gz.wire.readUInt32BE(f2Offset + 1);
  const f2Decoded = zlib.gunzipSync(gz.wire.subarray(f2Offset + 5, f2Offset + 5 + f2Len));
  assert.ok(f2Decoded.includes(textBytes));
});

void test('v1.21 #70: auth.usage() coalesces concurrent calls, caches for 30s, and rejects account switch', async () => {
  let nowMs = 1_000_000;
  let usageFetches = 0;
  const activeAuth = {
    type: 'oauth' as const,
    refresh: 'ref-a',
    access: 'acc-a',
    expires: nowMs + 600_000,
    accountId: 'user-a',
  };
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });

  const hook = createOpenCodeAuthHook({
    now: () => nowMs,
    fetchUsageInfo: async () => {
      usageFetches++;
      if (usageFetches === 1) await fetchGate;
      return { payload: encodeUsageRowsPayload([{ label: 'Current usage', pct: 25 }]) };
    },
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Current usage', providerPercent: 25, providerTimestamp: '2026-12-28T00:00:00Z' }],
    }),
  });

  const getAuth = () => runAsync(() => activeAuth);
  const p1 = hook.auth.usage(getAuth);
  const p2 = hook.auth.usage(getAuth);
  releaseFetch();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(usageFetches, 1);
  assert.equal(r1.windows.length, 1);
  assert.equal(r2.windows.length, 1);

  // Within 30s cache window, asked: false reuses cache
  nowMs += 10_000;
  const rCached = await hook.auth.usage(getAuth);
  assert.equal(usageFetches, 1);
  assert.equal(rCached.windows.length, 1);

  // asked: true bypasses cache
  const rFresh = await hook.auth.usage(getAuth, { asked: true });
  assert.equal(usageFetches, 2);
  assert.equal(rFresh.windows.length, 1);

  // Account switch during fetch returns OAUTH_ACCOUNT_CHANGED
  let switchFetchGateResolve!: () => void;
  const switchGate = new Promise<void>((resolve) => {
    switchFetchGateResolve = resolve;
  });
  const switchHook = createOpenCodeAuthHook({
    now: () => nowMs,
    fetchUsageInfo: async () => {
      await switchGate;
      return { payload: Buffer.alloc(0) };
    },
    decodeUsageInfo: () => ({ usageRows: [] }),
  });
  let currentRef = 'ref-1';
  const switchingGetAuth = () =>
    runAsync(() => ({ type: 'oauth' as const, refresh: currentRef, access: 'tok-1', expires: nowMs + 600_000 }));
  const switchPromise = switchHook.auth.usage(switchingGetAuth, { asked: true });
  currentRef = 'ref-2';
  switchFetchGateResolve();
  const switchRes = await switchPromise;
  assert.equal(switchRes.error, 'OAUTH_ACCOUNT_CHANGED');
});

void test('v1.21 #71: opt-in OpenCode limit.output overrides and advisory x-gemini-token-limit headers', async () => {
  const envCfg = buildOpenCodeProviderConfig({
    env: {
      GEMINI_OPENCODE_OUTPUT_LIMIT: '32768',
      GEMINI_OPENCODE_MODEL_OUTPUT_LIMITS: 'gemini-neon=16384',
    },
  });
  assert.equal(envCfg.models['gemini-carbon']?.limit.output, 32768);
  assert.equal(envCfg.models['gemini-neon']?.limit.output, 16384);

  const merged = must(
    mergeOpenCodeConfig(
      {
        provider: {
          'gemini-app': {
            options: { outputLimit: 24576 },
            models: {
              'gemini-neon': { limit: { output: 12000 } },
            },
          },
        },
      },
      { env: { GEMINI_OPENCODE_OUTPUT_LIMIT: '32768' } },
    ),
  );
  const models = merged.provider['gemini-app'].models as Record<string, { limit: { output: number } }>;
  assert.equal(models['gemini-carbon']?.limit.output, 24576);
  assert.equal(models['gemini-neon']?.limit.output, 12000);

  const plugin = createGeminiAppOpenCodePlugin(
    asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      refreshNativeCredential: () => runAsync(() => ({ accessToken: 'tok-71', expiresInSeconds: 3600 })),
      fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
      decodeSubscription: () => ({ tier: 'pro' }),
      openTurn: () => ({
        cancel() {},
        events: asyncFromSync(
          (function* () {
            yield { type: 'frame' as const, bytes: makeFrame('ok') };
            yield { type: 'end' as const, httpStatus: 200, grpcStatus: 0 };
          })(),
        ),
      }),
    }),
  );
  const loaded = await (await plugin({})).auth.loader(() =>
    runAsync(() => ({ type: 'oauth', refresh: 'r-71', access: 'tok-71', expires: Date.now() + 600_000 })),
  );
  const res = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      max_tokens: 512,
      max_completion_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-gemini-token-limit'), 'not-enforced');
  assert.equal(res.headers.get('x-gemini-ignored-parameters'), 'max_tokens, max_completion_tokens');
  assert.equal(res.headers.get('x-gemini-provider-attempts'), '1');
});

void test('v1.21 #72: buildContinuationPlan tracks UTF-8 byte lengths for multibyte prompts', () => {
  const cjkUser1 = '你好世界';
  const cjkAssistant = '收到回复';
  const cjkUser2 = '继续测试一下';
  const body = {
    model: 'gemini-neon',
    tools: [] as unknown[],
    messages: [
      { role: 'user', content: cjkUser1 },
      { role: 'assistant', content: cjkAssistant },
      { role: 'user', content: cjkUser2 },
    ],
  };
  const built = buildCanonicalPrompt(body);
  const plan = buildContinuationPlan(
    asParam<Parameters<typeof buildContinuationPlan>[0]>({ ...body, [CANONICAL_BUILT]: built }),
  );
  assert.equal(plan.eligible, true);
  assert.ok(plan.deltaPrompt);
  assert.equal(plan.deltaPromptChars, Buffer.byteLength(plan.deltaPrompt, 'utf8'));
  assert.ok(plan.deltaPromptChars > plan.deltaPrompt.length);
  assert.ok(plan.fullPromptChars > plan.deltaPromptChars);
});

void test('v1.21 #73/#74: jsonErrorResponse includes quota_reason, x-should-retry: false, and x-gemini-provider-attempts', async () => {
  const quotaRes = jsonErrorResponse(
    Object.assign(new Error('quota'), {
      code: 'NATIVE_QUOTA_EXHAUSTED',
      status: 429,
      providerAttempts: 2,
      nativeEvidence: { downgradeReason: 2 },
    }),
  );
  assert.equal(quotaRes.status, 429);
  assert.equal(quotaRes.headers.get('x-gemini-provider-attempts'), '2');
  const quotaBody = (await quotaRes.json()) as { error: { quota_reason?: string } };
  assert.ok(typeof quotaBody.error.quota_reason === 'string' && quotaBody.error.quota_reason.length > 0);

  const exhaustedRes = jsonErrorResponse(
    Object.assign(new Error('bad tool'), {
      code: 'INVALID_TOOL_JSON',
      status: 502,
      recoveryExhausted: true,
      providerAttempts: 3,
    }),
  );
  assert.equal(exhaustedRes.status, 502);
  assert.equal(exhaustedRes.headers.get('x-should-retry'), 'false');
  assert.equal(exhaustedRes.headers.get('x-gemini-provider-attempts'), '3');
});

void test('v1.21 #82: nativeToolReportReason distinguishes unexpected_tool vs unverified_report and guides formatting', () => {
  assert.equal(normalizeNativeToolReportReason('unverified_report'), 'unverified_report');
  assert.equal(normalizeNativeToolReportReason('report_limit'), 'report_limit');
  assert.equal(normalizeNativeToolReportReason('bogus'), null);

  assert.match(
    formatUnsupportedNativeToolGuidance('opencode', { reportReason: 'unverified_report' }),
    /status report could not be verified/i,
  );
  assert.match(
    formatUnsupportedNativeToolGuidance('opencode', { reportReason: 'report_limit' }),
    /status report limit was exceeded/i,
  );

  // Field 8 wraps field 2 (invocation) -> field 1 (toolId = 'workspace') -> unexpectedToolInvocations = 1 -> unexpected_tool
  const foreignStatus = lengthDelimited(2, lengthDelimited(1, Buffer.from('workspace', 'utf8')));
  const clientPayload = lengthDelimited(8, foreignStatus);
  const foreignFrame = lengthDelimited(1003, lengthDelimited(1, clientPayload));
  const inspected = inspectNativeToolReports(parse(clientPayload), 'google', 256);
  assert.equal(inspected.unexpected, 1);
  assert.equal(inspected.unexpectedToolInvocations, 1);

  assert.throws(
    () => frameInfo(foreignFrame),
    (err: unknown) => {
      const e = err as { code?: string; nativeToolReportReason?: string } | null;
      return e?.code === 'UNSUPPORTED_NATIVE_TOOL_REPORT' && e.nativeToolReportReason === 'unexpected_tool';
    },
  );
});
