import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';



import { startLoopbackLogin as realStartLoopbackLogin, refreshNativeCredential as realRefreshNativeCredential } from '../native-wire/oauth-loopback.ts';

import { createMcpAuthManager as createMcpAuthManagerSource, writeStoredCredential } from '../extensions/mcp/auth.ts';

import { createMcpToolHandlers } from '../extensions/mcp/tools.ts';
import { createMcpServer } from '../extensions/mcp/server.ts';



import { asParam } from "./gateway-fixture-types.ts";
import { must, parseJson, runAsync, textValue } from './strict-helpers.ts';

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

void test('MCP App account UI resource, non-blocking OAuth login/callback/cancel/logout work end-to-end', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-account-app-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const authPath = path.join(tmpDir, 'auth.json');

  const syntheticFetch = (_url: string | URL | Request, init?: RequestInit) => runAsync(() => {
    const bodyText = (init?.body as URLSearchParams).toString();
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
  });

  let termsAccepted = 0;
  const auth = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: (cfg: unknown, opts: Record<string, unknown>) => realStartLoopbackLogin(cfg as Parameters<typeof realStartLoopbackLogin>[0], asParam<Parameters<typeof realStartLoopbackLogin>[1]>({ ...opts, fetchImpl: syntheticFetch })),
    refreshNativeCredential: (cfg: unknown, token: string, opts: Record<string, unknown>) => realRefreshNativeCredential(cfg as Parameters<typeof realRefreshNativeCredential>[0], token, asParam<Parameters<typeof realRefreshNativeCredential>[2]>({ ...opts, fetchImpl: syntheticFetch })),
    acceptGoogleMainTerms: () => runAsync(() => { termsAccepted++; }),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock-sub') })),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: () => runAsync(() => ({ email: 'alice.test@example.com', subject: 'sub_ui_1' })),
  });
  t.after(() => { auth.dispose(); });

  const handlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: auth,
    env: {},
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.from('mock-usage') })),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock-sub') })),
    decodeUsageInfo: () => ({
      usageRows: [{ label: 'Gemini Neon (5h)', providerPercent: 30, percentMeaning: 'used', providerTimestamp: '2026-12-13T20:00:00Z' }],
    }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })));
  t.after(() => { handlers.dispose(); });

  // 1. Server declares resources capability, serves SEP-1865 MCP App HTML, and gates app-only tools by io.modelcontextprotocol/ui capability
  const serverPlain = createMcpServer(asParam<Parameters<typeof createMcpServer>[0]>({ toolHandlers: handlers, version: '0.1.16' }));
  const initPlain = await handleMessageTyped(serverPlain, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.deepEqual(must(initPlain.result).capabilities, { tools: { listChanged: true }, resources: {} });
  const plainTools = await handleMessageTyped(serverPlain, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(must(must(plainTools.result).tools).map((tool) => tool.name), ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account']);
  const blockedUiCall = await handleMessageTyped(serverPlain, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'logout' } },
  });
  assert.equal(must(blockedUiCall.result).isError, true);
  assert.match(must(must(must(blockedUiCall.result).content)[0]).text, /interactive MCP App UI/);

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
  assert.deepEqual(must(initApp.result).capabilities, { tools: { listChanged: true }, resources: {} });
  const appTools = await handleMessageTyped(server, { jsonrpc: '2.0', id: 11, method: 'tools/list' });
  assert.deepEqual(must(must(appTools.result).tools).map((tool) => tool.name), ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account', 'gemini_account_ui_action']);

  const listRes = await handleMessageTyped(server, { jsonrpc: '2.0', id: 12, method: 'resources/list' });
  assert.equal(must(must(listRes.result).resources).length, 1);
  assert.equal(must(must(must(listRes.result).resources)[0]).uri, 'ui://gemini-app/account.html');
  assert.equal(must(must(must(listRes.result).resources)[0]).mimeType, 'text/html;profile=mcp-app');

  const readRes = await handleMessageTyped(server, { jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } });
  const html = must(must(must(readRes.result).contents)[0]).text;
  assert.equal(must(must(must(readRes.result).contents)[0]).mimeType, 'text/html;profile=mcp-app');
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
  assert.equal(must(missingRes.error).code, -32002);

  // 2. Tool metadata: gemini_account exposes aux_pane + global entrypoints (no accept_terms); gemini_account_ui_action is app-only
  const accountTool = handlers.tools.find((tool) => tool.name === 'gemini_account');
  const uiActionTool = handlers.tools.find((tool) => tool.name === 'gemini_account_ui_action');
  assert.equal(must(must(accountTool)._meta).ui.resourceUri, 'ui://gemini-app/account.html');
  assert.equal(Object.hasOwn(must(accountTool).inputSchema.properties, 'accept_terms'), false);
  assert.deepEqual(must(must(must(accountTool)._meta)['com.google.antigravity/ui']).entrypoints.map((e) => e.type), ['aux_pane', 'global']);
  assert.deepEqual(must(must(uiActionTool)._meta).ui.visibility, ['app']);

  // 3. Initial signed-out status + [MCP_AUTH_REQUIRED] machine-readable prefix on ask_gemini
  const status0 = await handlers.callTool('gemini_account', {});
  assert.equal(status0.isError, undefined);
  assert.equal(must(status0.structuredContent).signedIn, false);
  assert.deepEqual(must(status0.structuredContent).eligibleModels, []);
  const unauthAsk = await handlers.callTool('ask_gemini', { prompt: 'hi' });
  assert.equal(unauthAsk.isError, true);
  assert.match(must(unauthAsk.content[0]).text, /^\[MCP_AUTH_REQUIRED\]/);

  // 4. Model-visible login starts OAuth (acceptTerms always false), cancel works, and idle status omits auth URL
  const login1 = await handlers.callTool('gemini_account', { action: 'login' });
  assert.equal(login1.isError, undefined);
  assert.equal(must(must(login1.structuredContent).pendingLogin).state, 'pending');
  assert.equal(must(must(login1.structuredContent).pendingLogin).acceptTerms, false);
  assert.match(must(must(must(login1.structuredContent).pendingLogin).authorizationUrl), /^https:\/\/accounts\.google\.com\//);
  const statusPending = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(must(must(statusPending.structuredContent).pendingLogin).authorizationUrl, undefined);

  const cancelled = await handlers.callTool('gemini_account', { action: 'cancel_login', flow_id: must(must(login1.structuredContent).pendingLogin).flowId });
  assert.equal(must(cancelled.structuredContent).pendingLogin, null);
  assert.equal(must(must(cancelled.structuredContent).lastLoginOutcome).state, 'cancelled');

  // 5. App-only UI action login (with explicit accept_terms: true) + complete_callback persists 0600 credential
  const login2 = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'login', accept_terms: true } },
  });
  const authUrl = new URL(must(must(must(must(login2.result).structuredContent).pendingLogin).authorizationUrl));
  const stateParam = authUrl.searchParams.get('state');
  const redirectUri = authUrl.searchParams.get('redirect_uri');
  const callbackUrl = `${textValue(redirectUri)}?state=${encodeURIComponent(must(stateParam))}&code=synthetic-auth-code`;

  const completed = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: {
      name: 'gemini_account_ui_action',
      arguments: {
        action: 'complete_callback',
        flow_id: must(must(must(login2.result).structuredContent).pendingLogin).flowId,
        callback_url: callbackUrl,
      },
    },
  });
  assert.equal(must(completed.result).isError, undefined, must(completed.result).content?.[0]?.text);
  assert.equal(must(must(completed.result).structuredContent).signedIn, true);
  assert.equal(must(must(completed.result).structuredContent).accountEmail, 'alice.test@example.com');
  assert.equal(must(must(completed.result).structuredContent).subscriptionTier, 'pro');
  assert.equal(must(must(completed.result).structuredContent).tierLabel, 'AI Pro');
  assert.match(must(must(must(completed.result).content)[0]).text, /alice\.test@example\.com/);
  assert.deepEqual(must(must(completed.result).structuredContent).eligibleModels, ['gemini-neon', 'gemini-carbon', 'gemini-hydrogen', 'gemini-flash-lite', 'gemini-auto']);
  assert.equal(must(must(must(completed.result).structuredContent).quotaRows).length, 1);
  assert.equal(must(must(must(must(completed.result).structuredContent).quotaRows)[0]).remainingPercent, 70);
  assert.equal(termsAccepted, 1);
  if (process.platform !== 'win32') assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
  assert.equal(parseJson<{ accountEmail?: string }>(fs.readFileSync(authPath, 'utf8')).accountEmail, 'alice.test@example.com');

  // Signed-in gemini_account & gemini_quota expose accountEmail in both text and structuredContent
  const acctAfter = await handlers.callTool('gemini_account', {});
  assert.equal(must(acctAfter.structuredContent).accountEmail, 'alice.test@example.com');
  assert.match(must(acctAfter.content[0]).text, /Account: alice\.test@example\.com/);
  const quotaAfter = await handlers.callTool('gemini_quota', {});
  assert.equal(must(quotaAfter.structuredContent).accountEmail, 'alice.test@example.com');
  assert.equal(must(quotaAfter._meta).accountEmail, 'alice.test@example.com');
  assert.match(must(quotaAfter.content[0]).text, /Account: alice\.test@example\.com/);

  // 6. App-only logout clears stored credential cleanly
  const loggedOut = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 22,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'logout' } },
  });
  assert.equal(must(loggedOut.result).isError, undefined);
  assert.equal(must(must(loggedOut.result).structuredContent).signedIn, false);
  assert.equal(must(must(loggedOut.result).structuredContent).accountEmail, null);
  assert.equal(fs.existsSync(authPath), false);

  // 7. Removed in Magpie trim: extensions/antigravity is no longer shipped.
});

void test('MCP OAuth non-blocking flow guards against mid-finalize cancel/logout, concurrent startup leaks, and shutdown', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-oauth-races-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const authPath = path.join(tmpDir, 'auth.json');

  // 1. Mid-finalize cancel/logout must NEVER commit stale credential
  let releaseRefresh: ((value?: unknown) => void) | undefined;
  let resolveDone!: (value: { refreshToken: string; expiresInSeconds: number }) => void;
  const auth1 = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: () => runAsync(() => ({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=s1',
      done: new Promise<{ refreshToken: string; expiresInSeconds: number }>((resolve) => { resolveDone = resolve; }),
      completeCallbackUrl: async () => {},
      close() {},
    })),
    refreshNativeCredential: async (_cfg: unknown, _tok: string, { signal }: { signal?: AbortSignal }) => {
      await new Promise<unknown>((resolve, reject) => {
        releaseRefresh = resolve;
        signal?.addEventListener('abort', () => { reject(Object.assign(new Error('aborted'), { code: 'LOGIN_CANCELLED' })); }, { once: true });
      });
      return { accessToken: 'stale-access', refreshToken: 'stale-refresh', expiresInSeconds: 3600 };
    },
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock') })),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => { auth1.dispose(); });

  const f1 = await auth1.beginLogin({ acceptTerms: false });
  assert.equal(must(f1).state, 'pending');
  resolveDone({ refreshToken: 'raw-refresh-1', expiresInSeconds: 3600 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(auth1.getLoginFlow(must(f1).flowId)?.state, 'finalizing');
  auth1.cancelLogin(must(f1).flowId);
  releaseRefresh?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(auth1.getLoginFlow(must(f1).flowId)?.state, 'cancelled');
  assert.equal(fs.existsSync(authPath), false, 'cancelled flow must never commit credentials');

  // 2. Concurrent beginLogin() + dispose() during startup closes superseded listeners immediately
  const closedReasons: Array<{ idx: number; reason: string | undefined }> = [];
  const startupResolvers: Array<(idx: number) => void> = [];
  const auth2 = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: () => new Promise<unknown>((resolve) => {
      startupResolvers.push((idx: number) => { resolve({
        authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?state=s${textValue(idx)}`,
        done: new Promise(() => {}),
        completeCallbackUrl: async () => {},
        close(reason?: string) { closedReasons.push({ idx, reason }); },
      }); });
    }),
  });
  const pA = auth2.beginLogin();
  const pB = auth2.beginLogin();
  must(startupResolvers[0])(1);
  must(startupResolvers[1])(2);
  await assert.rejects(() => pA, { code: 'LOGIN_CANCELLED' });
  const flowB = await pB;
  assert.equal(must(flowB).state, 'pending');
  assert.ok(closedReasons.some((e) => e.idx === 1), 'superseded listener #1 must be closed immediately');
  auth2.dispose();
  assert.ok(closedReasons.some((e) => e.idx === 2), 'dispose() must close active listener #2');
  await assert.rejects(() => auth2.beginLogin(), { code: 'LOGIN_CANCELLED' });
});


void test('MCP App post-login accept_terms requires explicit UI confirmation, persists receipt across refresh, and Plus excludes Neon/Carbon', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-terms-plus-'));
  t.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });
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
    refreshNativeCredential: () => runAsync(() => ({ accessToken: 'tok-plus-refreshed', expiresInSeconds: 3600 })),
    acceptGoogleMainTerms: (token: string) => runAsync(() => {
      termsCalls += 1;
      assert.equal(token, 'tok-plus-initial');
      return { status: 'accepted', version: 9, legacyVersion: 9, acceptedAt: '2026-12-14T00:00:00.000Z' };
    }),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock-plus') })),
    decodeSubscription: () => ({ tier: 'plus' }),
  });
  t.after(() => { auth.dispose(); });

  const handlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: auth,
    env: {},
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.from('mock-usage') })),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock-plus') })),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'plus' }),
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

  // 1. Confirmed Plus tier excludes gemini-neon and gemini-carbon; termsAccepted starts false
  const st0 = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(must(st0.structuredContent).subscriptionTier, 'plus');
  assert.equal(must(st0.structuredContent).tierConfirmed, true);
  assert.equal(must(st0.structuredContent).termsAccepted, false);
  assert.deepEqual(must(st0.structuredContent).eligibleModels, ['gemini-hydrogen', 'gemini-flash-lite', 'gemini-auto']);
  assert.equal(must(must(st0.structuredContent).eligibleModels).includes('gemini-neon'), false);
  assert.equal(must(must(st0.structuredContent).eligibleModels).includes('gemini-carbon'), false);

  // 2. Model-visible gemini_account refuses accept_terms; UI action refuses without confirmed: true or expected_account_epoch
  const modelRejected = await handlers.callTool('gemini_account', { action: 'accept_terms' });
  assert.equal(modelRejected.isError, true);
  const unconfirmedUi = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: false, expected_account_epoch: must(st0.structuredContent).accountEpoch } },
  });
  assert.equal(must(unconfirmedUi.result).isError, true);
  assert.match(must(must(must(unconfirmedUi.result).content)[0]).text, /INVALID_TOS_CONSENT/);
  const missingEpochUi = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 201,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: true } },
  });
  assert.equal(must(missingEpochUi.result).isError, true);
  assert.match(must(must(must(missingEpochUi.result).content)[0]).text, /INVALID_TOS_CONSENT/);
  const staleEpochUi = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 202,
    method: 'tools/call',
    params: { name: 'gemini_account_ui_action', arguments: { action: 'accept_terms', confirmed: true, expected_account_epoch: must(must(st0.structuredContent).accountEpoch) + 99 } },
  });
  assert.equal(must(staleEpochUi.result).isError, true);
  assert.match(must(must(must(staleEpochUi.result).content)[0]).text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(must(must(staleEpochUi.result).structuredContent).accountEmail, 'plus.tos@example.com');
  assert.equal(termsCalls, 0);

  // 3. Confirmed UI accept_terms with matching expected_account_epoch submits ToS RPC, persists receipt, and survives token refresh
  const acceptedRes = await handleMessageTyped(server, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'gemini_account_ui_action',
      arguments: { action: 'accept_terms', confirmed: true, expected_account_epoch: must(st0.structuredContent).accountEpoch },
    },
  });
  assert.equal(must(acceptedRes.result).isError, undefined, must(acceptedRes.result).content?.[0]?.text);
  assert.equal(termsCalls, 1);
  assert.equal(must(must(acceptedRes.result).structuredContent).termsAccepted, true);
  assert.equal(must(must(acceptedRes.result).structuredContent).termsVersion, 9);
  const diskAfterAccept = parseJson<{ termsVersion?: number; termsAcceptedAt?: string }>(fs.readFileSync(authPath, 'utf8'));
  assert.equal(diskAfterAccept.termsVersion, 9);
  assert.equal(diskAfterAccept.termsAcceptedAt, '2026-12-14T00:00:00.000Z');

  await auth.getValidCredential({ forceRefresh: true });
  const diskAfterRefresh = parseJson<{ termsVersion?: number; termsAcceptedAt?: string }>(fs.readFileSync(authPath, 'utf8'));
  assert.equal(diskAfterRefresh.termsVersion, 9);
  assert.equal(diskAfterRefresh.termsAcceptedAt, '2026-12-14T00:00:00.000Z');
  assert.equal(auth.status().termsAccepted, true);

  // 4. Mid-RPC account switch during accept_terms must reject with OAUTH_ACCOUNT_CHANGED and never mark Account B accepted
  let resolveTermsRpc: ((value: { status: string; version: number; legacyVersion: number; acceptedAt: string }) => void) | undefined;
  let midSwitchCalls = 0;
  const authRace = createMcpAuthManager({
    authPath,
    env: {},
    acceptGoogleMainTerms: () => new Promise<{ status: string; version: number; legacyVersion: number; acceptedAt: string }>((resolve) => {
      midSwitchCalls += 1;
      resolveTermsRpc = resolve;
    }),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock') })),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => { authRace.dispose(); });
  const raceHandlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: authRace,
    env: {},
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.from('mock') })),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock') })),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })));
  t.after(() => { raceHandlers.dispose(); });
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
  must(resolveTermsRpc)({ status: 'accepted', version: 10, legacyVersion: 10, acceptedAt: '2026-12-14T01:00:00.000Z' });
  const raceRes = await inflightAccept;
  assert.equal(midSwitchCalls, 1);
  assert.equal(must(raceRes.result).isError, true);
  assert.match(must(must(must(raceRes.result).content)[0]).text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(must(must(raceRes.result).structuredContent).accountEmail, 'account.b@example.com');
  assert.equal(must(must(raceRes.result).structuredContent).termsAccepted, false);
  assert.equal(parseJson<{ termsAcceptedAt?: string }>(fs.readFileSync(authPath, 'utf8')).termsAcceptedAt, undefined);

  // 5. Mid-call account switch while email backfill is pending must NOT mix Account A quota with Account B email
  writeStoredCredential(authPath, {
    refresh: 'ref-quota-a',
    access: 'tok-quota-a',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
  });
  let resolveBackfill: ((value: { email: string; subject: string }) => void) | undefined;
  const quotaRaceAuth = createMcpAuthManager({
    authPath,
    env: {},
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock') })),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: () => new Promise<{ email: string; subject: string }>((resolve) => {
      resolveBackfill = resolve;
    }),
  });
  t.after(() => { quotaRaceAuth.dispose(); });
  const quotaRaceHandlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: quotaRaceAuth,
    env: {},
    fetchGoogleUsageInfo: () => runAsync(() => ({ payload: Buffer.from('mock-a') })),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock-a') })),
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Account A Window', providerPercent: 25, percentMeaning: 'used' }] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })));
  t.after(() => { quotaRaceHandlers.dispose(); });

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
  must(resolveBackfill)({ email: 'account.a@example.com', subject: 'sub_a' });
  const quotaRaceRes = await quotaPromise;
  assert.equal(quotaRaceRes.isError, true);
  assert.match(must(quotaRaceRes.content[0]).text, /OAUTH_ACCOUNT_CHANGED/);
  assert.doesNotMatch(must(quotaRaceRes.content[0]).text, /Account A Window/);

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
    refreshNativeCredential: () => runAsync(() => ({ accessToken: 'tok-retry-2', expiresInSeconds: 3600 })),
    fetchGoogleSubscription: () => runAsync(() => ({ payload: Buffer.from('mock') })),
    decodeSubscription: () => ({ tier: 'pro' }),
    acceptGoogleMainTerms: () => runAsync(() => {
      retryAttempt += 1;
      if (retryAttempt === 1) throw Object.assign(new Error('expired'), { code: 'TOS_AUTH_REJECTED' });
      throw Object.assign(new Error('raw secret details Bearer ya29.nope'), { code: 'UNMAPPED_INTERNAL_ERR' });
    }),
  });
  t.after(() => { retryErrAuth.dispose(); });
  await assert.rejects(
    () => retryErrAuth.acceptTermsNow({ expectedAccountEpoch: retryErrAuth.status().accountEpoch }),
    (err) => (err as { code?: string; message?: string }).code === 'TOS_COMPLETION_FAILED' && !String((err as { message?: string }).message).includes('ya29.nope'),
  );
  assert.equal(retryAttempt, 2);
});

