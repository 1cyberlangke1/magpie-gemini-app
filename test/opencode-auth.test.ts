import test from 'node:test';
import assert from 'node:assert/strict';

import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.ts';

import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { formatSubscriptionPlan, localizeUsageWindowName } from '../extensions/opencode/auth.ts';


import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';

import { makeFrame } from './opencode-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";
import { asyncFromSync, must, runAsync, textValue, throwingAsyncIterable } from './strict-helpers.ts';
// 输入：fetch URL/请求；输出：字符串 URL；预期：支持字符串、URL 与 Request。
function urlText(url: string | URL | Request): string {
  return typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
}

// Auth/turn payload shapes asserted below.
interface OAuthSuccess { type: 'success'; refresh: string; access: string; expires: number; accountId?: string; subscriptionTier?: string; subscriptionRpc?: string }
interface ChatCompletionBody { choices: Array<{ message: { content: string }; finish_reason: string }>; usage: { prompt_tokens: number }; model?: string; error?: { code?: string }; [key: string]: unknown }
interface ErrorJsonBody { error: { code?: string } }
type TurnOpts = { messages?: Array<{ content?: string }>; signal?: AbortSignal; modeCategory?: number | null; thinkingLevel?: number | null; [key: string]: unknown };

void test('usage window names map to Magpie i18n window keys', () => {
  assert.equal(localizeUsageWindowName('Current usage'), '5 hours');
  assert.equal(localizeUsageWindowName('Weekly limit'), 'Weekly');
  assert.equal(localizeUsageWindowName('Daily limit'), 'Daily');
  assert.equal(localizeUsageWindowName('Monthly limit'), 'Monthly');
  assert.equal(localizeUsageWindowName('  current   usage '), '5 hours');
  assert.equal(localizeUsageWindowName('Custom window'), 'Custom window');
  assert.equal(localizeUsageWindowName(null), 'Quota');
  assert.equal(localizeUsageWindowName(''), 'Quota');
});

void test('OpenCode auth exposes one GUI browser OAuth flow with automatic loopback and paste fallback', async () => {
  const fetchCalls: Array<{ url: string; bodyText: string }> = [];
  const syntheticFetch = (url: string | URL | Request, init?: RequestInit) => runAsync(() => {
    const bodyText = (init?.body as URLSearchParams).toString();
    fetchCalls.push({ url: urlText(url), bodyText });
    if (bodyText.includes('grant_type=authorization_code')) {
      return new Response(
        JSON.stringify({ access_token: 'initial-flex', refresh_token: 'oc-refresh-1', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (bodyText.includes('grant_type=refresh_token')) {
      return new Response(
        JSON.stringify({ access_token: `oc-scoped-${textValue(fetchCalls.length)}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch URL: ${textValue(url)}`);
  });

  let termsCalls = 0;
  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    startLoopbackLogin: (cfg: unknown, opts: Record<string, unknown>) => realStartLoopbackLogin(cfg as Parameters<typeof realStartLoopbackLogin>[0], asParam<Parameters<typeof realStartLoopbackLogin>[1]>({ ...opts, fetchImpl: syntheticFetch })),
    refreshNativeCredential: (cfg: unknown, token: string, opts: Record<string, unknown>) => realRefreshNativeCredential(cfg as Parameters<typeof realRefreshNativeCredential>[0], token, asParam<Parameters<typeof realRefreshNativeCredential>[2]>({ ...opts, fetchImpl: syntheticFetch })),
    acceptGoogleMainTerms: () => runAsync(() => { termsCalls++; }),
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: () => runAsync(() => ({ email: 'dev@example.invalid' })),
  }));

  const hooks = await plugin({});
  assert.equal(hooks.auth.provider, 'gemini-app');
  assert.equal(hooks.auth.methods.length, 1);
  const browserMethod = must(hooks.auth.methods[0]);
  assert.equal(browserMethod.label, 'Sign in with Google (browser)');
  assert.equal(browserMethod.labels.zh, '使用 Google 账号登录（浏览器）');

  // 1. Single GUI browser method: Magpie opens the URL and finishes on its own loopback callback
  const autoFlow = await browserMethod.authorize();
  assert.equal(autoFlow.method, 'auto');
  assert.equal(autoFlow.instructions, '');
  assert.match(autoFlow.url, /^https:\/\/accounts\.google\.com\//);
  const autoUrl = new URL(autoFlow.url);
  const autoRedirect = autoUrl.searchParams.get('redirect_uri');
  const autoState = autoUrl.searchParams.get('state');
  const autoCbPromise = (asParam<(code?: string) => Promise<OAuthSuccess>>(autoFlow.callback.bind(autoFlow)))();
  const cbRes = await fetch(`${textValue(autoRedirect)}?code=auto-code-1&state=${textValue(autoState)}`);
  assert.equal(cbRes.status, 200);
  const autoResult = await autoCbPromise;
  assert.equal(autoResult.type, 'success');
  assert.equal(autoResult.refresh, 'oc-refresh-1');
  assert.match(autoResult.access, /^oc-scoped-/);
  assert.equal(autoResult.accountId, 'dev@example.invalid');

  // 2. Remote paste fallback stays available through the same method (host pasted callback / explicit URL)
  const codeFlow = await browserMethod.authorize();
  assert.equal(codeFlow.method, 'auto');
  assert.equal(codeFlow.instructions, '');
  const codeUrl = new URL(codeFlow.url);
  const codeRedirect = codeUrl.searchParams.get('redirect_uri');
  const codeState = codeUrl.searchParams.get('state');
  const codeResult = asParam<OAuthSuccess>(await codeFlow.callback(`${textValue(codeRedirect)}?code=remote-code-2&state=${textValue(codeState)}`));
  assert.equal(codeResult.type, 'success');
  assert.equal(codeResult.refresh, 'oc-refresh-1');
  assert.match(codeResult.access, /^oc-scoped-/);
  assert.equal(termsCalls, 2, 'Default OAuth login accepts native Gemini ToS as disclosed in /connect');

  // 3. Explicit opt-out via GEMINI_OPENCODE_ACCEPT_TERMS=0 skips acceptGoogleMainTerms
  let optOutTermsCalls = 0;
  const optOutPlugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    env: { GEMINI_OPENCODE_ACCEPT_TERMS: '0' },
    startLoopbackLogin: (cfg: unknown, opts: Record<string, unknown>) => realStartLoopbackLogin(cfg as Parameters<typeof realStartLoopbackLogin>[0], asParam<Parameters<typeof realStartLoopbackLogin>[1]>({ ...opts, fetchImpl: syntheticFetch })),
    refreshNativeCredential: (cfg: unknown, token: string, opts: Record<string, unknown>) => realRefreshNativeCredential(cfg as Parameters<typeof realRefreshNativeCredential>[0], token, asParam<Parameters<typeof realRefreshNativeCredential>[2]>({ ...opts, fetchImpl: syntheticFetch })),
    acceptGoogleMainTerms: () => runAsync(() => { optOutTermsCalls++; }),
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: () => runAsync(() => ({ email: 'dev@example.invalid' })),
  }));
  const optOutHooks = await optOutPlugin({});
  assert.equal(optOutHooks.auth.methods.length, 1);
  const optOutFlow = await must(optOutHooks.auth.methods[0]).authorize();
  const optOutUrl = new URL(optOutFlow.url);
  const optOutResult = asParam<OAuthSuccess>(await optOutFlow.callback(
    `${textValue(optOutUrl.searchParams.get('redirect_uri'))}?code=optout-code&state=${textValue(optOutUrl.searchParams.get('state'))}`,
  ));
  assert.equal(optOutResult.type, 'success');
  assert.equal(optOutTermsCalls, 0, 'GEMINI_OPENCODE_ACCEPT_TERMS=0 must skip acceptGoogleMainTerms');
});

void test('OAuth login retries native Gemini terms acceptance once after a transient failure', async () => {
  let termsCalls = 0;
  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    startLoopbackLogin: () =>
      runAsync(() => ({
        authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=retry-test',
        redirectUri: 'http://127.0.0.1:0/callback',
        done: Promise.resolve({ refreshToken: 'refresh-retry', expiresInSeconds: 3600 }),
        close: () => {},
        completeCallbackUrl: () => runAsync(() => undefined),
      })),
    refreshNativeCredential: () =>
      runAsync(() => ({ accessToken: 'access-retry', refreshToken: 'refresh-retry', expiresInSeconds: 3600 })),
    acceptGoogleMainTerms: () => {
      termsCalls++;
      if (termsCalls === 1) {
        return Promise.reject(Object.assign(new Error('synthetic timeout'), { code: 'TOS_TIMEOUT' }));
      }
      return runAsync(() => ({ status: 'accepted' }));
    },
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: () => runAsync(() => ({ email: 'dev@example.invalid' })),
  }));
  const hooks = await plugin({});
  const flow = await must(hooks.auth.methods[0]).authorize();
  const result = await flow.callback('http://127.0.0.1:0/callback?code=retry-code&state=retry-test');
  assert.equal(result.type, 'success');
  assert.equal(termsCalls, 2);
});

void test('OpenCode auth.loader returns in-process fetch supporting SSE streaming, tool calls, JSON, usage, refresh, and errors', async () => {
  const persistedAuths = [];
  let refreshCount = 0;
  let forceAuthFailOnce = true;
  const seenTurns: Array<{ accessToken: string; opts: TurnOpts }> = [];

  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    refreshNativeCredential: () => runAsync(() => {
      refreshCount++;
      return { accessToken: `fresh-token-${textValue(refreshCount)}`, expiresInSeconds: 3600 };
    }),
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (accessToken: string, opts: TurnOpts) => {
      seenTurns.push({ accessToken, opts });
      if (forceAuthFailOnce) {
        forceAuthFailOnce = false;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
          events: throwingAsyncIterable(() => Object.assign(new Error('expired'), { code: 'NATIVE_PERMISSION_OR_AUTH', status: 401 })),
        };
      }
      const promptText = opts.messages?.[0]?.content || '';
      const wantsTool = promptText.includes('read_file');
      const replyText = wantsTool
        ? 'Checking file.\n```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```'
        : 'Hello from OpenCode in-process HTTP/2!';
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (function() { return asyncFromSync((function* () {
          yield { type: 'frame', bytes: makeFrame(replyText, { mode: 3, thinking: 2 }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()); })(),
      };
    },
  }));

  const hooks = await plugin({
    client: {
      auth: {
        set: (payload) => runAsync(() => { persistedAuths.push(payload); }),
      },
    },
  });

  // Unauthenticated returns {}
  assert.deepEqual(await hooks.auth.loader(() => runAsync(() => ({ type: 'api', key: 'x' }))), {});

  // Authenticated returns { apiKey, fetch }
  const loaded = await hooks.auth.loader(() => runAsync(() => ({
    type: 'oauth',
    refresh: 'oc-refresh-1',
    access: 'initial-access',
    expires: Date.now() + 600_000,
  })));
  assert.equal(typeof loaded.fetch, 'function');

  // 1. Streaming SSE text + usage + 1x force-refresh retry on auth error
  const sseRes = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'Say hello' }],
    }),
  });
  assert.equal(sseRes.status, 200);
  assert.match(must(sseRes.headers.get('content-type')), /text\/event-stream/);
  const sseText = await sseRes.text();
  assert.match(sseText, /Hello from OpenCode in-process HTTP\/2!/);
  assert.match(sseText, /"finish_reason":"stop"/);
  assert.match(sseText, /"choices":\[\],"usage":\{"prompt_tokens":/);
  assert.match(sseText, /data: \[DONE\]/);
  assert.equal(refreshCount, 1);
  assert.equal(persistedAuths.length, 1);
  assert.equal(must(seenTurns[1]).accessToken, 'fresh-token-1');

  // 2. Streaming SSE tool_call emission
  const toolRes = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: true,
      tools: [{
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        },
      }],
      messages: [{ role: 'user', content: 'Use read_file on README.md' }],
    }),
  });
  assert.equal(toolRes.status, 200);
  const toolSse = await toolRes.text();
  assert.match(toolSse, /"tool_calls":\[/);
  assert.match(toolSse, /"name":"read_file"/);
  assert.match(toolSse, /"finish_reason":"tool_calls"/);

  // 3. Non-streaming JSON completion
  const jsonRes = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-neon',
      stream: false,
      messages: [{ role: 'user', content: 'Hi JSON' }],
    }),
  });
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json() as ChatCompletionBody;
  assert.equal(must(jsonBody.choices[0]).message.content, 'Hello from OpenCode in-process HTTP/2!');
  assert.equal(must(jsonBody.choices[0]).finish_reason, 'stop');
  assert.ok(jsonBody.usage.prompt_tokens > 0);

  // 4. Invalid JSON body returns standard OpenAI 400 error JSON
  const badRes = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{invalid',
  });
  assert.equal(badRes.status, 400);
  const badJson = await badRes.json() as ErrorJsonBody;
  assert.equal(badJson.error.code, 'INVALID_JSON');
});

void test('OpenCode auth handles account switch and logout cleanly without stale token reuse or cross-account writeback, and cancels upstream on stream cancel', async () => {
  let currentAuth: { type: string; refresh: string; access: string; expires: number } | null = {
    type: 'oauth',
    refresh: 'acct-A-refresh',
    access: 'acct-A-access',
    expires: Date.now() + 600_000,
  };
  const persisted = [];
  const seenTokens: string[] = [];
  let upstreamCancelled = false;

  const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    refreshNativeCredential: (_cfg: unknown, refreshTok: string) => runAsync(() => {
      // Simulate account switch happening mid-refresh for acct-A
      if (refreshTok === 'acct-A-refresh') {
        currentAuth = {
          type: 'oauth',
          refresh: 'acct-B-refresh',
          access: 'acct-B-access',
          expires: Date.now() + 120_000, // Earlier expiry than A's old token!
        };
      }
      return { accessToken: `refreshed-${refreshTok}`, expiresInSeconds: 3600 };
    }),
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (accessToken: string, opts: TurnOpts) => {
      seenTokens.push(accessToken);
      const isHang = (opts.messages?.[0]?.content || '').includes('HANG_STREAM');
      if (isHang) {
        return {
          cancel() { upstreamCancelled = true; },
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, ended: false }),
          events: (async function* () {
            yield { type: 'frame', bytes: makeFrame('part 1', { mode: 3, thinking: 2 }) };
            await new Promise<void>((resolve) => {
              opts.signal?.addEventListener('abort', () => {
                upstreamCancelled = true;
                resolve();
              }, { once: true });
            });
          })(),
        };
      }
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (function() { return asyncFromSync((function* () {
          yield { type: 'frame', bytes: makeFrame(`ok:${accessToken}`, { mode: 3, thinking: 2 }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()); })(),
      };
    },
  }));

  const hooks = await plugin({
    client: { auth: { set: (p) => runAsync(() => persisted.push(p)) } },
  });
  const loaded = await hooks.auth.loader(() => runAsync(() => currentAuth));

  // 1. Account switch to acct-B with earlier expiry immediately uses acct-B (never reuses acct-A)
  currentAuth = {
    type: 'oauth',
    refresh: 'acct-B-refresh',
    access: 'acct-B-access',
    expires: Date.now() + 120_000,
  };
  const bRes = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi B' }] }),
  });
  assert.equal(bRes.status, 200);
  assert.equal(must(((await bRes.json()) as ChatCompletionBody).choices[0]).message.content, 'ok:acct-B-access');
  assert.equal(seenTokens.at(-1), 'acct-B-access');

  // 2. Mid-refresh account switch refuses stale writeback via client.auth.set and returns 401
  currentAuth = { type: 'oauth', refresh: 'acct-A-refresh', access: 'stale', expires: 1 };
  const switchRes = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(switchRes.status, 401);
  assert.equal(((await switchRes.json()) as ErrorJsonBody).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(persisted.length, 0);

  // 3. Logout immediately returns HTTP 401 JSON even on stream: true (not HTTP 200 SSE!)
  currentAuth = null;
  const logoutRes = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(logoutRes.status, 401);
  assert.equal(((await logoutRes.json()) as ErrorJsonBody).error.code, 'OAUTH_LOGGED_OUT');

  // 4. ReadableStream.cancel() aborts the underlying upstream turn
  currentAuth = { type: 'oauth', refresh: 'acct-B-refresh', access: 'acct-B-access', expires: Date.now() + 600_000 };
  const streamRes = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'HANG_STREAM' }] }),
  });
  assert.equal(streamRes.status, 200);
  const reader = must(streamRes.body).getReader();
  await reader.read();
  await reader.cancel('consumer done');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(upstreamCancelled, true);

  // 5. Account switch DURING detectSubscriptionTier() (after refresh succeeded) rejects without writeback
  let switchDuringTierAuth = { type: 'oauth', refresh: 'tier-A', access: 'stale', expires: 1 };
  const tierPersisted = [];
  const tierPlugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    refreshNativeCredential: () => runAsync(() => ({ accessToken: 'tier-A-fresh', expiresInSeconds: 3600 })),
    fetchGoogleUsageInfo: () => runAsync(() => {
      // Simulate switching to account B while tier probe is awaiting network
      switchDuringTierAuth = { type: 'oauth', refresh: 'tier-B', access: 'tier-B-tok', expires: Date.now() + 600_000 };
      return { payload: Buffer.alloc(0) };
    }),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: () => { throw new Error('must not open turn after account switch during tier probe'); },
  }));
  const tierHooks = await tierPlugin({ client: { auth: { set: (p) => runAsync(() => tierPersisted.push(p)) } } });
  const tierLoaded = await tierHooks.auth.loader(() => runAsync(() => switchDuringTierAuth));
  const tierRaceRes = await must(tierLoaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(tierRaceRes.status, 401);
  assert.equal(((await tierRaceRes.json()) as ErrorJsonBody).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(tierPersisted.length, 0);

  // 6. Restart with already-valid Free-tier token probes tier BEFORE selecting model and routes to gemini-auto
  let seenFreeMode: number | string | null = null;
  let seenFreeThinking: number | string | null = 'unset';
  const freePlugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'free' }),
    openTurn: (_tok: string, opts: TurnOpts) => {
      seenFreeMode = opts.modeCategory ?? null;
      seenFreeThinking = opts.thinkingLevel ?? null;
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (function() { return asyncFromSync((function* () {
          yield { type: 'frame', bytes: makeFrame('free auto ok', { mode: 4, thinking: 0 }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()); })(),
      };
    },
  }));
  const freeHooks = await freePlugin({});
  const freeLoaded = await freeHooks.auth.loader(() => runAsync(() => ({
    type: 'oauth',
    refresh: 'free-refresh-1',
    access: 'free-valid-access',
    expires: Date.now() + 600_000,
  })));
  const freeRes = await must(freeLoaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', thinking_level: 2, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(freeRes.status, 200);
  const freeJson = await freeRes.json() as { model?: string };
  assert.equal(freeJson.model, 'gemini-auto');
  assert.equal(seenFreeMode, null, 'gemini-auto omits modeCategory so Google routes automatically');
  assert.equal(seenFreeThinking, null, 'gemini-auto strips thinking_level');

  // 7. Retry after NATIVE_PERMISSION_OR_AUTH pins original account epoch: never replays A's prompt to B
  let retryAuth = { type: 'oauth', refresh: 'retry-A', access: 'retry-A-tok', expires: Date.now() + 600_000 };
  const retrySeenTokens: string[] = [];
  const retryPlugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
    refreshNativeCredential: (_cfg: unknown, r: string) => runAsync(() => ({ accessToken: `refreshed-${r}`, expiresInSeconds: 3600 })),
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
    decodeSubscription: () => ({ tier: 'pro' }),
    openTurn: (tok: string) => {
      retrySeenTokens.push(tok);
      // Switch to Account B before retry runs!
      retryAuth = { type: 'oauth', refresh: 'retry-B', access: 'retry-B-tok', expires: Date.now() + 600_000 };
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
        events: (function() { return asyncFromSync((function* () {
          yield { type: 'end', httpStatus: 401, grpcStatus: 16 };
        })()); })(),
      };
    },
  }));
  const retryHooks = await retryPlugin({});
  const retryLoaded = await retryHooks.auth.loader(() => runAsync(() => retryAuth));
  const retryRes = await must(retryLoaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'A secret' }] }),
  });
  assert.equal(retryRes.status, 401);
  assert.equal(((await retryRes.json()) as ErrorJsonBody).error.code, 'OAUTH_ACCOUNT_CHANGED');
  assert.deepEqual(retrySeenTokens, ['retry-A-tok']);
});


void test('formatSubscriptionPlan ignores Object.prototype keys and formats known tiers', () => {
  assert.equal(formatSubscriptionPlan('free'), 'Free');
  assert.equal(formatSubscriptionPlan('PRO'), 'Pro');
  assert.equal(formatSubscriptionPlan('ultra_neon'), 'Ultra Neon');
  assert.equal(formatSubscriptionPlan('unknown'), '');
  assert.equal(formatSubscriptionPlan('  '), '');
  assert.equal(formatSubscriptionPlan('constructor'), 'constructor');
  assert.equal(formatSubscriptionPlan('CONSTRUCTOR'), 'CONSTRUCTOR');
  assert.equal(formatSubscriptionPlan('__proto__'), '__proto__');
  assert.equal(formatSubscriptionPlan('toString'), 'toString');
});
