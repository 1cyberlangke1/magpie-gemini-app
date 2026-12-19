import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { lengthDelimited as m, parse, varintField as v } from '../native-wire/protobuf.ts';
import {
  GrpcMessageReader,
  NATIVE_VERSION,
  buildClientGenerate,
  inspectNativeToolReports,
} from '../native-wire/robin-current.ts';
import {
  FREE_TIER_MODELS,
  MODEL_SPECS,
  normalizeChatRequest,
} from '../src/openai-contract.ts';
import {
  MODEL_ALIASES,
  hasFastAttribution,
  temporaryChatForMode,
} from '../src/openai-models.ts';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import {
  decodeSubscription,
  fetchGoogleHistory,
  fetchGoogleMemory,
  updateGoogleHistory,
  updateGoogleMemory,
} from '../src/gateway/subscription.ts';
import { startPageServer } from '../extensions/opencode/page-server.ts';
import { createOpenCodeAuthHook } from '../extensions/opencode/auth.ts';
import { frameGrpcMessage } from '../native-wire/robin-current.ts';
import { decodePassiveQuota } from '../src/gateway/quota.ts';
import { ContinuationCache } from '../src/gateway/continuation-cache.ts';
import { downloadGeneratedImage } from '../src/gateway/native-image-download.ts';
import { decodeConversationTurnVideosDetailed } from '../native-wire/robin-video.ts';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.ts';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.ts';
import { makeFrame } from './opencode-fixture.ts';
import { asParam } from './gateway-fixture-types.ts';
import { asyncFromSync, must, runAsync } from './strict-helpers.ts';

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

void test('v1.18.0 models: gemini-helium, gemini-helium-low, Free tier routing, compat alias, Jio promo, and quota canonicalModel', async () => {
  assert.equal(MODEL_ALIASES['gemini-hydrogen'], 'gemini-helium');
  const heliumSpec = must(MODEL_SPECS['gemini-helium']);
  const heliumLowSpec = must(MODEL_SPECS['gemini-helium-low']);
  assert.equal(heliumSpec.contextWindow, 256000);
  assert.equal(heliumSpec.reasoning, true);
  assert.equal(heliumLowSpec.contextWindow, 128000);
  assert.equal(heliumLowSpec.reasoning, false);
  assert.equal(heliumLowSpec.fixedThinkingLevel, 1);
  assert.deepEqual(FREE_TIER_MODELS, ['gemini-auto', 'gemini-helium-low']);

  assert.equal(hasFastAttribution('Used 4 Helium High model'), true);
  assert.equal(hasFastAttribution('Used 4 Hydrogen model'), true);
  assert.equal(hasFastAttribution('Used 4 Neon High model'), false);

  // gemini-helium-low pins thinking_level to 1 and ignores caller reasoning_effort
  const lowReq = normalizeChatRequest({
    model: 'gemini-helium-low',
    reasoning_effort: 'high',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(lowReq.model, 'gemini-helium-low');
  assert.equal(lowReq.thinking_level, 1);

  // Free tier preserves gemini-helium-low (mode 1, thinking 1) and routes gemini-helium to gemini-auto
  const runFree = async (requestedModel: string) => {
    let seenOpts: { modeCategory?: number | null; thinkingLevel?: number | null; smartModelSelection?: boolean } | null = null;
    const plugin = createGeminiAppOpenCodePlugin(asParam<Parameters<typeof createGeminiAppOpenCodePlugin>[0]>({
      fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.alloc(0) })),
      decodeSubscription: () => ({ tier: 'free' }),
      openTurn: (_tok: string, opts: { modeCategory?: number | null; thinkingLevel?: number | null; smartModelSelection?: boolean }) => {
        seenOpts = opts;
        return {
          cancel() {},
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
          events: asyncFromSync((function* () {
            yield {
              type: 'frame',
              bytes: requestedModel === 'gemini-helium-low'
                ? makeFrame('helium low ok', { mode: 1, thinking: 1, attribution: 'Used 4 Helium model' })
                : makeFrame('free auto ok', { mode: 6, thinking: 0, attribution: 'Used 4 Helium model' }),
            };
            yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
          })()),
        };
      },
    }));
    const hooks = await plugin({});
    const loaded = await hooks.auth.loader(() => runAsync(() => ({
      type: 'oauth',
      refresh: `free-refresh-${requestedModel}`,
      access: `free-access-${requestedModel}`,
      expires: Date.now() + 600_000,
    })));
    const res = await must(loaded.fetch)(`${VIRTUAL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: `gemini-app/${requestedModel}`, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    return { res, seenOpts };
  };

  const freeLow = await runFree('gemini-helium-low');
  assert.equal(freeLow.res.status, 200);
  assert.equal((freeLow.seenOpts as { modeCategory?: number | null } | null)?.modeCategory, 1);
  assert.equal((freeLow.seenOpts as { thinkingLevel?: number | null } | null)?.thinkingLevel, 1);

  const freeHelium = await runFree('gemini-helium');
  assert.equal(freeHelium.res.status, 200);
  assert.equal((freeHelium.seenOpts as { smartModelSelection?: boolean } | null)?.smartModelSelection, true);

  // Jio promo (field 33 = 2) decodes alongside tier 2 (pro)
  const jioPayload = Buffer.concat([v(21, 2), v(33, 2)]);
  const sub = decodeSubscription(jioPayload);
  assert.equal(sub.tier, 'pro');
  assert.equal(sub.nativePromo, 2);
  assert.equal(sub.promo, 'jio');

  // decodePassiveQuota canonicalizes gemini-hydrogen -> gemini-helium
  const quotaBytes = m(20, Buffer.concat([m(1, Buffer.from('quota-msg')), v(4, 1), v(5, 100)]));
  const obs = decodePassiveQuota(quotaBytes, 'gemini-hydrogen');
  assert.ok(obs);
  assert.equal(obs.observedModel, 'gemini-helium');
});

void test('v1.18.0 wire: temporaryChatForMode, NATIVE_VERSION, and isPersonalContextDisabled (field 39 = 1)', () => {
  assert.equal(NATIVE_VERSION, '1.159.4.1815');
  assert.equal(temporaryChatForMode(null), true);
  assert.equal(temporaryChatForMode(undefined), true);
  assert.equal(temporaryChatForMode(6), true);
  assert.equal(temporaryChatForMode(1), false);
  assert.equal(temporaryChatForMode(3), false);
  assert.equal(temporaryChatForMode(8), false);

  const reqBytes = buildClientGenerate({
    userText: 'hello',
    temporaryChat: false,
  });
  const reqFields = parse(reqBytes);
  // Field 39 (isPersonalContextDisabled) is always 1
  const f39 = reqFields.find((f) => f.number === 39 && f.wire === 0);
  assert.ok(f39);
  assert.equal(f39.payload[0], 1);
  // Field 31 (temporaryChat) is omitted when false
  assert.equal(reqFields.find((f) => f.number === 31), undefined);
});

void test('v1.18.0 GrpcMessageReader: gzip decompression (flag 1), maxDecodedBytes bomb guard, and invalid flag rejection', () => {
  const rawPayload = Buffer.from('hello compressed grpc payload '.repeat(20), 'utf8');
  const compressed = zlib.gzipSync(rawPayload);
  const header = Buffer.alloc(5);
  header[0] = 1;
  header.writeUInt32BE(compressed.length, 1);
  const frame = Buffer.concat([header, compressed]);

  const reader = new GrpcMessageReader();
  const out = reader.push(frame);
  reader.finish();
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], rawPayload);

  // Decompression bomb guard: compressed size is tiny, decoded size exceeds maxDecodedBytes
  const bombPayload = Buffer.alloc(64 * 1024, 0x41);
  const bombCompressed = zlib.gzipSync(bombPayload);
  const bombHeader = Buffer.alloc(5);
  bombHeader[0] = 1;
  bombHeader.writeUInt32BE(bombCompressed.length, 1);
  const bombReader = new GrpcMessageReader({ maxBytes: 1024 * 1024, maxDecodedBytes: 1024 });
  assert.throws(() => bombReader.push(Buffer.concat([bombHeader, bombCompressed])), RangeError);

  // Flag >= 2 is rejected as invalid
  const invalidFlag = Buffer.from([2, 0, 0, 0, 1, 0x41]);
  assert.throws(() => new GrpcMessageReader().push(invalidFlag), /Invalid gRPC frame flag/);
});

void test('v1.18.0 inspectNativeToolReports & Veo saved polling unexpected tool detection', () => {
  const googleStatus = parse(m(8, m(2, Buffer.concat([m(1, Buffer.from('google')), v(3, 4)]))));
  assert.equal(inspectNativeToolReports(googleStatus, 'google').unexpected, 0);
  assert.equal(inspectNativeToolReports(googleStatus, null).unexpected, 1);
  assert.equal(inspectNativeToolReports(googleStatus, 'youtube_tool').unexpected, 1);

  // Image generation allows data_analysis_tool only on progress field 6, never on final field 8
  const imgProgress = parse(m(6, m(2, Buffer.concat([m(1, Buffer.from('data_analysis_tool')), v(3, 1)]))));
  const imgFinal = parse(m(8, m(2, Buffer.concat([m(1, Buffer.from('data_analysis_tool')), v(3, 4)]))));
  assert.equal(inspectNativeToolReports(imgProgress, 'image_generation').unexpected, 0);
  assert.equal(inspectNativeToolReports(imgFinal, 'image_generation').unexpected, 1);

  // Saved Veo polling (fields 5/6) flags unexpected tool in decodeConversationTurnVideosDetailed
  const badSavedTurn = m(
    1,
    m(
      4,
      Buffer.concat([
        m(1, m(1, Buffer.from('resp-veo'))),
        m(6, m(2, Buffer.concat([m(1, Buffer.from('google')), v(3, 4)]))),
      ]),
    ),
  );
  const decoded = decodeConversationTurnVideosDetailed(badSavedTurn);
  assert.equal(decoded.unexpectedTool, true);
});

void test('v1.18.0 downloadGeneratedImage: preview fallback and quality=low bypass', async () => {
  const previewUrl = 'https://lh3.googleusercontent.com/gg-dl/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';

  // 1. No download ticket -> preview-no-ticket fallback returns validated preview bytes
  const previewOnly = await downloadGeneratedImage(previewUrl, 'ya29.test', {
    asset: { url: previewUrl },
    fetchImpl: () =>
      Promise.resolve(
        new Response(TINY_PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      ),
  });
  assert.deepEqual(previewOnly.data, TINY_PNG);
  assert.equal(previewOnly.downloadSource, 'direct');

  // 2. Preview-only when quality='low' skips DownloadGeneratedImage RPC
  const lowQuality = await downloadGeneratedImage(previewUrl, 'ya29.test', {
    asset: { url: previewUrl },
    quality: 'low',
    fetchImpl: () =>
      Promise.resolve(
        new Response(TINY_PNG, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      ),
  });
  assert.deepEqual(lowQuality.data, TINY_PNG);
  assert.equal(lowQuality.downloadSource, 'preview-no-ticket');

  // 3. Dimensions and MIME are strictly validated on downloaded preview
  assert.equal(previewOnly.mimeType, 'image/png');
  assert.equal(previewOnly.width, 1);
  assert.equal(previewOnly.height, 1);
});

void test('v1.18.0 ContinuationCache: clear() returns removed count and snapshot() purges expired & exposes stats', () => {
  let nowMs = 1_000_000;
  const cache = new ContinuationCache({
    maxEntries: 8,
    maxEntriesPerOwner: 4,
    idleTtlMs: 1_000,
    maxAgeMs: 5_000,
    maxTurnsPerConversation: 10,
    now: () => nowMs,
  });

  const guard = cache.captureGuard();
  const contBytes1 = m(1, Buffer.from('c_1'));
  const contBytes2 = m(1, Buffer.from('c_2'));
  const contBytes3 = m(1, Buffer.from('c_3'));

  assert.equal(
    cache.commitSeed({
      owner: 'owner-a',
      accountId: 'acct-a',
      accountLabel: 'user-a@example.com',
      nextPrefixHash: 'hash-1',
      contBytes: contBytes1,
      convId: 'c_1',
      guard,
    }),
    true,
  );
  assert.equal(
    cache.commitSeed({
      owner: 'owner-b',
      accountId: 'acct-b',
      accountLabel: 'user-b@example.com',
      nextPrefixHash: 'hash-2',
      contBytes: contBytes2,
      convId: 'c_2',
      guard,
    }),
    true,
  );

  const snapWithAccounts = cache.snapshot({ includeAccounts: true });
  assert.equal(snapWithAccounts.available, 2);
  assert.equal(snapWithAccounts.entries, 2);
  assert.equal(snapWithAccounts.maxEntries, 8);
  assert.equal(snapWithAccounts.maxEntriesPerOwner, 4);
  assert.equal(snapWithAccounts.idleTtlMs, 1_000);
  assert.equal(snapWithAccounts.maxAgeMs, 5_000);
  assert.equal(snapWithAccounts.maxTurnsPerConversation, 10);
  assert.equal(snapWithAccounts.accounts?.length, 2);

  // Advance time past idleTtlMs -> snapshot purges expired entries
  nowMs += 2_000;
  const expiredSnap = cache.snapshot();
  assert.equal(expiredSnap.entries, 0);
  assert.equal(expiredSnap.accounts, undefined);

  // Add one fresh entry and verify clear() returns exact removed count
  assert.equal(
    cache.commitSeed({
      owner: 'owner-c',
      accountId: 'acct-c',
      nextPrefixHash: 'hash-3',
      contBytes: contBytes3,
      convId: 'c_3',
      guard: cache.captureGuard(),
    }),
    true,
  );
  assert.equal(cache.clear(), 1);
  assert.equal(cache.clear(), 0);
});

void test('v1.18.0 account privacy RPCs: fetch/update Google History (field 5) and Memory (field 78)', async (t) => {
  const seenCalls: Array<{ path: string; body: Buffer }> = [];
  let nextResponsePayload: Buffer = Buffer.alloc(0);

  const server = http2.createServer();
  server.on('stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    const rpcPath = typeof headers[':path'] === 'string' ? headers[':path'] : '';
    const reader = new GrpcMessageReader();
    const frames: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => frames.push(...reader.push(chunk)));
    stream.on('end', () => {
      reader.finish();
      seenCalls.push({ path: rpcPath, body: frames[0] ?? Buffer.alloc(0) });
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => { stream.sendTrailers({ 'grpc-status': '0' }); });
      stream.end(frameGrpcMessage(nextResponsePayload));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve(); }); });
  t.after(() => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }));
  const port = (server.address() as AddressInfo).port;
  const connect = () => http2.connect(`http://127.0.0.1:${String(port)}`);

  // 1. Read History = true (field 5 = 1)
  nextResponsePayload = m(1, v(5, 1));
  assert.equal(await fetchGoogleHistory('ya29.test', { connect }), true);
  assert.equal(seenCalls.at(-1)?.path, '/assistant.mobile.robin.RobinService/ReadUserPreferences');

  // 2. Read Memory = false (field 78 = 0)
  nextResponsePayload = m(1, v(78, 0));
  assert.equal(await fetchGoogleMemory('ya29.test', { connect }), false);

  // 3. Absent flag returns null (never treated as opt-out)
  nextResponsePayload = m(1, Buffer.alloc(0));
  assert.equal(await fetchGoogleMemory('ya29.test', { connect }), null);

  // 4. Update Memory = false succeeds when updateResult === 1
  nextResponsePayload = v(1, 1);
  await updateGoogleMemory('ya29.test', false, { connect });
  assert.equal(seenCalls.at(-1)?.path, '/assistant.mobile.robin.RobinService/UpdateUserPreferences');
  const memReqFields = parse(seenCalls.at(-1)?.body ?? Buffer.alloc(0));
  const memPrefs = parse(must(memReqFields.find((f) => f.number === 1 && f.wire === 2)).payload);
  assert.equal(must(memPrefs.find((f) => f.number === 78 && f.wire === 0)).payload[0], 0);

  // 5. Update History fails closed when updateResult !== 1
  nextResponsePayload = v(1, 2);
  await assert.rejects(
    () => updateGoogleHistory('ya29.test', false, { connect }),
    (err: unknown) => (err as { code?: unknown }).code === 'HISTORY_UPDATE_UNCONFIRMED',
  );
});

void test('v1.18.0 page-server /api/privacy supports multi-account targeting, Wails origins, and explicit confirmation', async (t) => {
  const accounts = [
    { accountId: 'acct-1', accountLabel: 'alpha@example.com', plan: 'Pro', history: true as boolean | null, memory: true as boolean | null },
    { accountId: 'acct-2', accountLabel: 'beta@example.com', plan: 'Pro', history: true as boolean | null, memory: true as boolean | null },
  ];
  const snapshot = () => ({ signedIn: true, accounts: accounts.map((a) => ({ ...a })) });
  const cache = new ContinuationCache({ maxEntries: 16 });
  const server = await startPageServer({
    cache,
    isPrefixCacheEnabled: () => true,
    port: 0,
    accountPrivacy: {
      getStatus: () => Promise.resolve(snapshot()),
      setHistory: (enabled, accountId) => {
        const target = accounts.find((a) => a.accountId === accountId);
        if (!target) return Promise.reject(Object.assign(new Error('Account required'), { code: 'ACCOUNT_ID_REQUIRED', status: 400 }));
        target.history = enabled;
        return Promise.resolve(snapshot());
      },
      setMemory: (enabled, accountId) => {
        const target = accounts.find((a) => a.accountId === accountId);
        if (!target) return Promise.reject(Object.assign(new Error('Account required'), { code: 'ACCOUNT_ID_REQUIRED', status: 400 }));
        target.memory = enabled;
        return Promise.resolve(snapshot());
      },
    },
  });
  t.after(() => server.close());

  // 1. GET /api/privacy allows Wails iframe origins (http://wails.localhost and wails://wails.localhost)
  for (const wailsOrigin of ['http://wails.localhost:34115', 'wails://wails.localhost']) {
    const getRes = await fetch(`${server.baseUrl}/api/privacy`, {
      headers: { Origin: wailsOrigin },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('access-control-allow-origin'), wailsOrigin);
    assert.deepEqual(await getRes.json(), snapshot());
  }

  // 2. Cross-origin request is rejected with 403
  const badOrigin = await fetch(`${server.baseUrl}/api/privacy`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(badOrigin.status, 403);

  // 3. POST without confirm: true is rejected with 400 and never mutates state
  const unconfirmed = await fetch(`${server.baseUrl}/api/privacy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: 'http://wails.localhost:34115' },
    body: JSON.stringify({ accountId: 'acct-2', target: 'memory', enabled: false }),
  });
  assert.equal(unconfirmed.status, 400);
  assert.equal(accounts[1]?.memory, true);

  // 4. Confirmed POST toggles memory OFF for acct-2 only and leaves acct-1 untouched
  const confirmed = await fetch(`${server.baseUrl}/api/privacy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: 'http://wails.localhost:34115' },
    body: JSON.stringify({ accountId: 'acct-2', target: 'memory', enabled: false, confirm: true }),
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.headers.get('access-control-allow-origin'), 'http://wails.localhost:34115');
  const updated = (await confirmed.json()) as { signedIn: boolean; accounts: typeof accounts };
  assert.equal(updated.accounts[0]?.memory, true);
  assert.equal(updated.accounts[1]?.memory, false);

  // 5. Empty or non-string accountId is rejected with 400
  const badAccount = await fetch(`${server.baseUrl}/api/privacy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId: '   ', target: 'memory', enabled: false, confirm: true }),
  });
  assert.equal(badAccount.status, 400);

  // 6. Non-privacy endpoints still reject POST with 405
  const methodNotAllowed = await fetch(`${server.baseUrl}/api/cache/health`, { method: 'POST' });
  assert.equal(methodNotAllowed.status, 405);
});

void test('v1.18.0 createOpenCodeAuthHook tracks multiple accounts across usage() calls', async () => {
  const hook = createOpenCodeAuthHook({
    fetchUsageInfo: () => Promise.resolve({ payload: new Uint8Array() }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    now: () => 1_700_000_000_000,
  });
  await hook.auth.usage(() =>
    Promise.resolve({
      type: 'oauth',
      refresh: 'ref-a',
      access: 'ya29.a',
      expires: 1_700_003_600_000,
      accountId: 'first@example.com',
      subscriptionTier: 'pro',
    }),
  );
  await hook.auth.usage(() =>
    Promise.resolve({
      type: 'oauth',
      refresh: 'ref-b',
      access: 'ya29.b',
      expires: 1_700_003_600_000,
      accountId: 'second@example.com',
      subscriptionTier: 'ultra',
    }),
  );
  const known = hook.listKnownAccounts();
  assert.equal(known.length, 2);
  assert.deepEqual(
    known.map((a) => ({ label: a.accountLabel, tier: a.subscriptionTier })),
    [
      { label: 'first@example.com', tier: 'pro' },
      { label: 'second@example.com', tier: 'ultra' },
    ],
  );
  assert.equal(await known[0]?.getAccessToken(), 'ya29.a');
  assert.equal(await known[1]?.getAccessToken(), 'ya29.b');
});
