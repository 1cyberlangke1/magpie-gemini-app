import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.ts';
import {
  createGeminiAppOpenCodeV2Plugin as createGeminiAppOpenCodeV2PluginSource,
  OPENCODE_V2_PLUGIN_ID,
  OPENCODE_V2_OAUTH_METHOD_ID,
  BRIDGE_TOKEN_HEADER,
} from '../extensions/opencode/v2.ts';
import { PROVIDER_ID, VIRTUAL_BASE_URL, OPENCODE_MODELS, buildOpenCodeV2Models, mergeOpenCodeConfig, filterOpenCodeModels } from '../extensions/opencode/models.ts';
import { MODEL_SPECS } from '../src/openai-contract.ts';
import { MODEL_IDS_FOR_PLUS, makeFrame, createMockOpenCodeV2Context } from './opencode-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";

// V2 registration/credential shapes asserted below.
// Wrapper: source plugin options use runtime callbacks whose inferred types omit fixture shapes; cast once at this boundary.
interface OAuthCred { type: string; methodID: string; refresh: string; access: string; expires: number; metadata?: { tier?: string; [key: string]: unknown }; [key: string]: unknown }
interface V2AuthAttempt { mode: string; instructions: string; url: string; submit: (url: string) => Promise<void>; callback: Promise<OAuthCred> }
interface V2MethodDef {
  id?: string;
  label?: (cred: OAuthCred) => string;
  method?: { id?: string; type?: string; label?: string };
  authorize?: (input: Record<string, unknown>) => Promise<V2AuthAttempt>;
  refresh?: (cred: OAuthCred) => Promise<OAuthCred>;
  [key: string]: unknown;
}
interface ProviderInfo { package?: string; activation?: string; settings: { baseURL: string }; headers: Record<string, string>; [key: string]: unknown }
type V2SetupContext = Parameters<ReturnType<typeof createGeminiAppOpenCodeV2PluginSource>['setup']>[0];
function createGeminiAppOpenCodeV2Plugin(options: Record<string, unknown>): ReturnType<typeof createGeminiAppOpenCodeV2PluginSource> {
  return createGeminiAppOpenCodeV2PluginSource(asParam<Parameters<typeof createGeminiAppOpenCodeV2PluginSource>[0]>(options));
}

test('OpenCode V2 plugin registers integration, structuredClone-safe provider, and proxies streaming + non-streaming via authenticated loopback bridge', async () => {
  const v2Models = buildOpenCodeV2Models();
  assert.deepEqual(v2Models.map((m) => m.id), Object.keys(MODEL_SPECS));

  let seenTokens: string[] = [];
  let v2TermsCalls = 0;
  const plugin = createGeminiAppOpenCodeV2Plugin({
    refreshNativeCredential: async (_cfg: unknown, refreshToken: string) => ({
      accessToken: `access-for-${refreshToken}`,
      refreshToken,
      expiresInSeconds: 3600,
    }),
    acceptGoogleMainTerms: async () => { v2TermsCalls++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'v2-user@example.com' }),
    startLoopbackLogin: async () => {
      let resolveDone!: (value: { refreshToken: string; expiresInSeconds: number }) => void;
      const done = new Promise<{ refreshToken: string; expiresInSeconds: number }>((r) => { resolveDone = r; });
      return {
        authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=v2',
        done,
        async completeCallbackUrl(pasted: string) {
          assert.match(pasted, /code=v2-code/);
          resolveDone({ refreshToken: 'v2-refresh-1', expiresInSeconds: 3600 });
        },
        close() {},
      };
    },
    openTurn: (token: string) => {
      seenTokens.push(token);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('Hello from OpenCode V2!') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  assert.equal(plugin.id, OPENCODE_V2_PLUGIN_ID);
  assert.equal(typeof plugin.setup, 'function');

  const mock = createMockOpenCodeV2Context();
  const cleanup = await plugin.setup(asParam<V2SetupContext>(mock.ctx));
  assert.equal(typeof cleanup, 'function');

  try {
    const methods = asParam<V2MethodDef[] | undefined>(mock.oauthMethods.get(PROVIDER_ID));
    assert.equal(methods!.length, 1);
    assert.equal(methods![0]!.method!.id, OPENCODE_V2_OAUTH_METHOD_ID);
    assert.equal(methods![0]!.method!.type, 'oauth');
    assert.match(methods![0]!.method!.label!, /accepts native Gemini Terms/i);

    // Verify OAuth authorize + remote submit + credential shape + label + refresh
    const authAttempt = await methods![0]!.authorize!({});
    assert.equal(authAttempt.mode, 'auto');
    assert.match(authAttempt.instructions, /accepts native Gemini Terms of Service/i);
    assert.match(authAttempt.url, /accounts\.google\.com/);
    await authAttempt.submit('http://127.0.0.1:43210/callback?code=v2-code&state=v2');
    const savedCred = await authAttempt.callback;
    assert.equal(v2TermsCalls, 1, 'OpenCode V2 default OAuth login accepts native Gemini ToS');
    assert.equal(savedCred.type, 'oauth');
    assert.equal(savedCred.methodID, OPENCODE_V2_OAUTH_METHOD_ID);
    assert.equal(savedCred.refresh, 'v2-refresh-1');
    assert.equal(savedCred.access, 'access-for-v2-refresh-1');
    assert.equal(Number.isInteger(savedCred.expires), true);
    assert.equal(methods![0]!.label!(savedCred), 'v2-user@example.com');

    const refreshedCred = await methods![0]!.refresh!(savedCred);
    assert.equal(refreshedCred.access, 'access-for-v2-refresh-1');
    assert.equal(refreshedCred.metadata?.tier, 'pro');

    // Verify provider info + bridge security
    const providerEntry = asParam<{ info: ProviderInfo } | undefined>(mock.providers.get(PROVIDER_ID));
    assert.equal(providerEntry!.info.package, '@opencode/ai/providers/openai-compatible');
    assert.equal(providerEntry!.info.activation, 'auto');
    const baseUrl = providerEntry!.info.settings.baseURL;
    const bridgeToken = providerEntry!.info.headers[BRIDGE_TOKEN_HEADER]!;
    assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.ok(bridgeToken && bridgeToken.length >= 32);

    // Reject missing/wrong bridge token with 401
    const unauth = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(unauth.status, 401);

    // Reject unknown endpoint with 404
    const notFound = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: { [BRIDGE_TOKEN_HEADER]: bridgeToken },
    });
    assert.equal(notFound.status, 404);

    // Activate OAuth credential and send non-streaming + streaming chat completions
    mock.setActiveCred(savedCred);
    const nonStreamRes = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(nonStreamRes.status, 200);
    const nonStreamJson = await nonStreamRes.json() as { choices: Array<{ message: { content: string } }> };
    assert.equal(nonStreamJson.choices[0]!.message.content, 'Hello from OpenCode V2!');

    const streamRes = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/);
    const sseText = await streamRes.text();
    assert.match(sseText, /Hello from OpenCode V2!/);
    assert.match(sseText, /data: \[DONE\]/);
    assert.deepEqual(seenTokens, ['access-for-v2-refresh-1', 'access-for-v2-refresh-1']);
  } finally {
    await cleanup();
  }
});

test('OpenCode V2 plugin enforces free-tier model gating and reloads on credential.switched event', async () => {
  const plugin = createGeminiAppOpenCodeV2Plugin({
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });

  const mock = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-free',
      access: 'a-free',
      expires: Date.now() + 600_000,
      metadata: { tier: 'free', tierRpc: 'GetUserStatus' },
    },
  });
  const cleanup = await plugin.setup(asParam<V2SetupContext>(mock.ctx));
  try {
    assert.deepEqual(mock.evaluateEnabledModels(), ['gemini-auto']);

    // Switch active credential to Plus and emit credential.switched event: Carbon stays hidden
    mock.setActiveCred({
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-plus',
      access: 'a-plus',
      expires: Date.now() + 600_000,
      metadata: { tier: 'plus', tierRpc: 'GetUserStatus' },
    });
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));

    assert.ok(mock.getModelReloadCount() >= 1);
    assert.deepEqual(mock.evaluateEnabledModels(), MODEL_IDS_FOR_PLUS);

    // Switch to a Google AI Pro account: Carbon is enabled together with every other model
    mock.setActiveCred({
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-pro',
      access: 'a-pro',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
    });
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS));
    assert.ok(mock.evaluateEnabledModels().includes('gemini-carbon'));

    // Switch to a Google AI Ultra account: Carbon remains enabled together with every other model
    mock.setActiveCred({
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-ultra',
      access: 'a-ultra',
      expires: Date.now() + 600_000,
      metadata: { tier: 'ultra', tierRpc: 'GetUserStatus' },
    });
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS));
    assert.ok(mock.evaluateEnabledModels().includes('gemini-carbon'));
  } finally {
    await cleanup();
  }
});

test('OpenCode V2: first-time Free OAuth login reloads models and secondary method.refresh does not clobber active tier', async () => {
  let detectedTier = 'free';
  let freeTermsCalls = 0;
  const plugin = createGeminiAppOpenCodeV2Plugin({
    env: { GEMINI_OPENCODE_ACCEPT_TERMS: '0' },
    refreshNativeCredential: async (_cfg: unknown, refreshToken: string) => ({
      accessToken: `access-${refreshToken}`,
      refreshToken,
      expiresInSeconds: 3600,
    }),
    acceptGoogleMainTerms: async () => { freeTermsCalls++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: detectedTier }),
    identifyGoogleAccount: async () => ({ email: `${detectedTier}@example.com` }),
    startLoopbackLogin: async () => {
      let resolveDone!: (value: { refreshToken: string; expiresInSeconds: number }) => void;
      const done = new Promise<{ refreshToken: string; expiresInSeconds: number }>((r) => { resolveDone = r; });
      return {
        authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=free1',
        done,
        async completeCallbackUrl() {
          resolveDone({ refreshToken: 'r-free-login', expiresInSeconds: 3600 });
        },
        close() {},
      };
    },
  });

  const mock = createMockOpenCodeV2Context();
  const cleanup = await plugin.setup(asParam<V2SetupContext>(mock.ctx));
  try {
    // Initially signed out -> all models enabled until Free account connects
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS));
    const method = (asParam<V2MethodDef[] | undefined>(mock.oauthMethods.get(PROVIDER_ID)))![0]!;
    assert.doesNotMatch(method.method!.label!, /accepts native Gemini Terms/i);
    const attempt = await method.authorize!({});
    assert.match(attempt.instructions, /GEMINI_OPENCODE_ACCEPT_TERMS=0/);
    await attempt.submit('http://127.0.0.1:43210/callback?code=ok&state=free1');
    const savedFree = await attempt.callback;
    assert.equal(freeTermsCalls, 0, 'OpenCode V2 GEMINI_OPENCODE_ACCEPT_TERMS=0 must skip acceptGoogleMainTerms');
    assert.equal(savedFree.metadata?.tier, 'free');

    // finalizeOAuthCredential must NOT pre-mutate activeTier; when OpenCode saves & emits switched, reload MUST fire
    mock.setActiveCred(savedFree);
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(mock.getModelReloadCount() >= 1, 'first-time Free login must trigger model.reload()');
    assert.deepEqual(mock.evaluateEnabledModels(), ['gemini-auto']);

    // Switch to Pro active account, then refresh a secondary Free credential -> active Pro models MUST NOT be clobbered!
    mock.setActiveCred({
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-pro-active',
      access: 'a-pro-active',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
    });
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS));

    detectedTier = 'free';
    const secondaryRefreshed = await method.refresh!({
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-secondary-free',
      access: 'old',
      expires: Date.now() - 1000,
    });
    assert.equal(secondaryRefreshed.metadata?.tier, 'free');
    assert.deepEqual(mock.evaluateEnabledModels(), Object.keys(MODEL_SPECS), 'refreshing secondary Free account must not clobber active Pro tier');
  } finally {
    await cleanup();
  }
});

test('OpenCode V2: active()/resolve() race rejects stale Account A lookup instead of sending old token after switch to B', async () => {
  const credsByConn = new Map([
    ['conn-a', { type: 'oauth', methodID: OPENCODE_V2_OAUTH_METHOD_ID, refresh: 'r-a', access: 'token-A', expires: Date.now() + 600_000, metadata: { tier: 'pro', tierRpc: 'GetUserStatus' } }],
    ['conn-b', { type: 'oauth', methodID: OPENCODE_V2_OAUTH_METHOD_ID, refresh: 'r-b', access: 'token-B', expires: Date.now() + 600_000, metadata: { tier: 'pro', tierRpc: 'GetUserStatus' } }],
  ]);
  let activeConnId = 'conn-a';
  let releaseResolveA: (() => void) | null = null;
  let resolveAStarted: (() => void) | null = null;
  const resolveAStartedPromise = new Promise<void>((r) => { resolveAStarted = r; });
  const dispatchedTokens: string[] = [];

  const mock = createMockOpenCodeV2Context();
  mock.ctx.integration.connection.active = async (id) => (id === PROVIDER_ID && activeConnId ? { type: 'credential', id: activeConnId } : undefined);
  mock.ctx.integration.connection.resolve = asParam<typeof mock.ctx.integration.connection.resolve>((async (conn: { id: string }) => {
    if (conn.id === 'conn-a') {
      resolveAStarted?.();
      await new Promise<void>((r) => { releaseResolveA = r; });
    }
    return structuredClone(credsByConn.get(conn.id));
  }));

  const plugin = createGeminiAppOpenCodeV2Plugin({
    openTurn: (token: string) => {
      dispatchedTokens.push(token);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame(`ok:${token}`) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  // Start with conn-b active initially so setup finishes immediately, then switch to conn-a to trigger the delayed resolve
  activeConnId = 'conn-b';
  const cleanup = await plugin.setup(asParam<V2SetupContext>(mock.ctx));
  try {
    const providerEntry = asParam<{ info: ProviderInfo } | undefined>(mock.providers.get(PROVIDER_ID));
    const baseUrl = providerEntry!.info.settings.baseURL;
    const bridgeToken = providerEntry!.info.headers[BRIDGE_TOKEN_HEADER]!;

    activeConnId = 'conn-a';
    const reqA = fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'from A' }] }),
    });
    await resolveAStartedPromise;

    // While A's resolve() is paused, switch active connection back to B and emit switch event
    activeConnId = 'conn-b';
    mock.emitEvent({ type: 'credential.switched', data: { integrationID: PROVIDER_ID } });
    await new Promise((r) => setTimeout(r, 20));

    // Release A's stale resolve(); it MUST fail 401 OAUTH_ACCOUNT_CHANGED and NEVER dispatch token-A!
    releaseResolveA!();
    const resA = await reqA;
    assert.equal(resA.status, 401);
    const bodyA = await resA.json() as { error: { code?: string } };
    assert.equal(bodyA.error.code, 'OAUTH_ACCOUNT_CHANGED');
    assert.deepEqual(dispatchedTokens, []);

    // Next request cleanly uses token-B
    const resB = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'from B' }] }),
    });
    assert.equal(resB.status, 200);
    assert.deepEqual(dispatchedTokens, ['token-B']);
  } finally {
    await cleanup();
  }
});

test('OpenCode V2 bridge: 413 on keep-alive socket closes cleanly without poisoning next request, and cleanup() aborts in-flight turn immediately', async () => {
  let upstreamAborted = false;
  let turnStarted: (() => void) | null = null;
  const turnStartedPromise = new Promise<void>((r) => { turnStarted = r; });
  let stallFirstTurn = false;

  const plugin = createGeminiAppOpenCodeV2Plugin({
    maxBodyBytes: 1024,
    maxTotalBodyBytes: 2048,
    openTurn: (_tok: string, opts: { signal?: AbortSignal }) => ({
      cancel() { upstreamAborted = true; },
      events: (async function* () {
        if (stallFirstTurn) {
          turnStarted?.();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) { upstreamAborted = true; resolve(); return; }
            opts.signal?.addEventListener('abort', () => { upstreamAborted = true; resolve(); }, { once: true });
          });
          return;
        }
        yield { type: 'frame', bytes: makeFrame('alive') };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });

  const mock = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-ka',
      access: 'a-ka',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro', tierRpc: 'GetUserStatus' },
    },
  });
  const cleanup = await plugin.setup(asParam<V2SetupContext>(mock.ctx));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const providerEntry = asParam<{ info: ProviderInfo } | undefined>(mock.providers.get(PROVIDER_ID));
    const baseUrl = new URL(providerEntry!.info.settings.baseURL);
    const bridgeToken = providerEntry!.info.headers[BRIDGE_TOKEN_HEADER]!;

    const sendRaw = (bodyStr: string, { chunked = false }: { chunked?: boolean } = {}): Promise<{ status: number | undefined; connection: string | undefined; body: string }> =>
      new Promise((resolve, reject) => {
        const headers = {
          'content-type': 'application/json',
          [BRIDGE_TOKEN_HEADER]: bridgeToken,
          ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': Buffer.byteLength(bodyStr) }),
        };
        const req = http.request({ hostname: baseUrl.hostname, port: baseUrl.port, path: '/v1/chat/completions', method: 'POST', headers, agent }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(bodyStr);
      });

    // 1. Oversized chunked payload (>1024 bytes) returns 413 with Connection: close
    const huge = JSON.stringify({ model: 'gemini-neon', messages: [{ role: 'user', content: 'x'.repeat(4096) }] });
    const r413 = await sendRaw(huge, { chunked: true });
    assert.equal(r413.status, 413);
    assert.equal(r413.connection, 'close');

    // 2. Subsequent valid request on the same keepAlive agent MUST succeed without hanging!
    const ok = await sendRaw(JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(ok.status, 200);
    assert.match(ok.body, /alive/);

    // 3. In-flight pre-header turn must be aborted when cleanup() runs and cleanup() must resolve quickly!
    stallFirstTurn = true;
    const inflightReq = fetch(`${providerEntry!.info.settings.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: true, messages: [{ role: 'user', content: 'hang' }] }),
    }).catch(() => null);
    await turnStartedPromise;

    const closeStart = Date.now();
    await cleanup();
    assert.ok(Date.now() - closeStart < 1500, 'cleanup() must not hang while a pre-header turn is active');
    assert.equal(upstreamAborted, true, 'cleanup() must abort in-flight upstream turns');
    await inflightReq;
  } finally {
    agent.destroy();
    await cleanup();
  }
});

test('OpenCode V2: shared tier probe/refresh decouples caller abort, does not permanently cache unknown, and closes pending OAuth login on cleanup', async () => {
  let usageProbeCalls = 0;
  let releaseFirstProbe: (() => void) | null = null;
  let firstProbeStarted: (() => void) | null = null;
  const firstProbeStartedPromise = new Promise<void>((r) => { firstProbeStarted = r; });
  let loginSessionClosed = false;
  let submittedErrorUrl: string | null = null;

  const plugin = createGeminiAppOpenCodeV2Plugin({
    fetchGoogleUsageInfo: async () => {
      usageProbeCalls++;
      if (usageProbeCalls === 1) {
        firstProbeStarted?.();
        await new Promise<void>((r) => { releaseFirstProbe = r; });
        throw new Error('transient network timeout');
      }
      return { payload: Buffer.alloc(0) };
    },
    decodeSubscription: () => ({ tier: 'pro' }),
    startLoopbackLogin: async (_cfg: unknown, deps?: { signal?: AbortSignal }) => {
      let rejectDone!: (error: unknown) => void;
      const done = new Promise<never>((_, rej) => { rejectDone = rej; });
      done.catch(() => {});
      const close = (reason?: string) => {
        loginSessionClosed = true;
        rejectDone(Object.assign(new Error(reason || 'closed'), { code: reason || 'LOGIN_ABORTED' }));
      };
      deps?.signal?.addEventListener('abort', () => close('ABORTED'), { once: true });
      return {
        authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=canceltest',
        done,
        close,
        async completeCallbackUrl(u: string) {
          submittedErrorUrl = u;
          close('LOGIN_DECLINED');
        },
      };
    },
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield { type: 'frame', bytes: makeFrame('ok') };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
    }),
  });

  // Credential without metadata.tier triggers fetchGoogleUsageInfo probe
  const mock = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-probe',
      access: 'a-probe',
      expires: Date.now() + 600_000,
    },
  });
  const cleanup = await plugin.setup(asParam<V2SetupContext>(mock.ctx));
  try {
    const providerEntry = asParam<{ info: ProviderInfo } | undefined>(mock.providers.get(PROVIDER_ID));
    const baseUrl = providerEntry!.info.settings.baseURL;
    const bridgeToken = providerEntry!.info.headers[BRIDGE_TOKEN_HEADER]!;

    // Two concurrent requests share the first tier probe; aborting Request 1 must NOT fail Request 2
    const ac1 = new AbortController();
    const p1 = fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'r1' }] }),
      signal: ac1.signal,
    }).catch((e) => e);
    await firstProbeStartedPromise;

    const p2 = fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'r2' }] }),
    });
    ac1.abort();
    releaseFirstProbe!();

    const res2 = await p2;
    assert.equal(res2.status, 200);
    await p1;

    // Because probe #1 threw -> returned 'unknown', it MUST NOT be permanently cached: next request re-probes!
    const res3 = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BRIDGE_TOKEN_HEADER]: bridgeToken },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'r3' }] }),
    });
    assert.equal(res3.status, 200);
    assert.equal(usageProbeCalls, 2, 'transient unknown tier must not be permanently cached');

    // OAuth ?error=access_denied redirect URL must be accepted by submit() and forwarded to completeCallbackUrl
    const method = (asParam<V2MethodDef[] | undefined>(mock.oauthMethods.get(PROVIDER_ID)))![0]!;
    const errAttempt = await method.authorize!({});
    await errAttempt.submit('http://127.0.0.1:43210/callback?error=access_denied&state=canceltest');
    assert.match(submittedErrorUrl!, /error=access_denied/);

    // Pending OAuth session must be closed cleanly on plugin cleanup() with no unhandled rejection
    loginSessionClosed = false;
    await method.authorize!({});
    await cleanup();
    assert.equal(loginSessionClosed, true, 'cleanup() must close active OAuth loopback login sessions');
  } finally {
    await cleanup();
  }
});

test('OpenCode V2: legacy metadata.tier without tierRpc triggers GetUserStatus re-probe and corrects stale pro to free', async () => {
  let subProbeCalls = 0;
  let seenSmart: boolean | null = null;
  const plugin = createGeminiAppOpenCodeV2Plugin({
    fetchGoogleSubscription: async () => {
      subProbeCalls++;
      return { payload: Buffer.alloc(0) };
    },
    decodeSubscription: () => ({ tier: 'free' }),
    openTurn: (_tok: string, opts: { smartModelSelection?: boolean }) => {
      seenSmart = Boolean(opts.smartModelSelection);
      return {
        cancel() {},
        events: (async function* () {
          yield { type: 'frame', bytes: makeFrame('ok-free') };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });

  const mock = createMockOpenCodeV2Context({
    initialCred: {
      type: 'oauth',
      methodID: OPENCODE_V2_OAUTH_METHOD_ID,
      refresh: 'r-legacy-pro',
      access: 'a-legacy-pro',
      expires: Date.now() + 600_000,
      metadata: { tier: 'pro' }, // legacy GetUsageInfo metadata without tierRpc
    },
  });
  const cleanup = await plugin.setup(asParam<V2SetupContext>(mock.ctx));
  try {
    const providerEntry = asParam<{ info: ProviderInfo } | undefined>(mock.providers.get(PROVIDER_ID));
    const res = await fetch(`${providerEntry!.info.settings.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BRIDGE_TOKEN_HEADER]: providerEntry!.info.headers[BRIDGE_TOKEN_HEADER]!,
      },
      body: JSON.stringify({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(subProbeCalls, 1, 'legacy metadata without tierRpc must trigger fresh GetUserStatus probe');
    assert.equal(seenSmart, true, 're-probed free account must route to gemini-auto');
    assert.deepEqual(mock.evaluateEnabledModels(), ['gemini-auto']);
  } finally {
    await cleanup();
  }
});


test('OpenCode V2: cancelling login during scoped token exchange aborts before submitting Terms acceptance', async () => {
  let resolveRefresh!: (value: { accessToken: string; refreshToken: string; expiresInSeconds: number }) => void;
  let termsCalls = 0;
  let observedRefreshSignal: AbortSignal | null = null;
  const plugin = createGeminiAppOpenCodeV2Plugin({
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=abort-test',
      done: Promise.resolve({ refreshToken: 'r-abort-1', expiresInSeconds: 3600 }),
      close() {},
    }),
    refreshNativeCredential: async (_cfg: unknown, _refresh: string, opts?: { signal?: AbortSignal }) => {
      observedRefreshSignal = opts?.signal ?? null;
      return await new Promise<{ accessToken: string; refreshToken: string; expiresInSeconds: number }>((resolve) => { resolveRefresh = resolve; });
    },
    acceptGoogleMainTerms: async () => { termsCalls++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'abort@example.com' }),
  });

  const mock = createMockOpenCodeV2Context();
  const cleanup = await plugin.setup(asParam<V2SetupContext>(mock.ctx));
  try {
    const method = (asParam<V2MethodDef[] | undefined>(mock.oauthMethods.get(PROVIDER_ID)))![0]!;
    const abortCtrl = new AbortController();
    const attempt = await method.authorize!({ signal: abortCtrl.signal });
    while (!resolveRefresh) {
      await new Promise((r) => setImmediate(r));
    }
    const signalValue: unknown = observedRefreshSignal;
    assert.ok(signalValue instanceof AbortSignal, 'refreshNativeCredential must receive loginSignal');
    abortCtrl.abort(new Error('user cancelled login'));
    resolveRefresh({ accessToken: 'late-access-token', refreshToken: 'r-abort-1', expiresInSeconds: 3600 });
    await assert.rejects(attempt.callback, /user cancelled login/);
    assert.equal(termsCalls, 0, 'cancelled V2 login must not submit native Gemini Terms acceptance');
  } finally {
    await cleanup();
  }
});
