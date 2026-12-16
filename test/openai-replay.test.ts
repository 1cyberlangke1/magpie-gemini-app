import test from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { NativeDirectProvider, writeChatResponse, writeResponsesResponse } from '../src/native-provider.ts';
import { errorPayload } from '../src/gateway/app.ts';
import { PROMPT_MAX_BYTES, CANONICAL_PROMPT_CHARS, CANONICAL_IMAGE_COUNT } from '../src/openai-contract.ts';
import { estimateUsage } from '../src/openai-usage.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { tool, flatTool, user, call, history, invalid, response, events, verified, sdkFixture, normalizeChatRequest, normalizeResponsesRequest, buildCanonicalPrompt } from './openai-contract-fixture.ts';

test('replay url_citation annotations are accepted on assistant messages/parts and rejected when non-assistant or invalid', () => {
  const validFlat = { type: 'url_citation', url: 'https://example.org/docs', title: 'Example Docs', start_index: 0, end_index: 7 };
  const validChat = { type: 'url_citation', url_citation: { url: 'https://example.org/docs', title: 'Example Docs', start_index: 0, end_index: 7 } };

  const chatNorm = normalizeChatRequest({ messages: [user, { role: 'assistant', content: 'Example answer', annotations: [validChat] }, user] });
  assert.equal(chatNorm.messages[1]!.content, 'Example answer');
  assert.deepEqual(normalizeChatRequest({ messages: [user, { role: 'assistant', content: 'Empty ok', annotations: [] }, user] }).messages[1]!.content, 'Empty ok');

  const respOutputText = normalizeResponsesRequest({
    input: [
      user,
      { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Example answer', annotations: [validFlat], logprobs: [] }] },
      user,
    ],
  });
  assert.equal(respOutputText.body.messages[1]!.content, 'Example answer');
  const respTextPart = normalizeResponsesRequest({
    input: [
      user,
      { role: 'assistant', content: [{ type: 'text', text: 'Example answer', annotations: [validFlat] }] },
      user,
    ],
  });
  assert.equal(respTextPart.body.messages[1]!.content, 'Example answer');

  // 64 valid annotations accepted; 65 rejected
  const sixtyFourFlat = Array.from({ length: 64 }, (_, i) => ({ ...validFlat, start_index: i, end_index: i + 1 }));
  const sixtyFourChat = Array.from({ length: 64 }, (_, i) => ({ type: 'url_citation', url_citation: { ...validChat.url_citation, start_index: i, end_index: i + 1 } }));
  assert.equal(normalizeChatRequest({ messages: [user, { role: 'assistant', content: 'x', annotations: sixtyFourChat }] }).messages.length, 2);
  assert.equal(normalizeResponsesRequest({ input: [user, { role: 'assistant', content: [{ type: 'output_text', text: 'x', annotations: sixtyFourFlat }] }] }).body.messages.length, 2);

  invalid(() => normalizeChatRequest({ messages: [user, { role: 'assistant', content: 'x', annotations: [...sixtyFourChat, validChat] }] }), 'UNSUPPORTED_ANNOTATIONS');
  invalid(() => normalizeResponsesRequest({ input: [user, { role: 'assistant', content: [{ type: 'output_text', text: 'x', annotations: [...sixtyFourFlat, validFlat] }] }] }), 'UNSUPPORTED_ANNOTATIONS');

  // Non-assistant roles rejected
  for (const role of ['user', 'system', 'developer']) {
    invalid(() => normalizeChatRequest({ messages: [{ role, content: 'x', annotations: [] }, user] }), 'UNSUPPORTED_ANNOTATIONS');
    invalid(() => normalizeChatRequest({ messages: [{ role, content: 'x', annotations: [validChat] }, user] }), 'UNSUPPORTED_ANNOTATIONS');
  }
  invalid(() => normalizeChatRequest({ messages: [...history.slice(0, 2), { ...history[2], annotations: [] }], tools: [tool] }), 'UNSUPPORTED_ANNOTATIONS');
  invalid(() => normalizeResponsesRequest({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'x', annotations: [] }] }] }), 'UNSUPPORTED_ANNOTATIONS');
  invalid(() => normalizeResponsesRequest({ input: [{ role: 'user', content: [{ type: 'output_text', text: 'x', annotations: [validFlat] }] }] }), 'UNSUPPORTED_ANNOTATIONS');
  invalid(() => normalizeResponsesRequest({ input: [{ role: 'assistant', content: [{ type: 'input_text', text: 'x', annotations: [validFlat] }] }] }), 'UNSUPPORTED_ANNOTATIONS');

  // Malformed annotation payloads rejected
  for (const badChat of [
    'not-an-array',
    [validFlat],
    [{ type: 'file_citation', file_id: 'f1' }],
    [{ type: 'url_citation', url_citation: { url: 'javascript:alert(1)', title: 't', start_index: 0, end_index: 1 } }],
    [{ type: 'url_citation', url_citation: { url: 'http://127.0.0.1/', title: 't', start_index: 0, end_index: 1 } }],
    [{ type: 'url_citation', url_citation: { url: 'https://example.org', title: 't', start_index: 5, end_index: 2 } }],
    [{ type: 'url_citation', url_citation: { url: 'https://example.org', title: 't', start_index: -1, end_index: 2 } }],
    [{ type: 'url_citation', url_citation: { url: 'https://example.org', title: 't'.repeat(513), start_index: 0, end_index: 1 } }],
    [{ type: 'url_citation', url_citation: { url: 'https://example.org', title: 't', start_index: 0, end_index: 1 }, extra: true }],
  ]) invalid(() => normalizeChatRequest({ messages: [{ role: 'assistant', content: 'x', annotations: badChat }] }), 'UNSUPPORTED_ANNOTATIONS');

  for (const badFlat of [
    'not-an-array',
    [validChat],
    [{ type: 'file_citation', file_id: 'f1' }],
    [{ ...validFlat, url: 'file:///etc/passwd' }],
    [{ ...validFlat, start_index: 1.5 }],
    [{ ...validFlat, start_index: 4, end_index: 2 }],
    [{ ...validFlat, extra: 1 }],
  ]) invalid(() => normalizeResponsesRequest({ input: [{ role: 'assistant', content: [{ type: 'output_text', text: 'x', annotations: badFlat }] }] }), 'UNSUPPORTED_ANNOTATIONS');
});


test('inert OpenAI compatibility fields enforce exact boundary limits, preserve prompt equality and propagate long error.param', () => {
  // 1. user boundary (256 UTF-8 bytes vs 257 / surrogate)
  normalizeChatRequest({ messages: [user], user: 'u'.repeat(256) });
  normalizeChatRequest({ messages: [user], user: '界'.repeat(85) + 'a' });
  invalid(() => normalizeChatRequest({ messages: [user], user: 'u'.repeat(257) }), 'INVALID_USER', 'user');
  invalid(() => normalizeChatRequest({ messages: [user], user: '界'.repeat(86) }), 'INVALID_USER', 'user');
  invalid(() => normalizeChatRequest({ messages: [user], user: '\ud800' }), 'INVALID_USER', 'user');

  // 2. metadata boundaries (16 keys, 64-char keys, 512 Unicode code points / 2048 UTF-8 bytes)
  const maxMeta = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [
    `k${String(i).padStart(63, 'x').slice(-63)}`,
    i === 0 ? '中'.repeat(512) : i === 1 ? '😀'.repeat(512) : i === 2 ? true : i === 3 ? 42.5 : i === 4 ? null : 'v',
  ]));
  normalizeChatRequest({ messages: [user], metadata: maxMeta });
  invalid(() => normalizeChatRequest({ messages: [user], metadata: { ...maxMeta, extra: '1' } }), 'INVALID_METADATA', 'metadata');
  invalid(() => normalizeChatRequest({ messages: [user], metadata: { ['k'.repeat(65)]: 'v' } }), 'INVALID_METADATA', 'metadata');
  invalid(() => normalizeChatRequest({ messages: [user], metadata: { '': 'v' } }), 'INVALID_METADATA', 'metadata');
  invalid(() => normalizeChatRequest({ messages: [user], metadata: { k: '中'.repeat(513) } }), 'INVALID_METADATA', 'metadata');
  invalid(() => normalizeChatRequest({ messages: [user], metadata: { k: '😀'.repeat(513) } }), 'INVALID_METADATA', 'metadata');
  invalid(() => normalizeChatRequest({ messages: [user], metadata: { k: NaN } }), 'INVALID_REQUEST');
  invalid(() => normalizeChatRequest({ messages: [user], metadata: { k: ['arr'] } }), 'INVALID_METADATA', 'metadata');
  invalid(() => normalizeChatRequest({ messages: [user], metadata: { k: { nested: 1 } } }), 'INVALID_METADATA', 'metadata');
  invalid(() => normalizeChatRequest({ messages: [user], metadata: { k: '\ud800' } }), 'INVALID_METADATA', 'metadata');

  // 3. stop boundaries (16 strings, <= 256 UTF-8 bytes each)
  normalizeChatRequest({ messages: [user], stop: Array.from({ length: 16 }, () => 's'.repeat(256)) });
  invalid(() => normalizeChatRequest({ messages: [user], stop: Array.from({ length: 17 }, (_, i) => `s${i}`) }), 'INVALID_STOP', 'stop');
  invalid(() => normalizeChatRequest({ messages: [user], stop: 's'.repeat(257) }), 'INVALID_STOP', 'stop');

  // 4. logit_bias boundaries (256 entries, 1..32 char keys, finite -100..100)
  const maxBias = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [String(i), i % 2 === 0 ? -100 : 100]));
  normalizeChatRequest({ messages: [user], logit_bias: maxBias });
  invalid(() => normalizeChatRequest({ messages: [user], logit_bias: { ...maxBias, '9999': 1 } }), 'INVALID_LOGIT_BIAS', 'logit_bias');
  invalid(() => normalizeChatRequest({ messages: [user], logit_bias: { '1': -101 } }), 'INVALID_LOGIT_BIAS', 'logit_bias');
  invalid(() => normalizeChatRequest({ messages: [user], logit_bias: { '1': 101 } }), 'INVALID_LOGIT_BIAS', 'logit_bias');
  invalid(() => normalizeChatRequest({ messages: [user], logit_bias: { '1': NaN } }), 'INVALID_REQUEST');
  invalid(() => normalizeChatRequest({ messages: [user], logit_bias: { '1': true } }), 'INVALID_LOGIT_BIAS', 'logit_bias');
  invalid(() => normalizeChatRequest({ messages: [user], logit_bias: { ['k'.repeat(33)]: 0 } }), 'INVALID_LOGIT_BIAS', 'logit_bias');

  // 5. message.name boundaries (1..128 Unicode chars, no ASCII control chars)
  normalizeChatRequest({ messages: [{ ...user, name: 'a'.repeat(128) }] });
  normalizeChatRequest({ messages: [{ ...user, name: '名'.repeat(128) }] });
  for (const badName of ['', 'a'.repeat(129), '名'.repeat(129), 'a\nb', 'a\x00b', 'a\x7fb']) {
    invalid(() => normalizeChatRequest({ messages: [{ ...user, name: badName }] }), 'INVALID_MESSAGE_NAME', 'messages.name');
  }

  // 6. stream_options: {} allowed even when non-streaming, invalid keys/usage rejected
  assert.equal(normalizeChatRequest({ messages: [user], stream_options: {} }).stream_options, undefined);
  assert.equal(normalizeChatRequest({ messages: [user], stream: true, stream_options: {} }).stream_options, undefined);
  invalid(() => normalizeChatRequest({ messages: [user], stream_options: { extra: true } }), 'UNSUPPORTED_PARAMETER', 'stream_options.extra');
  invalid(() => normalizeChatRequest({ messages: [user], stream_options: { include_usage: true } }), 'INVALID_STREAM_OPTIONS', 'stream_options');

  // 7. Nested error.param up to 160 chars is preserved through errorPayload without truncation or value reflection
  const longKey = 'x'.repeat(64);
  let captured: { param?: string } | undefined;
  try {
    normalizeChatRequest({
      messages: [
        user,
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"key":"a"}', [longKey]: 'SENSITIVE' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      ],
      tools: [tool],
    });
  } catch (err) {
    captured = err as { param?: string };
  }
  assert.ok(captured);
  assert.equal(captured!.param, 'messages.tool_calls.function.' + longKey);
  const payload = errorPayload(captured as never);
  assert.equal(payload.error.param, 'messages.tool_calls.function.' + longKey);
  assert.equal(JSON.stringify(payload).includes('SENSITIVE'), false);
  invalid(() => normalizeResponsesRequest({ input: 'hi', reasoning: { extra_secret: '1' } }), 'UNSUPPORTED_PARAMETER', 'reasoning.extra_secret');
  invalid(() => normalizeResponsesRequest({ input: [{ role: 'user', content: 'hi', extra_secret: '1' }] }), 'UNSUPPORTED_PARAMETER', 'input.extra_secret');
  invalid(() => normalizeResponsesRequest({ tools: [flatTool], input: [{ type: 'function_call', name: 'lookup', call_id: 'c1', arguments: '{}', parsed_arguments: {} }] }), 'UNSUPPORTED_PARAMETER', 'input.parsed_arguments');
  assert.equal(errorPayload({ code: 'UNSUPPORTED_PARAMETER', status: 400, param: 'p'.repeat(160) }).error.param, 'p'.repeat(160));
  assert.equal(errorPayload({ code: 'UNSUPPORTED_PARAMETER', status: 400, param: 'p'.repeat(161) }).error.param, null);

  // 8. Full canonical prompt byte-for-byte invariance with all inert OpenAI fields supplied
  const bareChat = normalizeChatRequest({ model: 'gemini-argon', messages: [user] });
  const richChat = normalizeChatRequest({
    model: 'gemini-argon',
    user: 'user-secret-tag',
    metadata: { trace: 'trace-secret' },
    stop: ['STOP_TOKEN'],
    n: 1,
    service_tier: 'priority',
    logit_bias: { '10': -5 },
    verbosity: 'high',
    modalities: ['text'],
    store: null,
    stream_options: {},
    messages: [{ ...user, name: 'alice_operator' }],
  });
  assert.deepEqual(buildCanonicalPrompt(richChat), buildCanonicalPrompt(bareChat));

  const bareResp = normalizeResponsesRequest({ model: 'gemini-argon', input: 'hello' }).body;
  const richResp = normalizeResponsesRequest({
    model: 'gemini-argon',
    user: 'resp-user-tag',
    metadata: { trace: 'resp-trace' },
    service_tier: 'flex',
    truncation: 'auto',
    store: null,
    input: 'hello',
  }).body;
  assert.deepEqual(buildCanonicalPrompt(richResp), buildCanonicalPrompt(bareResp));
});

test('canonical prompt places gateway tool protocol after caller system prompt and appends recency reminder only when tools are enabled', () => {
  const callerSystem = { role: 'system', content: 'caller system prompt' };
  const enabledPrompt = buildCanonicalPrompt(normalizeChatRequest({
    model: 'gemini-argon',
    messages: [callerSystem, user],
    tools: [tool],
    tool_choice: 'auto',
  })).messages[0]!.content;
  assert.ok(enabledPrompt.includes('caller system prompt'));
  assert.ok(enabledPrompt.includes('# Available Local Tools'));
  assert.ok(enabledPrompt.indexOf('caller system prompt') < enabledPrompt.indexOf('# Available Local Tools'));
  assert.ok(enabledPrompt.includes('[Tool Protocol Reminder]'));
  assert.ok(enabledPrompt.includes('`lookup`'));
  assert.ok(enabledPrompt.includes('in your visible assistant response.'));
  assert.ok(enabledPrompt.endsWith('Stop immediately after your tool_call block(s) and never emit [Caller tool result] yourself.'));

  for (const disabledBody of [
    normalizeChatRequest({ model: 'gemini-argon', messages: [callerSystem, user] }),
    normalizeChatRequest({ model: 'gemini-argon', messages: [callerSystem, user], tools: [tool], tool_choice: 'none' }),
  ]) {
    const disabledPrompt = buildCanonicalPrompt(disabledBody).messages[0]!.content;
    assert.equal(disabledPrompt.includes('[Tool Protocol Reminder]'), false);
  }
});

test('assistant replay reasoning_content and reasoning metadata are accepted and stripped cleanly while non-assistant roles stay rejected', () => {
  const replayed = normalizeChatRequest({
    model: 'gemini-hydrogen',
    messages: [
      user,
      { role: 'assistant', content: 'Checking now.', reasoning_content: 'Internal reasoning text that must be stripped', reasoning: null },
      { role: 'user', content: 'Continue' },
      { role: 'assistant', content: 'Done.', reasoning_content: null, reasoning: 'Secondary reasoning trace' },
      { role: 'user', content: 'Verify' },
    ],
  });
  assert.equal(replayed.messages.length, 5);
  assert.equal(Object.hasOwn(replayed.messages[1]!, 'reasoning_content'), false);
  assert.equal(Object.hasOwn(replayed.messages[1]!, 'reasoning'), false);
  const rendered = buildCanonicalPrompt(replayed).messages[0]!.content;
  assert.equal(rendered.includes('Internal reasoning text that must be stripped'), false);
  assert.equal(rendered.includes('Secondary reasoning trace'), false);

  for (const role of ['user', 'system', 'developer']) {
    invalid(() => normalizeChatRequest({ messages: [{ role, content: 'x', reasoning_content: 'nope' }, user] }), 'UNSUPPORTED_PARAMETER', 'messages.reasoning_content');
    invalid(() => normalizeChatRequest({ messages: [{ role, content: 'x', reasoning: 'nope' }, user] }), 'UNSUPPORTED_PARAMETER', 'messages.reasoning');
  }
  invalid(() => normalizeChatRequest({ messages: [user, { role: 'assistant', content: 'x', reasoning_content: 123 }] }), 'UNSUPPORTED_PARAMETER', 'messages.reasoning_content');
  invalid(() => normalizeChatRequest({ messages: [user, { role: 'assistant', content: 'x', reasoning: { text: 'bad' } }] }), 'UNSUPPORTED_PARAMETER', 'messages.reasoning');
});

test('Responses replay accepts unified SDK metadata, assistant message.phase, strips bounded reasoning items with canonical prompt usage, and fails closed on compaction/unknown input types', () => {
  // 1. Assistant message.phase ("commentary", "final_answer", null) and unified replay id/status metadata on all message roles
  const phased = normalizeResponsesRequest({
    model: 'gemini-neon',
    input: [
      { type: 'message', id: null, role: 'developer', status: 'completed', content: 'Be terse.' },
      { type: 'message', id: '', role: 'user', status: 'completed', phase: null, content: 'Check file' },
      { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking the file.' }] },
      { type: 'message', id: 'msg_2', role: 'assistant', status: null, phase: 'final_answer', content: [{ type: 'output_text', text: 'All good.' }] },
      { type: 'message', id: 'msg_3', role: 'assistant', status: 'completed', phase: null, content: [{ type: 'output_text', text: 'Done.' }] },
      { role: 'user', content: 'Next' },
    ],
  });
  assert.equal(phased.body.messages.length, 6);
  assert.equal(phased.body.messages[2]!.content, 'Checking the file.');
  assert.equal(phased.body.messages[3]!.content, 'All good.');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'message', role: 'user', phase: 'final_answer', content: 'Hi' }] }), 'UNSUPPORTED_PARAMETER', 'input.phase');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'message', role: 'assistant', phase: 'thinking', content: 'Hi' }] }), 'UNSUPPORTED_PARAMETER', 'input.phase');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'message', id: 'bad\nid', role: 'user', content: 'Hi' }] }), 'INVALID_INPUT_ITEM', 'input.id');

  // 2. Replayed reasoning items (empty placeholder and populated summary/content/encrypted_content) are validated and stripped cleanly;
  //    canonical prompt char count is byte-for-byte invariant regardless of stripped reasoning blobs.
  const encryptedBlob = 'gAAAAAB_' + 'A'.repeat(20_000);
  const bare = normalizeResponsesRequest({
    model: 'gemini-neon',
    input: [
      { role: 'user', content: 'Hi' },
      { type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: 'Hello' }] },
      { role: 'user', content: 'Follow up' },
    ],
  });
  const withReasoning = normalizeResponsesRequest({
    model: 'gemini-neon',
    include: ['reasoning.encrypted_content'],
    input: [
      { role: 'user', content: 'Hi' },
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: null },
      {
        type: 'reasoning',
        id: '',
        status: 'completed',
        summary: [{ type: 'summary_text', text: 'PRIVATE_SUMMARY_TRACE' }],
        content: [{ type: 'reasoning_text', text: 'PRIVATE_REASONING_TRACE' }],
        encrypted_content: encryptedBlob,
      },
      { type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: 'Hello' }] },
      { role: 'user', content: 'Follow up' },
    ],
  });
  assert.equal(withReasoning.body.messages.length, 3);
  assert.equal(withReasoning.body[CANONICAL_PROMPT_CHARS], bare.body[CANONICAL_PROMPT_CHARS]);
  assert.equal(withReasoning.body[CANONICAL_IMAGE_COUNT], 0);
  assert.deepEqual(
    estimateUsage({ promptChars: withReasoning.body[CANONICAL_PROMPT_CHARS] }),
    estimateUsage({ promptChars: bare.body[CANONICAL_PROMPT_CHARS] }),
  );
  const promptText = buildCanonicalPrompt(withReasoning.body).messages[0]!.content;
  assert.equal(promptText.includes('PRIVATE_SUMMARY_TRACE'), false);
  assert.equal(promptText.includes('PRIVATE_REASONING_TRACE'), false);
  assert.equal(promptText.includes('gAAAAAB_'), false);

  // Stripped reasoning encrypted_content uses its own 16 MiB budget separate from 4 MiB plaintext budget
  const multiTurnEncrypted = Array.from({ length: 5 }, (_, i) => ({
    type: 'reasoning',
    id: `rs_${i}`,
    summary: [],
    encrypted_content: 'E'.repeat(1024 * 1024),
  }));
  const multiTurnNorm = normalizeResponsesRequest({ model: 'gemini-neon', input: [...multiTurnEncrypted, { role: 'user', content: 'short prompt' }] });
  assert.equal(multiTurnNorm.body.messages.length, 1);
  assert.ok(multiTurnNorm.body[CANONICAL_PROMPT_CHARS] < 2000);
  const overStrippedLimit = Array.from({ length: 17 }, (_, i) => ({
    type: 'reasoning',
    id: `rs_over_${i}`,
    summary: [],
    encrypted_content: 'E'.repeat(1024 * 1024),
  }));
  invalid(() => normalizeResponsesRequest({ model: 'gemini-neon', input: [...overStrippedLimit, { role: 'user', content: 'short' }] }), 'REQUEST_TOO_LARGE');

  // 3. Input containing ONLY reasoning items (with or without instructions) fails with INPUT_REQUIRED
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', id: 'rs_only', summary: [], encrypted_content: null }] }), 'INPUT_REQUIRED', 'input');
  invalid(() => normalizeResponsesRequest({ instructions: 'be brief', input: [{ type: 'reasoning', id: 'rs_only', summary: [], encrypted_content: null }] }), 'INPUT_REQUIRED', 'input');

  // 4. Malformed reasoning items fail closed
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', status: 'in_progress', summary: [] }, user] }), 'INVALID_INPUT_STATUS');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', summary: 'bad' }, user] }), 'INVALID_REASONING_ITEM', 'input.summary');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', summary: [{ type: 'output_text', text: 'x' }] }, user] }), 'UNSUPPORTED_CONTENT_TYPE', 'input.summary');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', content: [{ type: 'summary_text', text: 'x' }] }, user] }), 'UNSUPPORTED_CONTENT_TYPE', 'input.content');
  invalid(() => normalizeResponsesRequest({ input: [{ type: 'reasoning', extra_key: 1 }, user] }), 'UNSUPPORTED_PARAMETER', 'input.extra_key');

  // 5. Compaction, additional_tools, configuration_update, and unknown item types fail BEFORE message keys() with UNSUPPORTED_INPUT_TYPE
  for (const unsupportedItem of [
    { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque-blob' },
    { type: 'additional_tools', role: 'developer', tools: [] },
    { type: 'configuration_update', reasoning: { effort: 'high' } },
    { type: 'web_search_call', id: 'ws_1', status: 'completed' },
  ]) {
    invalid(() => normalizeResponsesRequest({ input: [user, unsupportedItem] }), 'UNSUPPORTED_INPUT_TYPE', 'input.type');
  }
});

test('Chat Completions validates and strips replayed assistant tool_calls[].extra_content.google.thought_signature (Issue #16)', () => {
  const readTool = [{ type: 'function', function: { name: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
  const makeReq = (extraContent: unknown) => ({
    model: 'gemini-neon',
    tools: readTool,
    messages: [
      { role: 'user', content: 'Inspect README.md' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'Read', arguments: '{"path":"README.md"}' },
            ...(extraContent !== undefined ? { extra_content: extraContent } : {}),
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'README contents' },
      { role: 'user', content: 'Summarize' },
    ],
  });

  const bare = normalizeChatRequest(makeReq(undefined));
  for (const validExtra of [
    null,
    {},
    { google: null },
    { google: {} },
    { google: { thought_signature: null } },
    { google: { thought_signature: 'skip_thought_signature_validator' } },
    { google: { thought_signature: 'CgQIBhAB' + 'A'.repeat(2048) } },
  ]) {
    const norm = normalizeChatRequest(makeReq(validExtra));
    assert.equal(Object.hasOwn(norm.messages[1]!.tool_calls![0]!, 'extra_content'), false);
    assert.equal(norm[CANONICAL_PROMPT_CHARS], bare[CANONICAL_PROMPT_CHARS]);
    assert.deepEqual(
      estimateUsage({ promptChars: norm[CANONICAL_PROMPT_CHARS] }),
      estimateUsage({ promptChars: bare[CANONICAL_PROMPT_CHARS] }),
    );
    const rendered = buildCanonicalPrompt(norm).messages[0]!.content;
    assert.equal(rendered.includes('skip_thought_signature_validator'), false);
    assert.equal(rendered.includes('CgQIBhAB'), false);
  }

  // Stripped thought_signature uses dedicated 16 MiB strippedSlots budget separate from 4 MiB plaintext budget
  const makeMultiTurnSigReq = (turns: number, sigBytes: number) => ({
    model: 'gemini-neon',
    tools: readTool,
    messages: [
      { role: 'user', content: 'Start' },
      ...Array.from({ length: turns }, (_, i) => [
        {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: `call_sig_${i}`,
            type: 'function',
            function: { name: 'Read', arguments: '{"path":"README.md"}' },
            extra_content: { google: { thought_signature: 'S'.repeat(sigBytes) } },
          }],
        },
        { role: 'tool', tool_call_id: `call_sig_${i}`, content: 'ok' },
      ]).flat(),
      { role: 'user', content: 'Done' },
    ],
  });
  const fiveMiB = normalizeChatRequest(makeMultiTurnSigReq(5, 1024 * 1024));
  assert.ok(fiveMiB[CANONICAL_PROMPT_CHARS] < 4000);
  invalid(() => normalizeChatRequest(makeMultiTurnSigReq(17, 1024 * 1024)), 'REQUEST_TOO_LARGE');
  invalid(() => normalizeChatRequest(makeMultiTurnSigReq(1, 4 * 1024 * 1024 + 1)), 'REQUEST_TOO_LARGE', 'messages.tool_calls.extra_content.google.thought_signature');

  // Fail-closed rejections
  for (const [badExtra, expectedCode, expectedParam] of [
    ['not-an-object', 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content'],
    [['arr'], 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content'],
    [123, 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content'],
    [{ openai: { x: 1 } }, 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content.openai'],
    [{ google: 'bad' }, 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content.google'],
    [{ google: { other: 'x' } }, 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content.google.other'],
    [{ google: { thought_signature: 123 } }, 'UNSUPPORTED_PARAMETER', 'messages.tool_calls.extra_content.google.thought_signature'],
    [{ google: { thought_signature: '\ud800' } }, 'INVALID_TEXT', 'messages.tool_calls.extra_content.google.thought_signature'],
  ] as Array<[unknown, string, string]>) {
    invalid(() => normalizeChatRequest(makeReq(badExtra)), expectedCode, expectedParam);
  }

  // native_search and native_youtube continue rejecting tool_calls history even with extra_content
  invalid(
    () => normalizeChatRequest({
      model: 'gemini-hydrogen',
      thinking_level: 1,
      native_search: true,
      messages: makeReq({ google: { thought_signature: 'skip_thought_signature_validator' } }).messages,
    }),
    'NATIVE_SEARCH_TOOL_HISTORY_UNSUPPORTED',
  );
  invalid(
    () => normalizeChatRequest({
      model: 'gemini-hydrogen',
      thinking_level: 1,
      native_youtube: true,
      messages: makeReq({ google: { thought_signature: 'skip_thought_signature_validator' } }).messages,
    }),
    'NATIVE_YOUTUBE_TOOL_HISTORY_UNSUPPORTED',
  );
});

test('normalizeResponsesRequest includePrompts=false matches full body parity and normalizeChatRequest isolates cloned tools', () => {
  const callerTools = [{
    type: 'function',
    function: {
      name: 'lookup',
      description: 'Find record',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
    },
  }];
  const responsesPayload = {
    model: 'gemini-neon',
    instructions: 'Be concise.',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'First turn' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Acknowledged.' }] },
      { role: 'user', content: 'Second turn' },
    ],
    tools: [{ type: 'function', name: 'lookup', description: 'Find record', parameters: callerTools[0]!.function.parameters }],
  };
  const full = normalizeResponsesRequest(responsesPayload);
  const bodyOnly = normalizeResponsesRequest(responsesPayload, { includePrompts: false });
  assert.equal(full.systemPrompt, 'Be concise.');
  assert.equal(full.userPrompt, 'First turn\nSecond turn');
  assert.equal(Object.hasOwn(bodyOnly, 'systemPrompt'), false);
  assert.equal(Object.hasOwn(bodyOnly, 'userPrompt'), false);
  assert.deepEqual(bodyOnly.body, full.body);
  assert.equal(bodyOnly.body[CANONICAL_PROMPT_CHARS], full.body[CANONICAL_PROMPT_CHARS]);
  assert.equal(bodyOnly.body[CANONICAL_IMAGE_COUNT], full.body[CANONICAL_IMAGE_COUNT]);

  // Defensive clone isolation on normalizeChatRequest tools
  const chatBody = normalizeChatRequest({ model: 'gemini-neon', messages: [user], tools: callerTools });
  callerTools[0]!.function.parameters.properties.q.type = 'number';
  assert.equal((chatBody.tools[0]!.function.parameters as { properties: { q: { type: string } } }).properties.q.type, 'string');
  const noToolsBody = normalizeChatRequest({ model: 'gemini-neon', messages: [user] });
  assert.deepEqual(noToolsBody.tools, []);
});
