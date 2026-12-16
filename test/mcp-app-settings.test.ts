import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';


import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { createMcpAuthManager, writeStoredCredential } from '../extensions/mcp/auth.ts';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.ts';
import { createMcpToolHandlers } from '../extensions/mcp/tools.ts';
import { createMcpServer } from '../extensions/mcp/server.ts';



import { asParam } from "./gateway-fixture-types.ts";
import { asyncFromSync, must, parseJson, runAsync, textValue } from './strict-helpers.ts';

// 输入：MCP 功能设置文件 JSON；输出：profile 功能开关读取面；预期：仅描述测试断言字段。
interface SettingsProfileView { features: Record<string, unknown>; [key: string]: unknown }
interface SettingsFileView {
  profiles: { default: SettingsProfileView; antigravity: SettingsProfileView; [key: string]: SettingsProfileView };
  [key: string]: unknown;
}

// JSON-RPC + handler shapes asserted below.
interface StructuredContent {
  features?: { defaultModel?: string; items?: Array<{ id: string; enabled: boolean }> };
  quotaIncluded?: boolean; quotaRows?: unknown[]; subscriptionTier?: string;
  autoResolvedModel?: string; availableModels?: string[]; stateSeq?: number; serverInstanceId?: string;
  [key: string]: unknown;
}
interface JsonRpcResult {
  capabilities?: unknown;
  tools?: Array<{ name: string }>;
  isError?: boolean;
  structuredContent?: StructuredContent;
  content?: Array<{ text: string }>;
  contents?: Array<{ text: string }>;
  [key: string]: unknown;
}
interface JsonRpcMessage { id?: number; method?: string; result?: JsonRpcResult; [key: string]: unknown }
interface McpToolResult {
  content: Array<{ type: string; text: string; [key: string]: unknown }>;
  isError?: boolean;
  structuredContent?: StructuredContent;
  [key: string]: unknown;
}
interface McpHandlersLike {
  callTool: (name: string, args: Record<string, unknown>, options?: Record<string, unknown>) => Promise<McpToolResult>;
  dispose: () => void;
}
// Input: server + raw JSON-RPC message. Output: typed response message.
async function handleMessageTyped(server: ReturnType<typeof createMcpServer>, msg: unknown): Promise<JsonRpcMessage> {
  return asParam<Promise<JsonRpcMessage>>(server.handleMessage(asParam<Parameters<ReturnType<typeof createMcpServer>['handleMessage']>[0]>(msg)));
}

void test('MCP profile-scoped feature settings store, dynamic tools/list, notifications/tools/list_changed, and [FEATURE_DISABLED] gate work end-to-end', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-feature-settings-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const settingsPath = path.join(tmpDir, 'settings.json');

  // 1. Store defaults, profile isolation, 0600 atomic persistence, and cross-instance reload
  const agyStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  const defaultStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'default' });
  assert.deepEqual(agyStore.readState().features, {
    image: true,
    music: true,
    video: true,
    search: true,
    youtube: false,
  });
  assert.equal(agyStore.readState().defaultModel, 'auto');

  agyStore.setFeature('image', false);
  agyStore.setFeature('youtube', true);
  agyStore.setDefaultModel('gemini-hydrogen');
  if (process.platform !== 'win32') assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
  // Separate profile stays at defaults
  assert.deepEqual(defaultStore.readState().features, {
    image: true,
    music: true,
    video: true,
    search: true,
    youtube: false,
  });
  assert.equal(defaultStore.readState().defaultModel, 'auto');
  // Fresh store instance reloads persisted profile
  const agyReloaded = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  assert.deepEqual(agyReloaded.readState().features, {
    image: false,
    music: true,
    video: true,
    search: true,
    youtube: true,
  });
  assert.equal(agyReloaded.readState().defaultModel, 'gemini-hydrogen');
  // Invalid defaultModel rejects cleanly
  assert.throws(() => agyStore.setDefaultModel('not-a-model'), { code: 'INVALID_MODEL' });

  // 2. Legacy unknown key (e.g. removed `worker` toggle) is ignored safely; corrupt flag fails closed
  const raw = parseJson<SettingsFileView>(fs.readFileSync(settingsPath, 'utf8'));
  raw.profiles.default = { features: { image: false, search: true, youtube: false, worker: false } };
  fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2), { mode: 0o600 });
  assert.equal(defaultStore.readState().corrupt, false);
  assert.equal(defaultStore.readState().features.image, false);

  raw.profiles.antigravity.features.image = 'not-a-boolean';
  fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2), { mode: 0o600 });

  const corruptProfileState = agyStore.readState();
  assert.equal(corruptProfileState.corrupt, true);
  assert.deepEqual(corruptProfileState.features, { image: false, music: false, video: false, search: false, youtube: false });
  assert.throws(() => agyStore.setFeature('search', true), { code: 'SETTINGS_CORRUPT' });
  assert.throws(() => agyStore.setDefaultModel('gemini-neon'), { code: 'SETTINGS_CORRUPT' });
  // resetFeatures recovers antigravity (including defaultModel) while preserving valid sibling profile "default"
  const recovered = agyStore.resetFeatures();
  assert.equal(recovered.corrupt, false);
  assert.deepEqual(recovered.features, { image: true, music: true, video: true, search: true, youtube: false });
  assert.equal(recovered.defaultModel, 'auto');
  assert.equal(defaultStore.readState().features.image, false);

  // 3. Top-level corrupt JSON fails closed, reset preserves a 0600 backup, unsupported version refuses reset, and symlinked path is refused
  const corruptPayload = '{corrupt json payload';
  fs.writeFileSync(settingsPath, corruptPayload, { mode: 0o600 });
  assert.equal(agyStore.readState().corrupt, true);
  assert.deepEqual(agyStore.readState().features, { image: false, music: false, video: false, search: false, youtube: false });
  assert.throws(() => agyStore.setFeature('image', true), { code: 'SETTINGS_CORRUPT' });
  const resetAfterCorrupt = agyStore.resetFeatures();
  assert.equal(resetAfterCorrupt.corrupt, false);
  assert.ok(resetAfterCorrupt.backupPath && fs.existsSync(resetAfterCorrupt.backupPath));
  assert.equal(fs.readFileSync(resetAfterCorrupt.backupPath, 'utf8'), corruptPayload);
  if (process.platform !== 'win32') assert.equal(fs.statSync(resetAfterCorrupt.backupPath).mode & 0o777, 0o600);

  // Unsupported settings version fails closed and refuses reset without overwriting
  const v2Payload = JSON.stringify({ version: 2, profiles: { antigravity: { features: { image: false } } } });
  fs.writeFileSync(settingsPath, v2Payload, { mode: 0o600 });
  assert.equal(agyStore.readState().corrupt, true);
  assert.throws(() => agyStore.setFeature('image', true), { code: 'SETTINGS_UNSUPPORTED_VERSION' });
  assert.throws(() => agyStore.resetFeatures(), { code: 'SETTINGS_UNSUPPORTED_VERSION' });
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), v2Payload, 'unsupported version file must not be overwritten');
  fs.rmSync(settingsPath, { force: true });

  // Transient youtubeDefault (--enable-youtube) must NOT be persisted when toggling another switch
  const ytFlagStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity', youtubeDefault: true });
  ytFlagStore.setFeature('image', false);
  const persistedJson = parseJson<SettingsFileView>(fs.readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(persistedJson.profiles.antigravity.features, { image: false });
  assert.equal(Object.hasOwn(persistedJson.profiles.antigravity.features, 'youtube'), false);
  const noFlagStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity', youtubeDefault: false });
  assert.equal(noFlagStore.readState().features.image, false);
  assert.equal(noFlagStore.readState().features.youtube, false);
  agyStore.resetFeatures();

  // Multi-process concurrent writes (both cross-profile and same-profile different switches) must not lose updates
  const settingsModUrl = new URL('../extensions/mcp/settings.ts', import.meta.url).href;
  const runChildToggle = (profileName: string, featureId: string, value: boolean) =>
    new Promise<void>((resolve, reject) => {
      const script = [
        `import { createMcpFeatureSettingsStore } from ${JSON.stringify(settingsModUrl)};`,
        `const store = createMcpFeatureSettingsStore({ settingsPath: ${JSON.stringify(settingsPath)}, profile: ${JSON.stringify(profileName)} });`,
        `for (let i = 0; i < 6; i++) store.setFeature(${JSON.stringify(featureId)}, ${JSON.stringify(value)});`,
      ].join('\n');
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe' });
      let stderr = '';
      child.stderr.on('data', (d: Buffer | string) => { stderr += d.toString('utf8'); });
      child.on('error', reject);
      child.on('exit', (code) => { if (code === 0) resolve(); else reject(new Error(`Child exited ${textValue(code)}: ${stderr}`)); });
    });
  await Promise.all([
    runChildToggle('antigravity', 'image', false),
    runChildToggle('antigravity', 'youtube', true),
    runChildToggle('default', 'search', false),
  ]);
  const afterConcurrentAgy = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' }).readState();
  const afterConcurrentDef = createMcpFeatureSettingsStore({ settingsPath, profile: 'default' }).readState();
  assert.equal(afterConcurrentAgy.features.image, false);
  assert.equal(afterConcurrentAgy.features.youtube, true);
  assert.equal(afterConcurrentAgy.features.search, true);
  assert.equal(afterConcurrentDef.features.search, false);
  assert.equal(afterConcurrentDef.features.image, true);
  agyStore.resetFeatures();

  const symSettingsPath = path.join(tmpDir, 'sym-settings.json');
  fs.symlinkSync(settingsPath, symSettingsPath);
  const symStore = createMcpFeatureSettingsStore({ settingsPath: symSettingsPath, profile: 'antigravity' });
  assert.equal(symStore.readState().corrupt, true);
  assert.throws(() => symStore.resetFeatures(), { code: 'SETTINGS_WRITE_FAILED' });

  // 4. End-to-end stdio server: set_feature updates tools/list, emits notifications/tools/list_changed, and blocks disabled tools before auth
  let authCalls = 0;
  const handlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: {
      getValidCredential: () => runAsync(() => {
        authCalls += 1;
        return { access: 'tok', accountEpoch: 1 };
      }),
      getStatus: () => ({
        signedIn: false,
        authPath: path.join(tmpDir, 'auth.json'),
        externalAuth: false,
        subscriptionTier: 'unknown',
        subscriptionVerified: false,
        tokenExpiresAt: null,
        pendingLogin: null,
        lastLoginOutcome: null,
      }),
    },
    featureSettings: agyStore,
    env: {},
  })));
  t.after(() => { handlers.dispose(); });

  const input = new PassThrough();
  const output = new PassThrough();
  let stdoutText = '';
  output.on('data', (chunk: Buffer | string) => { stdoutText += chunk.toString('utf8'); });

  const server = createMcpServer(asParam<Parameters<typeof createMcpServer>[0]>({ toolHandlers: handlers, version: '0.1.17' }));
  const running = server.startStdio(asParam<Parameters<ReturnType<typeof createMcpServer>['startStdio']>[0]>({ input, output }));
  t.after(() => { running.stop(); });

  const send = (obj: Record<string, unknown>) => input.write(JSON.stringify(obj) + '\n');
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    },
  });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'set_feature', feature: 'image', enabled: false } },
  });
  send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'set_feature', feature: 'youtube', enabled: true } },
  });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
  send({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'gemini_generate_image', arguments: { prompt: 'A red square' } },
  });
  send({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'reset_features' } },
  });
  send({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'gemini_youtube', arguments: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } },
  });
  input.end();
  await running.done;

  const messages: JsonRpcMessage[] = stdoutText.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as JsonRpcMessage);
  const byId = (id: number) => messages.find((msg) => msg.id === id);

  assert.deepEqual(must(must(byId(1)).result).capabilities, { tools: { listChanged: true }, resources: {} });
  assert.deepEqual(
    must(must(must(byId(2)).result).tools).map((tool) => tool.name),
    ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account', 'gemini_account_ui_action'],
  );
  assert.equal(must(must(byId(3)).result).isError, undefined);
  assert.equal(must(must(must(must(must(must(byId(3)).result).structuredContent).features).items).find((f) => f.id === 'image')).enabled, false);
  assert.equal(must(must(must(must(must(must(byId(4)).result).structuredContent).features).items).find((f) => f.id === 'youtube')).enabled, true);
  assert.deepEqual(
    must(must(must(byId(5)).result).tools).map((tool) => tool.name),
    ['ask_gemini', 'gemini_search', 'gemini_youtube', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account', 'gemini_account_ui_action'],
  );

  // Disabled tool returns [FEATURE_DISABLED] immediately without touching auth
  assert.equal(must(must(byId(6)).result).isError, true);
  assert.match(must(must(must(must(byId(6)).result).content)[0]).text, /^\[FEATURE_DISABLED\]/);
  assert.equal(authCalls, 0);

  // reset_features restores defaults (youtube back OFF) and gemini_youtube keeps NATIVE_YOUTUBE_DISABLED + [FEATURE_DISABLED]
  assert.equal(must(must(must(must(must(must(byId(7)).result).structuredContent).features).items).find((f) => f.id === 'image')).enabled, true);
  assert.equal(must(must(must(must(must(must(byId(7)).result).structuredContent).features).items).find((f) => f.id === 'youtube')).enabled, false);
  assert.equal(must(must(byId(8)).result).isError, true);
  assert.match(must(must(must(must(byId(8)).result).content)[0]).text, /^\[FEATURE_DISABLED\].*NATIVE_YOUTUBE_DISABLED/);
  assert.equal(authCalls, 0);

  const listChangedCount = messages.filter((msg) => msg.method === 'notifications/tools/list_changed').length;
  assert.equal(listChangedCount, 3, 'Expected 3 notifications/tools/list_changed events (image off, youtube on, reset)');

  // 5. Settings HTML includes Tool Routing + Worker Subagent defaultModel selector, no Switch Account, no unsafe DOM patterns
  const html = must(must(must((await handleMessageTyped(server, { jsonrpc: '2.0', id: 99, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } }))
    .result).contents)[0]).text;
  assert.match(html, /featuresCard/);
  assert.match(html, /workerCard/);
  assert.match(html, /set_feature/);
  assert.match(html, /set_default_model/);
  assert.match(html, /worker-default-model/);
  assert.match(html, /reset_features/);
  assert.match(html, /accept_terms/);
  assert.match(html, /Accept terms/);
  assert.match(html, /I agree · accept terms/);
  assert.match(html, /Acceptance recorded/);
  assert.match(html, /Troubleshooting & Gemini Terms \(optional\)/);
  assert.match(html, /not confirmed locally/);
  assert.match(html, /manual-copy-url/);
  assert.match(html, /TERMS_RPC_TIMEOUT_MS = 35000/);
  assert.match(html, /account-email/);
  assert.match(html, /role/);
  assert.doesNotMatch(html, /Switch Account/);
  assert.doesNotMatch(html, /ask_gemini/);
  assert.doesNotMatch(html, /How to use:/);
  assert.doesNotMatch(html, /TOS_NOT_ACCEPTED/);
  assert.doesNotMatch(html, /innerHTML/);

  // 6. Worker defaultModel controls ask_gemini when model is omitted, with tier-safe fallback on Plus and Free
  let activeTier = 'pro';
  const seenModes: Array<{ modeCategory?: number | null | undefined; smartModelSelection?: boolean | undefined }> = [];
  const defaultModelStore = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });
  defaultModelStore.resetFeatures();
  const dmHandlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: {
      getValidCredential: () => runAsync(() => ({
        access: 'tok-dm',
        subscriptionTier: activeTier,
        subscriptionRpc: 'GetUserStatus',
        accountEpoch: 1,
      })),
      status: () => ({
        signedIn: true,
        subscriptionTier: activeTier,
        subscriptionRpc: 'GetUserStatus',
        accountEpoch: 1,
      }),
    },
    featureSettings: defaultModelStore,
    env: {},
    openTurn: (_tok: string, opts: { modeCategory?: number | null; smartModelSelection?: boolean }) => {
      seenModes.push({ modeCategory: opts.modeCategory, smartModelSelection: opts.smartModelSelection });
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (function() { return asyncFromSync((function* () {
          yield {
            type: 'frame',
            bytes: m(1003, m(1, Buffer.concat([
              m(1, Buffer.concat([m(1, Buffer.from('resp_dm')), m(2, m(1, Buffer.from('ok')))])),
              m(30, Buffer.from('Used model')),
              v(9, 1), v(41, opts.modeCategory || 1), v(42, 2),
            ]))),
          };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        })()); })(),
      };
    },
  })));
  t.after(() => { dmHandlers.dispose(); });

  // Set defaultModel = gemini-hydrogen on Pro -> omitted model routes to Hydrogen (mode 1)
  const setDmRes = await dmHandlers.callTool(
    'gemini_account_ui_action',
    { action: 'set_default_model', model: 'gemini-hydrogen' },
    { clientSupportsMcpApps: true },
  );
  assert.equal(setDmRes.isError, undefined);
  assert.equal(must(must(setDmRes.structuredContent).features).defaultModel, 'gemini-hydrogen');
  await dmHandlers.callTool('ask_gemini', { prompt: 'hello' });
  assert.equal(must(seenModes.at(-1)).modeCategory, 1);

  // Set defaultModel = gemini-neon, then switch tier to Plus -> safely falls back to Hydrogen (mode 1)
  await dmHandlers.callTool(
    'gemini_account_ui_action',
    { action: 'set_default_model', model: 'gemini-neon' },
    { clientSupportsMcpApps: true },
  );
  activeTier = 'plus';
  await dmHandlers.callTool('ask_gemini', { prompt: 'hello on plus' });
  assert.equal(must(seenModes.at(-1)).modeCategory, 1);

  // Switch tier to Free -> safely falls back to gemini-auto (smartModelSelection: true)
  activeTier = 'free';
  await dmHandlers.callTool('ask_gemini', { prompt: 'hello on free' });
  assert.equal(must(seenModes.at(-1)).smartModelSelection, true);
});


void test('Review regressions: quota preservation, verified tier sync, logout/login CAS, and strict model validation', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mcp-review-reg-')));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const authPath = path.join(dir, 'auth.json');
  const settingsPath = path.join(dir, 'settings.json');

  // 1. Start with managed auth recording Pro, while live GetUserStatus now reports Plus
  writeStoredCredential(authPath, {
    refresh: 'ref-tier-sync-a',
    access: 'tok-tier-sync-a',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'sync@example.com',
  });

  let liveTier = 'plus';
  let capturedModeCategory: number | null | undefined = null;
  let capturedOpenTurnCount = 0;
  const auth = createMcpAuthManager({
    authPath,
    env: {},
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock-sub') })),
    decodeSubscription: () => ({ tier: liveTier }),
  });
  t.after(() => { auth.dispose(); });
  const settingsStore = createMcpFeatureSettingsStore({
    settingsPath,
    profile: 'antigravity',
    persist: true,
  });
  const handlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: auth,
    featureSettings: settingsStore,
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.from('mock-usage') })),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock-sub') })),
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Rolling Window', providerPercent: 30, percentMeaning: 'used' }] }),
    decodeSubscription: () => ({ tier: liveTier }),
    openTurn: (_token: string, opts: { modeCategory?: number }) => {
      capturedOpenTurnCount += 1;
      capturedModeCategory = opts.modeCategory;
      return {
        events: (function() { return asyncFromSync((function* () {
          yield { type: 'end', grpcStatus: '0', httpStatus: 200 };
        })()); })(),
        cancel() {},
      };
    },
  })));
  t.after(() => { handlers.dispose(); });
  const server = createMcpServer(asParam<Parameters<typeof createMcpServer>[0]>({ toolHandlers: handlers, version: '0.1.17' }));
  await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    },
  });

  // Live refresh_quota syncs Plus back into authManager and sets quotaIncluded: true + stateSeq
  const refreshRes = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'refresh_quota' } },
  });
  const s1 = must(must(refreshRes.result).structuredContent);
  assert.equal(s1.quotaIncluded, true);
  assert.equal(must(s1.quotaRows).length, 1);
  assert.equal(s1.subscriptionTier, 'plus');
  assert.equal(s1.autoResolvedModel, 'gemini-hydrogen');
  assert.ok(Array.isArray(s1.availableModels) && s1.availableModels.includes('gemini-neon'));
  assert.equal(typeof s1.stateSeq, 'number');
  assert.equal(typeof s1.serverInstanceId, 'string');
  assert.equal(parseJson<{ subscriptionTier?: string }>(fs.readFileSync(authPath, 'utf8')).subscriptionTier, 'plus');

  // Settings toggle does NOT claim quotaIncluded and increments stateSeq monotonically; tier stays Plus
  const toggleRes = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'set_feature', feature: 'search', enabled: false } },
  });
  const s2 = must(must(toggleRes.result).structuredContent);
  assert.equal(s2.quotaIncluded, false);
  assert.ok(must(s2.stateSeq) > must(s1.stateSeq));
  assert.equal(s2.subscriptionTier, 'plus');
  assert.equal(s2.autoResolvedModel, 'gemini-hydrogen');

  // Calling ask_gemini without explicit model now routes to gemini-hydrogen (modeCategory 1), not Neon (modeCategory 3)
  await handlers.callTool('ask_gemini', { prompt: 'hello' }).catch(() => {});
  assert.equal(capturedOpenTurnCount, 1);
  assert.equal(capturedModeCategory, 1);

  // Reverse sync: Plus -> Pro recovers Neon routing (modeCategory 3)
  liveTier = 'pro';
  await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'refresh_quota' } },
  });
  assert.equal(auth.status().subscriptionTier, 'pro');
  await handlers.callTool('ask_gemini', { prompt: 'hello again' }).catch(() => {});
  assert.equal(capturedOpenTurnCount, 2);
  assert.equal(capturedModeCategory, 3);

  // 2. set_default_model rejects missing or non-string model instead of resetting to auto
  await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'set_default_model', model: 'gemini-carbon' } },
  });
  assert.equal(settingsStore.readState().defaultModel, 'gemini-carbon');
  const badModelRes = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'set_default_model' } },
  });
  assert.equal(must(badModelRes.result).isError, true);
  assert.match(must(must(must(badModelRes.result).content)[0]).text, /INVALID_MODEL/);
  assert.equal(settingsStore.readState().defaultModel, 'gemini-carbon');

  // 3. logout rejects stale expected_server_instance_id or stale expected_account_epoch without deleting Account B
  const staleServerLogout = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'gemini_account_ui_action',
      arguments: {
        action: 'logout',
        expected_account_epoch: auth.status().accountEpoch,
        expected_server_instance_id: 'old-server-id',
      },
    },
  });
  assert.equal(must(staleServerLogout.result).isError, true);
  assert.match(must(must(must(staleServerLogout.result).content)[0]).text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(fs.existsSync(authPath), true);

  const epochBeforeExternalSwitch = auth.status().accountEpoch;
  writeStoredCredential(authPath, {
    refresh: 'ref-account-b-logout',
    access: 'tok-account-b-logout',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'b@example.com',
  });
  const staleEpochLogout = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: {
      name: 'gemini_account_ui_action',
      arguments: {
        action: 'logout',
        expected_account_epoch: epochBeforeExternalSwitch,
        expected_server_instance_id: s1.serverInstanceId,
      },
    },
  });
  assert.equal(must(staleEpochLogout.result).isError, true);
  assert.match(must(must(must(staleEpochLogout.result).content)[0]).text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(parseJson<{ accountEmail?: string }>(fs.readFileSync(authPath, 'utf8')).accountEmail, 'b@example.com');

  // 4. Cross-process pending OAuth login CAS: Process A must NOT overwrite Process B's newer login
  const casAuthPath = path.join(dir, 'cas-auth.json');
  let resolveFlowA!: (value: { refreshToken: string; expiresInSeconds: number }) => void;
  const authA = createMcpAuthManager(asParam<Parameters<typeof createMcpAuthManager>[0]>({
    authPath: casAuthPath,
    env: {},
    startLoopbackLogin: () => runAsync(() => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=flowA',
      done: new Promise<{ refreshToken: string; expiresInSeconds: number }>((resolve) => { resolveFlowA = resolve; }),
      completeCallbackUrl: async () => {},
      close() {},
    })),
    refreshNativeCredential: (_cfg: unknown, refresh: string) => runAsync(() => ({
      accessToken: `access-${refresh}`,
      refreshToken: refresh,
      expiresInSeconds: 3600,
    })),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock') })),
    decodeSubscription: () => ({ tier: 'pro' }),
  }));
  t.after(() => { authA.dispose(); });
  const flowA = asParam<{ state: string; flowId: string } | null>(await authA.beginLogin());
  assert.equal(must(flowA).state, 'pending');
  // Process B completes a fresh login on the same authPath while Flow A is still pending
  writeStoredCredential(casAuthPath, {
    refresh: 'ref-process-b',
    access: 'tok-process-b',
    expires: Date.now() + 600_000,
    subscriptionTier: 'ultra',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'process.b@example.com',
    loginId: 'login-b-id',
  });
  resolveFlowA({ refreshToken: 'ref-process-a', expiresInSeconds: 3600 });
  // Wait for flowA completion handler to finish
  for (let i = 0; i < 50 && authA.getLoginFlow(must(flowA).flowId)?.state !== 'failed'; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(authA.getLoginFlow(must(flowA).flowId)?.state, 'failed');
  assert.equal(authA.getLoginFlow(must(flowA).flowId)?.errorCode, 'OAUTH_ACCOUNT_CHANGED');
  assert.equal(parseJson<{ accountEmail?: string }>(fs.readFileSync(casAuthPath, 'utf8')).accountEmail, 'process.b@example.com');

  // 5. External auth file verified subscription stays memory-only (never touches disk or creates .lock)
  const extPath = path.join(dir, 'external-pi-auth.json');
  const extInitial = JSON.stringify({
    'gemini-app': {
      refresh: 'ref-ext-tier',
      access: 'tok-ext-tier',
      expires: Date.now() + 600_000,
    },
  });
  fs.writeFileSync(extPath, extInitial, { mode: 0o600 });
  const extAuth = createMcpAuthManager({ authPath: extPath, env: {} });
  t.after(() => { extAuth.dispose(); });
  const extEpoch = extAuth.status().accountEpoch;
  assert.equal(extAuth.recordVerifiedSubscription('plus', { expectedAccountEpoch: extEpoch }), true);
  assert.equal(extAuth.status().subscriptionTier, 'plus');
  assert.equal(extAuth.status().subscriptionRpc, 'GetUserStatus');
  assert.equal(fs.readFileSync(extPath, 'utf8'), extInitial);
  assert.equal(fs.existsSync(`${extPath}.lock`), false);

  // 6. UI HTML uses server-driven models/snapshots without duplicated model tables
  const html = must(must(must((await handleMessageTyped(server, { jsonrpc: '2.0', id: 99, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } }))
    .result).contents)[0]).text;
  assert.match(html, /stateSeq/);
  assert.match(html, /quotaIncluded/);
  assert.match(html, /confirmTermsSnapshot/);
  assert.match(html, /confirmLogoutSnapshot/);
  assert.match(html, /expected_server_instance_id/);
  assert.match(html, /activePendingFlowHasUrl/);
  assert.doesNotMatch(html, /ALL_MODEL_OPTIONS/);
  assert.doesNotMatch(html, /tierAutoDefaultModel/);
});


