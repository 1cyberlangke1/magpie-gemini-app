import test from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { NativeDirectProvider, writeChatResponse, writeResponsesResponse } from '../src/native-provider.ts';
import { errorPayload } from '../src/gateway/app.ts';
import { PROMPT_MAX_BYTES, CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from '../src/openai-contract.ts';
import { estimateUsage } from '../src/openai-usage.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { tool, flatTool, user, call, history, invalid, response, events, verified, sdkFixture, normalizeChatRequest, normalizeResponsesRequest, buildCanonicalPrompt } from './openai-contract-fixture.ts';

test('Chat canonical normalization preserves model, system/developer, text blocks, null assistant and linked results', () => {
  const input = { model: 'models/gemini-flash-lite', thinking_level: 4, tools: [tool], tool_choice: 'none', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'system', content: 'instruction' }, { role: 'developer', content: 'developer' }, ...history] };
  const result = normalizeChatRequest(input);
  assert.equal(result.model, 'gemini-flash-lite'); assert.equal(result.thinking_level, 4); assert.equal(result.tool_choice, 'none');
  assert.deepEqual(result.messages.slice(2), history); assert.deepEqual(result.stream_options, { include_usage: true });
  const parts = normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] });
  assert.equal(parts.messages[0]!.content, 'ab'); assert.equal(parts.thinking_level, 2);
  assert.deepEqual(normalizeChatRequest(result), result, 'canonical normalization is idempotent');
  result.messages[0]!.content = 'changed'; result.tools[0]!.function.description = 'changed';
  assert.equal(input.messages[0]!.content, 'instruction'); assert.equal(input.tools[0]!.function.description, 'Caller lookup');
});

test('gemini-carbon is a native model on Chat and Responses, the unsupported-model error names it, and prototype-like ids stay rejected', () => {
  for (const model of ['gemini-carbon', 'models/gemini-carbon']) {
    const chat = normalizeChatRequest({ model, messages: [user] });
    assert.equal(chat.model, 'gemini-carbon'); assert.equal(chat.thinking_level, 2);
    assert.deepEqual(normalizeChatRequest(chat), chat, 'canonical normalization is idempotent');
    assert.equal(normalizeResponsesRequest({ model, input: 'hello' }).body.model, 'gemini-carbon');
  }
  // Mode 8 is Carbon now; retired gemini-argon still aliases to Neon, and native_search supports Neon (level 2) and Hydrogen (levels 0, 1, 2), not Carbon.
  assert.equal(normalizeChatRequest({ model: 'gemini-argon', messages: [user] }).model, 'gemini-neon');
  invalid(() => normalizeChatRequest({ model: 'gemini-carbon', messages: [user], native_search: true }), 'UNSUPPORTED_NATIVE_SEARCH_MODE');
  for (const model of ['__proto__', 'constructor', 'prototype', 'models/__proto__', 'models/constructor', 'gemini-carbon ', 'GEMINI-CARBON']) {
    invalid(() => normalizeChatRequest({ model, messages: [user] }), 'UNSUPPORTED_MODEL', 'model');
    invalid(() => normalizeResponsesRequest({ model, input: 'hello' }), 'UNSUPPORTED_MODEL', 'model');
  }
  assert.match(errorPayload({ code: 'UNSUPPORTED_MODEL', status: 400 }).error.message, /supported models are gemini-neon, gemini-carbon, gemini-hydrogen, gemini-flash-lite \(alias: gemini-argon -> gemini-neon\)/);
});

test('Chat rejects unsupported keys, invalid images/roles/types/settings and ambiguous tool results', () => {
  for (const key of ['session_id', 'continuation', 'unexpected_vendor_flag']) invalid(() => normalizeChatRequest({ messages: [user], [key]: 'secret' }), 'UNSUPPORTED_PARAMETER', key);
  for (const badN of [0, 2, 'secret']) invalid(() => normalizeChatRequest({ messages: [user], n: badN }), 'UNSUPPORTED_PARAMETER', 'n');
  invalid(() => normalizeChatRequest({ messages: [user], modalities: ['audio'] }), 'UNSUPPORTED_PARAMETER', 'modalities');
  invalid(() => normalizeChatRequest({ messages: [user], service_tier: 'secret' }), 'UNSUPPORTED_PARAMETER', 'service_tier');
  invalid(() => normalizeChatRequest({ messages: [user], user: 123 }), 'INVALID_USER', 'user');
  invalid(() => normalizeChatRequest({ messages: [user], metadata: 'secret' }), 'INVALID_METADATA', 'metadata');
  invalid(() => normalizeChatRequest({ messages: [user], stop: 123 }), 'INVALID_STOP', 'stop');
  invalid(() => normalizeChatRequest({ messages: [user], logit_bias: { '1': 'secret' } }), 'INVALID_LOGIT_BIAS', 'logit_bias');
  invalid(() => normalizeChatRequest({ messages: [user], verbosity: 'secret' }), 'INVALID_VERBOSITY', 'verbosity');
  invalid(() => normalizeChatRequest({ messages: [user], store: true }), 'UNSUPPORTED_STORE', 'store');
  invalid(() => normalizeChatRequest({ messages: [user], parallel_tool_calls: 'false' }), 'INVALID_PARALLEL_TOOL_CALLS', 'parallel_tool_calls');
  invalid(() => normalizeChatRequest({ messages: [{ ...user, name: 123 }] }), 'INVALID_MESSAGE_NAME', 'messages.name');
  invalid(() => normalizeChatRequest({ messages: [{ ...user, extra_field: 'secret' }] }), 'UNSUPPORTED_PARAMETER', 'messages.extra_field');
  assert.deepEqual(normalizeChatRequest({ messages: [{ ...user, name: 'alice' }], user: 'sess_1', metadata: { app: 'openclaw' }, stop: ['END'], n: 1, service_tier: 'auto', logit_bias: { '42': -5 }, verbosity: 'medium', modalities: ['text'], store: null, stream_options: null }), normalizeChatRequest({ messages: [user] }));
  invalid(() => normalizeChatRequest({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'secret' } }] }] }), 'UNSUPPORTED_IMAGE_URL');
  invalid(() => normalizeChatRequest({ messages: [{ role: 'unknown', content: 'secret' }] }), 'UNSUPPORTED_ROLE');
  invalid(() => normalizeChatRequest({ messages: [{ role: 'user', content: null }] }), 'INVALID_MESSAGE_CONTENT');
  invalid(() => normalizeChatRequest({ messages: [user], stream: 'true' }), 'INVALID_STREAM');
  invalid(() => normalizeChatRequest({ messages: [user], stream_options: { include_usage: true } }), 'INVALID_STREAM_OPTIONS');
  for (const level of [-1, 5, 2.5, null, '2']) invalid(() => normalizeChatRequest({ messages: [user], thinking_level: level }), 'INVALID_THINKING_LEVEL');
  assert.equal(normalizeChatRequest({ messages: [user], reasoning_effort: 'high' }).thinking_level, 2);
  invalid(() => normalizeChatRequest({ messages: history.slice(0, 2), tools: [tool] }), 'PENDING_TOOL_CALLS');
  invalid(() => normalizeChatRequest({ messages: [...history.slice(0, 2), user], tools: [tool] }), 'PENDING_TOOL_CALLS');
  invalid(() => normalizeChatRequest({ messages: [...history, history[2]], tools: [tool] }), 'INVALID_TOOL_RESULT');
  invalid(() => normalizeChatRequest({ messages: [user, { role: 'tool', tool_call_id: 'missing', content: 'secret' }], tools: [tool] }), 'INVALID_TOOL_RESULT');
  invalid(() => normalizeChatRequest({ messages: [user, { role: 'assistant', content: null, tool_calls: [call(), call()] }], tools: [tool] }), 'INVALID_TOOL_CALL');
  invalid(() => normalizeChatRequest({ messages: history.map(m => m.role === 'assistant' ? { ...m, tool_calls: [{ ...call(), function: { name: 'lookup', arguments: '{"key":"a","key":"b"}' } }] } : m), tools: [tool] }), 'INVALID_TOOL_JSON');
});

