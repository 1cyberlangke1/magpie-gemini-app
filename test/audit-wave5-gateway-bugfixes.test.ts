import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m } from '../native-wire/protobuf.ts';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import {
  normalizeAskGeminiArgs,
  normalizeGeminiGenerateImageArgs,
  normalizeGeminiGenerateMusicArgs,
  normalizeGeminiGenerateVideoArgs,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
} from '../src/gateway/mcp-normalize.ts';
import { refreshNativeCredential } from '../native-wire/oauth-loopback.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, parseJson, runAsync } from './strict-helpers.ts';

interface TurnOpts {
  messages?: Array<{ role?: string; content?: unknown }>;
  continuation?: Buffer;
  [key: string]: unknown;
}

interface ErrorBody {
  error?: {
    code?: string;
    message?: string;
    type?: string;
  };
}

const contFrame = (convId: string, token = 'tok_opaque_wave5') =>
  m(1014, m(1, Buffer.concat([
    m(1, Buffer.from(convId, 'utf8')),
    m(2, Buffer.from(token, 'utf8')),
  ])));

void describe('Bug 1: stale prefixAttempt/prefixPlan across auth-refresh retry', () => {
  void it('rebuilds prefixAttempt when auth-refresh retry downgrades effectiveModel to gemini-auto', async () => {
    let resolveCount = 0;
    let turnCount = 0;
    const seen: TurnOpts[] = [];

    const fetchFn = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
      resolveAccessToken: ({ forceRefresh }: { forceRefresh?: boolean }) => runAsync(() => {
        resolveCount++;
        if (resolveCount === 1) {
          assert.equal(forceRefresh, false);
          return { accessToken: 'tok-pro-expired', subscriptionTier: 'pro', accountKey: 'acct-downgrade' };
        }
        if (resolveCount === 2) {
          assert.equal(forceRefresh, true);
          return { accessToken: 'tok-free-fresh', subscriptionTier: 'free', accountKey: 'acct-downgrade' };
        }
        return { accessToken: 'tok-pro-later', subscriptionTier: 'pro', accountKey: 'acct-downgrade' };
      }),
      openTurn: (_token: string, opts: TurnOpts) => {
        turnCount++;
        seen.push(opts);
        if (turnCount === 1) {
          return {
            cancel() {},
            events: asyncFromSync((function* () {
              yield { type: 'end', httpStatus: 401, grpcStatus: 16 };
            })()),
          };
        }
        const convId = turnCount === 2 ? 'conv-auto-retry' : 'conv-pro-later';
        return {
          cancel() {},
          events: asyncFromSync((function* () {
            yield { type: 'frame', bytes: contFrame(convId) };
            yield { type: 'frame', bytes: makeFrame(turnCount === 2 ? 'Auto reply' : 'Pro reply', { convId }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })()),
        };
      },
      prefixCacheEnabled: true,
      prefixCachePersist: false,
    }));

    const first = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-downgrade' },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        messages: [{ role: 'user', content: 'hello downgrade' }],
      }),
    });

    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');

    // Follow-up pro request (gemini-neon) must NOT hit a continuation seeded by the gemini-auto retry.
    const second = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-downgrade' },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        messages: [
          { role: 'user', content: 'hello downgrade' },
          { role: 'assistant', content: 'Auto reply' },
          { role: 'user', content: 'next turn' },
        ],
      }),
    });

    assert.equal(second.status, 200);
    assert.equal(second.headers.get('x-gemini-prefix-cache'), 'miss');
    assert.equal(seen[2]?.continuation, undefined);
  });

  void it('rebuilds prefixAttempt when auth-refresh retry changes accountPartition', async () => {
    let resolveCount = 0;
    let turnCount = 0;

    const fetchFn = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
      resolveAccessToken: ({ forceRefresh }: { forceRefresh?: boolean }) => runAsync(() => {
        resolveCount++;
        if (resolveCount === 1) {
          assert.equal(forceRefresh, false);
          return { accessToken: 'tok-old', subscriptionTier: 'pro', accountKey: 'acct-old' };
        }
        return { accessToken: 'tok-new', subscriptionTier: 'pro', accountKey: 'acct-new' };
      }),
      openTurn: (_token: string, opts: TurnOpts) => {
        turnCount++;
        if (turnCount === 1) {
          return {
            cancel() {},
            events: asyncFromSync((function* () {
              yield { type: 'end', httpStatus: 401, grpcStatus: 16 };
            })()),
          };
        }
        const isDelta = opts.continuation !== undefined;
        return {
          cancel() {},
          events: asyncFromSync((function* () {
            yield { type: 'frame', bytes: contFrame('conv-acct-new') };
            yield { type: 'frame', bytes: makeFrame(isDelta ? 'Delta hit' : 'Seeded new acct', { convId: 'conv-acct-new' }) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })()),
        };
      },
      prefixCacheEnabled: true,
      prefixCachePersist: false,
    }));

    const first = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-partition' },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        messages: [{ role: 'user', content: 'hello partition' }],
      }),
    });

    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-gemini-prefix-cache'), 'seed');

    const second = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-session': 'sess-partition' },
      body: JSON.stringify({
        model: 'gemini-neon',
        stream: false,
        messages: [
          { role: 'user', content: 'hello partition' },
          { role: 'assistant', content: 'Seeded new acct' },
          { role: 'user', content: 'follow up' },
        ],
      }),
    });

    assert.equal(second.status, 200);
    assert.equal(second.headers.get('x-gemini-prefix-cache'), 'hit');
  });
});

void describe('Bug 2: non-object valid JSON request body returns HTTP 400 INVALID_JSON', () => {
  void it('returns HTTP 400 INVALID_JSON for null, array, number, string, and boolean JSON bodies', async () => {
    const fetchFn = createOpenCodeFetch(asParam<Parameters<typeof createOpenCodeFetch>[0]>({
      resolveAccessToken: () => runAsync(() => ({ accessToken: 'tok-unused', subscriptionTier: 'pro' })),
      openTurn: () => {
        throw new Error('openTurn should not be called for non-object JSON body');
      },
      prefixCachePersist: false,
    }));

    for (const rawBody of ['null', '[]', '123', '"hello"', 'true']) {
      const response = await fetchFn(`${VIRTUAL_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: rawBody,
      });

      assert.equal(response.status, 400, `expected 400 for body ${rawBody}`);
      const parsed = parseJson<ErrorBody>(await response.text());
      assert.equal(parsed.error?.code, 'INVALID_JSON', `expected INVALID_JSON for body ${rawBody}`);
    }
  });
});

void describe('Bug 3: assertArgsObject rejects null with INVALID_ARGUMENTS', () => {
  void it('throws INVALID_ARGUMENTS rather than TypeError when null is passed to normalize*Args', () => {
    const nullArgs = null as unknown as Record<string, unknown>;
    const calls: Array<{ name: string; fn: () => unknown }> = [
      { name: 'normalizeAskGeminiArgs', fn: () => normalizeAskGeminiArgs(nullArgs) },
      { name: 'normalizeGeminiSearchArgs', fn: () => normalizeGeminiSearchArgs(nullArgs) },
      { name: 'normalizeGeminiYoutubeArgs', fn: () => normalizeGeminiYoutubeArgs(nullArgs) },
      { name: 'normalizeGeminiGenerateImageArgs', fn: () => normalizeGeminiGenerateImageArgs(nullArgs) },
      { name: 'normalizeGeminiGenerateMusicArgs', fn: () => normalizeGeminiGenerateMusicArgs(nullArgs) },
      { name: 'normalizeGeminiGenerateVideoArgs', fn: () => normalizeGeminiGenerateVideoArgs(nullArgs) },
    ];

    for (const { name, fn } of calls) {
      assert.throws(
        fn,
        (err: unknown) => {
          assert.ok(err instanceof Error, `${name}: expected Error instance`);
          assert.equal((err as { code?: unknown }).code, 'INVALID_ARGUMENTS', `${name}: expected INVALID_ARGUMENTS`);
          return true;
        },
        `${name} should reject null with INVALID_ARGUMENTS`,
      );
    }
  });
});

void describe('Bug 4: oauth-loopback expires_in does not coerce null/empty/false/array to 0', () => {
  void it('returns null for null, empty/whitespace string, false, and [] while keeping valid numbers and numeric strings', async () => {
    const config = {
      clientId: '1234567890-abcdef123456.apps.googleusercontent.com',
      scopes: ['openid'],
    };

    const callWithExpiresIn = async (expiresIn: unknown) =>
      refreshNativeCredential(config, 'refresh-tok-1', {
        fetchImpl: () => runAsync(() => new Response(
          JSON.stringify({ access_token: 'access-tok-1', expires_in: expiresIn }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )),
      });

    for (const bad of [null, '', '   ', false, [], true, 'not-a-number']) {
      const result = await callWithExpiresIn(bad);
      assert.equal(result.expiresInSeconds, null, `expected null for expires_in=${JSON.stringify(bad)}`);
    }

    assert.equal((await callWithExpiresIn(3600)).expiresInSeconds, 3600);
    assert.equal((await callWithExpiresIn(0)).expiresInSeconds, 0);
    assert.equal((await callWithExpiresIn('3600')).expiresInSeconds, 3600);
    assert.equal((await callWithExpiresIn(' 1800 ')).expiresInSeconds, 1800);
  });
});
