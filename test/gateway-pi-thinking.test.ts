import test from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { NativeDirectProvider } from '../src/native-provider.ts';
import { normalizeChatRequest, normalizeResponsesRequest } from '../src/openai-contract.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { fixture } from './gateway-fixture.ts';
import type { ApiErrorBody } from "./gateway-fixture-types.ts";
import { asParam } from "./gateway-fixture-types.ts";
import { asyncFromSync, must, runAsync } from './strict-helpers.ts';

const user = { role: 'user' as const, content: 'Reply OK.' };
void test('PI high and xhigh stay on normal extended thinking, never async Deep Think', async t => {
  const f = await fixture({ turns: ['OK', 'OK'], allowFailover: false }); t.after(() => f.close());
  for (const model of ['gemini-argon', 'gemini-hydrogen']) {
    const r = await f.api('/v1/chat/completions', { method: 'POST', body: { model, messages: [user], reasoning_effort: 'high', max_completion_tokens: 16000 } });
    assert.equal(r.status, 200); assert.equal(must(((await r.json()) as { choices: { message: { content: string } }[] }).choices[0]).message.content, 'OK');
    assert.equal(must(f.seen.at(-1)).thinkingLevel, 2);
    assert.equal(must(f.seen.at(-1)).modeCategory, model === 'gemini-argon' ? 3 : 1);
    assert.equal(r.headers.get('x-requested-thinking-level'), '2');
  }
  assert.equal(normalizeChatRequest({ messages: [user], reasoning_effort: 'xhigh' }).thinking_level, 2);
  assert.equal(normalizeResponsesRequest({ input: 'Reply OK.', reasoning: { effort: 'high', summary: 'auto' } }).body.thinking_level, 2);
  const before = f.seen.length;
  const r = await f.api('/v1/chat/completions', { method: 'POST', body: { messages: [user], thinking_level: 3 } });
  assert.equal(r.status, 422); assert.equal(((await r.json()) as ApiErrorBody).error.code, 'NATIVE_DEEP_THINK_UNSUPPORTED'); assert.equal(f.seen.length, before);
});

void test('gRPC success without model completion cannot release text or calls', async () => {
  const bytes = m(1003, m(1, Buffer.concat([m(1, m(2, m(1, Buffer.from('Only partial text')))), m(30, Buffer.from('Used 4 Neon High model')), v(9, 0), v(41, 3), v(42, 2)])));
  const provider = new NativeDirectProvider({ getValidAccessToken: () => runAsync(() => 'synthetic-access') }, { openTurn: () => ({ events: { [Symbol.asyncIterator]() { return asyncFromSync((function* () { yield { type: 'frame', bytes }; yield { type: 'end', httpStatus: 200, grpcStatus: 0 }; })()); } }, cancel() {} }) });
  let outputs = 0;
  await assert.rejects(provider.runTurn('synthetic', { messages: [user] }, () => outputs++), { code: 'INCOMPLETE_NATIVE_RESPONSE' });
  assert.equal(outputs, 0);
});

// The async placeholder detector is a terminal diagnosis, not a pre-output hard
// rejection: incremental text may already exist, so the turn ends as explicit
// incomplete JSON (finish_reason:null) — never a normal completion. The held
// short fragment is replaced once internally; the SDK itself does not retry.
void test('unsupported async result is explicit incomplete output and never retried by the OpenAI client', async t => {
  const stub = "I'm on it. Responses with Deep Think can take some time, so check back in a bit.\n\n http://googleusercontent.com/agentic_processing_chip/0";
  const f = await fixture({ turns: [stub, stub, 'Must not run'], allowFailover: false }); t.after(() => f.close());
  const client = new OpenAI({ baseURL: f.base + '/v1', apiKey: f.key.key, maxRetries: 2, timeout: 5000 });
  const { data, response } = await client.chat.completions.create({ model: 'gemini-hydrogen', messages: [user], reasoning_effort: 'high' }).withResponse();
  assert.equal(response.status, 200); assert.equal(response.headers.get('x-gemini-incomplete'), 'true');
  const incompleteBody = asParam<{ status: string; choices: { finish_reason: string | null }[]; error: { code: string }; incomplete_details: { code: string } }>(data);
  assert.equal(incompleteBody.status, 'incomplete'); assert.equal(must(incompleteBody.choices[0]).finish_reason, null);
  assert.equal(incompleteBody.error.code, 'NATIVE_ASYNC_RESPONSE_UNSUPPORTED'); assert.equal(incompleteBody.incomplete_details.code, 'NATIVE_ASYNC_RESPONSE_UNSUPPORTED');
  assert.equal(JSON.stringify(data).includes('Must not run'), false);
  assert.equal(f.seen.length, 2); // one internal short-output replacement, zero SDK retries
});

void test('schema annotations are ignored without erasing identically named tool properties', () => {
  const names = ['title', 'format', 'default', 'examples', '$schema'];
  const properties = Object.fromEntries(names.map(name => [name, { type: 'string', title: 'ignored annotation', format: 'ignored hint' }]));
  const tool = { type: 'function', function: { name: 'fixture', parameters: { type: 'object', title: 'ignored root', properties, required: names, additionalProperties: false } } };
  const body = normalizeChatRequest({ messages: [user], tools: [tool] });
  assert.deepEqual(Object.keys((body.tools[0] as { function: { parameters: { properties: Record<string, unknown> } } }).function.parameters.properties), names);
  for (const schema of Object.values((body.tools[0] as { function: { parameters: { properties: Record<string, unknown> } } }).function.parameters.properties)) assert.deepEqual(schema, { type: 'string' });
  assert.deepEqual(normalizeChatRequest(body), body);
});

void test('zero-output stream resets end as terminal GENERATION_FAILED and SDK retries are explicitly disabled', async t => {
  const failure = Object.assign(new Error('synthetic stream reset'), { code: 'NATIVE_STREAM_RESET' });
  const f = await fixture({ turns: [failure], allowFailover: false }); t.after(() => f.close());
  const client = new OpenAI({ baseURL: f.base + '/v1', apiKey: f.key.key, maxRetries: 2, timeout: 5000 });
  await assert.rejects(client.chat.completions.create({ model: 'gemini-hydrogen', messages: [user], reasoning_effort: 'high' }), e => {
    const sdkError = e as { status?: unknown; code?: unknown; type?: unknown; error?: { upstream_code?: unknown; upstream_status?: unknown; client_action?: unknown }; headers?: { get(name: string): string | null } };
    return sdkError.status === 422 && sdkError.code === 'GENERATION_FAILED' && sdkError.type === 'server_error' && sdkError.error?.upstream_code === 'NATIVE_STREAM_RESET' &&
    sdkError.error.upstream_status === 502 && sdkError.error.client_action === 'stop_turn' && sdkError.headers?.get('x-should-retry') === 'false';
  });
  assert.equal(f.seen.length, 1);
});
