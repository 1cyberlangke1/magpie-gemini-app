import test from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { writeChatResponse, writeResponsesResponse } from '../src/native-provider.ts';




import { tool, flatTool, user, call, history, invalid, response, verified, sdkFixture, normalizeChatRequest, normalizeResponsesRequest } from './openai-contract-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";
import { must, parseJson, runAsync } from './strict-helpers.ts';
// 输入：fetch URL/请求；输出：字符串 URL；预期：支持字符串、URL 与 Request。
function urlText(url: string | URL | Request): string {
  return typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
}

for (const stream of [false, true]) {
  void test(`official JS SDK Chat ${stream ? 'SSE accumulator' : 'JSON'} text and caller tool-result loops`, async () => {
    const { client } = sdkFixture();
    const create = async (body: Record<string, unknown>) => (stream ? client.chat.completions.stream(body as never).finalChatCompletion() : client.chat.completions.create(body as never)) as Promise<{ model: string; choices: Array<{ message: { content: string | null; tool_calls?: Array<{ id: string }> }; finish_reason: string }> }>;
    const plain = await create({ model: 'gemini-flash-lite', messages: [user] });
    assert.equal(plain.model, 'gemini-flash-lite'); assert.equal(must(plain.choices[0]).message.content, 'Hello 世界');
    const asked = await create({ model: 'gemini-argon', messages: [user], tools: [tool], tool_choice: 'required' });
    assert.equal(must(asked.choices[0]).finish_reason, 'tool_calls');
    const assistant = must(asked.choices[0]).message, toolCall = must(must(assistant.tool_calls)[0]);
    const answered = await create({ model: 'gemini-argon', tools: [tool], messages: [user, assistant, { role: 'tool', tool_call_id: must(toolCall).id, content: 'SDK_RESULT_1' }] });
    assert.equal(must(answered.choices[0]).message.content, 'Based on caller: SDK_RESULT_1');
    const secondCall = await create({ model: 'gemini-argon', messages: [user, assistant, { role: 'tool', tool_call_id: must(toolCall).id, content: 'SDK_RESULT_1' }, must(answered.choices[0]).message, user], tools: [tool] });
    const secondAssistant = must(secondCall.choices[0]).message;
    assert.notEqual(must(must(secondAssistant.tool_calls)[0]).id, must(toolCall).id);
    const final = await create({ model: 'gemini-argon', tools: [tool], messages: [user, assistant, { role: 'tool', tool_call_id: must(toolCall).id, content: 'SDK_RESULT_1' }, must(answered.choices[0]).message, user, secondAssistant, { role: 'tool', tool_call_id: must(must(secondAssistant.tool_calls)[0]).id, content: 'SDK_RESULT_2' }] });
    assert.equal(must(final.choices[0]).message.content, 'Based on caller: SDK_RESULT_2');
  });

  void test(`official JS SDK Responses ${stream ? 'SSE accumulator' : 'JSON'} text and caller function-result loops`, async () => {
    const { client, records } = sdkFixture();
    const create = async (body: Record<string, unknown>) => asParam<Promise<{ model: string; output_text: string; output: Array<{ type: string; arguments?: string; call_id?: string; [key: string]: unknown }> }>>((stream ? client.responses.stream(body as never).finalResponse() : client.responses.create(body as never)));
    const plain = await create({ model: 'gemini-flash-lite', instructions: 'preserve instruction', input: 'hello' });
    assert.equal(plain.model, 'gemini-flash-lite'); assert.equal(plain.output_text, 'Hello 世界');
    const asked = await create({ model: 'gemini-argon', instructions: 'preserve instruction', input: [user], tools: [flatTool], tool_choice: { type: 'function', name: 'lookup' } });
    const toolCall = asked.output.find(item => item.type === 'function_call');
    assert.ok(toolCall); assert.equal(must(toolCall).arguments, '{"key":"fixture"}');
    const input = [user, ...asked.output, { type: 'function_call_output', call_id: must(toolCall).call_id, output: 'SDK_RESULT_1' }];
    const answered = await create({ model: 'gemini-argon', instructions: 'preserve instruction', tools: [flatTool], input });
    assert.equal(answered.output_text, 'Based on caller: SDK_RESULT_1');
    const nextInput = [...input, ...answered.output, user];
    const secondCall = await create({ model: 'gemini-argon', tools: [flatTool], input: nextInput });
    const nextCall = secondCall.output.find(item => item.type === 'function_call');
    const final = await create({ model: 'gemini-argon', tools: [flatTool], input: [...nextInput, ...secondCall.output, { type: 'function_call_output', call_id: must(nextCall).call_id, output: 'SDK_RESULT_2' }] });
    assert.equal(final.output_text, 'Based on caller: SDK_RESULT_2');
    assert.equal(must(records[2]).instructions, 'preserve instruction');
  });
}

void test('only inert SDK metadata is accepted and omitted assistant content canonicalizes to null', () => {
  const messages = [user, { role: 'assistant', tool_calls: [call()], refusal: null, parsed: null }, history[2]];
  assert.deepEqual(normalizeChatRequest({ messages, tools: [tool] }).messages, history);
  for (const key of ['refusal', 'parsed']) invalid(() => normalizeChatRequest({ messages: [{ role: 'assistant', content: 'text', [key]: 'secret' }] }));
  invalid(() => normalizeResponsesRequest({ tools: [flatTool], input: [{ type: 'function_call', name: 'lookup', call_id: 'call_one', arguments: '{"key":"fixture"}', parsed_arguments: {} }, { type: 'function_call_output', call_id: 'call_one', output: 'x' }] }));
  invalid(() => normalizeResponsesRequest({ input: [{ role: 'assistant', content: [{ type: 'output_text', text: 'x', parsed: {} }] }] }));
});

void test('aggregate request work is bounded before normalization and non-JSON/cyclic shapes fail safely', () => {
  invalid(() => normalizeChatRequest({ messages: Array(22).fill({ role: 'user', content: 'x'.repeat(200000) }) }), 'REQUEST_TOO_LARGE');
  const cyclic: { type: string; properties: Record<string, unknown> } = { type: 'object', properties: {} }; cyclic.properties.self = cyclic;
  invalid(() => normalizeChatRequest({ messages: [user], tools: [{ type: 'function', function: { name: 'x', parameters: cyclic } }] }), 'INVALID_REQUEST');
  invalid(() => normalizeChatRequest({ messages: Array(1) }), 'INVALID_REQUEST');
  invalid(() => normalizeResponsesRequest({ input: [{ role: 'user', content: new Date(0) }] }), 'INVALID_REQUEST');
});

void test('official SDK SSE accumulates multiple distinct indexed calls on both APIs', async () => {
  const client = new OpenAI({ apiKey: 'fixture', maxRetries: 0, fetch: (url) => runAsync(() => {
    const res = response();
    if (urlText(url).endsWith('/responses')) writeResponsesResponse(res, verified as never, { stream: true });
    else writeChatResponse(res, verified as never, { stream: true, includeUsage: true });
    return new Response(res.text(), { status: 200, headers: res.headers });
  }) });
  const chat = await client.chat.completions.stream({ model: verified.model, messages: [user] }).finalChatCompletion();
  assert.deepEqual(must(must(chat.choices[0]).message.tool_calls).map(c => c.id), ['call_one', 'call_two']);
  const responses = await client.responses.stream({ model: verified.model, input: 'hi' }).finalResponse();
  assert.equal(responses.output_text, verified.content);
  assert.deepEqual(responses.output.filter(i => i.type === 'function_call').map(i => (i as { call_id?: string }).call_id), ['call_one', 'call_two']);
});


void test('official OpenAI JS SDK accumulates SSE url_citation annotations and round-trips replay cleanly', async () => {
  const annotations = [{ type: 'url_citation', url: 'https://example.org/docs', title: 'Docs', start_index: 0, end_index: 7 }];
  const annotatedResult = { id: 'chatcmpl-ann', model: 'gemini-argon', created: 456, content: 'Example answer', calls: [], annotations, thinkingLevel: 2, continued: false };
  const requests: Array<Record<string, unknown>> = [];
  const client = new OpenAI({
    apiKey: 'fixture',
    baseURL: 'https://fixture.invalid/v1',
    maxRetries: 0,
    fetch: (url, init) => runAsync(() => {
      const payload = parseJson<Record<string, unknown>>(init?.body as string);
      requests.push(payload);
      const isResp = urlText(url).endsWith('/responses');
      const canonical = isResp ? normalizeResponsesRequest(payload).body : normalizeChatRequest(payload);
      const res = response();
      if (isResp) writeResponsesResponse(res, annotatedResult, { ...(canonical.stream === undefined ? {} : { stream: canonical.stream }) });
      else writeChatResponse(res, annotatedResult, { ...(canonical.stream === undefined ? {} : { stream: canonical.stream }) });
      return new Response(res.text(), { status: 200, headers: res.headers });
    }),
  });

  const respStreamed = await client.responses.stream({ model: 'gemini-argon', input: 'cite source' }).finalResponse();
  assert.deepEqual(must(must((asParam<{ content: Array<{ annotations: unknown }> }>(must(respStreamed.output[0]))).content)[0]).annotations, annotations);
  const respReplay = await client.responses.create({ model: 'gemini-argon', input: [{ role: 'user', content: 'cite source' }, ...respStreamed.output, { role: 'user', content: 'follow up' }] } as never);
  assert.equal(respReplay.output_text, 'Example answer');

  const chatJson = await client.chat.completions.create({ model: 'gemini-argon', messages: [user] });
  assert.deepEqual(must(chatJson.choices[0]).message.annotations, [{ type: 'url_citation', url_citation: { url: 'https://example.org/docs', title: 'Docs', start_index: 0, end_index: 7 } }]);
  const chatReplay = await client.chat.completions.create({ model: 'gemini-argon', messages: [user, must(chatJson.choices[0]).message, { role: 'user', content: 'follow up' }] } as never);
  assert.equal(must(chatReplay.choices[0]).message.content, 'Example answer');
  assert.equal(requests.length, 4);
});

