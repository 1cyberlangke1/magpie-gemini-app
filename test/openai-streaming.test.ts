import test from 'node:test';
import assert from 'node:assert/strict';

import { writeChatResponse, writeResponsesResponse } from '../src/native-provider.ts';



import { response, events, verified } from './openai-contract-fixture.ts';
import type { ChatCompletionBody, ResponsesBody } from './gateway-fixture-types.ts';
import { must, parseJson } from './strict-helpers.ts';

void test('Chat JSON/SSE model/id/tool indices and finish semantics agree; usage stays unknown', () => {
  const json = response(); writeChatResponse(json, verified as never);
  const body = parseJson<ChatCompletionBody>(json.text());
  assert.equal(body.id, verified.id); assert.equal(body.model, 'gemini-flash-lite'); assert.equal(body.usage, null);
  assert.equal(must(body.choices[0]).finish_reason, 'tool_calls'); assert.deepEqual(must(body.choices[0]).message.tool_calls, verified.calls);
  const streamed = response(); writeChatResponse(streamed, verified as never, { stream: true, includeUsage: true });
  const chunks = events(streamed);
  assert.ok(chunks.every(c => c.model === body.model && c.id === body.id));
  assert.deepEqual(chunks.flatMap(c => c.choices?.[0]?.delta?.tool_calls ?? []).map(c => c.index), [0, 1]);
  assert.equal(must(must(must(chunks.at(-2)).choices)[0]).finish_reason, 'tool_calls'); assert.deepEqual(must(chunks.at(-1)).choices, []);
  assert.equal(must(chunks.at(-1)).usage, null); assert.ok(streamed.text().endsWith('data: [DONE]\n\n'));
  // F8: include_usage=true must emit usage:null on intermediate chunks and non-null usage ONLY on the final choices:[] chunk.
  const usageSample = { prompt_tokens: 115, completion_tokens: 24, total_tokens: 139 };
  const streamedWithUsage = response();
  writeChatResponse(streamedWithUsage, { ...verified, usage: usageSample }, { stream: true, includeUsage: true });
  const usageChunks = events(streamedWithUsage);
  assert.ok(usageChunks.length >= 4);
  for (const chunk of usageChunks.slice(0, -1)) {
    assert.equal(chunk.usage, null, 'intermediate Chat SSE chunks must carry usage: null');
  }
  assert.deepEqual(must(usageChunks.at(-1)).choices, []);
  assert.deepEqual(must(usageChunks.at(-1)).usage, usageSample);
  const plain = response(); writeChatResponse(plain, { ...verified, calls: [] });
  assert.equal(must(parseJson<ChatCompletionBody>(plain.text()).choices[0]).finish_reason, 'stop');
});

void test('Responses JSON and SDK-style SSE have valid output items, lifecycle, indices and terminal completion', () => {
  const json = response(); writeResponsesResponse(json, verified as never);
  const body = parseJson<ResponsesBody>(json.text());
  assert.equal(body.object, 'response'); assert.equal(body.status, 'completed'); assert.equal(body.model, verified.model);
  assert.equal(must(must(body.output[0]).content[0]).type, 'output_text'); assert.deepEqual(body.output.slice(1).map((i) => i.call_id), ['call_one', 'call_two']);
  const streamed = response(); writeResponsesResponse(streamed, verified as never, { stream: true });
  const list = events(streamed), types = list.map(e => e.type);
  assert.deepEqual(types, ['response.created', 'response.in_progress', 'response.output_item.added', 'response.content_part.added', 'response.output_text.delta', 'response.output_text.done', 'response.content_part.done', 'response.output_item.done', ...Array.from({ length: 2 }, () => ['response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.done', 'response.output_item.done']).flat(), 'response.completed']);
  assert.deepEqual(list.map(e => e.sequence_number), list.map((_, i) => i));
  assert.deepEqual(must(must(list[0]).response).output, []); assert.equal(must(must(list[0]).response).status, 'in_progress');
  assert.equal(must(must(must(list.at(-1)).response).output).length, 3);
  for (const added of list.filter(e => e.type === 'response.output_item.added')) {
    const done = list.find(e => e.type === 'response.output_item.done' && e.output_index === added.output_index);
    assert.equal(must(must(done).item).id, must(added.item).id); assert.equal(must(must(done).item).status, 'completed');
    for (const delta of list.filter(e => must(e.type).endsWith('.delta') && e.output_index === added.output_index)) assert.equal(delta.item_id, must(added.item).id);
  }
  assert.equal(streamed.text().includes('[DONE]'), false);
});
