import test from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { writeChatResponse } from '../src/native-provider.ts';

import { tool, user, call, history, invalid, response, verified, sdkFixture, normalizeChatRequest } from './openai-contract-fixture.ts';
import { must, parseJson, runAsync } from './strict-helpers.ts';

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
}

void test('only inert SDK metadata is accepted and omitted assistant content canonicalizes to null', () => {
  const messages = [user, { role: 'assistant', tool_calls: [call()], refusal: null, parsed: null }, history[2]];
  assert.deepEqual(normalizeChatRequest({ messages, tools: [tool] }).messages, history);
  for (const key of ['refusal', 'parsed']) invalid(() => normalizeChatRequest({ messages: [{ role: 'assistant', content: 'text', [key]: 'secret' }] }));
});

void test('aggregate request work is bounded before normalization and non-JSON/cyclic shapes fail safely', () => {
  invalid(() => normalizeChatRequest({ messages: Array(22).fill({ role: 'user', content: 'x'.repeat(200000) }) }), 'REQUEST_TOO_LARGE');
  const cyclic: { type: string; properties: Record<string, unknown> } = { type: 'object', properties: {} }; cyclic.properties.self = cyclic;
  invalid(() => normalizeChatRequest({ messages: [user], tools: [{ type: 'function', function: { name: 'x', parameters: cyclic } }] }), 'INVALID_REQUEST');
  invalid(() => normalizeChatRequest({ messages: Array(1) }), 'INVALID_REQUEST');
});

void test('official SDK SSE accumulates multiple distinct indexed calls', async () => {
  const client = new OpenAI({ apiKey: 'fixture', maxRetries: 0, fetch: () => runAsync(() => {
    const res = response();
    writeChatResponse(res, verified as never, { stream: true, includeUsage: true });
    return new Response(res.text(), { status: 200, headers: res.headers });
  }) });
  const chat = await client.chat.completions.stream({ model: verified.model, messages: [user] }).finalChatCompletion();
  assert.deepEqual(must(must(chat.choices[0]).message.tool_calls).map(c => c.id), ['call_one', 'call_two']);
});

void test('official OpenAI JS SDK accumulates url_citation annotations and round-trips replay cleanly', async () => {
  const annotations = [{ type: 'url_citation', url: 'https://example.org/docs', title: 'Docs', start_index: 0, end_index: 7 }];
  const annotatedResult = { id: 'chatcmpl-ann', model: 'gemini-argon', created: 456, content: 'Example answer', calls: [], annotations, thinkingLevel: 2, continued: false };
  const requests: Array<Record<string, unknown>> = [];
  const client = new OpenAI({
    apiKey: 'fixture',
    baseURL: 'https://fixture.invalid/v1',
    maxRetries: 0,
    fetch: (_url, init) => runAsync(() => {
      const payload = parseJson<Record<string, unknown>>(init?.body as string);
      requests.push(payload);
      const canonical = normalizeChatRequest(payload);
      const res = response();
      writeChatResponse(res, annotatedResult, { ...(canonical.stream === undefined ? {} : { stream: canonical.stream }) });
      return new Response(res.text(), { status: 200, headers: res.headers });
    }),
  });

  const chatJson = await client.chat.completions.create({ model: 'gemini-argon', messages: [user] });
  assert.deepEqual(must(chatJson.choices[0]).message.annotations, [{ type: 'url_citation', url_citation: { url: 'https://example.org/docs', title: 'Docs', start_index: 0, end_index: 7 } }]);
  const chatReplay = await client.chat.completions.create({ model: 'gemini-argon', messages: [user, must(chatJson.choices[0]).message, { role: 'user', content: 'follow up' }] } as never);
  assert.equal(must(chatReplay.choices[0]).message.content, 'Example answer');
  assert.equal(requests.length, 2);
});
