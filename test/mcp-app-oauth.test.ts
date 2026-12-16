import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { deflateSync } from 'node:zlib';
import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.ts';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.ts';
import { createMcpAuthManager as createMcpAuthManagerSource, writeStoredCredential } from '../extensions/mcp/auth.ts';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.ts';
import { createMcpToolHandlers, MCP_TOOL_DEFINITIONS } from '../extensions/mcp/tools.ts';
import { createMcpServer } from '../extensions/mcp/server.ts';
import { runMcpCli } from '../extensions/mcp/cli.ts';
import {
  ACCOUNT_APP_I18N,
  ACCOUNT_APP_LOCALES,
  renderAccountAppHtml,
  resolveAccountAppLocale,
} from '../extensions/mcp/account-app.ts';
import { TINY_PNG, TINY_PNG_URL, TINY_GIF, TINY_GIF_URL } from './mcp-fixture.ts';
import { asParam } from "./gateway-fixture-types.ts";

// JSON-RPC/handler shapes asserted below.
// Wrapper: source auth-manager options use runtime callbacks whose inferred types omit fixture shapes; cast once at this boundary.
interface PendingLogin { state: string; acceptTerms: boolean; authorizationUrl?: string; flowId: string; [key: string]: unknown }
interface StructuredContent {
  signedIn?: boolean; eligibleModels?: string[];
  pendingLogin?: PendingLogin | null;
  lastLoginOutcome?: { state: string; [key: string]: unknown } | null;
  accountEmail?: string | null; subscriptionTier?: string; tierLabel?: string;
  quotaRows?: Array<{ remainingPercent: number }>;
  termsAccepted?: boolean; tierConfirmed?: boolean; termsVersion?: number; accountEpoch?: number;
  [key: string]: unknown;
}
interface McpToolResult {
  content: Array<{ type: string; text: string; [key: string]: unknown }>;
  isError?: boolean;
  structuredContent?: StructuredContent;
  _meta?: { accountEmail?: string; [key: string]: unknown };
  [key: string]: unknown;
}
interface ToolDef {
  name: string;
  _meta?: { ui: { resourceUri?: string; visibility?: string[] }; 'com.google.antigravity/ui'?: { entrypoints: Array<{ type: string }> }; [key: string]: unknown };
  inputSchema: { properties: Record<string, unknown> };
  [key: string]: unknown;
}
interface McpHandlersLike {
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>;
  tools: ToolDef[];
  dispose: () => void;
}
interface AuthManagerLike {
  login: (options: Record<string, unknown>) => Promise<{ subscriptionTier?: string; [key: string]: unknown }>;
  status: () => { accountEpoch?: number; subscriptionTier?: string; termsAccepted?: boolean; [key: string]: unknown };
  getValidCredential: (options?: { forceRefresh?: boolean }) => Promise<{ access: string; [key: string]: unknown }>;
  beginLogin: (options?: Record<string, unknown>) => Promise<{ state: string; flowId: string } | null>;
  getLoginFlow: (flowId: string) => { state: string; errorCode?: string } | undefined;
  cancelLogin: (flowId: string) => void;
  acceptTermsNow: (options: Record<string, unknown>) => Promise<unknown>;
  dispose: () => void;
}
function createMcpAuthManager(options: Record<string, unknown>): AuthManagerLike {
  return asParam<AuthManagerLike>(createMcpAuthManagerSource(asParam<Parameters<typeof createMcpAuthManagerSource>[0]>(options)));
}
interface JsonRpcResult {
  capabilities?: unknown;
  tools?: Array<{ name: string }>;
  resources?: Array<{ uri: string; mimeType: string }>;
  contents?: Array<{ text: string; mimeType: string }>;
  isError?: boolean;
  structuredContent?: StructuredContent;
  content?: Array<{ text: string }>;
  [key: string]: unknown;
}
interface JsonRpcMessage { result?: JsonRpcResult; error?: { code: number }; [key: string]: unknown }
// Input: server + raw JSON-RPC message. Output: typed response message.
async function handleMessageTyped(server: ReturnType<typeof createMcpServer>, msg: unknown): Promise<JsonRpcMessage> {
  return asParam<Promise<JsonRpcMessage>>(server.handleMessage(asParam<Parameters<ReturnType<typeof createMcpServer>['handleMessage']>[0]>(msg)));
}

test('MCP App account UI resource, non-blocking OAuth login/callback/cancel/logout, and Antigravity plugin bundle work end-to-end', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-account-app-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authPath = path.join(tmpDir, 'auth.json');

  const syntheticFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const bodyText = String(init?.body ?? '');
    if (bodyText.includes('grant_type=authorization_code')) {
      return new Response(
        JSON.stringify({ access_token: 'initial-flex', refresh_token: 'refresh-ui-1', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (bodyText.includes('grant_type=refresh_token')) {
      return new Response(
        JSON.stringify({ access_token: 'scoped-ui-tok', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch: ${bodyText}`);
  };

  let termsAccepted = 0;
  const auth = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: (cfg: unknown, opts: Record<string, unknown>) => realStartLoopbackLogin(cfg as Parameters<typeof realStartLoopbackLogin>[0], asParam<Parameters<typeof realStartLoopbackLogin>[1]>({ ...opts, fetchImpl: syntheticFetch })),
    refreshNativeCredential: (cfg: unknown, token: string, opts: Record<string, unknown>) => realRefreshNativeCredential(cfg as Parameters<typeof realRefreshNativeCredential>[0], token as Parameters<typeof realRefreshNativeCredential>[1], asParam<Parameters<typeof realRefreshNativeCredential>[2]>({ ...opts, fetchImpl: syntheticFetch })),
    acceptGoogleMainTerms: async () => { termsAccepted++; },
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'alice.test@example.com', subject: 'sub_ui_1' }),
  });
  t.after(() => auth.dispose());

  const handlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: auth,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-sub') }),
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Gemini Neon (5h)', providerPercent: 30, percentMeaning: 'used', providerTimestamp: '2026-12-13T20:00:00Z' }],
    }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })));
  t.after(() => handlers.dispose());

  // 1. Server declares resources capability, serves SEP-1865 MCP App HTML, and gates app-only tools by io.modelcontextprotocol/ui capability
  const serverPlain = createMcpServer(asParam<Parameters<typeof createMcpServer>[0]>({ toolHandlers: handlers, version: '0.1.16' }));
  const initPlain = await handleMessageTyped(serverPlain, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.deepEqual(initPlain.result!.capabilities, { tools: { listChanged: true }, resources: {} });
  const plainTools = await handleMessageTyped(serverPlain, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(plainTools.result!.tools!.map((tool) => tool.name), ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account']);
  const blockedUiCall = await handleMessageTyped(serverPlain, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'logout' } },
  });
  assert.equal(blockedUiCall.result!.isError, true);
  assert.match(blockedUiCall.result!.content![0]!.text, /interactive MCP App UI/);

  const server = createMcpServer(asParam<Parameters<typeof createMcpServer>[0]>({ toolHandlers: handlers, version: '0.1.16' }));
  const initApp = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 10,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    },
  });
  assert.deepEqual(initApp.result!.capabilities, { tools: { listChanged: true }, resources: {} });
  const appTools = await handleMessageTyped(server, { jsonrpc: '2.0', id: 11, method: 'tools/list' });
  assert.deepEqual(appTools.result!.tools!.map((tool) => tool.name), ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account', 'gemini_account_ui_action']);

  const listRes = await handleMessageTyped(server, { jsonrpc: '2.0', id: 12, method: 'resources/list' });
  assert.equal(listRes.result!.resources!.length, 1);
  assert.equal(listRes.result!.resources![0]!.uri, 'ui://gemini-app/account.html');
  assert.equal(listRes.result!.resources![0]!.mimeType, 'text/html;profile=mcp-app');

  const readRes = await handleMessageTyped(server, { jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } });
  const html = readRes.result!.contents![0]!.text;
  assert.equal(readRes.result!.contents![0]!.mimeType, 'text/html;profile=mcp-app');
  assert.match(html, /ui\/initialize/);
  assert.match(html, /ui\/notifications\/initialized/);
  assert.match(html, /ui\/open-link/);
  assert.match(html, /ui\/notifications\/size-changed/);
  assert.match(html, /event\.source !== window\.parent/);
  assert.match(html, /isTrustedGoogleAuthUrl/);
  assert.match(html, /pollInFlight/);
  assert.doesNotMatch(html, /innerHTML/);
  assert.doesNotMatch(html, /<form[\s>]/i);
  assert.doesNotMatch(html, /<script[^>]+src=/i);

  const missingRes = await handleMessageTyped(server, { jsonrpc: '2.0', id: 14, method: 'resources/read', params: { uri: 'ui://gemini-app/nope.html' } });
  assert.equal(missingRes.error!.code, -32002);

  // 2. Tool metadata: gemini_account exposes aux_pane + global entrypoints (no accept_terms); gemini_account_ui_action is app-only
  const accountTool = handlers.tools.find((tool) => tool.name === 'gemini_account');
  const uiActionTool = handlers.tools.find((tool) => tool.name === 'gemini_account_ui_action');
  assert.equal(accountTool!._meta!.ui.resourceUri, 'ui://gemini-app/account.html');
  assert.equal(Object.hasOwn(accountTool!.inputSchema.properties, 'accept_terms'), false);
  assert.deepEqual(accountTool!._meta!['com.google.antigravity/ui']!.entrypoints.map((e) => e.type), ['aux_pane', 'global']);
  assert.deepEqual(uiActionTool!._meta!.ui.visibility, ['app']);

  // 3. Initial signed-out status + [MCP_AUTH_REQUIRED] machine-readable prefix on ask_gemini
  const status0 = await handlers.callTool('gemini_account', {});
  assert.equal(status0.isError, undefined);
  assert.equal(status0.structuredContent!.signedIn, false);
  assert.deepEqual(status0.structuredContent!.eligibleModels, []);
  const unauthAsk = await handlers.callTool('ask_gemini', { prompt: 'hi' });
  assert.equal(unauthAsk.isError, true);
  assert.match(unauthAsk.content[0]!.text, /^\[MCP_AUTH_REQUIRED\]/);

  // 4. Model-visible login starts OAuth (acceptTerms always false), cancel works, and idle status omits auth URL
  const login1 = await handlers.callTool('gemini_account', { action: 'login' });
  assert.equal(login1.isError, undefined);
  assert.equal(login1.structuredContent!.pendingLogin!.state, 'pending');
  assert.equal(login1.structuredContent!.pendingLogin!.acceptTerms, false);
  assert.match(login1.structuredContent!.pendingLogin!.authorizationUrl!, /^https:\/\/accounts\.google\.com\//);
  const statusPending = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(statusPending.structuredContent!.pendingLogin!.authorizationUrl, undefined);

  const cancelled = await handlers.callTool('gemini_account', { action: 'cancel_login', flow_id: login1.structuredContent!.pendingLogin!.flowId });
  assert.equal(cancelled.structuredContent!.pendingLogin, null);
  assert.equal(cancelled.structuredContent!.lastLoginOutcome!.state, 'cancelled');

  // 5. App-only UI action login (with explicit accept_terms: true) + complete_callback persists 0600 credential
  const login2 = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'login', accept_terms: true } },
  });
  const authUrl = new URL(login2.result!.structuredContent!.pendingLogin!.authorizationUrl!);
  const stateParam = authUrl.searchParams.get('state');
  const redirectUri = authUrl.searchParams.get('redirect_uri');
  const callbackUrl = `${redirectUri}?state=${encodeURIComponent(stateParam!)}&code=synthetic-auth-code`;

  const completed = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: {
      name: 'gemini_account_ui_action',
      arguments: {
        action: 'complete_callback',
        flow_id: login2.result!.structuredContent!.pendingLogin!.flowId,
        callback_url: callbackUrl,
      },
    },
  });
  assert.equal(completed.result!.isError, undefined, completed.result!.content?.[0]?.text);
  assert.equal(completed.result!.structuredContent!.signedIn, true);
  assert.equal(completed.result!.structuredContent!.accountEmail, 'alice.test@example.com');
  assert.equal(completed.result!.structuredContent!.subscriptionTier, 'pro');
  assert.equal(completed.result!.structuredContent!.tierLabel, 'AI Pro');
  assert.match(completed.result!.content![0]!.text, /alice\.test@example\.com/);
  assert.deepEqual(completed.result!.structuredContent!.eligibleModels, ['gemini-neon', 'gemini-carbon', 'gemini-hydrogen', 'gemini-flash-lite', 'gemini-auto']);
  assert.equal(completed.result!.structuredContent!.quotaRows!.length, 1);
  assert.equal(completed.result!.structuredContent!.quotaRows![0]!.remainingPercent, 70);
  assert.equal(termsAccepted, 1);
  assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).accountEmail, 'alice.test@example.com');

  // Signed-in gemini_account & gemini_quota expose accountEmail in both text and structuredContent
  const acctAfter = await handlers.callTool('gemini_account', {});
  assert.equal(acctAfter.structuredContent!.accountEmail, 'alice.test@example.com');
  assert.match(acctAfter.content[0]!.text, /Account: alice\.test@example\.com/);
  const quotaAfter = await handlers.callTool('gemini_quota', {});
  assert.equal(quotaAfter.structuredContent!.accountEmail, 'alice.test@example.com');
  assert.equal(quotaAfter._meta!.accountEmail, 'alice.test@example.com');
  assert.match(quotaAfter.content[0]!.text, /Account: alice\.test@example\.com/);

  // 6. App-only logout clears stored credential cleanly
  const loggedOut = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 22,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'logout' } },
  });
  assert.equal(loggedOut.result!.isError, undefined);
  assert.equal(loggedOut.result!.structuredContent!.signedIn, false);
  assert.equal(loggedOut.result!.structuredContent!.accountEmail, null);
  assert.equal(fs.existsSync(authPath), false);

  // 7. Antigravity plugin directory contains valid manifest, MCP config, logo, and skill
  const pluginDir = path.resolve(import.meta.dirname, '..', 'extensions', 'antigravity');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
  assert.equal(manifest.name, 'agy-gemini-app');
  assert.equal(manifest.displayName, 'Gemini App Bridge');
  assert.equal(mcpCfg.mcpServers.mcp.command, 'npx');
  assert.deepEqual(mcpCfg.mcpServers.mcp.args, ['-y', 'mcp-gemini-app', '--profile', 'antigravity']);
  assert.ok(fs.existsSync(path.join(pluginDir, 'assets', 'logo.png')));
  assert.ok(fs.existsSync(path.join(pluginDir, 'skills', 'agy-gemini-app', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(pluginDir, 'rules', 'AGENTS.md')));
  const rulesMd = fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(rulesMd, /agy-gemini-app_mcp/);
  assert.doesNotMatch(rulesMd, /gemini-app_gemini-app/);
  const workerMd = fs.readFileSync(path.join(pluginDir, 'agents', 'gemini-app-worker.md'), 'utf8');
  assert.match(workerMd, /^tools:\s*\[read_file\]$/m);
  assert.doesNotMatch(workerMd, /^tools:.*call_mcp_tool/m);
  assert.match(workerMd, /agy-gemini-app_mcp/);
  assert.doesNotMatch(workerMd, /gemini-app_gemini-app/);
});

test('MCP OAuth non-blocking flow guards against mid-finalize cancel/logout, concurrent startup leaks, and shutdown', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-oauth-races-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authPath = path.join(tmpDir, 'auth.json');

  // 1. Mid-finalize cancel/logout must NEVER commit stale credential
  let releaseRefresh!: (value?: unknown) => void;
  let resolveDone!: (value: { refreshToken: string; expiresInSeconds: number }) => void;
  const auth1 = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: async () => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=s1',
      done: new Promise<{ refreshToken: string; expiresInSeconds: number }>((resolve) => { resolveDone = resolve; }),
      completeCallbackUrl: async () => {},
      close() {},
    }),
    refreshNativeCredential: async (_cfg: unknown, _tok: string, { signal }: { signal?: AbortSignal }) => {
      await new Promise<unknown>((resolve, reject) => {
        releaseRefresh = resolve;
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'LOGIN_CANCELLED' })), { once: true });
      });
      return { accessToken: 'stale-access', refreshToken: 'stale-refresh', expiresInSeconds: 3600 };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => auth1.dispose());

  const f1 = await auth1.beginLogin({ acceptTerms: false });
  assert.equal(f1!.state, 'pending');
  resolveDone({ refreshToken: 'raw-refresh-1', expiresInSeconds: 3600 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(auth1.getLoginFlow(f1!.flowId)?.state, 'finalizing');
  auth1.cancelLogin(f1!.flowId);
  releaseRefresh?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(auth1.getLoginFlow(f1!.flowId)?.state, 'cancelled');
  assert.equal(fs.existsSync(authPath), false, 'cancelled flow must never commit credentials');

  // 2. Concurrent beginLogin() + dispose() during startup closes superseded listeners immediately
  const closedReasons: Array<{ idx: number; reason: string | undefined }> = [];
  const startupResolvers: Array<(idx: number) => void> = [];
  const auth2 = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: () => new Promise<unknown>((resolve) => {
      startupResolvers.push((idx: number) => resolve({
        authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?state=s${idx}`,
        done: new Promise(() => {}),
        completeCallbackUrl: async () => {},
        close(reason?: string) { closedReasons.push({ idx, reason }); },
      }));
    }),
  });
  const pA = auth2.beginLogin();
  const pB = auth2.beginLogin();
  startupResolvers[0]!(1);
  startupResolvers[1]!(2);
  await assert.rejects(() => pA, { code: 'LOGIN_CANCELLED' });
  const flowB = await pB;
  assert.equal(flowB!.state, 'pending');
  assert.ok(closedReasons.some((e) => e.idx === 1), 'superseded listener #1 must be closed immediately');
  auth2.dispose();
  assert.ok(closedReasons.some((e) => e.idx === 2), 'dispose() must close active listener #2');
  await assert.rejects(() => auth2.beginLogin(), { code: 'LOGIN_CANCELLED' });
});


test('MCP App post-login accept_terms requires explicit UI confirmation, persists receipt across refresh, and Plus excludes Neon/Carbon', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-terms-plus-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authPath = path.join(tmpDir, 'auth.json');

  writeStoredCredential(authPath, {
    refresh: 'ref-plus-tos',
    access: 'tok-plus-initial',
    expires: Date.now() + 600_000,
    subscriptionTier: 'plus',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'plus.tos@example.com',
  });

  let termsCalls = 0;
  const auth = createMcpAuthManager({
    authPath,
    env: {},
    refreshNativeCredential: async () => ({ accessToken: 'tok-plus-refreshed', expiresInSeconds: 3600 }),
    acceptGoogleMainTerms: async (token: string) => {
      termsCalls += 1;
      assert.equal(token, 'tok-plus-initial');
      return { status: 'accepted', version: 9, legacyVersion: 9, acceptedAt: '2026-12-14T00:00:00.000Z' };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-plus') }),
    decodeSubscription: () => ({ tier: 'plus' }),
  });
  t.after(() => auth.dispose());

  const handlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: auth,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-plus') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'plus' }),
  })));
  t.after(() => handlers.dispose());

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

  // 1. Confirmed Plus tier excludes gemini-neon and gemini-carbon; termsAccepted starts false
  const st0 = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(st0.structuredContent!.subscriptionTier, 'plus');
  assert.equal(st0.structuredContent!.tierConfirmed, true);
  assert.equal(st0.structuredContent!.termsAccepted, false);
  assert.deepEqual(st0.structuredContent!.eligibleModels, ['gemini-hydrogen', 'gemini-flash-lite', 'gemini-auto']);
  assert.equal(st0.structuredContent!.eligibleModels!.includes('gemini-neon'), false);
  assert.equal(st0.structuredContent!.eligibleModels!.includes('gemini-carbon'), false);

  // 2. Model-visible gemini_account refuses accept_terms; UI action refuses without confirmed: true or expected_account_epoch
  const modelRejected = await handlers.callTool('gemini_account', { action: 'accept_terms' });
  assert.equal(modelRejected.isError, true);
  const unconfirmedUi = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: false, expected_account_epoch: st0.structuredContent!.accountEpoch } },
  });
  assert.equal(unconfirmedUi.result!.isError, true);
  assert.match(unconfirmedUi.result!.content![0]!.text, /INVALID_TOS_CONSENT/);
  const missingEpochUi = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 201,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: true } },
  });
  assert.equal(missingEpochUi.result!.isError, true);
  assert.match(missingEpochUi.result!.content![0]!.text, /INVALID_TOS_CONSENT/);
  const staleEpochUi = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 202,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: true, expected_account_epoch: st0.structuredContent!.accountEpoch! + 99 } },
  });
  assert.equal(staleEpochUi.result!.isError, true);
  assert.match(staleEpochUi.result!.content![0]!.text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(staleEpochUi.result!.structuredContent!.accountEmail, 'plus.tos@example.com');
  assert.equal(termsCalls, 0);

  // 3. Confirmed UI accept_terms with matching expected_account_epoch submits ToS RPC, persists receipt, and survives token refresh
  const acceptedRes = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'gemini_account_ui_action',
      arguments: { action: 'accept_terms', confirmed: true, expected_account_epoch: st0.structuredContent!.accountEpoch },
    },
  });
  assert.equal(acceptedRes.result!.isError, undefined, acceptedRes.result!.content?.[0]?.text);
  assert.equal(termsCalls, 1);
  assert.equal(acceptedRes.result!.structuredContent!.termsAccepted, true);
  assert.equal(acceptedRes.result!.structuredContent!.termsVersion, 9);
  const diskAfterAccept = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  assert.equal(diskAfterAccept.termsVersion, 9);
  assert.equal(diskAfterAccept.termsAcceptedAt, '2026-12-14T00:00:00.000Z');

  await auth.getValidCredential({ forceRefresh: true });
  const diskAfterRefresh = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  assert.equal(diskAfterRefresh.termsVersion, 9);
  assert.equal(diskAfterRefresh.termsAcceptedAt, '2026-12-14T00:00:00.000Z');
  assert.equal(auth.status().termsAccepted, true);

  // 4. Mid-RPC account switch during accept_terms must reject with OAUTH_ACCOUNT_CHANGED and never mark Account B accepted
  let resolveTermsRpc!: (value: { status: string; version: number; legacyVersion: number; acceptedAt: string }) => void;
  let midSwitchCalls = 0;
  const authRace = createMcpAuthManager({
    authPath,
    env: {},
    acceptGoogleMainTerms: () => new Promise<{ status: string; version: number; legacyVersion: number; acceptedAt: string }>((resolve) => {
      midSwitchCalls += 1;
      resolveTermsRpc = resolve;
    }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => authRace.dispose());
  const raceHandlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: authRace,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })));
  t.after(() => raceHandlers.dispose());
  const raceServer = createMcpServer(asParam<Parameters<typeof createMcpServer>[0]>({ toolHandlers: raceHandlers, version: '0.1.17' }));
  await handleMessageTyped(raceServer, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    },
  });
  const epochBeforeSwitch = authRace.status().accountEpoch;
  const inflightAccept = handleMessageTyped(raceServer, {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: true, expected_account_epoch: epochBeforeSwitch } },
  });
  while (!resolveTermsRpc) await new Promise((r) => setImmediate(r));
  // External process switches auth.json to Account B while Account A's ToS RPC is in flight
  writeStoredCredential(authPath, {
    refresh: 'ref-account-b',
    access: 'tok-account-b',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'account.b@example.com',
  });
  resolveTermsRpc({ status: 'accepted', version: 10, legacyVersion: 10, acceptedAt: '2026-12-14T01:00:00.000Z' });
  const raceRes = await inflightAccept;
  assert.equal(midSwitchCalls, 1);
  assert.equal(raceRes.result!.isError, true);
  assert.match(raceRes.result!.content![0]!.text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(raceRes.result!.structuredContent!.accountEmail, 'account.b@example.com');
  assert.equal(raceRes.result!.structuredContent!.termsAccepted, false);
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).termsAcceptedAt, undefined);

  // 5. Mid-call account switch while email backfill is pending must NOT mix Account A quota with Account B email
  writeStoredCredential(authPath, {
    refresh: 'ref-quota-a',
    access: 'tok-quota-a',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
  });
  let resolveBackfill!: (value: { email: string; subject: string }) => void;
  const quotaRaceAuth = createMcpAuthManager({
    authPath,
    env: {},
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: () => new Promise<{ email: string; subject: string }>((resolve) => {
      resolveBackfill = resolve;
    }),
  });
  t.after(() => quotaRaceAuth.dispose());
  const quotaRaceHandlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: quotaRaceAuth,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-a') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-a') }),
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Account A Window', providerPercent: 25, percentMeaning: 'used' }] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })));
  t.after(() => quotaRaceHandlers.dispose());

  const quotaPromise = quotaRaceHandlers.callTool('gemini_quota', {});
  while (!resolveBackfill) await new Promise((r) => setImmediate(r));
  writeStoredCredential(authPath, {
    refresh: 'ref-quota-b',
    access: 'tok-quota-b',
    expires: Date.now() + 600_000,
    subscriptionTier: 'plus',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'account.b@example.com',
  });
  resolveBackfill({ email: 'account.a@example.com', subject: 'sub_a' });
  const quotaRaceRes = await quotaPromise;
  assert.equal(quotaRaceRes.isError, true);
  assert.match(quotaRaceRes.content[0]!.text, /OAUTH_ACCOUNT_CHANGED/);
  assert.doesNotMatch(quotaRaceRes.content[0]!.text, /Account A Window/);

  // 6. acceptTermsNow retry failure after TOS_AUTH_REJECTED normalizes error via termsFailureCode
  writeStoredCredential(authPath, {
    refresh: 'ref-retry-tos',
    access: 'tok-retry-1',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
  });
  let retryAttempt = 0;
  const retryErrAuth = createMcpAuthManager({
    authPath,
    env: {},
    refreshNativeCredential: async () => ({ accessToken: 'tok-retry-2', expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    acceptGoogleMainTerms: async () => {
      retryAttempt += 1;
      if (retryAttempt === 1) throw Object.assign(new Error('expired'), { code: 'TOS_AUTH_REJECTED' });
      throw Object.assign(new Error('raw secret details Bearer ya29.nope'), { code: 'UNMAPPED_INTERNAL_ERR' });
    },
  });
  t.after(() => retryErrAuth.dispose());
  await assert.rejects(
    () => retryErrAuth.acceptTermsNow({ expectedAccountEpoch: retryErrAuth.status().accountEpoch }),
    (err) => (err as { code?: string; message?: string }).code === 'TOS_COMPLETION_FAILED' && !String((err as { message?: string }).message).includes('ya29.nope'),
  );
  assert.equal(retryAttempt, 2);
});

