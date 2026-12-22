import test from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m } from '../native-wire/protobuf.ts';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { NativeDirectProvider } from '../src/native-provider.ts';
import { normalizeChatRequest } from '../src/openai-contract.ts';
import { buildContinuationPlan } from '../src/gateway/continuation-cache.ts';
import type { ContinuationBodyView } from '../src/gateway/continuation-cache.ts';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { makeFrame } from './opencode-fixture.ts';
import { TINY_GIF_URL, TINY_PNG_URL } from './mcp-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, must, parseJson, parseSseJson, runAsync, textValue } from './strict-helpers.ts';

interface ChatBody {
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens_details?: { cached_tokens?: number } };
  [key: string]: unknown;
}
interface TurnOpts {
  messages?: Array<{ role?: string; content?: unknown }>;
  images?: Array<{ blobId?: string; mimeType?: string }>;
  continuation?: Buffer;
  [key: string]: unknown;
}

// 输入：conversation id；输出：原生 continuation 句柄帧；预期：可被 extractContinuationHandle 解析。
const contFrame = (convId: string, token = 'tok_opaque_1') =>
  m(1014, m(1, Buffer.concat([
    m(1, Buffer.from(convId, 'utf8')),
    m(2, Buffer.from(token, 'utf8')),
  ])));

function makeFetch(openTurn: (token: string, opts: TurnOpts) => unknown, extra: Record<string, unknown> = {}) {
  return createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
    resolveAccessToken: () => runAsync(() => ({ accessToken: 'tok-cache', subscriptionTier: 'pro' })),
    openTurn,
    uploadImages: (_token: string, images: unknown[]) => runAsync(() => images.map((image, index) => {
      const record = asParam<{ mimeType?: string }>(image);
      return { blobId: `blob-${String(index)}`, mimeType: record.mimeType };
    })),
    prefixCacheEnabled: true,
    ...extra,
  }));
}

function request(fetchFn: ReturnType<typeof createOpenCodeFetch>, body: unknown, sessionId = 'sess-cache') {
  return fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-session': sessionId },
    body: JSON.stringify(body),
  });
}

void test('prefix cache seeds a temporaryChat continuation and reuses it as a delta hit', async () => {
  const seen: TurnOpts[] = [];
  const fetchFn = makeFetch((_token, opts) => {
    seen.push(opts);
    const isDelta = opts.continuation !== undefined;
    const convId = 'conv-hit-1';
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: contFrame(convId) };
        yield { type: 'frame', bytes: makeFrame(isDelta ? 'Next reply' : 'First reply', { convId }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  });

  const first = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [{ role: 'user', content: 'hello cache' }],
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');
  const firstBody = parseJson<ChatBody>(await first.text());
  assert.equal(firstBody.choices?.[0]?.message?.content, 'First reply');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.continuation, undefined);

  const second = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [
      { role: 'user', content: 'hello cache' },
      { role: 'assistant', content: 'First reply' },
      { role: 'user', content: 'follow up' },
    ],
  });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-gemini-prefix-cache'), 'hit');
  const secondBody = parseJson<ChatBody>(await second.text());
  assert.equal(secondBody.choices?.[0]?.message?.content, 'Next reply');
  assert.ok((secondBody.usage?.prompt_tokens_details?.cached_tokens ?? 0) > 0);
  assert.equal(seen.length, 2);
  assert.ok(Buffer.isBuffer(seen[1]?.continuation));
  const deltaMessages = must(must(seen[1]).messages);
  assert.equal(deltaMessages.length, 1);
  const deltaContent = textValue(must(deltaMessages[0]).content);
  assert.match(deltaContent, /follow up/);
  assert.doesNotMatch(deltaContent, /hello cache/);
});

void test('prefix cache falls back to full replay on a stale continuation handle and reports fallback', async () => {
  const seen: TurnOpts[] = [];
  let turn = 0;
  const fetchFn = makeFetch((_token, opts) => {
    seen.push(opts);
    turn++;
    if (turn === 1) {
      return {
        cancel() {},
        events: asyncFromSync((function* () {
          yield { type: 'frame', bytes: contFrame('conv-fallback-1') };
          yield { type: 'frame', bytes: makeFrame('Seed reply', { convId: 'conv-fallback-1' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()),
      };
    }
    if (turn === 2) {
      return {
        cancel() {},
        events: asyncFromSync((function* () {
          yield { type: 'frame', bytes: contFrame('conv-stale') };
          yield { type: 'frame', bytes: makeFrame('stale output', { convId: 'conv-stale' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()),
      };
    }
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: contFrame('conv-fallback-2') };
        yield { type: 'frame', bytes: makeFrame('Fallback reply', { convId: 'conv-fallback-2' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  });

  const seed = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [{ role: 'user', content: 'seed prompt' }],
  });
  assert.equal(seed.status, 200);
  assert.equal(seed.headers.get('x-gemini-prefix-cache'), 'seed');

  const hit = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [
      { role: 'user', content: 'seed prompt' },
      { role: 'assistant', content: 'Seed reply' },
      { role: 'user', content: 'after stale' },
    ],
  });
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get('x-gemini-prefix-cache'), 'fallback');
  const body = parseJson<ChatBody>(await hit.text());
  assert.equal(body.choices?.[0]?.message?.content, 'Fallback reply');
  assert.equal(seen.length, 3);
  assert.ok(Buffer.isBuffer(seen[1]?.continuation));
  assert.equal(seen[2]?.continuation, undefined);
  assert.match(JSON.stringify(seen[2]?.messages), /seed prompt/);
  assert.match(JSON.stringify(seen[2]?.messages), /after stale/);
});

void test('prefix cache reuses cursors for store:false requests, exposes bypass reason, and stays off when disabled', async () => {
  const seen: TurnOpts[] = [];
  let turn = 0;
  const fetchFn = makeFetch((_token, opts) => {
    seen.push(opts);
    turn++;
    if (turn === 1) {
      return {
        cancel() {},
        events: asyncFromSync((function* () {
          yield { type: 'frame', bytes: contFrame('conv-store-false') };
          yield { type: 'frame', bytes: makeFrame('Seed reply', { convId: 'conv-store-false' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()),
      };
    }
    if (turn === 2) {
      return {
        cancel() {},
        events: asyncFromSync((function* () {
          yield { type: 'frame', bytes: contFrame('conv-store-false') };
          yield { type: 'frame', bytes: makeFrame('Delta reply', { convId: 'conv-store-false' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()),
      };
    }
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: makeFrame('Bypass reply', { convId: 'conv-bypass' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  });
  const seed = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    store: false,
    messages: [{ role: 'user', content: 'cache with store false' }],
  });
  assert.equal(seed.status, 200);
  assert.equal(seed.headers.get('x-gemini-prefix-cache'), 'seed');
  assert.equal(seed.headers.get('x-gemini-prefix-cache-reason'), null);

  const hit = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    store: false,
    messages: [
      { role: 'user', content: 'cache with store false' },
      { role: 'assistant', content: 'Seed reply' },
      { role: 'user', content: 'follow-up turn' },
    ],
  });
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get('x-gemini-prefix-cache'), 'hit');
  assert.equal(hit.headers.get('x-gemini-prefix-cache-reason'), null);
  assert.ok(Buffer.isBuffer(seen[1]?.continuation));

  const autoSeeded = await request(fetchFn, {
    model: 'gemini-auto',
    stream: false,
    messages: [{ role: 'user', content: 'auto seed' }],
  });
  assert.equal(autoSeeded.status, 200);
  assert.equal(autoSeeded.headers.get('x-gemini-prefix-cache'), 'seed');

  const disabledSeen: TurnOpts[] = [];
  const disabledFetch = makeFetch((_token, opts) => {
    disabledSeen.push(opts);
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: makeFrame('Off reply', { convId: 'conv-off' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  }, { prefixCacheEnabled: false });
  const off = await request(disabledFetch, {
    model: 'gemini-neon',
    stream: false,
    messages: [{ role: 'user', content: 'disabled cache' }],
  });
  assert.equal(off.status, 200);
  assert.equal(off.headers.get('x-gemini-prefix-cache'), null);
  assert.equal(off.headers.get('x-gemini-prefix-cache-reason'), null);
  assert.equal(disabledSeen.length, 1);
});

void test('prefix cache hits with a delta image and stays cached after it is in history', async () => {
  const seen: TurnOpts[] = [];
  let turn = 0;
  const fetchFn = makeFetch((_token, opts) => {
    seen.push(opts);
    turn++;
    const convId = 'conv-media-1';
    const reply = turn === 1 ? 'First reply' : turn === 2 ? 'Screenshot seen' : 'Next reply';
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: contFrame(convId) };
        yield { type: 'frame', bytes: makeFrame(reply, { convId }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  });

  const first = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [{ role: 'user', content: 'start' }],
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');

  const imageMessage = {
    role: 'user',
    content: [
      { type: 'text', text: 'look at screenshot' },
      { type: 'image_url', image_url: { url: TINY_PNG_URL } },
    ],
  };
  const second = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [
      { role: 'user', content: 'start' },
      { role: 'assistant', content: 'First reply' },
      imageMessage,
    ],
  });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-gemini-prefix-cache'), 'hit');
  assert.equal(seen.length, 2);
  const secondTurn = must(seen[1]);
  assert.ok(Buffer.isBuffer(secondTurn.continuation));
  assert.equal(secondTurn.images?.length, 1);
  assert.equal(secondTurn.images[0]?.mimeType, 'image/png');
  const deltaMessages = must(secondTurn.messages);
  assert.equal(deltaMessages.length, 1);
  const deltaContent = textValue(must(deltaMessages[0]).content);
  assert.match(deltaContent, /look at screenshot/);
  assert.match(deltaContent, /\[Attached user image 1: image-1\.png\]/);
  assert.doesNotMatch(deltaContent, /start/);

  const third = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [
      { role: 'user', content: 'start' },
      { role: 'assistant', content: 'First reply' },
      imageMessage,
      { role: 'assistant', content: 'Screenshot seen' },
      { role: 'user', content: 'continue after screenshot' },
    ],
  });
  assert.equal(third.status, 200);
  assert.equal(third.headers.get('x-gemini-prefix-cache'), 'hit');
  assert.equal(seen.length, 3);
  const thirdTurn = must(seen[2]);
  assert.ok(Buffer.isBuffer(thirdTurn.continuation));
  assert.equal(thirdTurn.images?.length, 0);
  const thirdContent = textValue(must(must(thirdTurn.messages)[0]).content);
  assert.match(thirdContent, /continue after screenshot/);
  assert.doesNotMatch(thirdContent, /start/);
});

void test('prefix cache hashes media bytes so different images do not collide', async () => {
  const seen: TurnOpts[] = [];
  let turn = 0;
  const fetchFn = makeFetch((_token, opts) => {
    seen.push(opts);
    turn++;
    const convId = `conv-media-hash-${String(turn)}`;
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: contFrame(convId) };
        yield { type: 'frame', bytes: makeFrame('Reply', { convId }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  });
  const imageMessage = (url: string) => ({
    role: 'user',
    content: [
      { type: 'text', text: 'same text' },
      { type: 'image_url', image_url: { url } },
    ],
  });
  const first = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [imageMessage(TINY_PNG_URL)],
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');
  const second = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [
      imageMessage(TINY_GIF_URL),
      { role: 'assistant', content: 'Reply' },
      { role: 'user', content: 'next' },
    ],
  });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-gemini-prefix-cache'), 'miss');
  assert.equal(seen.length, 2);
  assert.equal(seen[1]?.continuation, undefined);
});

void test('prefix cache re-renders delta media markers after remote image download', async () => {
  const body = normalizeChatRequest({
    model: 'gemini-neon',
    messages: [
      { role: 'user', content: 'start' },
      { role: 'assistant', content: 'First reply' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'remote screenshot' },
          { type: 'image_url', image_url: { url: 'https://example.com/shot.png' } },
        ],
      },
    ],
  });
  const plan = buildContinuationPlan(asParam<ContinuationBodyView>(body));
  assert.equal(plan.canHit, true);
  assert.equal(plan.deltaImageOffset, 0);
  assert.equal(plan.deltaImageCount, 1);
  const seen: TurnOpts[] = [];
  const provider = new NativeDirectProvider(
    { getValidAccessToken: () => Promise.resolve('tok') },
    asParam<ConstructorParameters<typeof NativeDirectProvider>[1]>({
      openTurn: (_token: string, opts: TurnOpts) => {
        seen.push(opts);
        return {
          cancel() {},
          events: asyncFromSync((function* () {
            yield { type: 'frame', bytes: contFrame('conv-remote') };
            yield { type: 'frame', bytes: makeFrame('Remote reply', { convId: 'conv-remote' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })()),
        };
      },
      uploadImages: (_token: string, images: unknown[]) => runAsync(() => images.map((image, index) => {
        const record = asParam<{ mimeType?: string }>(image);
        return { blobId: `remote-blob-${String(index)}`, mimeType: record.mimeType };
      })),
      downloadImages: (images: unknown[]) => runAsync(() => images.map(() => ({
        kind: 'image',
        mimeType: 'image/png',
        data: Buffer.from([1, 2, 3]),
        width: 1,
        height: 1,
      }))),
    }),
  );
  const result = await provider.runTurn('acct', body, () => {}, {
    preNormalized: true,
    incrementalOutput: false,
    wireMessages: plan.deltaMessages ?? undefined,
    wireImageOffset: plan.deltaImageOffset,
    wireRenderMessages: plan.renderDeltaMessages,
    continuation: { bytes: Buffer.from('handle'), expectedConvId: 'conv-remote' },
    captureContinuation: true,
  });
  assert.equal(result.content, 'Remote reply');
  assert.equal(seen.length, 1);
  const turn = must(seen[0]);
  assert.ok(Buffer.isBuffer(turn.continuation));
  assert.equal(turn.images?.length, 1);
  assert.equal(turn.images[0]?.blobId, 'remote-blob-0');
  const content = textValue(must(must(turn.messages)[0]).content);
  assert.match(content, /remote screenshot/);
  assert.match(content, /\[Attached user image 1: image-1\.png\]/);
  assert.doesNotMatch(content, /start/);
});

void test('native turn keeps continuation handle when completion ends through post-complete grace', async () => {
  const body = normalizeChatRequest({
    model: 'gemini-neon',
    messages: [{ role: 'user', content: 'grace seed' }],
  });
  const convId = 'conv-grace-1';
  const provider = new NativeDirectProvider(
    { getValidAccessToken: () => Promise.resolve('tok') },
    asParam<ConstructorParameters<typeof NativeDirectProvider>[1]>({
      postCompleteGraceMs: 20,
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: contFrame(convId) };
          yield { type: 'frame', bytes: makeFrame('Grace reply', { convId }) };
          await new Promise<never>(() => {});
        })(),
      }),
    }),
  );
  const result = await provider.runTurn('acct', body, () => {}, {
    preNormalized: true,
    incrementalOutput: false,
    captureContinuation: true,
  });
  assert.equal(result.content, 'Grace reply');
  const handle = asParam<{ conversationId?: string; bytes?: Buffer }>(result.continuationHandle);
  assert.equal(handle.conversationId, convId);
  assert.ok(Buffer.isBuffer(handle.bytes));
});

void test('prefix cache seeds through post-complete grace and hits on the next turn', async () => {
  const seen: TurnOpts[] = [];
  let turn = 0;
  const convId = 'conv-grace-cache-1';
  const fetchFn = makeFetch((_token, opts) => {
    seen.push(opts);
    turn++;
    if (turn === 1) {
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: contFrame(convId) };
          yield { type: 'frame', bytes: makeFrame('Grace reply', { convId }) };
          await new Promise<never>(() => {});
        })(),
      };
    }
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: contFrame(convId) };
        yield { type: 'frame', bytes: makeFrame('Second reply', { convId }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  }, { postCompleteGraceMs: 20 });

  const first = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [{ role: 'user', content: 'grace seed' }],
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');

  const second = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [
      { role: 'user', content: 'grace seed' },
      { role: 'assistant', content: 'Grace reply' },
      { role: 'user', content: 'grace follow up' },
    ],
  });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-gemini-prefix-cache'), 'hit');
  assert.equal(seen.length, 2);
  assert.ok(Buffer.isBuffer(seen[1]?.continuation));
});

void test('prefix cache streaming hits carry cached token usage', async () => {
  const seen: TurnOpts[] = [];
  let turn = 0;
  const convId = 'conv-stream-1';
  const fetchFn = makeFetch((_token, opts) => {
    seen.push(opts);
    turn++;
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: contFrame(convId) };
        yield { type: 'frame', bytes: makeFrame(turn === 1 ? 'Stream first' : 'Stream second', { convId }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  });
  const send = (messages: unknown[]) => fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-stream' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      stream_options: { include_usage: true },
      messages,
    }),
  });

  const first = await send([{ role: 'user', content: 'stream start' }]);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');
  await first.text();

  const second = await send([
    { role: 'user', content: 'stream start' },
    { role: 'assistant', content: 'Stream first' },
    { role: 'user', content: 'stream follow up' },
  ]);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-gemini-prefix-cache'), 'hit');
  const raw = await second.text();
  const events = parseSseJson<{ usage?: { prompt_tokens_details?: { cached_tokens?: number } } | null }>(raw);
  const usageEvent = events.find((event) => event.usage !== undefined && event.usage !== null);
  assert.ok((usageEvent?.usage?.prompt_tokens_details?.cached_tokens ?? 0) > 0);
  assert.equal(seen.length, 2);
  assert.ok(Buffer.isBuffer(seen[1]?.continuation));
});

void test('Magpie plugin loader preserves prefix cache across complete_grace, image, and streaming turns', async () => {
  const seen: TurnOpts[] = [];
  let turn = 0;
  const convId = 'conv-magpie-cache-1';
  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    postCompleteGraceMs: 20,
    openTurn: (_token: string, opts: TurnOpts) => {
      seen.push(opts);
      turn++;
      if (turn === 1) {
        return {
          cancel() {},
          events: (async function* () {
            yield { type: 'frame', bytes: contFrame(convId) };
            yield { type: 'frame', bytes: makeFrame('Magpie first', { convId }) };
            await new Promise<never>(() => {});
          })(),
        };
      }
      return {
        cancel() {},
        events: asyncFromSync((function* () {
          yield { type: 'frame', bytes: contFrame(convId) };
          yield { type: 'frame', bytes: makeFrame(turn === 2 ? 'Magpie image' : 'Magpie third', { convId }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()),
      };
    },
    uploadImages: (_token: string, images: unknown[]) => runAsync(() => images.map((image, index) => {
      const record = asParam<{ mimeType?: string }>(image);
      return { blobId: `magpie-blob-${String(index)}`, mimeType: record.mimeType };
    })),
  }));
  const hooks = await plugin({
    client: {
      auth: {
        set: () => Promise.resolve(),
      },
    },
  });
  const loaded = await hooks.auth.loader(() => runAsync(() => ({
    type: 'oauth',
    refresh: 'fake-refresh',
    access: 'fake-access',
    expires: Date.now() + 600_000,
  })));
  const fetchFn = must(loaded.fetch);
  const request = (messages: unknown[], stream: boolean) => fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-session': 'magpie-plugin-prefix' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      messages,
    }),
  });

  const first = await request([{ role: 'user', content: 'magpie start' }], true);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');
  await first.text();

  const imageMessage = {
    role: 'user',
    content: [
      { type: 'text', text: 'magpie screenshot' },
      { type: 'image_url', image_url: { url: TINY_PNG_URL } },
    ],
  };
  const second = await request([
    { role: 'user', content: 'magpie start' },
    { role: 'assistant', content: 'Magpie first' },
    imageMessage,
  ], true);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-gemini-prefix-cache'), 'hit');
  const secondText = await second.text();
  assert.match(secondText, /Magpie image/);
  const secondEvents = parseSseJson<{ usage?: { prompt_tokens_details?: { cached_tokens?: number } } | null }>(secondText);
  const secondUsage = secondEvents.find((event) => event.usage !== undefined && event.usage !== null);
  assert.ok((secondUsage?.usage?.prompt_tokens_details?.cached_tokens ?? 0) > 0);
  assert.equal(seen.length, 2);
  assert.equal(seen[1]?.images?.length, 1);

  const third = await request([
    { role: 'user', content: 'magpie start' },
    { role: 'assistant', content: 'Magpie first' },
    imageMessage,
    { role: 'assistant', content: 'Magpie image' },
    { role: 'user', content: 'magpie follow up' },
  ], false);
  assert.equal(third.status, 200);
  assert.equal(third.headers.get('x-gemini-prefix-cache'), 'hit');
  assert.equal(seen.length, 3);
  const thirdTurn = must(seen[2]);
  assert.equal(thirdTurn.images?.length, 0);
  assert.ok(Buffer.isBuffer(thirdTurn.continuation));
});

void test('Magpie plugin loader caches video, audio, and PDF deltas without bypassing', async () => {
  const seen: TurnOpts[] = [];
  let turn = 0;
  const convId = 'conv-magpie-media-1';
  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    postCompleteGraceMs: 20,
    openTurn: (_token: string, opts: TurnOpts) => {
      seen.push(opts);
      turn++;
      const reply = turn === 1 ? 'Magpie start' : turn === 2 ? 'Magpie video' : turn === 3 ? 'Magpie audio pdf' : 'Magpie follow';
      return {
        cancel() {},
        events: asyncFromSync((function* () {
          yield { type: 'frame', bytes: contFrame(convId) };
          yield { type: 'frame', bytes: makeFrame(reply, { convId }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()),
      };
    },
    uploadImages: (_token: string, images: unknown[]) => runAsync(() => images.map((image, index) => {
      const record = asParam<{ mimeType?: string }>(image);
      return { blobId: `magpie-media-blob-${String(index)}`, mimeType: record.mimeType };
    })),
  }));
  const hooks = await plugin({});
  const loaded = await hooks.auth.loader(() => runAsync(() => ({
    type: 'oauth',
    refresh: 'fake-refresh',
    access: 'fake-access',
    expires: Date.now() + 600_000,
  })));
  const fetchFn = must(loaded.fetch);
  const request = (messages: unknown[]) => fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-session': 'magpie-media-prefix' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages }),
  });
  const cachedOf = (body: ChatBody) => body.usage?.prompt_tokens_details?.cached_tokens ?? 0;

  // Tiny container-valid fixtures: 16-byte MP4 ftyp, 46-byte PCM WAV, minimal PDF.
  const mp4 = Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);
  const wav = Buffer.alloc(46);
  wav.write('RIFF', 0, 'latin1');
  wav.writeUInt32LE(38, 4);
  wav.write('WAVE', 8, 'latin1');
  wav.write('fmt ', 12, 'latin1');
  wav.writeUInt32LE(16, 16);
  wav.write('data', 36, 'latin1');
  wav.writeUInt32LE(2, 40);
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1');
  const videoMessage = {
    role: 'user',
    content: [
      { type: 'text', text: 'watch this video' },
      { type: 'video_url', video_url: { url: `data:video/mp4;base64,${mp4.toString('base64')}` } },
    ],
  };
  const audioPdfMessage = {
    role: 'user',
    content: [
      { type: 'text', text: 'listen and read' },
      { type: 'input_audio', input_audio: { data: wav.toString('base64'), format: 'wav' } },
      { type: 'file', file: { file_data: `data:application/pdf;base64,${pdf.toString('base64')}`, filename: 'doc.pdf' } },
    ],
  };

  const first = await request([{ role: 'user', content: 'magpie media start' }]);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');
  await first.text();

  const second = await request([
    { role: 'user', content: 'magpie media start' },
    { role: 'assistant', content: 'Magpie start' },
    videoMessage,
  ]);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-gemini-prefix-cache'), 'hit');
  const secondBody = parseJson<ChatBody>(await second.text());
  assert.ok(cachedOf(secondBody) > 0);
  assert.equal(seen.length, 2);
  const secondTurn = must(seen[1]);
  const secondImages = must(secondTurn.images);
  assert.equal(secondImages.length, 1);
  assert.equal(must(secondImages[0]).mimeType, 'video/mp4');
  const videoDelta = textValue(must(must(secondTurn.messages)[0]).content);
  assert.match(videoDelta, /\[Attached user video 1: video-1\.mp4\]/);
  assert.doesNotMatch(videoDelta, /magpie media start/);

  const third = await request([
    { role: 'user', content: 'magpie media start' },
    { role: 'assistant', content: 'Magpie start' },
    videoMessage,
    { role: 'assistant', content: 'Magpie video' },
    audioPdfMessage,
  ]);
  assert.equal(third.status, 200);
  assert.equal(third.headers.get('x-gemini-prefix-cache'), 'hit');
  const thirdBody = parseJson<ChatBody>(await third.text());
  assert.ok(cachedOf(thirdBody) > 0);
  assert.equal(seen.length, 3);
  const thirdTurn = must(seen[2]);
  const thirdImages = must(thirdTurn.images);
  assert.equal(thirdImages.length, 2);
  assert.deepEqual(thirdImages.map((image) => image.mimeType), ['audio/wav', 'application/pdf']);
  const audioPdfDelta = textValue(must(must(thirdTurn.messages)[0]).content);
  assert.match(audioPdfDelta, /\[Attached user audio 1: audio-1\.wav\]/);
  assert.match(audioPdfDelta, /\[Attached user document 2: document-2\.pdf\]/);
  assert.doesNotMatch(audioPdfDelta, /watch this video/);

  const fourth = await request([
    { role: 'user', content: 'magpie media start' },
    { role: 'assistant', content: 'Magpie start' },
    videoMessage,
    { role: 'assistant', content: 'Magpie video' },
    audioPdfMessage,
    { role: 'assistant', content: 'Magpie audio pdf' },
    { role: 'user', content: 'magpie media follow up' },
  ]);
  assert.equal(fourth.status, 200);
  assert.equal(fourth.headers.get('x-gemini-prefix-cache'), 'hit');
  const fourthBody = parseJson<ChatBody>(await fourth.text());
  assert.ok(cachedOf(fourthBody) > 0);
  assert.equal(seen.length, 4);
  const fourthTurn = must(seen[3]);
  assert.equal(must(fourthTurn.images).length, 0);
  const fourthDelta = textValue(must(must(fourthTurn.messages)[0]).content);
  assert.match(fourthDelta, /magpie media follow up/);
  assert.doesNotMatch(fourthDelta, /magpie media start/);
});

void test('prefix cache survives multi-turn tool loops and isolates client sessions', async () => {
  const seen: TurnOpts[] = [];
  let turn = 0;
  const convId = 'conv-tool-loop-1';
  const fetchFn = makeFetch((_token, opts) => {
    seen.push(opts);
    turn++;
    const reply = turn === 1
      ? '```tool_call\n{"name":"lookup","arguments":{"key":"a"}}\n```'
      : turn === 2 ? 'Tool says A' : turn === 3 ? 'Follow up reply' : 'Other session reply';
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: contFrame(convId) };
        yield { type: 'frame', bytes: makeFrame(reply, { convId }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  });
  const tools = [{
    type: 'function',
    function: {
      name: 'lookup',
      description: 'Lookup key',
      parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
    },
  }];
  const system = { role: 'system', content: 'You are a coding agent.' };
  const user1 = { role: 'user', content: 'find key a' };
  const first = await request(fetchFn, { model: 'gemini-neon', stream: false, tools, messages: [system, user1] }, 'sess-tool');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');
  const firstBody = parseJson<{
    choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>;
  }>(await first.text());
  const call = must(must(must(firstBody.choices)[0]).message?.tool_calls?.[0]);
  const callId = must(call.id);
  assert.equal(must(call.function).name, 'lookup');

  const assistantTool = {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: callId, type: 'function', function: { name: 'lookup', arguments: '{"key":"a"}' } }],
  };
  const toolResult = { role: 'tool', tool_call_id: callId, content: 'value A' };
  const second = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    tools,
    messages: [system, user1, assistantTool, toolResult],
  }, 'sess-tool');
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-gemini-prefix-cache'), 'hit');
  const secondBody = parseJson<ChatBody>(await second.text());
  assert.ok((secondBody.usage?.prompt_tokens_details?.cached_tokens ?? 0) > 0);
  assert.equal(must(must(secondBody.choices)[0]).message?.content, 'Tool says A');

  const third = await request(fetchFn, {
    model: 'gemini-neon',
    stream: true,
    stream_options: { include_usage: true },
    tools,
    messages: [
      system,
      user1,
      assistantTool,
      toolResult,
      { role: 'assistant', content: 'Tool says A' },
      { role: 'user', content: 'continue' },
    ],
  }, 'sess-tool');
  assert.equal(third.status, 200);
  assert.equal(third.headers.get('x-gemini-prefix-cache'), 'hit');
  const thirdRaw = await third.text();
  const thirdEvents = parseSseJson<{ usage?: { prompt_tokens_details?: { cached_tokens?: number } } | null }>(thirdRaw);
  const thirdUsage = thirdEvents.find((event) => event.usage !== undefined && event.usage !== null);
  assert.ok((thirdUsage?.usage?.prompt_tokens_details?.cached_tokens ?? 0) > 0);
  assert.match(thirdRaw, /Follow up reply/);

  const otherSession = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    tools,
    messages: [system, user1, assistantTool, toolResult],
  }, 'sess-other');
  assert.equal(otherSession.status, 200);
  assert.equal(otherSession.headers.get('x-gemini-prefix-cache'), 'miss');
  const otherBody = parseJson<ChatBody>(await otherSession.text());
  assert.equal(must(must(otherBody.choices)[0]).message?.content, 'Other session reply');
});

void test('prefix cache hit reports cached_tokens strictly below prompt_tokens when a new turn adds text or images', async () => {
  let turn = 0;
  const fetchFn = makeFetch(() => {
    turn++;
    const reply = turn === 1 ? 'First reply' : 'Second reply';
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: contFrame('conv-usage-acc', `tok_${String(turn)}`) };
        yield { type: 'frame', bytes: makeFrame(reply, { convId: 'conv-usage-acc' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  });

  const system = { role: 'system', content: 'You are a helpful coding assistant.' };
  const user1 = {
    role: 'user',
    content: [
      { type: 'text', text: 'Inspect this screenshot carefully.' },
      { type: 'image_url', image_url: { url: TINY_PNG_URL } },
    ],
  };

  const first = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [system, user1],
  }, 'sess-usage-accuracy');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');

  // Very short follow-up text ("ok") previously caused cached_tokens === prompt_tokens (100%)
  // because wire-rendered fullPromptChars included template framing not in measurePromptChars.
  const second = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    messages: [
      system,
      user1,
      { role: 'assistant', content: 'First reply' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'ok' },
          { type: 'image_url', image_url: { url: TINY_GIF_URL } },
        ],
      },
    ],
  }, 'sess-usage-accuracy');
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-gemini-prefix-cache'), 'hit');
  const secondBody = parseJson<ChatBody & { usage?: { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } }>(
    await second.text(),
  );
  const promptTokens = secondBody.usage?.prompt_tokens ?? 0;
  const cachedTokens = secondBody.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  assert.ok(cachedTokens > 258, `expected cached_tokens (${String(cachedTokens)}) to include turn-1 image + prefix text`);
  assert.ok(
    promptTokens - cachedTokens >= 259,
    `expected uncached tokens (${String(promptTokens - cachedTokens)}) to cover new image (258) + new text ("ok" >= 1)`,
  );
});
