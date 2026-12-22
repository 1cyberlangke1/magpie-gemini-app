import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES,
  MODEL_SPECS,
  normalizeChatRequest,
  resolveNativeSearchMaxPromptBytes,
} from '../src/openai-contract.ts';
import {
  compilePromptToolsWithMeta,
  resolvePromptToolLimits,
} from '../src/prompt-tool-schema.ts';
import { decodeThoughtPayloadWithMeta } from '../src/gateway/output-recovery.ts';
const decodeThoughtPayload = (p: unknown, o?: { preferWrapped?: boolean }) => decodeThoughtPayloadWithMeta(p, o)?.text ?? null;
import { decodeImageDataUrl } from '../src/image-input.ts';
import { createOpenCodeFetch, type OpenTurnFunction } from '../extensions/opencode/fetch.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { TINY_PNG_URL } from './mcp-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync } from './strict-helpers.ts';

function buildThoughtFrame({ text, thought, complete = true }: { text?: string; thought?: Buffer; complete?: boolean }): Buffer {
  const modelFields = [
    m(1, Buffer.from('resp-1')),
    ...(text ? [m(2, m(1, Buffer.from(text, 'utf8')))] : []),
    ...(thought ? [m(12, m(1, thought))] : []),
  ];
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, Buffer.concat(modelFields)),
        ...(complete ? [v(9, 1)] : []),
        m(30, Buffer.from('Used 4 Neon High model')),
        v(41, 3),
        v(42, 2),
      ]),
    ),
  );
}

void test('advisory contextWindow defaults to 256k for gemini-neon, gemini-carbon, and gemini-helium', () => {
  assert.equal(MODEL_SPECS['gemini-neon']?.contextWindow, 256000);
  assert.equal(MODEL_SPECS['gemini-carbon']?.contextWindow, 256000);
  assert.equal(MODEL_SPECS['gemini-helium']?.contextWindow, 256000);
});

void test('decodeThoughtPayload preserves direct UTF-8 plaintext and unwraps 12.1.1 protobuf wrapper safely', () => {
  const plain = Buffer.from('\nFirst line of thought\nSecond line', 'utf8');
  assert.equal(decodeThoughtPayload(plain), '\nFirst line of thought\nSecond line');

  const wrapped = m(1, Buffer.from('Wrapped thought text', 'utf8'));
  assert.equal(decodeThoughtPayload(wrapped), 'Wrapped thought text');
  assert.equal(decodeThoughtPayload(wrapped, { preferWrapped: true }), 'Wrapped thought text');

  const garbage = Buffer.from([0xff, 0xfe, 0x00, 0x01]);
  assert.equal(decodeThoughtPayload(garbage), null);
});

void test('native_search auto mode and GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES validation', () => {
  const canonical = normalizeChatRequest({
    model: 'gemini-hydrogen',
    native_search: 'auto',
    messages: [{ role: 'user', content: 'What is 2 + 2?' }],
  });
  assert.equal(canonical.native_search, 'auto');

  assert.equal(resolveNativeSearchMaxPromptBytes(undefined), DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES);
  assert.equal(resolveNativeSearchMaxPromptBytes('65536'), 65536);
  assert.throws(
    () => resolveNativeSearchMaxPromptBytes('1024'),
    (err: unknown) => (err as { code?: string }).code === 'INVALID_NATIVE_SEARCH_MAX_PROMPT_BYTES',
  );
});

void test('resolvePromptToolLimits enforces bounded tool limits in compilePromptToolsWithMeta', () => {
  const limits = resolvePromptToolLimits({
    maxTools: 280,
    maxDeclarationBytes: 655360,
  });
  assert.equal(limits.tools, 280);
  assert.equal(limits.declarationBytes, 655360);

  const tools = Array.from({ length: 260 }, (_, i) => ({
    type: 'function',
    function: { name: `tool_${String(i)}`, parameters: { type: 'object', properties: {} } },
  }));
  assert.throws(
    () => compilePromptToolsWithMeta(tools),
    (err: unknown) => (err as { code?: string }).code === 'TOOL_SIZE_LIMIT',
  );
  const compiled = compilePromptToolsWithMeta(tools, limits).registry;
  assert.equal(compiled.size, 260);
});

void test('image input accepts detail high/low and strips harmless trailing bytes after PNG IEND', () => {
  const basePng = decodeImageDataUrl(TINY_PNG_URL).data;
  const withTrailer = Buffer.concat([basePng, Buffer.from('trailing-xmp-metadata', 'utf8')]);
  const dataUrl = `data:image/png;base64,${withTrailer.toString('base64')}`;
  const decoded = decodeImageDataUrl(dataUrl);
  assert.equal(decoded.data.length, basePng.length);
  assert.equal(decoded.data.equals(basePng), true);

  const canonical = normalizeChatRequest({
    model: 'gemini-hydrogen',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe' },
          { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } },
        ],
      },
    ],
  });
  assert.equal(canonical.messages.length, 1);
});

void test('OpenCode fetch streams reasoning_content when streamThoughts is enabled and enforces JSON timeout', async () => {
  const frames = [
    buildThoughtFrame({ thought: Buffer.from('Step 1', 'utf8'), complete: false }),
    buildThoughtFrame({ thought: Buffer.from('Step 1 -> Step 2', 'utf8'), text: 'Answer', complete: true }),
  ];
  const openTurn = asParam<OpenTurnFunction>(() => ({
    cancel() {},
    events: asyncFromSync(
      (function* () {
        for (const bytes of frames) yield { type: 'frame', bytes };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    ),
  }));

  const fetchWithThoughts = createOpenCodeFetch({
    resolveAccessToken: () => Promise.resolve({ accessToken: 'tok', subscriptionTier: 'pro', accountEpoch: 1 }),
    openTurn,
    streamThoughts: true,
    prefixCacheEnabled: false,
  });

  const streamRes = await fetchWithThoughts('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(streamRes.status, 200);
  const sseText = await streamRes.text();
  assert.match(sseText, /"reasoning_content":"Step 1"/);
  assert.match(sseText, /"reasoning_content":" -> Step 2"/);
  assert.match(sseText, /"content":"Answer"/);

  const slowFetch = createOpenCodeFetch({
    resolveAccessToken: () => Promise.resolve({ accessToken: 'tok', subscriptionTier: 'pro', accountEpoch: 1 }),
    openTurn: asParam<OpenTurnFunction>((_token: string, options: Record<string, unknown>) => {
      const signal = options.signal as AbortSignal | undefined;
      return {
        cancel() {},
        events: {
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise((_resolve, reject) => {
                  const onAbort = () => {
                    reject(Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' }));
                  };
                  if (signal?.aborted) onAbort();
                  else signal?.addEventListener('abort', onAbort, { once: true });
                }),
            };
          },
        },
      };
    }),
    timeoutMs: 30,
    prefixCacheEnabled: false,
  });

  const timeoutRes = await slowFetch('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-hydrogen',
      stream: false,
      messages: [{ role: 'user', content: 'slow' }],
    }),
  });
  assert.equal(timeoutRes.status, 504);
  const errBody = (await timeoutRes.json()) as { error?: { code?: string } };
  assert.equal(errBody.error?.code, 'NATIVE_TURN_TIMEOUT');
});

void test('OpenCode fetch streams Gemini 4 Neon field-6 thought summaries once mode is verified and deduplicates field-8 finals', async () => {
  const thoughtSummary = (fieldNum: number, text: string) =>
    m(fieldNum, Buffer.concat([m(1, Buffer.from(text, 'utf8')), m(6, m(1, Buffer.from(text, 'utf8')))]));
  const unresolvedSummaryFrame = (text: string) =>
    m(1003, m(1, Buffer.concat([thoughtSummary(6, text), m(30, Buffer.from('Used Legacy model'))])));
  const verifiedFrame = ({ text, complete = false, finals = [] }: { text?: string; complete?: boolean; finals?: string[] }) => {
    const modelFields = [
      m(1, Buffer.from('resp-neon-1')),
      ...(text ? [m(2, m(1, Buffer.from(text, 'utf8')))] : []),
    ];
    return m(
      1003,
      m(
        1,
        Buffer.concat([
          m(1, Buffer.concat(modelFields)),
          ...finals.map((t) => thoughtSummary(8, t)),
          ...(complete ? [v(9, 1)] : []),
          m(30, Buffer.from('Used Neon High model')),
          v(41, 3),
          v(42, 2),
        ]),
      ),
    );
  };

  const frames = [
    unresolvedSummaryFrame('Proving irrationality'),
    verifiedFrame({}),
    unresolvedSummaryFrame('Proving irrationality'),
    unresolvedSummaryFrame('Structuring proof steps'),
    verifiedFrame({ text: 'Answer' }),
    verifiedFrame({ text: 'Answer', complete: true, finals: ['Proving irrationality', 'Structuring proof steps'] }),
  ];

  const openTurn = asParam<OpenTurnFunction>(() => ({
    cancel() {},
    events: asyncFromSync(
      (function* () {
        for (const bytes of frames) yield { type: 'frame', bytes };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    ),
  }));

  const fetchWithThoughts = createOpenCodeFetch({
    resolveAccessToken: () => Promise.resolve({ accessToken: 'tok', subscriptionTier: 'pro', accountEpoch: 1 }),
    openTurn,
    streamThoughts: true,
    prefixCacheEnabled: false,
  });

  const res = await fetchWithThoughts('https://gemini-app.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      messages: [{ role: 'user', content: 'prove sqrt(2)' }],
    }),
  });
  assert.equal(res.status, 200);
  const sseText = await res.text();
  const reasonDeltas = [...sseText.matchAll(/"reasoning_content":(".*?")/g)].map((hit) => JSON.parse(hit[1] ?? '""') as string);
  assert.deepEqual(reasonDeltas, ['Proving irrationality', '\n\nStructuring proof steps']);
  assert.match(sseText, /"content":"Answer"/);
  assert.ok(sseText.indexOf('"reasoning_content":"Proving irrationality"') < sseText.indexOf('"content":"Answer"'));
});
