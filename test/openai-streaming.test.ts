import test from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { NativeDirectProvider, writeChatResponse, writeResponsesResponse } from '../src/native-provider.ts';
import { errorPayload } from '../src/gateway/app.ts';
import { PROMPT_MAX_BYTES, CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from '../src/openai-contract.ts';
import { estimateUsage } from '../src/openai-usage.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { tool, flatTool, user, call, history, invalid, response, events, verified, sdkFixture, normalizeChatRequest, normalizeResponsesRequest, buildCanonicalPrompt } from './openai-contract-fixture.ts';

test('Chat JSON/SSE model/id/tool indices and finish semantics agree; usage stays unknown', () => {
  const json = response(); writeChatResponse(json, verified as never);
  const body = JSON.parse(json.text());
  assert.equal(body.id, verified.id); assert.equal(body.model, 'gemini-flash-lite'); assert.equal(body.usage, null);
  assert.equal(body.choices[0].finish_reason, 'tool_calls'); assert.deepEqual(body.choices[0].message.tool_calls, verified.calls);
  const streamed = response(); writeChatResponse(streamed, verified as never, { stream: true, includeUsage: true });
  const chunks = events(streamed);
  assert.ok(chunks.every(c => c.model === body.model && c.id === body.id));
  assert.deepEqual(chunks.flatMap(c => c.choices?.[0]?.delta?.tool_calls ?? []).map(c => c.index), [0, 1]);
  assert.equal(chunks.at(-2)!.choices![0]!.finish_reason, 'tool_calls'); assert.deepEqual(chunks.at(-1)!.choices, []);
  assert.equal(chunks.at(-1)!.usage, null); assert.ok(streamed.text().endsWith('data: [DONE]\n\n'));
  // F8: include_usage=true must emit usage:null on intermediate chunks and non-null usage ONLY on the final choices:[] chunk.
  const usageSample = { prompt_tokens: 115, completion_tokens: 24, total_tokens: 139 };
  const streamedWithUsage = response();
  writeChatResponse(streamedWithUsage, { ...verified, usage: usageSample }, { stream: true, includeUsage: true });
  const usageChunks = events(streamedWithUsage);
  assert.ok(usageChunks.length >= 4);
  for (const chunk of usageChunks.slice(0, -1)) {
    assert.equal(chunk.usage, null, 'intermediate Chat SSE chunks must carry usage: null');
  }
  assert.deepEqual(usageChunks.at(-1)!.choices, []);
  assert.deepEqual(usageChunks.at(-1)!.usage, usageSample);
  const plain = response(); writeChatResponse(plain, { ...verified, calls: [] });
  assert.equal(JSON.parse(plain.text()).choices[0].finish_reason, 'stop');
});

test('Responses JSON and SDK-style SSE have valid output items, lifecycle, indices and terminal completion', () => {
  const json = response(); writeResponsesResponse(json, verified as never);
  const body = JSON.parse(json.text());
  assert.equal(body.object, 'response'); assert.equal(body.status, 'completed'); assert.equal(body.model, verified.model);
  assert.equal(body.output[0].content[0].type, 'output_text'); assert.deepEqual(body.output.slice(1).map((i: { call_id?: string }) => i.call_id), ['call_one', 'call_two']);
  const streamed = response(); writeResponsesResponse(streamed, verified as never, { stream: true });
  const list = events(streamed), types = list.map(e => e.type);
  assert.deepEqual(types, ['response.created', 'response.in_progress', 'response.output_item.added', 'response.content_part.added', 'response.output_text.delta', 'response.output_text.done', 'response.content_part.done', 'response.output_item.done', ...Array(2).fill(['response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.done', 'response.output_item.done']).flat(), 'response.completed']);
  assert.deepEqual(list.map(e => e.sequence_number), list.map((_, i) => i));
  assert.deepEqual(list[0]!.response!.output, []); assert.equal(list[0]!.response!.status, 'in_progress');
  assert.equal(list.at(-1)!.response!.output!.length, 3);
  for (const added of list.filter(e => e.type === 'response.output_item.added')) {
    const done = list.find(e => e.type === 'response.output_item.done' && e.output_index === added.output_index);
    assert.equal(done!.item!.id, added.item!.id); assert.equal(done!.item!.status, 'completed');
    for (const delta of list.filter(e => e.type!.endsWith('.delta') && e.output_index === added.output_index)) assert.equal(delta.item_id, added.item!.id);
  }
  assert.equal(streamed.text().includes('[DONE]'), false);
});
