// New bounded protocol regression: no HTTP, credentials, old tests or hooks.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { toResponsesUsage } from '../src/openai-usage.ts';
import { writeChatResponse, writeResponsesResponse } from '../src/openai-contract.ts';
import { createResponseDelivery as createResponseDeliverySource, type DeliveryMeta } from '../src/gateway/response-delivery.ts';
import { RESPONSE_TOOL_IDENTITIES as ID } from '../src/responses-tool-namespaces.ts';
import { asParam } from "./gateway-fixture-types.ts";
import { must, textValue } from './strict-helpers.ts';

// Input: raw SSE text from Sink. Output: typed terminal/event payloads used by assertions below.
interface ResponsesUsagePayload {
  input_tokens: number; output_tokens: number; total_tokens: number; estimated?: boolean;
  input_tokens_details?: { cached_tokens?: number };
  [key: string]: unknown;
}
interface ResponsesOutputItemPayload {
  type?: string; namespace?: string; name?: string;
  content?: Array<{ text?: string }>;
  [key: string]: unknown;
}
interface ResponsesPayload {
  status: string; incomplete?: boolean; parallel_tool_calls?: boolean;
  error: { code?: string } | null;
  incomplete_details?: { reason?: string; code?: string } | null;
  usage: ResponsesUsagePayload;
  output: ResponsesOutputItemPayload[];
  [key: string]: unknown;
}
interface SseEventPayload {
  type: string; sequence_number?: number; incomplete?: boolean;
  response: ResponsesPayload;
  delta?: string;
  [key: string]: unknown;
}
type DeliveryOptions = {
  route?: string; stream?: boolean; model?: string; promptChars?: number; parallelToolCalls?: boolean;
  [key: string]: unknown;
};
// Wrapper: source option types omit runtime-supported `model`; cast once at this boundary, runtime unchanged.
function createResponseDelivery(sink: Sink, options: DeliveryOptions): ReturnType<typeof createResponseDeliverySource> {
  return createResponseDeliverySource(asParam<Parameters<typeof createResponseDeliverySource>[0]>(sink),
    asParam<Parameters<typeof createResponseDeliverySource>[1]>(options));
}
class Sink extends EventEmitter {
  chunks: string[] = []; destroyed = false; writableEnded = false;
  status?: number; headers?: Record<string, string>; incomplete?: boolean;
  writeHead(status: number, headers: Record<string, string>) { this.status = status; this.headers = headers; }
  write(chunk: unknown) { this.chunks.push(String(chunk)); return true; }
  end(chunk?: unknown) { if (chunk) this.write(chunk); this.writableEnded = true; }
  text() { return this.chunks.join(''); }
  events(): SseEventPayload[] { return this.text().split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)) as SseEventPayload); }
}
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, estimated: true };
const mapped = { input_tokens: 10, output_tokens: 5, total_tokens: 15, estimated: true };
const result = { id: 'chatcmpl-offline', model: 'gemini-argon', created: 1, content: 'synthetic text', calls: [], usage };
let cases = 0;
assert.equal(toResponsesUsage(undefined), null); assert.equal(toResponsesUsage(null), null);
assert.deepEqual(toResponsesUsage(usage), mapped);
assert.deepEqual(toResponsesUsage(mapped), mapped);
assert.equal('input_tokens_details' in must(toResponsesUsage(usage)), false, 'unknown detail counts not invented');
assert.deepEqual(must(toResponsesUsage({ ...usage, input_tokens_details: { cached_tokens: 2 } })).input_tokens_details, { cached_tokens: 2 }); cases++;
for (const stream of [false, true]) for (const incomplete of [false, true]) {
  const sink = new Sink();
  writeResponsesResponse(sink, { ...result, incomplete,
    incompleteDetails: incomplete ? { reason: 'upstream_interrupted', code: 'NATIVE_STREAM_CLOSED_EARLY' } : null,
    outputError: incomplete ? { code: 'NATIVE_STREAM_CLOSED_EARLY' } : null }, { stream });
  const payload: ResponsesPayload = stream ? must(sink.events().at(-1)).response : JSON.parse(sink.text()) as ResponsesPayload;
  assert.deepEqual(payload.usage, mapped);
  assert.equal(payload.status, incomplete ? 'incomplete' : 'completed');
  cases++;
}
const chat = new Sink(); writeChatResponse(chat, result);
assert.deepEqual((JSON.parse(chat.text()) as { usage: unknown }).usage, usage); cases++;
for (const stream of [false, true]) {
  const sink = new Sink(), delivery = createResponseDelivery(sink, { route: 'responses', stream, model: result.model, promptChars: 35 });
  if (stream) await delivery.accept({ content: result.content });
  await delivery.complete(result);
  const payload: ResponsesPayload = stream ? must(sink.events().at(-1)).response : JSON.parse(sink.text()) as ResponsesPayload;
  assert.equal(payload.usage.input_tokens, 10); assert.equal(payload.usage.estimated, true);
  assert.equal(payload.usage.total_tokens, payload.usage.input_tokens + payload.usage.output_tokens);
  assert.equal('prompt_tokens' in payload.usage, false);
  cases++;
}
for (const size of [2047, 2048, 3615]) {
  const sink = new Sink(), delivery = createResponseDelivery(sink, { route: 'responses', stream: true, model: result.model, promptChars: 35 });
  await delivery.accept({ content: 'x'.repeat(size) });
  assert.equal(delivery.publishedBytes, size < 2048 ? 0 : size);
  assert.equal(await delivery.interrupt({ code: 'NATIVE_STREAM_CLOSED_EARLY', status: 502 }), true);
  const events = sink.events(), last = must(events.at(-1)), usable = size >= 2048;
  assert.equal(last.type, usable ? 'response.completed' : 'response.incomplete');
  assert.equal(last.response.status, usable ? 'completed' : 'incomplete');
  assert.equal(last.response.incomplete, true);
  if (usable) assert.equal(last.response.error, null, 'qualified response.completed must keep response.error null');
  else assert.equal(must(last.response.error).code, 'NATIVE_STREAM_CLOSED_EARLY');
  assert.equal(must(last.response.incomplete_details).reason, 'upstream_interrupted');
  assert.equal(must(last.response.incomplete_details).code, 'NATIVE_STREAM_CLOSED_EARLY');
  assert.equal(last.response.usage.input_tokens, 10);
  assert.equal(last.response.usage.estimated, true);
  assert.equal(must(must(must(last.response.output[0]).content)[0]).text, 'x'.repeat(size));
  assert.equal(sink.incomplete, true, 'resumption must not retain this as a complete response');
  assert.deepEqual(events.map(e => e.sequence_number), events.map((_, i) => i));
  assert.equal(events.filter(e => e.type === 'response.output_item.done').length, usable ? 1 : 0);
  if (usable) { assert.equal(last.incomplete, true); assert.equal(events.filter(e => e.type === 'response.output_text.done').length, 1); }
  const before = sink.text();
  assert.equal(await delivery.interrupt({ code: 'NATIVE_TURN_TIMEOUT', status: 504 }), false);
  await delivery.complete({ ...result, content: 'x'.repeat(size) });
  assert.equal(sink.text(), before, 'terminal events must not repeat');
  cases++;
}
const empty = new Sink(), emptyDelivery = createResponseDelivery(empty, { route: 'responses', stream: true });
assert.equal(await emptyDelivery.interrupt({ code: 'NATIVE_TURN_TIMEOUT', status: 504 }), false);
assert.equal(empty.text(), ''); cases++;
const toolSink = new Sink(), toolDelivery = createResponseDelivery(toolSink, { route: 'responses', stream: true, model: result.model });
await toolDelivery.accept({ call: { id: 'call_synthetic', type: 'function', function: { name: 'ns_0', arguments: '{"value":"fixture"}' } },
  response: asParam<DeliveryMeta>({ [ID]: new Map([['ns_0', { namespace: 'synthetic', name: 'echo' }]]) }) });
await toolDelivery.interrupt({ code: 'NATIVE_STREAM_CLOSED_EARLY', status: 502 });
const final = must(toolSink.events().at(-1));
assert.equal(final.type, 'response.completed'); assert.equal(final.response.incomplete, true);
assert.equal(final.response.error, null);
assert.equal(must(final.response.incomplete_details).code, 'NATIVE_STREAM_CLOSED_EARLY');
assert.equal(must(final.response.output[0]).namespace, 'synthetic'); assert.equal(must(final.response.output[0]).name, 'echo');
assert.equal(toolSink.events().filter(e => e.type === 'response.output_item.done').length, 1);
cases++;
// Issue #6 regression: short verified postOutputIdleStall (<2048B) emits qualified response.completed with
// response.error: null while ordinary short NATIVE_TURN_TIMEOUT (without postOutputIdleStall) stays response.incomplete.
for (const postOutputIdleStall of [true, false]) {
  const shortSink = new Sink();
  const shortDelivery = createResponseDelivery(shortSink, { route: 'responses', stream: true, model: result.model, promptChars: 35 });
  const shortReply = 'Verified 78-byte answer text delivered before upstream stopped closing stream.';
  await shortDelivery.accept({ content: shortReply });
  assert.equal(shortDelivery.publishedBytes, 0);
  const err = Object.assign(new Error('timeout'), { code: 'NATIVE_TURN_TIMEOUT', status: 504, ...(postOutputIdleStall ? { postOutputIdleStall: true } : {}) });
  assert.equal(await shortDelivery.interrupt(err), true);
  const evs = shortSink.events(), terminal = must(evs.at(-1));
  assert.equal(shortSink.incomplete, true, 'resumption must not retain interrupted turn');
  assert.equal(evs.filter(e => e.type === 'response.completed' || e.type === 'response.incomplete' || e.type === 'response.failed').length, 1);
  assert.equal(terminal.response.incomplete, true);
  assert.equal(must(terminal.response.incomplete_details).reason, 'upstream_interrupted');
  assert.equal(must(terminal.response.incomplete_details).code, 'NATIVE_TURN_TIMEOUT');
  if (postOutputIdleStall) {
    assert.equal(terminal.type, 'response.completed');
    assert.equal(terminal.incomplete, true);
    assert.equal(terminal.response.status, 'completed');
    assert.equal(terminal.response.error, null);
    assert.equal(evs.filter(e => e.type === 'response.output_text.done').length, 1);
    assert.equal(evs.filter(e => e.type === 'response.output_item.done').length, 1);
    const doneIdx = evs.findIndex(e => e.type === 'response.output_item.done');
    assert.ok(doneIdx > 0 && doneIdx < evs.length - 1, 'output_item.done must precede response.completed');
  } else {
    assert.equal(terminal.type, 'response.incomplete');
    assert.equal(terminal.response.status, 'incomplete');
    assert.equal(must(terminal.response.error).code, 'NATIVE_TURN_TIMEOUT');
    assert.equal(evs.filter(e => e.type === 'response.output_item.done').length, 0);
  }
  cases++;
}
// Delivered valid tool call followed by rejected second call (INVALID_TOOL_JSON): completes with error: null and 1 call only.
{
  const partialCallSink = new Sink();
  const partialCallDelivery = createResponseDelivery(partialCallSink, { route: 'responses', stream: true, model: result.model });
  await partialCallDelivery.accept({ call: { id: 'call_ok_1', type: 'function', function: { name: 'echo', arguments: '{"k":"v"}' } } });
  assert.equal(await partialCallDelivery.interrupt({ code: 'INVALID_TOOL_JSON', status: 502 }), true);
  const evs = partialCallSink.events(), terminal = must(evs.at(-1));
  assert.equal(partialCallSink.incomplete, true);
  assert.equal(terminal.type, 'response.completed');
  assert.equal(terminal.incomplete, true);
  assert.equal(terminal.response.status, 'completed');
  assert.equal(terminal.response.error, null);
  assert.equal(must(terminal.response.incomplete_details).code, 'INVALID_TOOL_JSON');
  assert.equal(terminal.response.output.filter(i => i.type === 'function_call').length, 1);
  assert.equal(evs.filter(e => e.type === 'response.function_call_arguments.done').length, 1);
  cases++;
}
for (const parallelToolCalls of [undefined, true, false]) for (const stream of [false, true]) for (const incomplete of [false, true]) {
  const content = 'x'.repeat(2048), sink = new Sink();
  const delivery = createResponseDelivery(sink, { route: 'responses', stream, model: result.model,
    ...(parallelToolCalls === undefined ? {} : { parallelToolCalls }) });
  if (stream) await delivery.accept({ content });
  if (incomplete) await delivery.interrupt({ code: 'NATIVE_STREAM_CLOSED_EARLY', status: 502, partialResult: { ...result, content } });
  else await delivery.complete({ ...result, content });
  const payload: ResponsesPayload = stream ? must(sink.events().at(-1)).response : JSON.parse(sink.text()) as ResponsesPayload;
  assert.equal(payload.parallel_tool_calls, parallelToolCalls ?? true, `parallel tool metadata: stream=${textValue(stream)}, incomplete=${textValue(incomplete)}`);
  if (stream) assert.equal(payload.incomplete === true, incomplete);
  else assert.equal(payload.status, incomplete ? 'incomplete' : 'completed');
  cases++;
}
console.log(`PASS: ${textValue(cases)} offline Responses usage/delivery cases; Chat unchanged, incomplete flag/cache marker retained, zero/short gates preserved`);
