import test from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { NativeDirectProvider, writeChatResponse, writeResponsesResponse } from '../src/native-provider.ts';
import { errorPayload } from '../src/gateway/app.ts';
import { PROMPT_MAX_BYTES, CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from '../src/openai-contract.ts';
import { estimateUsage } from '../src/openai-usage.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { tool, flatTool, user, call, history, invalid, response, events, verified, sdkFixture, normalizeChatRequest, normalizeResponsesRequest, buildCanonicalPrompt } from './openai-contract-fixture.ts';

test('Responses uses flat tools, instructions and standard function_call/function_call_output with public call_id', () => {
  const normalized = normalizeResponsesRequest({ model: 'gemini-flash-lite', thinking_level: 0, stream: true, instructions: 'system instruction', tools: [flatTool], tool_choice: { type: 'function', name: 'lookup' }, input: [
    { type: 'message', role: 'developer', content: 'developer instruction' },
    { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    { type: 'message', role: 'assistant', id: 'msg_fixture', status: 'completed', content: [{ type: 'output_text', text: 'checking', annotations: [], logprobs: [] }] },
    { type: 'function_call', id: 'fc_fixture', status: 'completed', call_id: 'call_one', name: 'lookup', arguments: '{"key":"fixture"}' },
    { type: 'function_call_output', call_id: 'call_one', output: 'CALLER_OUTPUT' },
  ] });
  assert.equal(normalized.body.model, 'gemini-flash-lite'); assert.equal(normalized.body.thinking_level, 0);
  assert.equal(normalized.body.stream, true); assert.deepEqual(normalized.body.tools, [tool]);
  assert.deepEqual(normalized.body.tool_choice, { type: 'function', function: { name: 'lookup' } });
  assert.equal(normalized.systemPrompt, 'system instruction\ndeveloper instruction'); assert.equal(normalized.userPrompt, 'hello');
  assert.equal(normalized.body.messages.at(-1)!.tool_call_id, 'call_one');
  assert.equal(normalized.body.messages.at(-2)!.content, 'checking');
  const prompt = buildCanonicalPrompt(normalized.body).messages[0]!.content;
  assert.match(prompt, /system instruction/); assert.match(prompt, /CALLER_OUTPUT/); assert.match(prompt, /call_one/);
  assert.equal(normalizeResponsesRequest({ input: 'plain' }).userPrompt, 'plain');
  assert.equal(normalizeResponsesRequest({ input: [{ type: 'input_text', text: 'plain' }] }).userPrompt, 'plain');
});

test('Responses supports consecutive function calls with separate results and rejects missing/duplicate results', () => {
  const input = [user, ...['call_a', 'call_b'].map(call_id => ({ type: 'function_call', call_id, name: 'lookup', arguments: '{"key":"fixture"}' })), ...['call_b', 'call_a'].map(call_id => ({ type: 'function_call_output', call_id, output: 'provided' }))];
  const body = normalizeResponsesRequest({ input, tools: [flatTool] }).body;
  assert.equal(body.messages[1]!.tool_calls!.length, 2); assert.equal(body.messages[2]!.tool_call_id, 'call_b');
  invalid(() => normalizeResponsesRequest({ input: input.slice(0, -1), tools: [flatTool] }), 'PENDING_TOOL_CALLS');
  invalid(() => normalizeResponsesRequest({ input: [...input, input.at(-1)], tools: [flatTool] }), 'INVALID_TOOL_RESULT');
});
test('Responses rejects unsupported keys/types/legacy shapes rather than dropping them', () => {
  for (const key of ['messages', 'previous_response_id', 'conversation', 'response_format', 'stream_options']) invalid(() => normalizeResponsesRequest({ input: 'hi', [key]: 'secret' }), 'UNSUPPORTED_PARAMETER', key);
  invalid(() => normalizeResponsesRequest({ input: 'hi', truncation: 'secret' }), 'UNSUPPORTED_PARAMETER', 'truncation');
  assert.equal(normalizeResponsesRequest({ input: 'hi', user: 'u1', metadata: { k: 'v' }, service_tier: 'auto', truncation: 'auto', store: null }).userPrompt, 'hi');
  invalid(() => normalizeResponsesRequest({ input: 'hi', store: true }), 'UNSUPPORTED_STORE');
  assert.equal(normalizeResponsesRequest({ input: 'hi', reasoning_effort: 'high' }).body.thinking_level, 2);
  invalid(() => normalizeResponsesRequest({ input: 'hi', tools: [tool] }));
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'input_image', image_url: 'secret' }] }), 'UNSUPPORTED_IMAGE_URL');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'function_call_output', call_id: 'x', output: 'secret' }] }), 'INVALID_TOOL_RESULT');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'message', role: 'assistant', status: 'in_progress', content: 'secret' }] }), 'INVALID_INPUT_STATUS');
  invalid(() => normalizeResponsesRequest({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'x', refusal: 'secret' }] }] }));
  invalid(() => normalizeResponsesRequest({ input: 'hi', tool_choice: { type: 'function', function: { name: 'lookup' } }, tools: [flatTool] }));
});

test('Codex inert compatibility subset validates and preserves safe intent only', () => {
  const accepted = normalizeChatRequest({ messages: [user], store: false, parallel_tool_calls: false, reasoning: {}, prompt_cache_key: 'optimization hint', client_metadata: { label: 'fixture' } });
  assert.equal(accepted.store, false); assert.equal(accepted.parallel_tool_calls, false); assert.deepEqual(accepted.reasoning, {});
  assert.equal(accepted.prompt_cache_key, 'optimization hint'); assert.deepEqual(accepted.client_metadata, { label: 'fixture' });
  assert.equal(buildCanonicalPrompt(accepted).messages[0]!.content.includes('optimization hint'), false);
  assert.equal(buildCanonicalPrompt(accepted).messages[0]!.content.includes('label'), false);
  const maxValue = normalizeChatRequest({ messages: [user], client_metadata: { x: 'x'.repeat(2048) } });
  assert.equal((maxValue.client_metadata as { x: string }).x.length, 2048);
  invalid(() => normalizeChatRequest({ messages: [user], client_metadata: { x: 'x'.repeat(2049) } }), 'INVALID_CLIENT_METADATA');
  const totalLimit = Object.fromEntries(Array.from({ length: 4 }, (_, i) => ['k'.repeat(64 - String(i).length) + i, 'v'.repeat(1984)]));
  assert.equal(((normalizeChatRequest({ messages: [user], client_metadata: totalLimit }).client_metadata as Record<string, string>)['k'.repeat(63) + '0']!).length, 1984);
  const overTotalLimit = { ...totalLimit, ['k'.repeat(63) + '0']: 'v'.repeat(1985) };
  invalid(() => normalizeChatRequest({ messages: [user], client_metadata: overTotalLimit }), 'INVALID_CLIENT_METADATA');
  invalid(() => normalizeChatRequest({ messages: [user], client_metadata: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v'])) }), 'INVALID_CLIENT_METADATA');
  for (const client_metadata of [{ x: { nested: 'v' } }, { x: null }, { x: 1 }, null, []]) invalid(() => normalizeChatRequest({ messages: [user], client_metadata }), 'INVALID_CLIENT_METADATA');
  invalid(() => normalizeChatRequest({ messages: [user], thinking_level: 3 }), 'NATIVE_DEEP_THINK_UNSUPPORTED');
  const responseBody = normalizeResponsesRequest({ input: 'hi', reasoning: { summary: 'none' }, include: ['reasoning.encrypted_content'], store: false, parallel_tool_calls: true }).body;
  assert.deepEqual(responseBody.reasoning, { summary: 'none' }); assert.equal(responseBody.parallel_tool_calls, true);
  for (const [body, code] of [[{ reasoning: { effort: 'unrecognized' } }, 'INVALID_REASONING_EFFORT'], [{ reasoning: { summary: 'auto' } }, 'UNSUPPORTED_REASONING'], [{ reasoning: { extra: 'none' } }, 'UNSUPPORTED_PARAMETER'], [{ store: true }, 'UNSUPPORTED_STORE'], [{ prompt_cache_key: 'x'.repeat(129) }, 'INVALID_PROMPT_CACHE_KEY'], [{ client_metadata: { x: 'x'.repeat(2049) } }, 'INVALID_CLIENT_METADATA'], [{ parallel_tool_calls: 0 }, 'INVALID_PARALLEL_TOOL_CALLS']] as Array<[Record<string, unknown>, string]>) invalid(() => normalizeChatRequest({ messages: [user], ...body }), code);
  for (const include of [['reasoning.encrypted_content', 'reasoning.encrypted_content'], ['other'], 'reasoning.encrypted_content']) invalid(() => normalizeResponsesRequest({ input: 'hi', include }), 'UNSUPPORTED_INCLUDE');
  invalid(() => normalizeResponsesRequest({ input: 'hi', previous_response_id: 'resp_x' }));
  const oldCalls = normalizeChatRequest({ messages: history, tools: [tool], parallel_tool_calls: false });
  assert.equal(oldCalls.messages[1]!.tool_calls!.length, 1);
});
test('prompt budgets include system, tool declarations and transcript; no history is silently dropped', () => {
  invalid(() => normalizeChatRequest({ messages: [{ role: 'system', content: 's'.repeat(PROMPT_MAX_BYTES - 100) }, user] }), 'PROMPT_TOO_LARGE');
  invalid(() => normalizeResponsesRequest({ instructions: '系'.repeat(Math.floor((PROMPT_MAX_BYTES - 200) / 3)), input: 'x' }), 'PROMPT_TOO_LARGE');
  invalid(() => normalizeChatRequest({ messages: [{ role: 'system', content: 'x'.repeat(PROMPT_MAX_BYTES - 200) }, user], tools: [tool] }), 'PROMPT_TOO_LARGE');
  assert.equal(normalizeChatRequest({ messages: Array(2048).fill(user) }).messages.length, 2048);
  invalid(() => normalizeChatRequest({ messages: Array(8193).fill(user) }), 'REQUEST_TOO_LARGE', 'messages');
  invalid(() => normalizeResponsesRequest({ input: Array(8193).fill(user) }), 'REQUEST_TOO_LARGE', 'input');
  invalid(() => normalizeChatRequest({ messages: [] }), 'MESSAGES_REQUIRED');
  invalid(() => normalizeResponsesRequest({ input: [] }), 'INPUT_REQUIRED');
});

