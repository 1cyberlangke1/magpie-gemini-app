import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileOutputSchema,
  compilePromptTools,
  HISTORICAL_OBJECT_SCHEMA,
  stripSchemaAnnotations,
  validatePromptToolArguments,
} from '../src/prompt-tool-schema.ts';
import {
  compileToolPolicy,
  getCompiledSerializedTools,
  validateToolCall,
} from '../src/tool-protocol-policy.ts';
import { parseBoundedJson } from '../src/tool-protocol-json.ts';
import { flattenMessages } from '../src/tool-protocol-messages.ts';
import {
  NATIVE_MODELS,
  buildCanonicalPrompt,
  normalizeChatRequest,
  normalizeResponsesRequest,
} from '../src/openai-contract.ts';
import {
  replaceControlCharsWithSpace,
  stripControlChars,
} from '../src/text-guards.ts';
import {
  createValidatedImageCache,
  decodeDocumentDataUrl,
  decodeVideoDataUrl,
} from '../src/image-input.ts';
import { parseRemoteImageUrl } from '../src/image-url.ts';
import { commonPrefixBytes } from '../src/native-error-recovery.ts';

const DEFAULT_MODEL = NATIVE_MODELS[0] ?? 'gemini-3-flash';

function expectErrorCode(fn: () => unknown, code: string, status?: number, param?: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err && typeof err === 'object');
    const rec = err as { code?: unknown; status?: unknown; param?: unknown; toolProtocolReason?: unknown };
    assert.equal(rec.code, code);
    if (status !== undefined) assert.equal(rec.status, status);
    if (param !== undefined) assert.equal(rec.param, param);
    return true;
  });
}

function expectJsonReason(input: unknown, reason: string): void {
  assert.throws(() => parseBoundedJson(input), (err: unknown) => {
    assert.ok(err && typeof err === 'object');
    const rec = err as { code?: unknown; toolProtocolReason?: unknown };
    assert.equal(rec.code, 'INVALID_TOOL_JSON');
    assert.equal(rec.toolProtocolReason, reason);
    return true;
  });
}

void test('validatePromptToolArguments enforces astral code-point minLength/maxLength equivalence', () => {
  const schema = {
    type: 'object',
    properties: {
      single: { type: 'string', minLength: 1, maxLength: 1 },
      mixed: { type: 'string', minLength: 5, maxLength: 5 },
      unbounded: { type: 'string' },
    },
  };
  assert.equal(validatePromptToolArguments({ single: '😀', mixed: 'a😀b🚀c', unbounded: 'hello 😀' }, schema), true);
  assert.equal(validatePromptToolArguments({ single: 'a' }, schema), true);

  expectErrorCode(() => validatePromptToolArguments({ single: '' }, schema), 'TOOL_ARGUMENT_SCHEMA_MISMATCH', 502);
  expectErrorCode(() => validatePromptToolArguments({ single: '😀😁' }, schema), 'TOOL_ARGUMENT_SCHEMA_MISMATCH', 502);
  expectErrorCode(() => validatePromptToolArguments({ mixed: 'a😀b🚀' }, schema), 'TOOL_ARGUMENT_SCHEMA_MISMATCH', 502);
  expectErrorCode(() => validatePromptToolArguments({ mixed: 'a😀b🚀cd' }, schema), 'TOOL_ARGUMENT_SCHEMA_MISMATCH', 502);

  // Verify patternProperties still works when present and is skipped cleanly when absent.
  const patternSchema = {
    type: 'object',
    patternProperties: { '^(.*)$': { type: 'integer' } },
  };
  assert.equal(validatePromptToolArguments({ a: 1, b: 2 }, patternSchema), true);
  expectErrorCode(() => validatePromptToolArguments({ a: 'nope' }, patternSchema), 'TOOL_ARGUMENT_SCHEMA_MISMATCH', 502);
});

void test('stripSchemaAnnotations rejects 5,000-deep schemas with TOOL_SIZE_LIMIT (400) instead of RangeError', () => {
  let deepProps: Record<string, unknown> = { type: 'string', title: 'leaf' };
  for (let i = 0; i < 5000; i++) {
    deepProps = { type: 'object', title: `lvl-${String(i)}`, properties: { a: deepProps } };
  }
  expectErrorCode(() => stripSchemaAnnotations(deepProps), 'TOOL_SIZE_LIMIT', 400, 'tools.depth');

  let deepItems: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < 5000; i++) {
    deepItems = { type: 'array', items: deepItems };
  }
  expectErrorCode(() => stripSchemaAnnotations(deepItems), 'TOOL_SIZE_LIMIT', 400, 'tools.depth');

  let deepAnyOf: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < 5000; i++) {
    deepAnyOf = { anyOf: [deepAnyOf] };
  }
  expectErrorCode(() => stripSchemaAnnotations(deepAnyOf), 'TOOL_SIZE_LIMIT', 400, 'tools.depth');

  // Normal schema strips annotations cleanly.
  const cleaned = stripSchemaAnnotations({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'Root',
    type: 'object',
    properties: {
      name: { type: 'string', format: 'email', default: 'a@b.com' },
    },
  });
  assert.deepEqual(cleaned, {
    type: 'object',
    properties: { name: { type: 'string' } },
  });
});

void test('compilePromptTools, compileToolPolicy, and HISTORICAL_OBJECT_SCHEMA share metadata and validation', () => {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Fetch weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    },
    {
      type: 'function',
      function: { name: 'ping' },
    },
  ];
  const registry = compilePromptTools(tools);
  assert.equal(registry.get('ping')?.parameters, HISTORICAL_OBJECT_SCHEMA);

  const policy = compileToolPolicy(tools, 'none');
  assert.equal(getCompiledSerializedTools(policy), JSON.stringify(tools));

  // Historical validation succeeds via hoisted HISTORICAL_OBJECT_SCHEMA even when policy is disabled.
  validateToolCall('legacy_tool', { any: 'value', nested: [1, 2] }, policy, { status: 400, historical: true });
  expectErrorCode(
    () => { validateToolCall('legacy_tool', ['not-an-object'], policy, { status: 400, historical: true }); },
    'INVALID_TOOL_ARGUMENTS',
    400,
  );

  // Lone surrogate in tool description is still rejected.
  expectErrorCode(
    () => compilePromptTools([{ type: 'function', function: { name: 'bad_desc', description: '\ud800' } }]),
    'INVALID_TOOL_STRING',
    400,
  );
});

void test('compileOutputSchema reuses already-compiled schemas and normalizeResponsesRequest avoids double compilation', () => {
  const compiled = compileOutputSchema({
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'],
    additionalProperties: false,
  });
  assert.equal(compileOutputSchema(compiled), compiled);

  const res = normalizeResponsesRequest({
    model: DEFAULT_MODEL,
    input: 'Say hi in JSON',
    text: {
      format: {
        type: 'json_schema',
        name: 'greeting',
        strict: true,
        schema: {
          type: 'object',
          properties: { greeting: { type: 'string' } },
          required: ['greeting'],
          additionalProperties: false,
        },
      },
    },
  });
  const rf = res.body.response_format;
  assert.ok(rf && rf.type === 'json_schema');
  const schema = rf.json_schema.schema;
  assert.equal(compileOutputSchema(schema), schema);
});

void test('parseBoundedJson preserves unescaped/escaped/surrogate/scalar parity', () => {
  // Unescaped strings (ASCII, BMP, astral)
  assert.equal(parseBoundedJson('"hello world"'), 'hello world');
  assert.equal(parseBoundedJson('"中文 😀🚀 café"'), '中文 😀🚀 café');

  // Escaped strings
  assert.equal(parseBoundedJson('"a\\nb\\tc\\"d\\\\e\\/f\\bg\\fh\\ri"'), 'a\nb\tc"d\\e/f\bg\fh\ri');
  assert.equal(parseBoundedJson('"\\uD83D\\uDE00"'), '😀');
  assert.equal(parseBoundedJson('"\\u0041\\u4e2d"'), 'A中');

  // Invalid surrogates (both unescaped and escaped)
  expectJsonReason('"\ud800"', 'invalid_surrogate');
  expectJsonReason('"\udc00"', 'invalid_surrogate');
  expectJsonReason('"a\ud800b"', 'invalid_surrogate');
  expectJsonReason('"\udc00\ud800"', 'invalid_surrogate');
  expectJsonReason('"\\uD800"', 'invalid_surrogate');
  expectJsonReason('"\\uDC00"', 'invalid_surrogate');

  // String syntax errors
  expectJsonReason('"a\nb"', 'raw_newline_in_string');
  expectJsonReason('"a\rb"', 'raw_newline_in_string');
  expectJsonReason('"a\x01b"', 'control_char_in_string');
  expectJsonReason('"\\q"', 'invalid_escape');
  expectJsonReason('"\\u123"', 'invalid_escape');
  expectJsonReason('"unterminated', 'unterminated_json');

  // Scalars without JSON.parse
  assert.equal(parseBoundedJson('true'), true);
  assert.equal(parseBoundedJson('false'), false);
  assert.equal(parseBoundedJson('null'), null);
  assert.equal(parseBoundedJson('0'), 0);
  assert.ok(Object.is(parseBoundedJson('-0'), -0));
  assert.equal(parseBoundedJson('42'), 42);
  assert.equal(parseBoundedJson('-123.456'), -123.456);
  assert.equal(parseBoundedJson('1.5e+2'), 150);
  assert.equal(parseBoundedJson('-2.5E-2'), -0.025);
  expectJsonReason('1e309', 'nonfinite_number');

  // Child-was-string syntax error distinction
  expectJsonReason('{"a":"x" "b":1}', 'unexpected_token_after_string');
  expectJsonReason('{"a":1 "b":2}', 'invalid_syntax');
});

void test('flattenMessages prevalidatedToolArgs matches unoptimized output byte-for-byte', () => {
  const messages = [
    { role: 'system', content: 'Be helpful.' },
    { role: 'user', content: 'Check weather and time.' },
    {
      role: 'assistant',
      content: 'Checking now.',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: {
            name: 'get_weather',
            arguments: JSON.stringify({ city: 'Taipei "TW"', days: 3, emoji: '☀️', nested: [true, null, 1.5] }),
          },
        },
        {
          id: 'call_2',
          type: 'function',
          function: {
            name: 'get_time',
            arguments: JSON.stringify({ tz: 'Asia/Taipei' }),
          },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1', content: '{"temp":25}' },
    { role: 'tool', tool_call_id: 'call_2', content: '{"time":"12:00"}' },
    { role: 'assistant', content: 'It is 25C at 12:00.', tool_calls: [] },
  ];

  const baseline = flattenMessages(messages, { prevalidatedToolArgs: false });
  const fast = flattenMessages(messages, { prevalidatedToolArgs: true });
  assert.deepEqual(fast, baseline);

  // Also verify through normalizeChatRequest + buildCanonicalPrompt round-trip.
  const body = normalizeChatRequest({
    model: DEFAULT_MODEL,
    tools: [
      { type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'get_time', parameters: { type: 'object' } } },
    ],
    messages: [
      { role: 'user', content: 'Check weather.' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{ "city" : "Taipei" }' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
    ],
  });
  const built = buildCanonicalPrompt(body);
  assert.ok(String(built.messages[0]?.content).includes('[{"id":"call_1","name":"get_weather","arguments":{"city":"Taipei"}}]'));
});

void test('text-guards fast-path preserves exact parity on clean and control-char strings', () => {
  const clean = 'Hello, world! 中文 😀 12345';
  assert.equal(replaceControlCharsWithSpace(clean), clean);
  assert.equal(replaceControlCharsWithSpace(''), '');

  assert.equal(replaceControlCharsWithSpace('\x00'), ' ');
  assert.equal(replaceControlCharsWithSpace('\x00\x01\x1f'), ' ');
  assert.equal(replaceControlCharsWithSpace('a\x01\x02b\x7f\x80\x9fc'), 'a b c');
  assert.equal(replaceControlCharsWithSpace('\nab\r\n'), ' ab ');
  assert.equal(replaceControlCharsWithSpace('😀\x07😁'), '😀 😁');

  const cleanWithTabLf = 'Hello\tworld\nLine 2 😀';
  assert.equal(stripControlChars(cleanWithTabLf), cleanWithTabLf);
  assert.equal(stripControlChars(''), '');

  assert.equal(stripControlChars('\x00\x08\x0b\x0c\x0e\x1f\x7f\x80\x9f'), '');
  assert.equal(stripControlChars('a\x00\x01b\tc\nd\x7fe\x9ff'), 'ab\tc\ndef');
  assert.equal(stripControlChars('😀\x00😁\x85🚀'), '😀😁🚀');
});

void test('decodeDocumentDataUrl and decodeVideoDataUrl share header parsing and error codes', () => {
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');
  const pdfUrl = `data:APPLICATION/PDF;base64,${pdfBytes.toString('base64')}`;
  const cache = createValidatedImageCache();

  const decoded1 = decodeDocumentDataUrl(pdfUrl, cache);
  assert.equal(decoded1.kind, 'document');
  assert.equal(decoded1.mimeType, 'application/pdf');
  assert.deepEqual(decoded1.data, pdfBytes);
  assert.equal(decoded1.url, `data:application/pdf;base64,${pdfBytes.toString('base64')}`);

  const decoded2 = decodeDocumentDataUrl(pdfUrl, cache);
  assert.equal(decoded2.data, decoded1.data);

  expectErrorCode(() => decodeDocumentDataUrl(123), 'INVALID_DOCUMENT_URL', 400);
  expectErrorCode(() => decodeDocumentDataUrl('https://example.com/a.pdf'), 'UNSUPPORTED_DOCUMENT_URL', 400);
  expectErrorCode(() => decodeDocumentDataUrl('data:application/pdf;base64'), 'INVALID_DOCUMENT_DATA_URL', 400);
  expectErrorCode(() => decodeDocumentDataUrl('data:application/pdf;base64,'), 'INVALID_DOCUMENT_DATA_URL', 400);
  expectErrorCode(() => decodeDocumentDataUrl('data:application/pdf;base64,!!!'), 'INVALID_DOCUMENT_DATA_URL', 400);
  expectErrorCode(() => decodeDocumentDataUrl('data:text/plain;base64,AAAA'), 'UNSUPPORTED_DOCUMENT_FORMAT', 400);

  expectErrorCode(() => decodeVideoDataUrl(null), 'INVALID_VIDEO_URL', 400);
  expectErrorCode(() => decodeVideoDataUrl('https://example.com/a.mp4'), 'UNSUPPORTED_VIDEO_URL', 400);
  expectErrorCode(() => decodeVideoDataUrl('data:video/mp4;base64'), 'INVALID_VIDEO_DATA_URL', 400);
  expectErrorCode(() => decodeVideoDataUrl('data:video/mp4;base64,'), 'INVALID_VIDEO_DATA_URL', 400);
  expectErrorCode(() => decodeVideoDataUrl('data:video/mp4;base64,!!!'), 'INVALID_VIDEO_DATA_URL', 400);
  expectErrorCode(() => decodeVideoDataUrl('data:video/x-msvideo;base64,AAAA'), 'UNSUPPORTED_VIDEO_FORMAT', 400);
});

void test('commonPrefixBytes does not split UTF-16 surrogate pairs', () => {
  assert.equal(commonPrefixBytes('😀', '😁'), 0);
  assert.equal(commonPrefixBytes('a😀', 'a😁'), 1);
  assert.equal(commonPrefixBytes('😀a', '😀b'), 4);
  assert.equal(commonPrefixBytes('hello', 'help'), 3);
  assert.equal(commonPrefixBytes('same', 'same'), 4);
  assert.equal(commonPrefixBytes('', 'abc'), 0);
});

void test('parseRemoteImageUrl blocks localdomain and arpa suffixes consistently', () => {
  expectErrorCode(() => parseRemoteImageUrl('https://localhost.localdomain/img.png'), 'UNSAFE_IMAGE_URL', 400);
  expectErrorCode(() => parseRemoteImageUrl('https://host.localdomain/img.png'), 'UNSAFE_IMAGE_URL', 400);
  expectErrorCode(() => parseRemoteImageUrl('https://1.0.0.127.in-addr.arpa/img.png'), 'UNSAFE_IMAGE_URL', 400);
  expectErrorCode(() => parseRemoteImageUrl('https://e.f.ip6.arpa/img.png'), 'UNSAFE_IMAGE_URL', 400);

  const ok = parseRemoteImageUrl('https://example.com/image.png');
  assert.equal(ok.href, 'https://example.com/image.png');
});
