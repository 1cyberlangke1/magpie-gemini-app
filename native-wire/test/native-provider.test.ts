import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { NativeDirectProvider, NATIVE_MODELS, normalizeChatRequest, type NativeDirectProviderOptions, type NativeTurnEvent, type NativeTurnHandle } from '../../src/native-provider.ts';
import { lengthDelimited as m, varintField as v, type ProtoField } from '../protobuf.ts';

const tools = [{ type: 'function', function: { name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'], additionalProperties: false } } }];
const request = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ messages: [{ role: 'user', content: 'fixture prompt' }], ...extra });
const fence: string = '```tool_call\n{"name":"exec_command","arguments":{"cmd":"ls"}}\n```';
interface FrameOptions {
  id?: string | undefined;
  mode?: number | null | undefined;
  complete?: boolean | undefined;
  thinking?: number | null | undefined;
  attribution?: string | null | undefined;
  fallback?: number | undefined;
  downgrade?: number | undefined;
  nativeTools?: boolean | undefined;
}
const frame = (text: string | null = 'ok', { id, mode = 3, complete = true, thinking = 2, attribution = mode === 1 ? 'Used 4 Hydrogen High model' : mode === 3 ? 'Used 4 Neon High model' : mode === 8 ? 'Used 4 Carbon High model' : undefined, fallback, downgrade, nativeTools = false }: FrameOptions = {}): Buffer => m(1003, m(1, Buffer.concat([
  ...(text === null ? [] : [m(1, Buffer.concat([...(id === undefined ? [] : [m(1, Buffer.from(id))]), m(2, m(1, Buffer.from(text)))]))]),
  ...(mode === null ? [] : [v(41, mode)]), ...(thinking === null ? [] : [v(42, thinking)]),
  v(9, Number(complete)), ...(fallback === undefined ? [] : [v(11, fallback)]), ...(attribution === undefined || attribution === null ? [] : [m(30, Buffer.from(attribution))]), ...(downgrade === undefined ? [] : [v(31, downgrade)]), ...(nativeTools ? [m(7, Buffer.alloc(0))] : []),
])));
const event = (bytes: Buffer): NativeTurnEvent => ({ type: 'frame', bytes });
const end = (grpcStatus: unknown = 0, httpStatus: unknown = 200): NativeTurnEvent => ({ type: 'end', grpcStatus, httpStatus }) as unknown as NativeTurnEvent;
interface FixtureState {
  opened: number;
  cancelled: number;
  auth: number;
  options: Array<Record<string, unknown>>;
}
function firstOptions(state: FixtureState): Record<string, unknown> {
  return state.options[0] as Record<string, unknown>;
}
export interface TestTurnResult {
  model: string;
  content: string;
  id: string;
  calls: Array<{ id: string; type?: string | undefined; function: { name: string; arguments: string } }>;
  resolvedModeCategory: number | null | undefined;
  attribution: string | null | undefined;
  thinkingLevel: number | null | undefined;
  raw?: unknown;
  continuation?: unknown;
  continued: boolean;
  quotaObservation?: unknown;
  [key: string]: unknown;
}
interface TestProvider {
  runTurn: (...args: Parameters<NativeDirectProvider['runTurn']>) => Promise<TestTurnResult>;
  executeChatCompletion: NativeDirectProvider['executeChatCompletion'];
}
interface FixtureOptions extends Omit<NativeDirectProviderOptions, 'openTurn'> {
  auth?: ((accountId: string) => Promise<string>) | undefined;
  openTurn?: NativeDirectProviderOptions['openTurn'] | undefined;
}
function fixture(events: readonly NativeTurnEvent[] = [event(frame()), end()], options: FixtureOptions = {}): { p: TestProvider; state: FixtureState } {
  const { auth, ...providerOptions } = options;
  const state: FixtureState = { opened: 0, cancelled: 0, auth: 0, options: [] };
  const defaultOpenTurn: NativeDirectProviderOptions['openTurn'] = (token: string, config: Record<string, unknown>) => {
    state.opened++; state.options.push(config);
    assert.equal(token, 'fixture-token');
    return { events: asyncFromSync({ *[Symbol.iterator]() { for (const e of events) yield e; } }), cancel(): void { state.cancelled++; } };
  };
  const provider = new NativeDirectProvider({ getValidAccessToken: auth ?? (() => { state.auth++; return Promise.resolve('fixture-token'); }) }, {
    ...providerOptions,
    timeoutMs: 'timeoutMs' in providerOptions ? providerOptions.timeoutMs : 200,
    openTurn: providerOptions.openTurn ?? defaultOpenTurn,
  });
  return { p: provider as unknown as TestProvider, state };
}
interface FakeResponse {
  status: number | null;
  headers: Record<string, string> | null;
  chunks: string[];
  writeHead: (status: number, headers: Record<string, string>) => void;
  write: (text: string) => void;
  end: (text?: string) => void;
  text: () => string;
}
function response(): FakeResponse {
  return { status: null, headers: null, chunks: [],
    writeHead(status: number, headers: Record<string, string>): void { this.status = status; this.headers = headers; },
    write(text: string): void { this.chunks.push(text); }, end(text?: string): void { if (text !== undefined) this.chunks.push(text); },
    text(): string { return this.chunks.join(''); },
  };
}
const rejects = (promise: Promise<unknown>, code: string, status: number = 502): Promise<void> => assert.rejects(promise, (error: unknown): boolean => { const toolError: Error & { code?: unknown; status?: unknown } = error as Error & { code?: unknown; status?: unknown }; return toolError.code === code && toolError.status === status && !toolError.message.includes('fixture'); });
function asyncFromSync(events: Iterable<NativeTurnEvent>): AsyncIterable<NativeTurnEvent> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<NativeTurnEvent> {
      const iterator = events[Symbol.iterator]();
      return {
        next(): Promise<IteratorResult<NativeTurnEvent>> {
          const next = iterator.next();
          if (next.done) return Promise.resolve({ done: true, value: undefined });
          return Promise.resolve({ done: false, value: next.value });
        },
      };
    },
  };
}

void test('advertised models are exact modes 3/8/1/6, selected model labels, gemini-argon alias, and unique result ids', async () => {
  assert.deepEqual(NATIVE_MODELS, ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-helium-low', 'gemini-flash-lite']);
  const ids = new Set();
  for (const [model, mode, expectTemp, expectThinking] of [
    ['gemini-neon', 3, false, 2],
    ['gemini-carbon', 8, false, 2],
    ['gemini-helium', 1, false, 2],
    ['gemini-helium-low', 1, false, 1],
    ['gemini-flash-lite', 6, true, 2],
  ] as Array<[string, number, boolean, number]>) {
    const { p, state } = fixture([event(frame('ok', { mode, thinking: expectThinking })), end()]);
    const result = await p.runTurn('a', request({ model: 'models/' + model }));
    assert.equal(result.model, model); assert.equal(result.content, 'ok');
    assert.match(result.id, /^chatcmpl-/); ids.add(result.id);
    assert.equal(firstOptions(state).modeCategory, mode);
    assert.equal(Object.hasOwn(firstOptions(state), 'generationLedgerPath'), false);
    assert.equal(result.resolvedModeCategory, mode);
    assert.equal(firstOptions(state).temporaryChat, expectTemp);
    assert.equal(firstOptions(state).thinkingLevel, expectThinking);
    assert.equal(state.cancelled, 1);
    assert.equal(result.raw, undefined); assert.equal(result.continuation, undefined);
  }
  assert.equal(ids.size, NATIVE_MODELS.length);
  // Temporary compatibility alias: gemini-argon -> gemini-neon (mode 3 + Neon attribution).
  for (const aliasModel of ['gemini-argon', 'models/gemini-argon']) {
    const { p, state } = fixture([event(frame('ok', { mode: 3, attribution: 'Used 4 Neon High model' })), end()]);
    const result = await p.runTurn('a', request({ model: aliasModel }));
    assert.equal(result.model, 'gemini-neon');
    assert.equal(firstOptions(state).modeCategory, 3);
    assert.equal(result.resolvedModeCategory, 3);
    assert.equal(result.attribution, 'Used 4 Neon High model');
  }
  // gemini-neon rejects non-Neon or missing field-30 attribution.
  for (const badAttr of [null, 'Used 4 Argon model', 'Used 4 Hydrogen High model']) {
    const { p } = fixture([event(frame('ok', { mode: 3, attribution: badAttr })), end()]);
    await rejects(p.runTurn('a', request({ model: 'gemini-neon' })), 'MODEL_DOWNGRADE_REJECTED');
  }
});

void test('gemini-carbon requires resolved mode 8 plus Carbon attribution, and Carbon/Neon/Hydrogen/argon never accept each other\'s evidence', async () => {
  for (const model of ['gemini-carbon', 'models/gemini-carbon']) {
    const { p, state } = fixture([event(frame('ok', { mode: 8, attribution: 'Used 4 Carbon High model' })), end()]);
    const result = await p.runTurn('a', request({ model }));
    assert.equal(result.model, 'gemini-carbon'); assert.equal(result.content, 'ok');
    assert.equal(firstOptions(state).modeCategory, 8); assert.equal(firstOptions(state).thinkingLevel, 2);
    assert.equal(result.resolvedModeCategory, 8); assert.equal(result.attribution, 'Used 4 Carbon High model');
  }
  // Real attributions seen on a Google AI Ultra account: High (level 2), Medium (level 4) and the plain form (levels 0 and 1).
  for (const [thinking, attribution] of [[2, 'Used 4 Carbon High model'], [4, 'Used 4 Carbon Medium model'], [1, 'Used 4 Carbon model'], [0, 'Used 4 Carbon model']] as Array<[number, string]>) {
    const { p } = fixture([event(frame('ok', { mode: 8, thinking, attribution })), end()]);
    const result = await p.runTurn('a', request({ model: 'gemini-carbon' }));
    assert.equal(result.model, 'gemini-carbon'); assert.equal(result.content, 'ok');
    assert.equal(result.resolvedModeCategory, 8); assert.equal(result.attribution, attribution);
  }
  // A Carbon request is downgraded by another model's attribution, no attribution, or any resolved mode other than 8.
  for (const info of [
    { mode: 8, attribution: 'Used 4 Neon High model' }, { mode: 8, attribution: 'Used 4 Hydrogen High model' }, { mode: 8, attribution: 'Used 4 Argon model' },
    { mode: 8, attribution: null }, { mode: 3, attribution: 'Used 4 Carbon High model' }, { mode: 3 }, { mode: 1 }, { mode: 6 },
  ] as FrameOptions[]) {
    const { p } = fixture([event(frame('ok', info)), end()]);
    await rejects(p.runTurn('a', request({ model: 'gemini-carbon' })), 'MODEL_DOWNGRADE_REJECTED');
  }
  // Neon, Hydrogen and the retired gemini-argon alias (which is Neon) refuse Carbon evidence, even with a matching mode.
  for (const [model, info] of [
    ['gemini-neon', { mode: 3, attribution: 'Used 4 Carbon High model' }], ['gemini-neon', { mode: 8 }],
    ['gemini-hydrogen', { mode: 1, attribution: 'Used 4 Carbon High model' }], ['gemini-hydrogen', { mode: 8 }],
    ['gemini-argon', { mode: 8 }], ['gemini-argon', { mode: 3, attribution: 'Used 4 Carbon High model' }],
  ] as Array<[string, FrameOptions]>) {
    const { p } = fixture([event(frame('ok', info)), end()]);
    await rejects(p.runTurn('a', request({ model })), 'MODEL_DOWNGRADE_REJECTED');
  }
  // Prefix lookalikes of the word are not Carbon attribution.
  for (const attribution of ['Used 4 Carbonated model', 'Used 4 Carbonara model']) {
    const { p } = fixture([event(frame('ok', { mode: 8, attribution })), end()]);
    await rejects(p.runTurn('a', request({ model: 'gemini-carbon' })), 'MODEL_DOWNGRADE_REJECTED');
  }
  // Prototype-like ids are never a model: rejected before token access or inference, so MODEL_MODES is never read for them.
  const { p, state } = fixture();
  for (const model of ['__proto__', 'constructor', 'prototype', 'models/__proto__']) await rejects(p.runTurn('a', request({ model })), 'UNSUPPORTED_MODEL', 400);
  assert.equal(state.auth, 0); assert.equal(state.opened, 0);
});

void test('synchronous thinking values are forwarded; returned thinking is resolved evidence or null', async () => {
  for (const thinking of [0, 1, 2, 4]) {
    const { p, state } = fixture([event(frame('ok', { thinking })), end()]);
    assert.equal((await p.runTurn('a', request({ thinking_level: thinking }))).thinkingLevel, thinking);
    assert.equal(firstOptions(state).thinkingLevel, thinking);
  }
  const { p } = fixture([event(frame('ok', { thinking: null })), end()]);
  assert.equal((await p.runTurn('a', request())).thinkingLevel, null);
});

void test('invalid requests are rejected before token access or inference', async () => {
  const { p, state } = fixture();
  for (const [extra, code] of [[{ model: 'gpt-4' }, 'UNSUPPORTED_MODEL'], [{ model: 'gemini-flash' }, 'UNSUPPORTED_MODEL'], [{ model: 'models/gemini-flash' }, 'UNSUPPORTED_MODEL'], [{ reasoning_effort: 'unknown' }, 'INVALID_REASONING_EFFORT'], [{ thinking_level: 5 }, 'INVALID_THINKING_LEVEL'], [{ tools, tool_choice: 'required', messages: [{ role: 'tool', tool_call_id: 'x', content: 'fake' }] }, 'INVALID_TOOL_RESULT']] as Array<[Record<string, unknown>, string]>) await rejects(p.runTurn('a', request(extra)), code, 400);
  assert.equal(state.auth, 0); assert.equal(state.opened, 0);
});

void test('tool requests are schema-verified, public ids only, and no execution is claimed', async () => {
  const { p } = fixture([event(frame(fence)), end()]);
  const result = await p.runTurn('a', request({ tools, tool_choice: 'required' }));
  assert.equal(result.calls.length, 1); assert.match(result.calls[0]?.id as string, /^call_/);
  assert.equal(result.calls[0]?.function.arguments, '{"cmd":"ls"}');
  assert.equal(result.content, ''); assert.equal(result.continued, false);
  const res = response();
  await p.executeChatCompletion('a', request({ tools }), res);
  const body = JSON.parse(res.text()) as { choices: Array<{ finish_reason?: unknown; message: { content?: unknown } }> };
  const firstChoice = body.choices[0];
  assert.ok(firstChoice);
  assert.equal(firstChoice.finish_reason, 'tool_calls'); assert.equal(firstChoice.message.content, null);
});

void test('none/absent/undeclared/schema-invalid/truncated tools and unsatisfied forced choices all fail', async () => {
  for (const [output, extra, code] of [[fence, {}, 'TOOL_CALL_NOT_ALLOWED'], [fence, { tools, tool_choice: 'none' }, 'TOOL_CALL_NOT_ALLOWED'], [fence.replace('exec_command', 'unknown'), { tools }, 'UNDECLARED_TOOL'], [fence.replace('"ls"', 'null'), { tools }, 'TOOL_ARGUMENT_SCHEMA_MISMATCH'], [fence.slice(0, -2), { tools }, 'TRUNCATED_TOOL_CALL'], ['plain', { tools, tool_choice: 'required' }, 'TOOL_CHOICE_NOT_SATISFIED'], ['plain', { tools, tool_choice: { type: 'function', function: { name: 'exec_command' } } }, 'TOOL_CHOICE_NOT_SATISFIED']] as Array<[string, Record<string, unknown>, string]>) {
    const { p } = fixture([event(frame(output)), end()]); const deltas: Array<Record<string, unknown>> = [];
    await rejects(p.runTurn('a', request(extra), item => deltas.push(item)), code);
    assert.deepEqual(deltas, []);
  }
});

void test('positive matching end evidence is mandatory, including with missing trailers', async () => {
  for (const [events, code] of [
    [[event(frame('ok', { mode: null })), end()], 'MISSING_NATIVE_MODE_EVIDENCE'],
    [[event(frame('ok', { complete: true }))], 'INCOMPLETE_NATIVE_RESPONSE'],
    [[event(frame('ok', { complete: false })), end(null)], 'INCOMPLETE_NATIVE_RESPONSE'],
    [[event(frame('ok', { complete: false })), end()], 'INCOMPLETE_NATIVE_RESPONSE'],
    [[event(frame()), end(0, null)], 'NATIVE_TURN_FAILED'],
    [[event(frame()), end('0')], 'NATIVE_TURN_FAILED'],
    [[event(frame()), end(13)], 'NATIVE_TURN_FAILED'],
    [[event(frame('')), end()], 'EMPTY_NATIVE_RESPONSE'],
    [[event(frame(' \n\t')), end()], 'EMPTY_NATIVE_RESPONSE'],
  ] as Array<[NativeTurnEvent[], string]>) await rejects(fixture(events).p.runTurn('a', request()), code);
  assert.equal((await fixture([event(frame()), end(null)]).p.runTurn('a', request())).content, 'ok');
});

void test('downgrade evidence is sticky, not suppressed by later matching frames', async () => {
  for (const info of [{ mode: 6 }, { fallback: 1 }, { downgrade: 2 }] as FrameOptions[]) {
    const { p } = fixture([event(frame('o', info)), event(frame('ok', { mode: 8, fallback: 0, downgrade: 0 })), end()]);
    const deltas: Array<Record<string, unknown>> = []; await rejects(p.runTurn('a', request(), item => deltas.push(item)), info.downgrade === 2 ? 'NATIVE_QUOTA_EXHAUSTED' : 'MODEL_DOWNGRADE_REJECTED', info.downgrade === 2 ? 429 : 502);
    assert.deepEqual(deltas, []);
  }
  assert.equal((await fixture([event(frame('', { mode: 0, complete: false })), event(frame()), end()]).p.runTurn('a', request())).content, 'ok');
});

void test('SSE does not start or release calls/text before the successful end is verified', async () => {
  const res = response(); const deltas: Array<Record<string, unknown>> = [];
  const { p } = fixture([], { openTurn: () => ({ events: asyncFromSync({ *[Symbol.iterator]() {
    yield event(frame(fence)); assert.equal(res.status, null); assert.deepEqual(res.chunks, []); assert.deepEqual(deltas, []);
    yield end();
  } }), cancel() {} }) });
  await p.executeChatCompletion('a', request({ stream: true, tools }), res);
  assert.equal(res.status, 200); assert.equal((res.headers as Record<string, string>)['Content-Type'], 'text/event-stream');
  assert.ok(res.text().endsWith('data: [DONE]\n\n'));
  assert.equal(res.text().includes('```'), false);
  const failed = response();
  await fixture([event(frame(fence)), end(7)]).p.executeChatCompletion('a', request({ stream: true, tools }), failed);
  assert.equal(failed.status, 502); assert.equal((failed.headers as Record<string, string>)['Content-Type'], 'application/json');
  assert.equal(failed.text().includes('tool_calls'), false); assert.equal(failed.text().includes('cmd'), false);
});

void test('nonmonotonic, malformed, native-tool, duplicate evidence and frame budgets fail safely', async () => {
  await rejects(fixture([event(frame('hello')), event(frame('changed')), end()]).p.runTurn('a', request()), 'NON_MONOTONIC_NATIVE_RESPONSE');
  await rejects(fixture([event(Buffer.from([0xff])), end()]).p.runTurn('a', request()), 'INVALID_NATIVE_RESPONSE');
  await rejects(fixture([event(frame('ok', { nativeTools: true })), end()]).p.runTurn('a', request()), 'UNSUPPORTED_NATIVE_TOOL_EVENT');
  const duplicate = m(1003, m(1, Buffer.concat([v(41, 8), v(41, 6)])));
  await rejects(fixture([event(duplicate), end()]).p.runTurn('a', request()), 'INVALID_NATIVE_RESPONSE');
  await rejects(fixture(Array.from({ length: 4097 }, () => event(Buffer.alloc(0)))).p.runTurn('a', request()), 'NATIVE_RESPONSE_LIMIT');
});

void test('safe error classifications and no retry for auth, rate-limit or permission failure', async () => {
  for (const [grpc, code, status] of [[8, 'NATIVE_RATE_LIMITED', 429], [16, 'NATIVE_AUTH_REJECTED', 502], [7, 'NATIVE_PERMISSION_REJECTED', 502], [14, 'NATIVE_UPSTREAM_UNAVAILABLE', 503]] as Array<[number, string, number]>) {
    const { p, state } = fixture([event(frame()), end(grpc)]);
    await rejects(p.runTurn('a', request()), code, status); assert.equal(state.opened, 1); assert.equal(state.cancelled, 1);
  }
  await rejects(fixture([end(14)]).p.runTurn('a', request()), 'NATIVE_UPSTREAM_UNAVAILABLE', 503);
  await rejects(fixture([end(0, 503)]).p.runTurn('a', request()), 'NATIVE_UPSTREAM_UNAVAILABLE', 503);
  const { p, state } = fixture([], { auth: () => Promise.reject(new Error('fixture-token raw secrets')) });
  await rejects(p.runTurn('a', request()), 'NATIVE_AUTH_FAILED', 503); assert.equal(state.opened, 0);
});

void test('abort and timeout terminate stalled streams and release listener/transport resources', async () => {
  for (const abort of [true, false]) {
    const controller: AbortController = new AbortController();
    let cancelled = 0;
    let signal: AbortSignal | undefined;
    const { p } = fixture([], { timeoutMs: 20, openTurn: (_token: string, options: Record<string, unknown>) => { signal = options.signal as AbortSignal | undefined; return { events: { [Symbol.asyncIterator]() { return { next: (): Promise<IteratorResult<NativeTurnEvent>> => new Promise<IteratorResult<NativeTurnEvent>>(() => {}), return: (): Promise<IteratorResult<NativeTurnEvent>> => Promise.resolve({ done: true, value: undefined }) }; } }, cancel(): void { cancelled++; } }; } });
    const promise = p.runTurn('a', request(), () => {}, { owner: 'owner', sessionId: 'session', signal: controller.signal });
    if (abort) setTimeout(() => { controller.abort(); }, 5);
    await rejects(promise, abort ? 'NATIVE_TURN_ABORTED' : 'NATIVE_TURN_TIMEOUT', abort ? 499 : 504);
    assert.ok(cancelled >= 1); assert.equal(signal?.aborted, true);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
});

void test('abort before auth and timeout during auth never open a turn', async () => {
  const controller = new AbortController(); controller.abort();
  const { p, state } = fixture();
  await rejects(p.runTurn('a', request(), () => {}, { signal: controller.signal }), 'NATIVE_TURN_ABORTED', 499);
  assert.equal(state.auth, 0);
  const stalled = fixture([], { timeoutMs: 10, auth: () => new Promise(() => {}) });
  await rejects(stalled.p.runTurn('a', request()), 'NATIVE_TURN_TIMEOUT', 504);
  assert.equal(stalled.state.opened, 0);
});

void test('continuation is explicitly unsupported; all accounts/owners/sessions replay full actual history', async () => {
  assert.throws(() => fixture([], { continuation: true }), (error: unknown): boolean => (error as { code?: unknown }).code === 'UNSUPPORTED_CONTINUATION');
  const handleFrame = m(1014, m(1, m(1, Buffer.from('private-fixture-handle'))));
  const { p, state } = fixture([event(frame()), event(handleFrame), end()]);
  const history = request({ messages: [{ role: 'user', content: 'same first text' }, { role: 'assistant', content: 'edited actual reply' }, { role: 'user', content: 'next' }] });
  const results = await Promise.all(([['a', 'o1', 's1'], ['a', 'o2', 's1'], ['b', 'o1', 's2'], ['a', 'o1', 's1']] as Array<[string, string, string]>).map(([account, owner, sessionId]) => p.runTurn(account, normalizeChatRequest(history), () => {}, { owner, sessionId })));
  for (const options of state.options) { assert.equal(options.continuation, undefined); const messages: Array<{ content: string }> = options.messages as Array<{ content: string }>; assert.match(messages[0]?.content as string, /edited actual reply/); assert.match(messages[0]?.content as string, /same first text/); }
  assert.ok(results.every(result => !result.continued && !JSON.stringify(result).includes('private-fixture-handle')));
});

void test('final mode, boolean completion evidence, resolved thinking and setup errors fail closed', async () => {
  // Absence on a later metadata/text frame is not an explicit mode change.
  const retained = await fixture([event(frame('o')), event(frame('ok', { mode: null })), end()]).p.runTurn('a', request());
  assert.equal(retained.model, 'gemini-neon');
  await rejects(fixture([event(frame('o')), event(frame('ok', { mode: 0 })), end()]).p.runTurn('a', request()), 'MISSING_NATIVE_MODE_EVIDENCE');
  await rejects(fixture([event(frame('ok', { mode: null })), end()]).p.runTurn('a', request()), 'MISSING_NATIVE_MODE_EVIDENCE');
  const malformed = m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from('ok')))), v(41, 3), v(9, 2)])));
  await rejects(fixture([event(malformed), end()]).p.runTurn('a', request()), 'INVALID_NATIVE_RESPONSE');
  await rejects(fixture([event(frame('ok', { thinking: 5 })), end()]).p.runTurn('a', request()), 'INVALID_NATIVE_THINKING_LEVEL');
  let cancelled = 0;
  const { p } = fixture([], { openTurn: (): NativeTurnHandle => ({ get events() { throw Object.assign(new Error('secret fixture setup detail'), { code: 'SECRET_FIXTURE_VALUE' }); }, cancel(): void { cancelled++; } }) as unknown as NativeTurnHandle });
  await rejects(p.runTurn('a', request()), 'NATIVE_TURN_FAILED');
  assert.equal(cancelled, 1);
});

void test('empty initialization with no completion or gRPC terminal status is incomplete, not a successful empty turn', async () => {
  await rejects(fixture([event(m(1003,Buffer.alloc(0))),end(null)]).p.runTurn('a',request()),'INCOMPLETE_NATIVE_RESPONSE');
});

void test('gemini-carbon enforces mode 8 plus Carbon attribution across incremental and error paths', async () => {
  for (const attribution of ['Used 4 Carbon High model', 'Used 4 Carbon Medium model', 'Used 4 Carbon model']) {
    const deltas: Array<Record<string, unknown>> = [];
    const { p } = fixture([event(frame('ok', { mode: 8, attribution })), end()]);
    const result = await p.runTurn('a', request({ model: 'gemini-carbon' }), item => deltas.push(item), { incrementalOutput: true });
    assert.equal(result.model, 'gemini-carbon');
    assert.equal(result.attribution, attribution);
    assert.equal(deltas.filter(d => d.content).map(d => d.content).join(''), 'ok');
  }
  // Neon attribution, no attribution, an empty one or a wrong resolved mode never release output on either path.
  for (const info of [{ mode: 8, attribution: 'Used 4 Neon High model' }, { mode: 8, attribution: null }, { mode: 8, attribution: '' }, { mode: 3, attribution: 'Used 4 Carbon High model' }]) {
    for (const incrementalOutput of [false, true]) {
      const { p, state } = fixture([], {
        openTurn: () => ({
          events: asyncFromSync({ *[Symbol.iterator]() {
            yield event(frame('LEAKED_TEXT\n' + fence, { ...info, complete: true }));
            yield end();
          } }),
          cancel() { state.cancelled++; },
        }),
      });
      const deltas: Array<Record<string, unknown>> = [];
      await assert.rejects(
        p.runTurn('a', request({ model: 'gemini-carbon', tools }), item => deltas.push(item), { incrementalOutput }),
        (error: unknown): boolean => { const e: Error & { code?: unknown; status?: unknown; unverifiedOutput?: unknown; partialResult?: unknown } = error as Error & { code?: unknown; status?: unknown; unverifiedOutput?: unknown; partialResult?: unknown }; return e.code === 'MODEL_DOWNGRADE_REJECTED' && e.status === 502 && e.unverifiedOutput === true && e.partialResult === undefined; },
      );
      assert.deepEqual(deltas.filter(d => d.content || d.call), []);
    }
  }
  // Delayed attribution withholds incremental text until Carbon attribution arrives.
  const stages: string[] = [];
  const deltas: Array<Record<string, unknown>> = [];
  const delayed = fixture([], {
    openTurn: () => ({
      events: asyncFromSync({ *[Symbol.iterator]() {
        yield event(frame('hello ', { mode: 8, attribution: null, complete: false }));
        stages.push(deltas.filter(d => d.content).map(d => d.content).join(''));
        yield event(frame('hello world', { mode: 8, attribution: 'Used 4 Carbon Medium model', thinking: 4, complete: true }));
        yield end();
      } }),
      cancel() {},
    }),
  });
  const ok = await delayed.p.runTurn('a', request({ model: 'gemini-carbon' }), item => deltas.push(item), { incrementalOutput: true });
  assert.deepEqual(stages, ['']);
  assert.equal(ok.content, 'hello world');
  assert.equal(deltas.filter(d => d.content).map(d => d.content).join(''), 'hello world');
});

void test('gemini-hydrogen enforces field 30 Hydrogen attribution across buffered, incremental and error paths', async () => {
  for (const attribution of ['Used 4 Helium High model', 'Used 4 Helium model', 'Used 4 Hydrogen High model', 'Used 4 Hydrogen model']) {
    const deltas: Array<Record<string, unknown>> = [];
    const { p } = fixture([event(frame('ok', { mode: 1, attribution })), end()]);
    const result = await p.runTurn('a', request({ model: 'gemini-hydrogen' }), item => deltas.push(item), { incrementalOutput: true });
    assert.equal(result.model, 'gemini-helium');
    assert.equal(result.attribution, attribution);
    assert.equal(deltas.filter(d => d.content).map(d => d.content).join(''), 'ok');
  }
  for (const attribution of ['Used 3.5 Flash model', 'Used 3.5 Flash Thinking model', null, '']) {
    for (const incrementalOutput of [false, true]) {
      let secondFrameRead = false;
      const { p, state } = fixture([], {
        openTurn: () => ({
          events: asyncFromSync({ *[Symbol.iterator]() {
            yield event(frame('LEAKED_TEXT\n' + fence, { mode: 1, attribution, complete: true }));
            if (attribution && !/\bhydrogen\b/i.test(attribution)) secondFrameRead = true;
            yield end();
          } }),
          cancel() { state.cancelled++; },
        }),
      });
      const deltas: Array<Record<string, unknown>> = [];
      await assert.rejects(
        p.runTurn('a', request({ model: 'gemini-hydrogen', tools }), item => deltas.push(item), { incrementalOutput }),
        (error: unknown): boolean => { const e: Error & { code?: unknown; status?: unknown; unverifiedOutput?: unknown; partialResult?: unknown } = error as Error & { code?: unknown; status?: unknown; unverifiedOutput?: unknown; partialResult?: unknown }; return e.code === 'MODEL_DOWNGRADE_REJECTED' && e.status === 502 && e.unverifiedOutput === true && e.partialResult === undefined; },
      );
      assert.equal(secondFrameRead, false);
      assert.deepEqual(deltas.filter(d => d.content || d.call), []);
    }
  }
  // Delayed attribution withholds incremental text until Hydrogen attribution arrives.
  const stages: string[] = [];
  const delayed = fixture([], {
    openTurn: () => ({
      events: asyncFromSync({ *[Symbol.iterator]() {
        yield event(frame('hello ', { mode: 1, attribution: null, complete: false }));
        stages.push(deltas.filter(d => d.content).map(d => d.content).join(''));
        yield event(frame('hello world', { mode: 1, attribution: 'Used 4 Hydrogen High model', complete: true }));
        yield end();
      } }),
      cancel() {},
    }),
  });
  const deltas: Array<Record<string, unknown>> = [];
  const ok = await delayed.p.runTurn('a', request({ model: 'gemini-hydrogen' }), item => deltas.push(item), { incrementalOutput: true });
  assert.deepEqual(stages, ['']);
  assert.equal(ok.content, 'hello world');
  assert.equal(deltas.filter(d => d.content).map(d => d.content).join(''), 'hello world');

  // Stream reset before Hydrogen attribution never flushes or attaches partialResult.
  const resetDeltas: Array<Record<string, unknown>> = [];
  const resetFixture = fixture([], {
    openTurn: () => ({
      events: asyncFromSync({ *[Symbol.iterator]() {
        yield event(frame('unverified partial', { mode: 1, attribution: null, complete: false }));
        throw Object.assign(new Error('reset'), { code: 'NATIVE_STREAM_RESET' });
      } }),
      cancel() {},
    }),
  });
  await assert.rejects(
    resetFixture.p.runTurn('a', request({ model: 'gemini-hydrogen' }), item => resetDeltas.push(item), { incrementalOutput: true }),
    (error: unknown): boolean => { const e: Error & { code?: unknown; unverifiedOutput?: unknown; partialResult?: unknown } = error as Error & { code?: unknown; unverifiedOutput?: unknown; partialResult?: unknown }; return e.code === 'NATIVE_STREAM_RESET' && e.unverifiedOutput === true && e.partialResult === undefined; },
  );
  assert.deepEqual(resetDeltas.filter(d => d.content || d.call), []);

  // Duplicate or invalid wire type on field 30 fails with INVALID_NATIVE_RESPONSE.
  const dupAttr = m(1003, m(1, Buffer.concat([m(30, Buffer.from('Used 4 Hydrogen model')), m(30, Buffer.from('Used 4 Hydrogen High model')), v(41, 1), v(9, 1)])));
  await rejects(fixture([event(dupAttr), end()]).p.runTurn('a', request({ model: 'gemini-hydrogen' })), 'INVALID_NATIVE_RESPONSE');
  const badAttrWire = m(1003, m(1, Buffer.concat([v(30, 1), v(41, 1), v(9, 1)])));
  await rejects(fixture([event(badAttrWire), end()]).p.runTurn('a', request({ model: 'gemini-hydrogen' })), 'INVALID_NATIVE_RESPONSE');
});

void test('gemini-hydrogen ignores unresolved legacy thinking heartbeats while failing closed on resolved/text/completed non-Hydrogen frames', async () => {
  const interleavedEvents = () => [
    event(frame(null, { mode: null, attribution: 'Used Legacy model', complete: false })),
    event(frame('', { mode: 0, attribution: 'Used Legacy model', complete: false })),
    event(frame(null, { mode: 1, attribution: 'Used 4 Hydrogen High model', complete: false })),
    event(frame(null, { mode: null, attribution: 'Used Legacy model', complete: false })),
    event(frame('', { mode: 0, attribution: 'Used Legacy model', complete: false })),
    event(frame('hello ', { mode: 1, attribution: 'Used 4 Hydrogen High model', complete: false })),
    event(frame(null, { mode: 0, attribution: 'Used Legacy model', complete: false })),
    event(frame('hello world', { mode: 1, attribution: 'Used 4 Hydrogen High model', complete: true })),
    event(frame(null, { mode: null, attribution: 'Used Legacy model', complete: false })),
    event(frame(null, { mode: 0, attribution: 'Used Legacy model', complete: false })),
    end(),
  ];
  for (const incrementalOutput of [false, true]) {
    const deltas: Array<Record<string, unknown>> = [];
    const { p } = fixture(interleavedEvents());
    const result = await p.runTurn('a', request({ model: 'gemini-hydrogen' }), item => deltas.push(item), { incrementalOutput });
    assert.equal(result.content, 'hello world');
    assert.equal(result.resolvedModeCategory, 1);
    assert.equal(result.attribution, 'Used 4 Hydrogen High model');
    assert.equal(deltas.filter(d => d.content).map(d => d.content).join(''), 'hello world');
  }

  {
    const { p } = fixture([
      event(frame(null, { mode: 0, attribution: 'Used Legacy model', complete: false })),
      event(frame('ok', { mode: 6, attribution: null, complete: true })),
      end(),
    ]);
    const result = await p.runTurn('a', request({ model: 'gemini-flash-lite' }));
    assert.equal(result.content, 'ok');
    assert.equal(result.resolvedModeCategory, 6);
    assert.equal(result.attribution, undefined);
  }
  {
    const { p } = fixture([
      event(frame(null, { mode: 0, attribution: 'Used Legacy model', complete: false })),
      event(frame('ok', { mode: 3, attribution: 'Used 4 Neon High model', complete: true })),
      end(),
    ]);
    const result = await p.runTurn('a', request({ model: 'gemini-neon' }));
    assert.equal(result.content, 'ok');
    assert.equal(result.resolvedModeCategory, 3);
    assert.equal(result.attribution, 'Used 4 Neon High model');
  }

  for (const incrementalOutput of [false, true]) {
    const deltas: Array<Record<string, unknown>> = [];
    const { p } = fixture([
      event(frame(null, { mode: null, attribution: 'Used Legacy model', complete: false })),
      event(frame('', { mode: 0, attribution: 'Used Legacy model', complete: false })),
      end(),
    ]);
    await rejects(p.runTurn('a', request({ model: 'gemini-hydrogen' }), item => deltas.push(item), { incrementalOutput }), 'INCOMPLETE_NATIVE_RESPONSE');
    assert.deepEqual(deltas.filter(d => d.content || d.call), []);
  }

  await rejects(
    fixture([
      event(frame(null, { mode: 1, attribution: 'Used 4 Hydrogen High model', complete: false })),
      event(frame('ok', { mode: 0, attribution: 'Used 4 Hydrogen High model', complete: true })),
      end(),
    ]).p.runTurn('a', request({ model: 'gemini-hydrogen' })),
    'MISSING_NATIVE_MODE_EVIDENCE',
  );

  for (const badEvents of [
    [event(frame('LEAKED', { mode: null, attribution: 'Used Legacy model', complete: false })), end()],
    [event(frame(null, { mode: null, attribution: 'Used Legacy model', complete: true })), end()],
    [event(frame(null, { mode: 1, attribution: 'Used Legacy model', complete: false })), end()],
    [
      event(frame(null, { mode: null, attribution: 'Used Legacy model', complete: false })),
      event(frame('LEAKED', { mode: 1, attribution: null, complete: true })),
      end(),
    ],
  ]) {
    for (const incrementalOutput of [false, true]) {
      const deltas: Array<Record<string, unknown>> = [];
      const { p } = fixture(badEvents);
      await assert.rejects(
        p.runTurn('a', request({ model: 'gemini-hydrogen' }), item => deltas.push(item), { incrementalOutput }),
        (error: unknown): boolean => { const e: Error & { code?: unknown; status?: unknown; unverifiedOutput?: unknown; partialResult?: unknown } = error as Error & { code?: unknown; status?: unknown; unverifiedOutput?: unknown; partialResult?: unknown }; return e.code === 'MODEL_DOWNGRADE_REJECTED' && e.status === 502 && e.unverifiedOutput === true && e.partialResult === undefined; },
      );
      assert.deepEqual(deltas.filter(d => d.content || d.call), []);
    }
  }

  for (const incrementalOutput of [false, true]) {
    const deltas: Array<Record<string, unknown>> = [];
    const { p } = fixture([
      event(frame('hello ', { mode: 1, attribution: 'Used 4 Hydrogen High model', complete: false })),
      event(frame('hello world', { mode: 1, attribution: 'Used 3.5 Flash model', complete: true })),
      end(),
    ]);
    await assert.rejects(
      p.runTurn('a', request({ model: 'gemini-hydrogen' }), item => deltas.push(item), { incrementalOutput }),
      (error: unknown): boolean => { const e: Error & { code?: unknown; status?: unknown; unverifiedOutput?: unknown; partialResult?: unknown } = error as Error & { code?: unknown; status?: unknown; unverifiedOutput?: unknown; partialResult?: unknown }; return e.code === 'MODEL_DOWNGRADE_REJECTED' && e.status === 502 && e.unverifiedOutput === true && e.partialResult === undefined; },
    );
    const emitted = deltas.filter(d => d.content).map(d => d.content).join('');
    assert.equal(emitted.includes('world'), false);
    if (!incrementalOutput) assert.equal(emitted, '');
  }
});

void test('F7: GrpcMessageReader assembles fragmented, zero-length, and 1 MiB frames in linear O(n) time without quadratic copies', async () => {
  const { GrpcMessageReader, frameGrpcMessage } = await import('../robin-current.ts');
  const reader = new GrpcMessageReader();
  const emptyFrame = frameGrpcMessage(Buffer.alloc(0));
  const smallPayload = Buffer.from('hello-grpc-world');
  const smallFrame = frameGrpcMessage(smallPayload);
  // Feed 1 byte at a time across header + empty + payload boundaries.
  const combined = Buffer.concat([emptyFrame, smallFrame]);
  const out: Buffer[] = [];
  for (let i = 0; i < combined.length; i++) {
    out.push(...reader.push(combined.subarray(i, i + 1)));
  }
  reader.finish();
  assert.equal(out.length, 2);
  assert.equal((out[0] as Buffer).length, 0);
  assert.deepEqual(out[1] as Buffer, smallPayload);

  // 1 MiB frame split into 16 KiB HTTP/2 DATA chunks: must stay O(n) and exact.
  const bigPayload = Buffer.alloc(1024 * 1024, 0x61);
  const bigFramed = frameGrpcMessage(bigPayload);
  const perfReader = new GrpcMessageReader();
  const started = performance.now();
  const bigOut: Buffer[] = [];
  for (let off = 0; off < bigFramed.length; off += 16384) {
    bigOut.push(...perfReader.push(bigFramed.subarray(off, Math.min(off + 16384, bigFramed.length))));
  }
  perfReader.finish();
  const elapsedMs = performance.now() - started;
  assert.equal(bigOut.length, 1);
  const firstBigFrame: Buffer = bigOut[0] as Buffer;
  assert.equal(firstBigFrame.length, bigPayload.length);
  assert.equal(firstBigFrame[0], 0x61);
  assert.equal(firstBigFrame[bigPayload.length - 1], 0x61);
  assert.ok(elapsedMs < 200, `expected linear O(n) 1 MiB frame assembly, took ${elapsedMs.toFixed(2)}ms`);

  // Error boundaries remain intact: compressed flag, budget overflow, truncated stream.
  const badComp = new GrpcMessageReader();
  assert.throws(() => badComp.push(Buffer.from([2, 0, 0, 0, 1, 0x41])), /Invalid gRPC frame flag/);
  const smallBudget = new GrpcMessageReader({ maxBytes: 8 });
  assert.throws(() => smallBudget.push(frameGrpcMessage(Buffer.alloc(9))), RangeError);
  const trunc = new GrpcMessageReader();
  trunc.push(bigFramed.subarray(0, 12));
  assert.throws(() => { trunc.finish(); }, /Truncated/);

  // Buffer ownership: caller mutating/reusing the same scratch buffer between push() calls
  // must never corrupt buffered fragments or returned frames (AB must not become BB).
  const scratchReader = new GrpcMessageReader();
  const scratch = Buffer.alloc(1);
  for (const byte of [0, 0, 0, 0, 2, 0x41, 0x42]) {
    scratch[0] = byte;
    const emitted = scratchReader.push(scratch);
    if (emitted.length) {
      scratch[0] = 0x5a;
      assert.equal((emitted[0] as Buffer).toString('utf8'), 'AB');
    }
  }
  scratchReader.finish();
  const singleScratch = Buffer.from([0, 0, 0, 0, 2, 0x43, 0x44]);
  const singleReader = new GrpcMessageReader();
  const singleOut = singleReader.push(singleScratch);
  singleScratch.fill(0x5a);
  assert.equal(singleOut.length, 1);
  assert.equal((singleOut[0] as Buffer).toString('utf8'), 'CD');

  // Direct runTurn() callers that mutate a normalized body must not reuse stale CANONICAL_BUILT.
  const { normalizeChatRequest } = await import('../../src/openai-contract.ts');
  const seenPrompts: string[] = [];
  const mutFixture = fixture([], {
    openTurn: (_token: string, opts: Record<string, unknown>) => {
      const messages: Array<{ content: string }> = opts.messages as Array<{ content: string }>;
      seenPrompts.push(messages.map((msg: { content: string }): string => msg.content).join('\n'));
      return {
        events: asyncFromSync({ *[Symbol.iterator]() {
          yield event(frame('ok', { mode: 3, attribution: 'Used 4 Neon High model', complete: true }));
          yield end();
        } }),
        cancel() {},
      };
    },
  });
  const normalized = normalizeChatRequest({
    model: 'gemini-neon',
    messages: [{ role: 'user', content: 'original-marker' }],
    tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
    parallel_tool_calls: true,
  });
  (normalized.messages[0] as { content: string }).content = 'mutated-marker';
  normalized.parallel_tool_calls = false;
  await mutFixture.p.runTurn('a', normalized);
  assert.equal(seenPrompts.length, 1);
  assert.match(seenPrompts[0] as string, /mutated-marker/);
  assert.doesNotMatch(seenPrompts[0] as string, /original-marker/);
});

void test('Batch 3A: incremental preCallContent scales linearly across 800 deferred frames, isolates bad quota metadata, and flat protobuf encoding is byte-identical', async () => {
  // 1. 800 incremental frames with deferToolCalls: true + trailing tool call + post-call text.
  const toolDef = [{
    type: 'function',
    function: { name: 'ping', parameters: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] } },
  }];
  let acc = '';
  const frames800: NativeTurnEvent[] = [];
  for (let i = 0; i < 800; i++) {
    acc += `line ${String(i)} content\n`;
    frames800.push(event(frame(acc, { id: 'resp-800', mode: 3, attribution: 'Used 4 Neon High model', complete: false })));
  }
  const preCallExpected = acc;
  const withCall = acc + '```tool_call\n{"name":"ping","arguments":{"n":7}}\n```\nAfter call text.';
  // Attach malformed quota metadata (field 20 with invalid wire type 0) on the final frame:
  // single-pass frameInfo() must isolate the bad quota without failing the response.
  const finalFrameWithBadQuota = m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([m(1, Buffer.from('resp-800')), m(2, m(1, Buffer.from(withCall)))])),
    v(9, 1),
    v(20, 99), // invalid quota wire type (expected 2)
    m(30, Buffer.from('Used 4 Neon High model')),
    v(41, 3),
    v(42, 2),
  ])));
  frames800.push(event(finalFrameWithBadQuota));
  frames800.push(end());

  const deltas: Array<Record<string, unknown>> = [];
  let textDuringStreamBeforeEnd: string | null = null;
  const f800 = fixture([], {
    openTurn: () => ({
      cancel() {},
      events: asyncFromSync((function* () {
        for (const ev of frames800) {
          if (ev.type === 'end') {
            textDuringStreamBeforeEnd = deltas.map(d => typeof d.content === 'string' ? d.content : '').join('');
          }
          yield ev;
        }
      })()),
    }),
  });
  const res = await f800.p.runTurn(
    'a',
    { model: 'gemini-neon', messages: [{ role: 'user', content: 'stream long' }], tools: toolDef },
    ev => { deltas.push(ev); },
    { incrementalOutput: true, deferToolCalls: true },
  );
  assert.equal(res.calls.length, 1);
  assert.equal(res.calls[0]?.function.name, 'ping');
  assert.equal(res.content, preCallExpected + '\nAfter call text.');
  assert.equal(res.quotaObservation, undefined, 'malformed quota metadata must stay isolated and never fail turn');
  // Verify post-call text and tool call were held until final flush (never leaked mid-stream).
  assert.equal(textDuringStreamBeforeEnd, preCallExpected);
  assert.equal(deltas.filter(d => d.call).length, 1);

  // 1b. Same-id rebase and pre-commit reset keep livePreCallContent consistent with deferToolCalls: true.
  const rebaseFrames = [
    event(frame('Pre-reset draft\n', { id: 'resp-r', mode: 3, attribution: 'Used 4 Neon High model', complete: false })),
    // Pre-commit same-id reset (getOutputCommitState reports 0 publishedBytes -> clears livePreCallContent).
    event(frame('Committed intro.\n```tool_call\n{"name":"ping","arguments":{"n":1}}\n```\nDraft tail', { id: 'resp-r', mode: 3, attribution: 'Used 4 Neon High model', complete: false })),
    // Same-id rebase after Committed intro is committed: revises tool call argument to n=2.
    event(frame('Committed intro.\n```tool_call\n{"name":"ping","arguments":{"n":2}}\n```\nFinal tail', { id: 'resp-r', mode: 3, attribution: 'Used 4 Neon High model', complete: true })),
    end(),
  ];
  let committedBytes = 0;
  const fRebase = fixture(rebaseFrames);
  const rebaseRes = await fRebase.p.runTurn(
    'a',
    { model: 'gemini-neon', messages: [{ role: 'user', content: 'rebase preCallContent' }], tools: toolDef },
    (ev: Record<string, unknown>) => {
      const content: unknown = ev.content;
      if (typeof content === 'string' && content.includes('Committed intro.')) committedBytes += Buffer.byteLength(content);
    },
    { incrementalOutput: true, deferToolCalls: true, getOutputCommitState: () => ({ publishedBytes: committedBytes, toolCallCount: 0 }) },
  );
  assert.equal(rebaseRes.calls.length, 1);
  assert.equal((JSON.parse(rebaseRes.calls[0]?.function.arguments as string) as { n?: unknown }).n, 2);
  assert.equal(rebaseRes.content, 'Committed intro.\n\nFinal tail');

  // 2. Byte-for-byte golden check for flat buildConsumerToolInitial vs parse(base)-rewrite reference.
  const { buildConsumerToolInitial } = await import('../consumer-tool-codec.ts');
  const { buildClientGenerate } = await import('../robin-current.ts');
  const { parse } = await import('../protobuf.ts');
  const fixedMeta = {
    clientType: 21,
    languageCode: 'en',
    interfaceLanguageCode: 'en',
    clientVersion: '1.135.1.1291',
    clientInstanceId: '00000000-0000-4000-8000-000000000000',
    triggerType: 1,
    uiSource: 1,
  };
  for (const allowNativeTools of [false, true]) {
    const flatWire = buildConsumerToolInitial({
      userText: 'Golden wire test',
      systemText: 'Sys',
      allowNativeTools,
      clientMetadata: fixedMeta,
      temporaryChat: true,
      modeCategory: 3,
      thinkingLevel: 2,
    });
    const baseDefault = buildClientGenerate({
      userText: 'Golden wire test',
      systemText: 'Sys',
      clientMetadata: fixedMeta,
      temporaryChat: true,
      smartModelSelection: false,
    });
    const expectedTemplate = Buffer.concat([
      ...parse(baseDefault).map(fld => fld.number === 15 ? v(15, allowNativeTools ? 0 : 1) : fld.raw),
      v(47, 3),
      v(48, 2),
    ]);
    // Extract actual template from flatWire: field 1000 -> field 1001 -> field 1.
    const outer1000: Buffer = (parse(flatWire).find(f => f.number === 1000) as ProtoField).payload;
    const inner1001: Buffer = (parse(outer1000).find(f => f.number === 1001) as ProtoField).payload;
    const actualTemplate: Buffer = (parse(inner1001).find(f => f.number === 1) as ProtoField).payload;
    assert.deepEqual(actualTemplate, expectedTemplate, `flat protobuf wire mismatch for allowNativeTools=${String(allowNativeTools)}`);
  }
});

void test('native attachments encode Robin FileType per media kind', async () => {
  const { buildClientGenerate } = await import('../robin-current.ts');
  const { parse } = await import('../protobuf.ts');
  const requireField = (fields: ProtoField[], number: number): ProtoField => {
    const found = fields.find((field) => field.number === number);
    assert.ok(found, `missing protobuf field ${String(number)}`);
    return found;
  };
  const cg = buildClientGenerate({
    userText: 'media types',
    images: [
      { blobId: 'blob-img', mimeType: 'image/png' },
      { blobId: 'blob-vid', mimeType: 'video/mp4' },
      { blobId: 'blob-aud', mimeType: 'audio/wav' },
      { blobId: 'blob-pdf', mimeType: 'application/pdf' },
    ],
  });
  const query = parse(requireField(parse(cg), 1).payload);
  const decoded = query
    .filter((field) => field.number === 3)
    .map((field) => {
      const attachment = parse(field.payload);
      const blob = parse(requireField(attachment, 1).payload);
      return {
        name: requireField(attachment, 2).payload.toString('utf8'),
        fileType: requireField(blob, 2).payload[0],
        mimeType: requireField(blob, 3).payload.toString('utf8'),
      };
    });
  assert.deepEqual(decoded, [
    { name: 'image-1.png', fileType: 1, mimeType: 'image/png' },
    { name: 'video-2.mp4', fileType: 2, mimeType: 'video/mp4' },
    { name: 'audio-3.wav', fileType: 4, mimeType: 'audio/wav' },
    { name: 'document-4.pdf', fileType: 11, mimeType: 'application/pdf' },
  ]);
});
