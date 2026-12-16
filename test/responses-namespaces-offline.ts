// NEW dedicated offline probe. Run directly; no legacy suite, hooks, network or credentials.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { normalizeResponsesRequest, normalizeChatRequest, buildCanonicalPrompt, writeResponsesResponse, type ProviderResult } from '../src/openai-contract.ts';
import { RESPONSE_TOOL_IDENTITIES as ID, type ResponsesToolIdentity } from '../src/responses-tool-namespaces.ts';
import { compileToolPolicy, createToolCallSplitter, validateToolCompletion } from '../src/tool-protocol.ts';
import { createResponseDelivery as createResponseDeliverySource, type DeliveryCall, type DeliveryErrorView, type DeliveryEventView, type DeliveryResultView } from '../src/gateway/response-delivery.ts';
import { NativeDirectProvider } from '../src/native-provider.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { asParam, type ChatStreamEventBody } from './gateway-fixture-types.ts';
import { asyncFromSync, must, parseJson, parseSseJson, runAsync } from './strict-helpers.ts';

// Input: synthetic tool name. Output: Responses function-tool declaration fixture.
const fn = (name = 'echo') => ({ type: 'function', name, description: 'Synthetic echo', strict: true,
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } });
const ns = (name: string, tools: unknown[] = [fn()]) => ({ type: 'namespace', name, description: `Synthetic ${name}`, tools });
const tools = [fn(), ns('alpha'), ns('beta'), fn('ns_0')];
// Normalized request body shape asserted below; symbol-keyed tool identities are read via identitiesOf().
interface NormalizedTool { function: { name: string; parameters?: { title?: string } }; [key: string]: unknown }
interface NormalizedMessage { content?: string; tool_calls?: Array<{ function: { name: string } }>; [key: string]: unknown }
interface NormalizedBody { tools: NormalizedTool[]; tool_choice?: unknown; messages: NormalizedMessage[]; [key: string]: unknown }
const identitiesOf = (value: unknown): Map<string, ResponsesToolIdentity> | undefined => (value as Record<symbol, Map<string, ResponsesToolIdentity> | undefined>)[ID];
// Wrapper: source prompt builder requires extra runtime args the fixture intentionally omits; arity preserved.
const canonicalPrompt = (value: unknown) => (asParam<(body: unknown) => { messages: Array<{ content: string }> }>(buildCanonicalPrompt))(value);
const normalize = (extra: Record<string, unknown> = {}): NormalizedBody =>
  asParam<NormalizedBody>(normalizeResponsesRequest(asParam<Parameters<typeof normalizeResponsesRequest>[0]>({ input: 'synthetic request', tools, ...extra })).body);
const reject = (extra: Record<string, unknown>, code?: string, param?: string) => { assert.throws(() => normalize(extra), (e: unknown) => { const fault = e as { status?: number; code?: string; param?: string | null }; return fault.status === 400 && (!code || fault.code === code) && (param === undefined || fault.param === param); }); };
// Input: normalized body, internal tool name, arguments. Output: parsed caller tool calls from the splitter.
const parse = (body: NormalizedBody, name: string, args: Record<string, unknown> = { value: 'fixture' }) => {
  const splitter = createToolCallSplitter(asParam<Parameters<typeof createToolCallSplitter>[0]>({ policy: compileToolPolicy(asParam<never[]>(body.tools), body.tool_choice) }));
  return [...splitter.push('```tool_call\n' + JSON.stringify({ name, arguments: args }) + '\n```\n'), ...splitter.flush()].filter(e => e.type === 'call').map(e => e.call);
};
interface SinkOutputItem { type?: string; name?: string; namespace?: string; call_id?: string; [key: string]: unknown }
interface SinkResponsePayload { output: SinkOutputItem[]; status?: string; incomplete?: boolean; error?: unknown; incomplete_details?: { code?: string; reason?: string }; [key: string]: unknown }
interface SinkEvent { type?: string; response?: SinkResponsePayload; item?: SinkOutputItem; delta?: string; [key: string]: unknown }
class Sink extends EventEmitter {
  chunks: string[] = []; destroyed = false; writableEnded = false;
  status?: number; headers?: Record<string, string>; incomplete?: boolean;
  writeHead(status: number, headers: Record<string, string>) { this.status = status; this.headers = headers; }
  write(chunk: unknown) { this.chunks.push(String(chunk)); return true; }
  end(chunk?: unknown) { if (chunk) this.write(chunk); this.writableEnded = true; }
  text() { return this.chunks.join(''); }
  events(): SinkEvent[] { return this.text().split('\n').filter(s => s.startsWith('data: ')).map(s => JSON.parse(s.slice(6)) as SinkEvent); }
}
type DeliveryOptions = { route?: string; stream?: boolean; model?: string; [key: string]: unknown };
// Wrapper: source delivery options omit runtime-supported `model`; cast once at this boundary.
function createResponseDelivery(sink: Sink, options: DeliveryOptions): ReturnType<typeof createResponseDeliverySource> {
  return createResponseDeliverySource(asParam<Parameters<typeof createResponseDeliverySource>[0]>(sink),
    asParam<Parameters<typeof createResponseDeliverySource>[1]>(options));
}
const body = normalize();
assert.equal(body.tools.length, 4);
assert.equal(new Set(body.tools.map(t => t.function.name)).size, 4);
assert.equal(must(body.tools[0]).function.name, 'echo');
assert.equal(must(body.tools[3]).function.name, 'ns_0');
assert.equal(identitiesOf(normalizeChatRequest(body)), identitiesOf(body));
const names = body.tools.map(t => t.function.name);
const prompt = must(canonicalPrompt(body).messages[0]).content;
assert.ok(prompt.includes('Synthetic alpha') && prompt.includes('"namespace":"beta"'));
assert.equal(JSON.stringify(body).includes('responseToolIdentities'), false);
const calls = names.map(n => must(parse(body, n)[0]));
assert.throws(() => parse(body, must(names[1]), { value: 7 }), { code: 'TOOL_ARGUMENT_SCHEMA_MISMATCH' });
// Boundary: one cast so the same runtime result satisfies the writer (ProviderResult) and delivery (DeliveryResultView) views.
const result = asParam<ProviderResult & DeliveryResultView>({ id: 'chatcmpl-synthetic', model: 'gemini-argon', content: '', calls, [ID]: identitiesOf(body) });
const expected = [{ name: 'echo' }, { namespace: 'alpha', name: 'echo' }, { namespace: 'beta', name: 'echo' }, { name: 'ns_0' }];
type IdentityOutputItem = { type?: string; name?: string; namespace?: string };
const identities = (output: IdentityOutputItem[]) => output.filter(i => i.type === 'function_call').map(({ name, namespace }) => ({ ...(namespace === undefined ? {} : { namespace }), name }));
for (const stream of [false, true]) {
  const sink = new Sink(); writeResponsesResponse(sink, result, { stream });
  assert.deepEqual(identities(stream ? must(must(sink.events().at(-1)).response).output : parseJson<SinkResponsePayload>(sink.text()).output), expected);
  if (stream) for (const type of ['response.output_item.added', 'response.output_item.done']) assert.deepEqual(identities(sink.events().filter(e => e.type === type).map(e => must(e.item))), expected);
}
for (const stream of [false, true]) {
  const sink = new Sink(), delivery = createResponseDelivery(sink, { route: 'responses', stream, model: result.model });
  for (const call of calls) await delivery.accept({ call: asParam<DeliveryCall>(call), response: result });
  await delivery.complete(result);
  assert.deepEqual(identities(stream ? must(must(sink.events().at(-1)).response).output : parseJson<SinkResponsePayload>(sink.text()).output), expected);
}
// Replay the actual output, retaining linkage and current-name collisions.
const sink = new Sink(); writeResponsesResponse(sink, result);
const output = parseJson<SinkResponsePayload>(sink.text()).output;
const replay = [...output, ...output.map(i => ({ type: 'function_call_output', call_id: i.call_id, output: 'fixture result' })), { role: 'user', content: 'continue' }];
assert.deepEqual(must(must(normalize({ input: replay }).messages[0]).tool_calls).map(c => c.function.name), names);
const historical = normalize({ tools: [], tool_choice: 'none', input: replay });
assert.equal(historical.tools.length, 0);
assert.ok(must(canonicalPrompt(historical).messages[0]).content.includes('"namespace":"alpha"'));
assert.equal(must(must(historical.messages[0]).tool_calls).length, 4);
const reserveHistory = normalize({ tools: [ns('alpha')], input: [
  { type: 'function_call', call_id: 'old', namespace: null, name: 'ns_0', arguments: '{}' },
  { type: 'function_call_output', call_id: 'old', output: 'old' }, { role: 'user', content: 'next' } ] });
assert.notEqual(must(reserveHistory.tools[0]).function.name, 'ns_0');
reject({ input: replay.filter(i => i.type !== 'function_call_output') }, 'PENDING_TOOL_CALLS');
reject({ input: [{ ...output[1], namespace: '' }, ...replay.slice(4)] });
reject({ input: [{ ...output[1], namespace: {} }, ...replay.slice(4)] });
reject({ input: [{ ...output[1], arguments: '{"x":1,"x":2}' }, ...replay.slice(4)] }, 'INVALID_TOOL_JSON');
reject({ tools: {} }); reject({ tools: null });
reject({ tools: [ns('alpha', [fn(), fn()])] }, 'INVALID_TOOL_DECLARATION');
reject({ tools: [ns('alpha'), ns('alpha')] }, 'INVALID_TOOL_DECLARATION');
reject({ tools: [ns('alpha', [])] }, 'INVALID_TOOL_DECLARATION');
reject({ tools: [{ ...ns('alpha'), tools: {} }] });
reject({ tools: [{ ...ns('alpha'), description: null }] });
reject({ tools: [ns('bad.name')] });
reject({ tools: [ns('alpha', [{ type: 'custom', name: 'echo' }])] }, 'UNSUPPORTED_TOOL_TYPE');
reject({ tools: [ns('alpha', [ns('nested')])] });
reject({ tools: [ns('alpha', [{ ...fn(), parameters: { type: 'nonsense' } }])] }, 'UNSUPPORTED_TOOL_SCHEMA');
reject({ tools: [ns('alpha', [{ ...fn(), strict: 'true' }])] }, 'INVALID_TOOL_DECLARATION');
reject({ tools: [ns('alpha', [{ ...fn(), unexpected: true }])] }, 'UNSUPPORTED_PARAMETER');
assert.equal(normalize({ tools: [ns('alpha', Array.from({ length: 154 }, (_, i) => fn('f' + String(i))))] }).tools.length, 154);
assert.equal(normalize({ tools: [ns('alpha', Array.from({ length: 256 }, (_, i) => fn('f' + String(i))))] }).tools.length, 256);
reject({ tools: [ns('alpha', Array.from({ length: 257 }, (_, i) => fn('f' + String(i))))] }, 'TOOL_SIZE_LIMIT', 'tools.count');
reject({ tools: [{ ...ns('alpha'), description: 'x'.repeat(512 * 1024) }] }, 'TOOL_SIZE_LIMIT', 'tools.bytes');
reject({ native_search: true }, 'NATIVE_SEARCH_TOOL_CONFLICT');
for (const choice of ['auto', 'required', 'none']) assert.equal(normalize({ tool_choice: choice }).tool_choice, choice);
assert.throws(() => parse(normalize({ tool_choice: 'none' }), must(names[1])), { code: 'TOOL_CALL_NOT_ALLOWED' });
assert.throws(() => { validateToolCompletion([], compileToolPolicy(asParam<never[]>(body.tools), 'required')); }, { code: 'TOOL_CHOICE_NOT_SATISFIED' });
const forced = normalize({ tool_choice: { type: 'function', name: 'echo' } });
assert.equal((forced.tool_choice as { function: { name: string } }).function.name, 'echo');
assert.throws(() => parse(forced, must(names[1])), { code: 'TOOL_CHOICE_MISMATCH' });
reject({ tool_choice: { type: 'function', name: names[1] } }, 'UNDECLARED_TOOL');
reject({ tool_choice: { type: 'function', namespace: 'alpha', name: 'echo' } }, 'UNSUPPORTED_PARAMETER');
reject({ tool_choice: { type: 'namespace', name: 'alpha' } }, 'UNSUPPORTED_TOOL_CHOICE');
// Namespace adaptation does not broaden Chat's public schema or schema hints.
assert.throws(() => normalizeChatRequest({ messages: [{ role: 'user', content: 'fixture' }], tools: [ns('alpha')] }), { code: 'UNSUPPORTED_TOOL_TYPE' });
reject({ responseToolIdentities: {} }, 'UNSUPPORTED_PARAMETER');
const annotated = normalize({ tools: [ns('alpha', [{ ...fn(), parameters: { ...fn().parameters, $schema: 'synthetic annotation', title: 'ignored' } }])] });
assert.equal(must(must(annotated.tools[0]).function.parameters).title, undefined);
assert.equal(normalize({ tools: [ns('n'.repeat(64), [fn('f'.repeat(64))])] }).tools.length, 1);
reject({ tools: [ns('n'.repeat(65))] }, 'INVALID_TOOL_DECLARATION');
// Guard the deliberate Chat usable-partial termination and exact 2048-byte gate.
const chatSink = new Sink(), chatDelivery = createResponseDelivery(chatSink, { stream: true, route: 'chat', model: 'gemini-argon' });
await chatDelivery.accept({ content: 'x'.repeat(2047) });
assert.equal(chatDelivery.publishedBytes, 0); assert.equal(chatDelivery.retryableShortfall, true);
await chatDelivery.accept({ content: 'x' }); assert.equal(chatDelivery.publishedBytes, 2048);
await chatDelivery.interrupt({ code: 'NATIVE_STREAM_CLOSED_EARLY', status: 502 });
assert.ok(chatSink.text().endsWith('data: [DONE]\n\n'));
const chatPackets = parseSseJson<ChatStreamEventBody>(chatSink.text());
assert.equal(must(must(must(chatPackets.at(-1)).choices)[0]).finish_reason, 'stop'); assert.equal(must(chatPackets.at(-1)).incomplete, true);
// Provider re-normalizes canonical input: exercise its metadata through JSON,
// incremental SSE and incomplete output without any real transport/auth.
let upstream = 0;
const wireText = names.map(name => '```tool_call\n' + JSON.stringify({ name, arguments: { value: 'fixture' } }) + '\n```\n').join('');
const str = (n: number, s: string) => m(n, Buffer.from(s));
const frame = (complete: boolean) => m(1003, m(1, Buffer.concat([m(1, Buffer.concat([str(1, 'fixture'), m(2, str(1, wireText))])), v(9, complete ? 1 : 0), str(30, 'Used 4 Neon High model'), v(41, 3), v(42, 2)])));
for (const incrementalOutput of [false, true]) for (const incomplete of [false, true]) {
  if (!incrementalOutput && incomplete) continue;
  const provider = asParam<{ runTurn: (account: string, body: unknown, onDelta: (event: unknown) => Promise<void>, options: { incrementalOutput: boolean }) => Promise<DeliveryResultView> }>(new NativeDirectProvider(asParam<ConstructorParameters<typeof NativeDirectProvider>[0]>({ getValidAccessToken: () => runAsync(() => 'synthetic') }), asParam<ConstructorParameters<typeof NativeDirectProvider>[1]>({ timeoutMs: 1000, openTurn: () => {
    upstream++; return { cancel() {}, events: { [Symbol.asyncIterator]() { return asyncFromSync((function* () {
      yield { type: 'frame', bytes: frame(!incomplete) };
      if (incomplete) throw Object.assign(Error('synthetic EOF'), { code: 'NATIVE_STREAM_CLOSED_EARLY' });
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })()); } } };
  } })));
  const target = new Sink(), delivery = createResponseDelivery(target, { route: 'responses', stream: incrementalOutput, model: result.model });
  try { const out = await provider.runTurn('synthetic', body, (event) => delivery.accept(event as DeliveryEventView), { incrementalOutput }); await delivery.complete(out); assert.equal(incomplete, false); }
  catch (error) { assert.equal(incomplete, true); assert.equal((error as { code?: string }).code, 'NATIVE_STREAM_CLOSED_EARLY'); await delivery.interrupt(error as DeliveryErrorView); }
  const final = incrementalOutput ? must(must(target.events().at(-1)).response) : JSON.parse(target.text()) as SinkResponsePayload;
  assert.deepEqual(identities(final.output), expected);
  assert.equal(final.status, 'completed');
  if (incomplete) { assert.equal(final.incomplete, true); assert.equal(final.error, null); assert.equal(must(final.incomplete_details).code, 'NATIVE_STREAM_CLOSED_EARLY'); assert.equal(target.incomplete, true); }
}
assert.equal(upstream, 3);
// F4: /v1/responses stream:true + text.format + namespace tool call must preserve
// { namespace, name } on every SSE event instead of leaking internal alias ns_0.
const structuredNsBody = normalize({ text: { format: { type: 'json_object' } }, stream: true });
const structuredNsWire = '```tool_call\n' + JSON.stringify({ name: must(names[1]), arguments: { value: 'structured-sse' } }) + '\n```\n';
const structuredFrame = m(1003, m(1, Buffer.concat([m(1, Buffer.concat([str(1, 'structured-ns'), m(2, str(1, structuredNsWire))])), v(9, 1), str(30, 'Used 4 Neon High model'), v(41, 3), v(42, 2)])));
for (const stream of [false, true]) {
  const provider = asParam<{ runTurn: (account: string, body: unknown, onDelta: (event: unknown) => Promise<void>, options: { incrementalOutput: boolean }) => Promise<DeliveryResultView> }>(new NativeDirectProvider(asParam<ConstructorParameters<typeof NativeDirectProvider>[0]>({ getValidAccessToken: () => runAsync(() => 'synthetic') }), asParam<ConstructorParameters<typeof NativeDirectProvider>[1]>({ timeoutMs: 1000, openTurn: () => ({
    cancel() {},
    events: { [Symbol.asyncIterator]() { return asyncFromSync((function* () {
      yield { type: 'frame', bytes: structuredFrame };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })()); } },
  }) })));
  const target = new Sink();
  const delivery = createResponseDelivery(target, { route: 'responses', stream, model: result.model });
  const out = await provider.runTurn('synthetic', structuredNsBody, (event) => delivery.accept(event as DeliveryEventView), { incrementalOutput: stream });
  await delivery.complete(out);
  if (stream) {
    const evs = target.events();
    for (const type of ['response.output_item.added', 'response.output_item.done']) {
      assert.deepEqual(identities(evs.filter(e => e.type === type).map(e => must(e.item))), [{ namespace: 'alpha', name: 'echo' }]);
    }
    assert.deepEqual(identities(must(must(evs.at(-1)).response).output), [{ namespace: 'alpha', name: 'echo' }]);
  } else {
    assert.deepEqual(identities(parseJson<SinkResponsePayload>(target.text()).output), [{ namespace: 'alpha', name: 'echo' }]);
  }
}
console.log('PASS: offline namespace collision, history, choice, invalid inputs, provider JSON/SSE/incomplete + structured SSE roundtrips');
