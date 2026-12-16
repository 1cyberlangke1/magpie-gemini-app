import test from 'node:test';
import { asParam } from "./gateway-fixture-types.ts";
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { once, EventEmitter } from 'node:events';
import { NativeDirectProvider } from '../src/native-provider.ts';
import { openDirectTurn } from '../src/gateway/native-transport.ts';
import { NATIVE_RESPONSE_LIMITS as limits } from '../src/gateway/native-response-limits.ts';
import { safeNativeEvidence } from '../src/gateway/native-evidence.ts';
import { automaticRecoveryKind } from '../src/gateway/automatic-recovery.ts';
import { errorPayload } from '../src/gateway/app.ts';
import { fixture, tools, responseTools } from './gateway-fixture.ts';
import { frameGrpcMessage } from '../native-wire/robin-current.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import type { FixtureTurnEvent, SeenTurnOptions, UntypedRecord, ChatCompletionBody, ChatStreamEventBody, ResponsesBody, ResponsesStreamEventBody } from "./gateway-fixture-types.ts";
import { asyncFromSync, must, parseJson, parseSseJson, runAsync, textValue } from './strict-helpers.ts';
const snapshot = (text: string, complete = false) => m(1003, m(1, Buffer.concat([
  m(1, Buffer.concat([m(1, Buffer.from('synthetic-snapshot-id')), m(2, m(1, Buffer.from(text)))])),
  m(30, Buffer.from('Used 4 Neon High model')),
  v(9, Number(complete)), v(41, 3), v(42, 2),
])));
const finalCall = '```tool_call\n{"name":"fixture_lookup","arguments":{"key":"final"}}\n```';
const draft = snapshot('Synthetic repeated draft. ' + 'x'.repeat(32 * 1024));
const repeats = 640;
assert.ok(draft.length * repeats > 16 * 1024 * 1024);
const end: FixtureTurnEvent = { type: 'end', httpStatus: 200, grpcStatus: 0 };
const request = { model: 'gemini-argon', messages: [{ role: 'user', content: 'Synthetic traffic test.' }], tools };
const auth = { getValidAccessToken: () => runAsync(() => 'synthetic-token') };
function source(frames: Iterable<FixtureTurnEvent>, finish = true, onCancel: () => void = () => {}): { events: AsyncIterable<FixtureTurnEvent>; cancel: () => void } {
  return { events: (function() { return asyncFromSync((function* () { yield* frames; if (finish) yield end; })()); })(), cancel: onCancel };
}
function* repeated(final = finalCall): Generator<FixtureTurnEvent> {
  for (let i = 0; i < repeats; i++) yield { type: 'frame', bytes: draft };
  yield { type: 'frame', bytes: snapshot(final, true) };
}

void test('repeated snapshot traffic is counted once for output; JSON may revise but committed SSE text cannot become a different call', async t => {
  const f = await fixture({ allowFailover: false, allowAutomaticRecovery: true }); t.after(() => f.close());
  let opened = 0;
  f.app.provider.openTurn = () => { opened++; return source(repeated()); };
  for (const route of ['chat/completions', 'responses']) for (const stream of [false, true]) {
    const body = route === 'responses' ? { model: request.model, input: 'Synthetic traffic test.', tools: responseTools, stream } : { ...request, stream };
    const r = await f.api('/v1/' + route, { method: 'POST', body });
    assert.equal(r.status, 200); assert.equal(r.headers.get('x-gemini-provider-attempts'), '1');
    const text = await r.text(); assert.doesNotMatch(text, /synthetic-snapshot-id/);
    if (stream) {
      assert.match(text, /Synthetic repeated draft/); assert.doesNotMatch(text, /fixture_lookup/);
      assert.match(text, /NON_MONOTONIC_NATIVE_RESPONSE/);
      if (route === 'responses') {
        const events = parseSseJson<ResponsesStreamEventBody>(text);
        const terminal = must(events.find(e => e.type === 'response.completed'));
        assert.equal(terminal.incomplete, true); assert.equal(terminal.response.incomplete, true);
        assert.equal(terminal.response.status, 'completed'); assert.equal(terminal.response.error, null);
        assert.equal(terminal.response.incomplete_details.code, 'NON_MONOTONIC_NATIVE_RESPONSE');
      } else {
        const events = parseSseJson<ChatStreamEventBody>(text);
        const terminal = must(events.find(e => e.incomplete));
        assert.equal(must(terminal.choices?.[0]).finish_reason, 'stop'); assert.match(text, /\[DONE\]/);
      }
      const row = f.app.overview().requests[0]; assert.equal(must(row).outputIncomplete, true); assert.equal(must(row).providerAttempts, 1);
    } else { assert.match(text, /final/); assert.doesNotMatch(text, /repeated draft/); }
    if (!stream) {
      if (route === 'responses') {
        const value = parseJson<ResponsesBody>(text);
        assert.equal(value.output.filter(x => x.type === 'function_call').length, 1);
      } else {
        const value = parseJson<ChatCompletionBody>(text);
        assert.equal(must(must(value.choices[0]).message.tool_calls).length, 1);
      }
    }
  }
  assert.equal(opened, 4);
});

void test('real local HTTP2 transport and provider finish after both historical cumulative limits', async t => {
  const server = http2.createServer();
  server.on('stream', stream => {
    stream.on('error', () => {}); stream.resume();
    stream.on('end', () => {
      (stream as http2.ServerHttp2Stream).respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => { stream.sendTrailers({ 'grpc-status': '0' }); });
      void (async () => {
        const wire = frameGrpcMessage(draft);
        for (let i = 0; i < repeats; i++) if (!stream.write(wire)) await once(stream, 'drain');
        stream.end(frameGrpcMessage(snapshot(finalCall, true)));
      })().catch(() => stream.destroy());
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => { resolve(); })));
  let opened = 0, raw: ReturnType<typeof openDirectTurn> | undefined;
  const provider = new NativeDirectProvider(auth, asParam<ConstructorParameters<typeof NativeDirectProvider>[1]>({ openTurn: (token: string, options: SeenTurnOptions) => {
    opened++; raw = openDirectTurn(token, options as Parameters<typeof openDirectTurn>[1], { connect: () => http2.connect(`http://127.0.0.1:${textValue((server.address() as { port: number }).port)}`) }); return raw;
  } }));
  const output: UntypedRecord[] = [];
  const result = await provider.runTurn('synthetic', request, (x: UntypedRecord) => output.push(x));
  assert.equal(opened, 1); assert.equal(result.calls.length, 1); assert.equal(output.filter(x => x.call).length, 1);
  assert.equal(must(result.calls[0]).function.arguments, '{"key":"final"}');
  assert.ok(must(raw).getSafeStatus().receivedBytes > 16 * 1024 * 1024);
});

void test('provider still rejects actual cumulative traffic, excessive frame counts and oversize frames without output or retries', async () => {
  const opaque = m(1006, Buffer.alloc(limits.frameBytes - 6));
  const frame = (bytes: Buffer): FixtureTurnEvent => ({ type: 'frame', bytes });
  const cases = [
    { frames: function* () { for (let i = 0; i < 258; i++) yield frame(opaque); }, code: 'NATIVE_RESPONSE_LIMIT', reason: 'wire_bytes' },
    { frames: function* () { for (let i = 0; i <= limits.frames; i++) yield frame(m(1006, Buffer.alloc(0))); }, code: 'NATIVE_RESPONSE_LIMIT', reason: 'frame_count' },
    { frames: function* () { yield frame(Buffer.alloc(limits.frameBytes + 1)); }, code: 'INVALID_NATIVE_RESPONSE' },
  ];
  for (const c of cases) {
    let opened = 0, cancelled = 0; const output: UntypedRecord[] = [];
    const p = new NativeDirectProvider(auth, asParam<ConstructorParameters<typeof NativeDirectProvider>[1]>({ openTurn: () => { opened++; return source(c.frames(), true, () => cancelled++); } }));
    await assert.rejects(p.runTurn('synthetic', request, (x: UntypedRecord) => output.push(x)), e => {
      const limitError = e as { code?: unknown; nativeEvidence?: { nativeResponseLimitReason?: unknown; receivedBytes?: unknown } };
      assert.equal(limitError.code, c.code);
      if (c.reason) assert.equal(limitError.nativeEvidence?.nativeResponseLimitReason, c.reason);
      if (c.reason === 'wire_bytes') assert.ok((limitError.nativeEvidence?.receivedBytes as number) > limits.wireBytes);
      assert.equal(automaticRecoveryKind(e as Parameters<typeof automaticRecoveryKind>[0], request.model), null); return true;
    });
    assert.equal(opened, 1); assert.equal(cancelled, 1); assert.deepEqual(output, []);
  }
});

function mockTransport() {
  const request = new EventEmitter() as EventEmitter & { end: () => void; close: () => void }; request.end = () => {}; request.close = () => {};
  const client = new EventEmitter() as EventEmitter & { request: () => typeof request; close: () => boolean; destroy: () => void }; client.request = () => request; client.close = () => client.emit('close'); client.destroy = () => {};
  const raw = openDirectTurn('synthetic-token', { messages: [{ role: 'user', content: 'Synthetic.' }] }, asParam<Parameters<typeof openDirectTurn>[2]>({ connect: () => client }));
  request.emit('response', { ':status': 200 });
  return { raw, request };
}

void test('transport retains bounded cumulative bytes, unread queue and per-frame protections', async () => {
  const opaque = frameGrpcMessage(m(1006, Buffer.alloc(limits.frameBytes - 6)));
  {
    const { raw, request } = mockTransport();
    try {
      let stopped = false;
      for (let i = 0; i < 258; i++) {
        const next = raw.events[Symbol.asyncIterator]().next(); request.emit('data', opaque);
        try { await next; } catch (e) { assert.equal((e as UntypedRecord).code, 'NATIVE_RECEIVE_LIMIT'); stopped = true; break; }
      }
      assert.equal(stopped, true); assert.ok(raw.getSafeStatus().receivedBytes > limits.wireBytes);
    } finally { raw.cancel(); }
  }
  {
    const { raw, request } = mockTransport();
    try {
      for (let i = 0; i < 10; i++) request.emit('data', opaque);
      // The unread-queue bound still fails the turn, but frames already queued
      // under the bound are delivered first (interrupted content is preserved).
      let drained = 0, bytes = 0;
      await assert.rejects(async () => { for (;;) { const item = await raw.events[Symbol.asyncIterator]().next(); if (item.done) break; drained++; bytes += (item.value as { bytes: Buffer }).bytes.length; } }, { code: 'NATIVE_RECEIVE_LIMIT' });
      assert.ok(drained > 0 && drained < 10); assert.ok(bytes <= limits.queuedBytes);
    } finally { raw.cancel(); }
  }
  {
    const { raw, request } = mockTransport();
    try {
      const next = raw.events[Symbol.asyncIterator]().next(); request.emit('data', frameGrpcMessage(Buffer.alloc(limits.frameBytes + 1)));
      await assert.rejects(next, { code: 'NATIVE_FRAME_REJECTED' });
    } finally { raw.cancel(); }
  }
});

void test('large snapshot traffic cannot override cancellation or release incomplete drafts', async () => {
  let cancelled = 0; const output: UntypedRecord[] = []; const controller = new AbortController();
  const p = new NativeDirectProvider(auth, { openTurn: () => source((function* (): Generator<FixtureTurnEvent> {
    for (let i = 0; i < repeats; i++) yield { type: 'frame', bytes: draft };
    controller.abort(); yield { type: 'frame', bytes: snapshot(finalCall, true) };
  })(), true, () => cancelled++) });
  await assert.rejects(p.runTurn('synthetic', request, (x: UntypedRecord) => output.push(x), { signal: controller.signal }), { code: 'NATIVE_TURN_ABORTED' });
  assert.ok(cancelled >= 1); assert.equal(output.length, 0);
  const incomplete = new NativeDirectProvider(auth, { openTurn: () => source((function* (): Generator<FixtureTurnEvent> {
    for (let i = 0; i < repeats; i++) yield { type: 'frame', bytes: draft };
  })()) });
  await assert.rejects((incomplete.runTurn as (...args: unknown[]) => Promise<unknown>)('synthetic', request, (x: unknown) => output.push(x as UntypedRecord)), { code: 'INCOMPLETE_NATIVE_RESPONSE' });
  assert.deepEqual(output, []);
});

void test('safe diagnostics preserve bounded totals; traffic-limit errors report the actual failure without a replay prohibition', () => {
  const safe = safeNativeEvidence({ receivedBytes: limits.wireBytes + 1, nativeResponseLimitReason: 'wire_bytes' });
  assert.equal(must(safe).receivedBytes, limits.wireBytes + 1); assert.equal(must(safe).nativeResponseLimitReason, 'wire_bytes');
  assert.deepEqual(safeNativeEvidence(must(safe)), safe);
  assert.equal(must(safeNativeEvidence({ receivedBytes: Number.MAX_SAFE_INTEGER, nativeResponseLimitReason: 'private' })).receivedBytes, null);
  assert.equal(must(safeNativeEvidence({ nativeResponseLimitReason: 'private' })).nativeResponseLimitReason, undefined);
  const payload = errorPayload({ code: 'NATIVE_RESPONSE_LIMIT', status: 502 });
  assert.equal(payload.error.code, 'NATIVE_RESPONSE_LIMIT'); assert.equal(payload.error.type, 'server_error');
  assert.doesNotMatch(payload.error.message, /send a new instruction|duplicate generation suppressed|open a new session/i);
  assert.equal(Object.hasOwn(payload.error, 'previous_code'), false);
});
