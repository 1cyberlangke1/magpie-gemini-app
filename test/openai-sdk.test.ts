import test from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { NativeDirectProvider, writeChatResponse, writeResponsesResponse } from '../src/native-provider.ts';
import { errorPayload } from '../src/gateway/app.ts';
import { PROMPT_MAX_BYTES, CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from '../src/openai-contract.ts';
import { estimateUsage } from '../src/openai-usage.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { tool, flatTool, user, call, history, invalid, response, events, verified, sdkFixture, normalizeChatRequest, normalizeResponsesRequest, buildCanonicalPrompt } from './openai-contract-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";

for (const stream of [false, true]) {
  test(`official JS SDK Chat ${stream ? 'SSE accumulator' : 'JSON'} text and caller tool-result loops`, async () => {
    const { client } = sdkFixture();
    const create = async (body: Record<string, unknown>) => (stream ? client.chat.completions.stream(body as never).finalChatCompletion() : client.chat.completions.create(body as never)) as Promise<{ model: string; choices: Array<{ message: { content: string | null; tool_calls?: Array<{ id: string }> }; finish_reason: string }> }>;
    const plain = await create({ model: 'gemini-flash-lite', messages: [user] });
    assert.equal(plain.model, 'gemini-flash-lite'); assert.equal(plain.choices[0]!.message.content, 'Hello 世界');
    const asked = await create({ model: 'gemini-argon', messages: [user], tools: [tool], tool_choice: 'required' });
    assert.equal(asked.choices[0]!.finish_reason, 'tool_calls');
    const assistant = asked.choices[0]!.message, toolCall = assistant.tool_calls![0]!;
    const answered = await create({ model: 'gemini-argon', tools: [tool], messages: [user, assistant, { role: 'tool', tool_call_id: toolCall!.id, content: 'SDK_RESULT_1' }] });
    assert.equal(answered.choices[0]!.message.content, 'Based on caller: SDK_RESULT_1');
    const secondCall = await create({ model: 'gemini-argon', messages: [user, assistant, { role: 'tool', tool_call_id: toolCall!.id, content: 'SDK_RESULT_1' }, answered.choices[0]!.message, user], tools: [tool] });
    const secondAssistant = secondCall.choices[0]!.message;
    assert.notEqual(secondAssistant.tool_calls![0]!.id, toolCall!.id);
    const final = await create({ model: 'gemini-argon', tools: [tool], messages: [user, assistant, { role: 'tool', tool_call_id: toolCall!.id, content: 'SDK_RESULT_1' }, answered.choices[0]!.message, user, secondAssistant, { role: 'tool', tool_call_id: secondAssistant.tool_calls![0]!.id, content: 'SDK_RESULT_2' }] });
    assert.equal(final.choices[0]!.message.content, 'Based on caller: SDK_RESULT_2');
  });

  test(`official JS SDK Responses ${stream ? 'SSE accumulator' : 'JSON'} text and caller function-result loops`, async () => {
    const { client, records } = sdkFixture();
    const create = async (body: Record<string, unknown>) => asParam<Promise<{ model: string; output_text: string; output: Array<{ type: string; arguments?: string; call_id?: string; [key: string]: unknown }> }>>((stream ? client.responses.stream(body as never).finalResponse() : client.responses.create(body as never)));
    const plain = await create({ model: 'gemini-flash-lite', instructions: 'preserve instruction', input: 'hello' });
    assert.equal(plain.model, 'gemini-flash-lite'); assert.equal(plain.output_text, 'Hello 世界');
    const asked = await create({ model: 'gemini-argon', instructions: 'preserve instruction', input: [user], tools: [flatTool], tool_choice: { type: 'function', name: 'lookup' } });
    const toolCall = asked.output.find(item => item.type === 'function_call');
    assert.ok(toolCall); assert.equal(toolCall!.arguments, '{"key":"fixture"}');
    const input = [user, ...asked.output, { type: 'function_call_output', call_id: toolCall!.call_id, output: 'SDK_RESULT_1' }];
    const answered = await create({ model: 'gemini-argon', instructions: 'preserve instruction', tools: [flatTool], input });
    assert.equal(answered.output_text, 'Based on caller: SDK_RESULT_1');
    const nextInput = [...input, ...answered.output, user];
    const secondCall = await create({ model: 'gemini-argon', tools: [flatTool], input: nextInput });
    const nextCall = secondCall.output.find(item => item.type === 'function_call');
    const final = await create({ model: 'gemini-argon', tools: [flatTool], input: [...nextInput, ...secondCall.output, { type: 'function_call_output', call_id: nextCall!.call_id, output: 'SDK_RESULT_2' }] });
    assert.equal(final.output_text, 'Based on caller: SDK_RESULT_2');
    assert.equal(records[2]!.instructions, 'preserve instruction');
  });
}

test('only inert SDK metadata is accepted and omitted assistant content canonicalizes to null', () => {
  const messages = [user, { role: 'assistant', tool_calls: [call()], refusal: null, parsed: null }, history[2]];
  assert.deepEqual(normalizeChatRequest({ messages, tools: [tool] }).messages, history);
  for (const key of ['refusal', 'parsed']) invalid(() => normalizeChatRequest({ messages: [{ role: 'assistant', content: 'text', [key]: 'secret' }] }));
  invalid(() => normalizeResponsesRequest({ tools: [flatTool], input: [{ type: 'function_call', name: 'lookup', call_id: 'call_one', arguments: '{"key":"fixture"}', parsed_arguments: {} }, { type: 'function_call_output', call_id: 'call_one', output: 'x' }] }));
  invalid(() => normalizeResponsesRequest({ input: [{ role: 'assistant', content: [{ type: 'output_text', text: 'x', parsed: {} }] }] }));
});

test('aggregate request work is bounded before normalization and non-JSON/cyclic shapes fail safely', () => {
  invalid(() => normalizeChatRequest({ messages: Array(22).fill({ role: 'user', content: 'x'.repeat(200000) }) }), 'REQUEST_TOO_LARGE');
  const cyclic: { type: string; properties: Record<string, unknown> } = { type: 'object', properties: {} }; cyclic.properties.self = cyclic;
  invalid(() => normalizeChatRequest({ messages: [user], tools: [{ type: 'function', function: { name: 'x', parameters: cyclic } }] }), 'INVALID_REQUEST');
  invalid(() => normalizeChatRequest({ messages: Array(1) }), 'INVALID_REQUEST');
  invalid(() => normalizeResponsesRequest({ input: [{ role: 'user', content: new Date(0) }] }), 'INVALID_REQUEST');
});

test('official SDK SSE accumulates multiple distinct indexed calls on both APIs', async () => {
  const client = new OpenAI({ apiKey: 'fixture', maxRetries: 0, fetch: async (url) => {
    const res = response();
    if (String(url).endsWith('/responses')) writeResponsesResponse(res, verified as never, { stream: true });
    else writeChatResponse(res, verified as never, { stream: true, includeUsage: true });
    return new Response(res.text(), { status: 200, headers: res.headers });
  } });
  const chat = await client.chat.completions.stream({ model: verified.model, messages: [user] }).finalChatCompletion();
  assert.deepEqual(chat.choices[0]!.message.tool_calls!.map(c => c.id), ['call_one', 'call_two']);
  const responses = await client.responses.stream({ model: verified.model, input: 'hi' }).finalResponse();
  assert.equal(responses.output_text, verified.content);
  assert.deepEqual(responses.output.filter(i => i.type === 'function_call').map(i => (i as { call_id?: string }).call_id), ['call_one', 'call_two']);
});


test('official OpenAI JS SDK accumulates SSE url_citation annotations and round-trips replay cleanly', async () => {
  const annotations = [{ type: 'url_citation', url: 'https://example.org/docs', title: 'Docs', start_index: 0, end_index: 7 }];
  const annotatedResult = { id: 'chatcmpl-ann', model: 'gemini-argon', created: 456, content: 'Example answer', calls: [], annotations, thinkingLevel: 2, continued: false };
  const requests: Array<Record<string, unknown>> = [];
  const client = new OpenAI({
    apiKey: 'fixture',
    baseURL: 'https://fixture.invalid/v1',
    maxRetries: 0,
    fetch: async (url, init) => {
      const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(payload);
      const isResp = String(url).endsWith('/responses');
      const canonical = isResp ? normalizeResponsesRequest(payload).body : normalizeChatRequest(payload);
      const res = response();
      if (isResp) writeResponsesResponse(res, annotatedResult as never, { ...(canonical.stream === undefined ? {} : { stream: canonical.stream }) });
      else writeChatResponse(res, annotatedResult as never, { ...(canonical.stream === undefined ? {} : { stream: canonical.stream }) });
      return new Response(res.text(), { status: 200, headers: res.headers });
    },
  });

  const respStreamed = await client.responses.stream({ model: 'gemini-argon', input: 'cite source' }).finalResponse();
  assert.deepEqual((asParam<{ content: Array<{ annotations: unknown }> }>(respStreamed.output[0]!)).content![0]!.annotations, annotations);
  const respReplay = await client.responses.create({ model: 'gemini-argon', input: [{ role: 'user', content: 'cite source' }, ...respStreamed.output, { role: 'user', content: 'follow up' }] } as never);
  assert.equal(respReplay.output_text, 'Example answer');

  const chatJson = await client.chat.completions.create({ model: 'gemini-argon', messages: [user] });
  assert.deepEqual(chatJson.choices[0]!.message.annotations, [{ type: 'url_citation', url_citation: { url: 'https://example.org/docs', title: 'Docs', start_index: 0, end_index: 7 } }]);
  const chatReplay = await client.chat.completions.create({ model: 'gemini-argon', messages: [user, chatJson.choices[0]!.message, { role: 'user', content: 'follow up' }] } as never);
  assert.equal(chatReplay.choices[0]!.message.content, 'Example answer');
  assert.equal(requests.length, 4);
});

