import test from 'node:test';
import assert from 'node:assert/strict';

import { writeChatResponse } from '../src/native-provider.ts';

import { response, events, verified } from './openai-contract-fixture.ts';
import type { ChatCompletionBody } from './gateway-fixture-types.ts';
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
