import test from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m } from '../native-wire/protobuf.ts';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, must, parseJson, runAsync, textValue } from './strict-helpers.ts';

interface ChatBody {
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens_details?: { cached_tokens?: number } };
  [key: string]: unknown;
}
interface TurnOpts {
  messages?: Array<{ role?: string; content?: unknown }>;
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

void test('prefix cache bypasses store:false requests and stays off when disabled', async () => {
  const seen: TurnOpts[] = [];
  const fetchFn = makeFetch((_token, opts) => {
    seen.push(opts);
    return {
      cancel() {},
      events: asyncFromSync((function* () {
        yield { type: 'frame', bytes: makeFrame('Bypass reply', { convId: 'conv-bypass' }) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })()),
    };
  });
  const res = await request(fetchFn, {
    model: 'gemini-neon',
    stream: false,
    store: false,
    messages: [{ role: 'user', content: 'no cache please' }],
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-gemini-prefix-cache'), 'bypass');
  assert.equal(seen[0]?.continuation, undefined);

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
  assert.equal(disabledSeen.length, 1);
});
