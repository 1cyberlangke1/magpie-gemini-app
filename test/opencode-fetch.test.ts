import test from 'node:test';
import assert from 'node:assert/strict';


import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.ts';

import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';

import { makeFrame } from './opencode-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";
// 输入：响应错误文本；输出：是否包含控制字符；预期行为：覆盖 C0 与 DEL/C1，等价原正则范围。
function hasResponseControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}
import { asyncFromSync, must, runAsync, textValue } from './strict-helpers.ts';

// Fetch payload shapes asserted below.
interface ChatCompletionBody { choices: Array<{ message: { tool_calls?: Array<{ function: { name: string } }> } }>; [key: string]: unknown }
interface ErrorJsonBody { error: { code?: string; message?: string } }
type TurnOpts = { messages?: Array<{ content?: string }>; [key: string]: unknown };

void test('OpenCode fetch: post_tool stall delivers validated tool_calls cleanly, rejects Call #2 INVALID_TOOL_JSON without partial salvage (#81), and caps uncommitted tool_protocol recovery at 2 retries', async () => {
  const toolDef = [{
    type: 'function',
    function: {
      name: 'lookup',
      description: 'Lookup key',
      parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    },
  }];
  const validCall = '```tool_call\n{"name":"lookup","arguments":{"key":"ok"}}\n```\n';
  const badCall = '```tool_call\n{"name":"lookup","arguments":{"key":"line1\nline2"}}\n```\n';
  const validAuth = () => runAsync(() => ({
    type: 'oauth',
    refresh: 'r-tool',
    access: 'a-tool',
    expires: Date.now() + 600_000,
  }));

  // 1. post_tool stall (NATIVE_TURN_TIMEOUT after valid toolCallCount > 0, postOutputIdleStall not set)
  //    MUST finish cleanly with finish_reason: 'tool_calls' and NOT drop the validated call.
  const stallPlugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    refreshNativeCredential: () => runAsync(() => ({ accessToken: 'a-tool', expiresInSeconds: 3600 })),
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () => ({
      cancel() {},
      events: (function() { return asyncFromSync((function* () {
        yield { type: 'frame', bytes: makeFrame(validCall) };
        throw Object.assign(new Error('post_tool timeout'), { code: 'NATIVE_TURN_TIMEOUT', status: 504 });
      })()); })(),
    }),
  }));
  const stallLoaded = await (await stallPlugin({})).auth.loader(validAuth);
  const stallRes = await must(stallLoaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, tools: toolDef, messages: [{ role: 'user', content: 'Run lookup' }] }),
  });
  assert.equal(stallRes.status, 200);
  const stallWire = await stallRes.text();
  assert.match(stallWire, /"name":"lookup"/);
  assert.match(stallWire, /"finish_reason":"tool_calls"/);
  assert.doesNotMatch(stallWire, /NATIVE_TURN_TIMEOUT/);

  // 2. Multi-call tail error (#81): Frame 1 buffers valid Call #1, Frame 2 appends broken Call #2 (INVALID_TOOL_JSON);
  //    must NOT salvage partial tool calls as 200 — must fail cleanly with 502 INVALID_TOOL_JSON.
  const salvagePlugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    refreshNativeCredential: () => runAsync(() => ({ accessToken: 'a-tool', expiresInSeconds: 3600 })),
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () => ({
      cancel() {},
      events: (function() { return asyncFromSync((function* () {
        yield { type: 'frame', bytes: makeFrame(validCall) };
        yield { type: 'frame', bytes: makeFrame(validCall + badCall) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()); })(),
    }),
  }));
  const salvageLoaded = await (await salvagePlugin({})).auth.loader(validAuth);
  const salvageRes = await must(salvageLoaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, tools: toolDef, messages: [{ role: 'user', content: 'Run two lookups' }] }),
  });
  assert.equal(salvageRes.status, 502);
  assert.equal(salvageRes.headers.get('x-should-retry'), 'false');
  const salvageBody = (await salvageRes.json()) as ErrorJsonBody;
  assert.equal(salvageBody.error.code, 'INVALID_TOOL_JSON');

  // 3. Uncommitted INVALID_TOOL_JSON retries up to 2 times (3 attempts total) and injects targeted reason hint at prompt tail.
  let attempts = 0;
  const seenPrompts: string[] = [];
  const recoverPlugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    refreshNativeCredential: () => runAsync(() => ({ accessToken: 'a-tool', expiresInSeconds: 3600 })),
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (_tok: string, opts: TurnOpts) => {
      attempts++;
      seenPrompts.push(must(opts.messages).map((m) => m.content).join('\n'));
      const reply = attempts < 3 ? badCall : validCall;
      return {
        cancel() {},
        events: (function() { return asyncFromSync((function* () {
          yield { type: 'frame', bytes: makeFrame(reply) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()); })(),
      };
    },
  }));
  const recoverLoaded = await (await recoverPlugin({})).auth.loader(validAuth);
  const recoverRes = await must(recoverLoaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, tools: toolDef, messages: [{ role: 'user', content: 'Run lookup' }] }),
  });
  assert.equal(recoverRes.status, 200);
  assert.equal(attempts, 3);
  assert.match(must(seenPrompts[1]), /encode all newlines.*\\n/i);
  const recoverJson = await recoverRes.json() as ChatCompletionBody;
  assert.equal(must(must(must(recoverJson.choices[0]).message.tool_calls)[0]).function.name, 'lookup');
});


void test('OpenCode fetch: byte-bounded SSE backpressure pauses slow consumer without dropping data, coalesces keepalives, delivers [DONE], and wakes on cancel', async () => {
  // 1. Slow reader pauses upstream producer after high-water mark, skips keepalive spam, then receives 100% data + [DONE].
  let producedFrames = 0;
  const customFetch = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
    resolveAccessToken: () => runAsync(() => ({ accessToken: 'tok-bp', subscriptionTier: 'pro' })),
    keepaliveMs: 5,
    sseHighWaterBytes: 300,
    sseMaxBufferedBytes: 64 * 1024,
    openTurn: () => ({
      cancel() {},
      events: (function() { return asyncFromSync((function* () {
        let acc = '';
        for (let i = 0; i < 12; i++) {
          producedFrames = i + 1;
          acc += `CHUNK_${String(i).padStart(2, '0')}_${'X'.repeat(180)}\n`;
          yield { type: 'frame', bytes: makeFrame(acc, { mode: 3, thinking: 2 }) };
        }
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()); })(),
    }),
  }));

  // Initial Response MUST resolve without waiting for consumer reads.
  const res = await customFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'slow reader' }] }),
  });
  assert.equal(res.status, 200);

  // Give upstream ~80ms (~15 keepalive ticks) while consumer hasn't started reading yet.
  // Without coalescing under backpressure, >10 keepalive comments would accumulate.
  await new Promise(r => setTimeout(r, 80));
  const pausedCount = producedFrames;
  assert.ok(pausedCount < 12, `expected backpressure to pause upstream before frame 12, got ${textValue(pausedCount)}`);

  // Now drain the stream completely: every single chunk and [DONE] must arrive intact.
  const reader: ReadableStreamDefaultReader<Uint8Array> = must(res.body).getReader();
  const decoder = new TextDecoder();
  let wire = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    wire += decoder.decode(value, { stream: true });
  }
  wire += decoder.decode();
  assert.equal(producedFrames, 12);
  for (let i = 0; i < 12; i++) {
    assert.ok(wire.includes(`CHUNK_${String(i).padStart(2, '0')}_`), `missing chunk ${textValue(i)}`);
  }
  assert.match(wire, /data: \[DONE\]/);
  const keepaliveCount = (wire.match(/: keepalive/g) || []).length;
  assert.ok(keepaliveCount <= 2, `expected keepalive coalescing under backpressure, got ${textValue(keepaliveCount)}`);

  // 2. Cancelling a paused slow consumer wakes blocked onDelta and cancels upstream immediately.
  let cancelledUpstream = false; const isCancelledUpstream = () => cancelledUpstream;
  const cancelFetch = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
    resolveAccessToken: () => runAsync(() => ({ accessToken: 'tok-bp-cancel', subscriptionTier: 'pro' })),
    keepaliveMs: 0,
    sseHighWaterBytes: 256,
    sseMaxBufferedBytes: 64 * 1024,
    openTurn: () => ({
      cancel() { cancelledUpstream = true; },
      events: (function() { return asyncFromSync((function* () {
        let acc = '';
        for (let i = 0; i < 50; i++) {
          acc += `CANCEL_${textValue(i)}_${'Y'.repeat(200)}\n`;
          yield { type: 'frame', bytes: makeFrame(acc, { mode: 3, thinking: 2 }) };
        }
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()); })(),
    }),
  }));
  const cancelRes = await cancelFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'cancel while paused' }] }),
  });
  assert.equal(cancelRes.status, 200);
  await new Promise(r => setTimeout(r, 20));
  await must(cancelRes.body).cancel(new Error('consumer gave up'));
  for (let i = 0; i < 40 && !isCancelledUpstream(); i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(cancelledUpstream, true, 'cancelling paused slow consumer must wake producer and cancel upstream');

  // 3. Pre-start hard-cap overflow when role chunk itself exceeds maxBufferedBytes returns 503 JSON (never hangs startGate).
  const roleOverflowFetch = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
    resolveAccessToken: () => runAsync(() => ({ accessToken: 'tok-role-over', subscriptionTier: 'pro' })),
    keepaliveMs: 0,
    sseHighWaterBytes: 32,
    sseMaxBufferedBytes: 64,
    openTurn: () => ({
      cancel() {},
      events: (function() { return asyncFromSync((function* () {
        yield { type: 'frame', bytes: makeFrame('hello', { mode: 3, thinking: 2 }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()); })(),
    }),
  }));
  const roleOverflowRes = await roleOverflowFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'role overflow' }] }),
  });
  assert.equal(roleOverflowRes.status, 503);
  assert.equal(((await roleOverflowRes.json()) as ErrorJsonBody).error.code, 'SLOW_CONSUMER_BUFFER_LIMIT');

  // 4. Pre-start overflow when role fits (startGate resolves) but first content chunk exceeds maxBufferedBytes
  //    must propagate SLOW_CONSUMER_BUFFER_LIMIT to ReadableStream.start(controller) instead of hanging.
  const firstChunkOverflowFetch = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
    resolveAccessToken: () => runAsync(() => ({ accessToken: 'tok-first-over', subscriptionTier: 'pro' })),
    keepaliveMs: 0,
    sseHighWaterBytes: 256,
    sseMaxBufferedBytes: 300,
    openTurn: () => ({
      cancel() {},
      events: (function() { return asyncFromSync((function* () {
        yield { type: 'frame', bytes: makeFrame('Z'.repeat(400), { mode: 3, thinking: 2 }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()); })(),
    }),
  }));
  const firstOverRes = await firstChunkOverflowFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'first chunk overflow' }] }),
  });
  assert.equal(firstOverRes.status, 200);
  await assert.rejects(
    async () => {
      const r = must(firstOverRes.body).getReader();
      for (;;) {
        const chunk = await r.read();
        if (chunk.done) break;
      }
    },
    err => (err as { code?: string }).code === 'SLOW_CONSUMER_BUFFER_LIMIT',
  );

  // 5. Stream timeout wakes a paused consumer without pull() or cancel() and cancels upstream cleanly.
  let timedOutCancel = false; const isTimedOutCancel = () => timedOutCancel;
  const timeoutFetch = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
    resolveAccessToken: () => runAsync(() => ({ accessToken: 'tok-bp-timeout', subscriptionTier: 'pro' })),
    keepaliveMs: 10,
    timeoutMs: 60,
    sseHighWaterBytes: 256,
    sseMaxBufferedBytes: 64 * 1024,
    openTurn: () => ({
      cancel() { timedOutCancel = true; },
      events: (function() { return asyncFromSync((function* () {
        let acc = '';
        for (let i = 0; i < 40; i++) {
          acc += `TO_${textValue(i)}_${'T'.repeat(200)}\n`;
          yield { type: 'frame', bytes: makeFrame(acc, { mode: 3, thinking: 2 }) };
        }
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()); })(),
    }),
  }));
  const timeoutRes = await timeoutFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'timeout paused' }] }),
  });
  assert.equal(timeoutRes.status, 200);
  // Deliberately never call reader.read() or cancel(): timeoutMs must wake waitForDrain and cancel upstream.
  for (let i = 0; i < 50 && !isTimedOutCancel(); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(timedOutCancel, true, 'stream timeout must wake paused onDelta and cancel upstream without consumer pull/cancel');
  // Draining afterwards must still terminate cleanly (no hang).
  const timeoutWire = await timeoutRes.text();
  assert.match(timeoutWire, /data: \[DONE\]/);
});

void test('OpenCode surfaces sanitized upstream grpc-message on NATIVE_PRECONDITION_REQUIRED (JSON + pre-output stream + mid-stream SSE), returns 412 + x-should-retry: false, and never retries internally', async () => {
  const { extractSafeUpstreamMessage } = await import('../src/gateway/native-evidence.ts');
  assert.equal(
    extractSafeUpstreamMessage(
      { nativeEvidence: { upstreamMessage: 'Before proceeding\r\naccept ToS for user@example.com https://gemini.google.com/tos ya29.secretToken\x7f\x9b31m' } },
      { singleLine: true },
    ),
    'Before proceeding accept ToS for [email redacted] [URL redacted] [credential redacted]31m',
  );

  // 1. Pre-output JSON and stream=true both return 412 + x-should-retry: false with sanitized upstream detail and 1 attempt.
  for (const [label, grpcMessage, stream] of [
    ['JSON with grpc-message', 'BardStatusException: TOS_NOT_ACCEPTED for user@example.com\nBearer ya29.secret123', false],
    ['stream pre-output with grpc-message', 'BardStatusException: REQUIRES_ADVANCED\x1b[31m\x9b2J', true],
    ['JSON without grpc-message', null, false],
  ]) {
    let calls = 0;
    const fn = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
      resolveAccessToken: () => runAsync(() => ({ accessToken: 'tok-precond', subscriptionTier: 'pro' })),
      keepaliveMs: 0,
      openTurn: () => {
        calls++;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 9, ...(grpcMessage ? { grpcMessage } : {}) }),
          events: (function() { return asyncFromSync((function* () {
            yield { type: 'end', httpStatus: 200, grpcStatus: 9 };
          })()); })(),
        };
      },
    }));
    const res = await fn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-hydrogen', stream, messages: [{ role: 'user', content: 'Reply only with OK.' }] }),
    });
    assert.equal(calls, 1, `${textValue(label)}: must not retry NATIVE_PRECONDITION_REQUIRED`);
    assert.equal(res.status, 412, `${textValue(label)}: standalone bridge maps precondition to 412`);
    assert.equal(res.headers.get('x-should-retry'), 'false', `${textValue(label)}: emits x-should-retry: false`);
    const body = await res.json() as { error: { code?: string; message: string } };
    assert.equal(body.error.code, 'NATIVE_PRECONDITION_REQUIRED');
    assert.match(body.error.message, /run \/connect again/);
    assert.match(body.error.message, /GEMINI_OPENCODE_ACCEPT_TERMS/);
    assert.match(body.error.message, /gemini-app\/gemini-auto/);
    if (grpcMessage) {
      assert.match(body.error.message, /upstream:/);
      assert.doesNotMatch(body.error.message, /user@example\.com|ya29\.secret/);
      assert.equal(hasResponseControlChars(body.error.message), false);
    } else {
      assert.doesNotMatch(body.error.message, /upstream:/);
    }
  }

  // 2. Mid-stream SSE error after initial output also surfaces sanitized nativeEvidence.upstreamMessage.
  const midStreamFetch = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
    resolveAccessToken: () => runAsync(() => ({ accessToken: 'tok-mid', subscriptionTier: 'pro' })),
    keepaliveMs: 0,
    openTurn: () => ({
      cancel() {},
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 9, grpcMessage: 'Midstream precondition for alice@example.com' }),
      events: (function() { return asyncFromSync((function* () {
        yield {
          type: 'frame',
          bytes: m(
            1003,
            m(
              1,
              Buffer.concat([
                m(1, Buffer.concat([m(1, Buffer.from('resp-mid')), m(2, m(1, Buffer.from('A'.repeat(2100))))])),
                v(9, 0),
                m(30, Buffer.from('Used 4 Hydrogen model')),
                v(41, 1),
                v(42, 2),
              ]),
            ),
          ),
        };
        yield { type: 'end', httpStatus: 200, grpcStatus: 9 };
      })()); })(),
    }),
  }));
  const midRes = await midStreamFetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-hydrogen', stream: true, messages: [{ role: 'user', content: 'Stream test' }] }),
  });
  assert.equal(midRes.status, 200);
  const sseText = await midRes.text();
  assert.match(sseText, /NATIVE_PRECONDITION_REQUIRED/);
  assert.match(sseText, /Midstream precondition for \[email redacted\]/);
  assert.doesNotMatch(sseText, /alice@example\.com/);
});

