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

// Wrapper: source auth-manager options use runtime callbacks whose inferred types omit fixture shapes; cast once at this boundary.
interface StoredCred { access: string; subscriptionTier?: string; subscriptionRpc?: string; readOnlyExternal?: boolean; [key: string]: unknown }
interface AuthManagerLike {
  login: (options: Record<string, unknown>) => Promise<{ subscriptionTier?: string; [key: string]: unknown }>;
  status: () => { signedIn: boolean; subscriptionTier?: string; [key: string]: unknown };
  getValidCredential: (options?: { forceRefresh?: boolean }) => Promise<StoredCred>;
  logout: () => boolean;
  dispose: () => void;
}
function createMcpAuthManager(options: Record<string, unknown>): AuthManagerLike {
  return asParam<AuthManagerLike>(createMcpAuthManagerSource(asParam<Parameters<typeof createMcpAuthManagerSource>[0]>(options)));
}
interface McpToolResult {
  content: Array<{ type: string; text: string; [key: string]: unknown }>;
  isError?: boolean;
  structuredContent?: { accountEmail?: string; readOnlyExternal?: boolean; [key: string]: unknown };
  [key: string]: unknown;
}
interface McpHandlersLike {
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>;
  dispose: () => void;
}

test('MCP authManager performs real loopback login + scoped refresh + 0600 storage + single-flight refresh', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-auth-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const authPath = path.join(tmpDir, 'auth.json');

  const fetchCalls: Array<{ url: string; bodyText: string }> = [];
  const syntheticFetch = async (url: string | URL | Request, init?: RequestInit) => {
    const bodyText = String(init?.body ?? '');
    fetchCalls.push({ url: String(url), bodyText });
    if (bodyText.includes('grant_type=authorization_code')) {
      return new Response(
        JSON.stringify({ access_token: 'initial-flex', refresh_token: 'refresh-mcp-1', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (bodyText.includes('grant_type=refresh_token')) {
      return new Response(
        JSON.stringify({ access_token: `scoped-token-${fetchCalls.length}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  let termsCalled = 0;
  let refreshCalls = 0;
  const auth = createMcpAuthManager({
    authPath,
    env: {},
    startLoopbackLogin: (cfg: unknown, opts: Record<string, unknown>) => realStartLoopbackLogin(cfg as Parameters<typeof realStartLoopbackLogin>[0], asParam<Parameters<typeof realStartLoopbackLogin>[1]>({ ...opts, fetchImpl: syntheticFetch })),
    refreshNativeCredential: async (cfg: unknown, token: string, opts: Record<string, unknown>) => {
      refreshCalls++;
      return realRefreshNativeCredential(cfg as Parameters<typeof realRefreshNativeCredential>[0], token as Parameters<typeof realRefreshNativeCredential>[1], asParam<Parameters<typeof realRefreshNativeCredential>[2]>({ ...opts, fetchImpl: syntheticFetch }));
    },
    acceptGoogleMainTerms: async () => { termsCalled++; },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });

  // Trigger real loopback login via remote callback paste on PassThrough streams.
  const input = new PassThrough();
  const output = new PassThrough();
  let printed = '';
  output.on('data', (chunk) => {
    printed += chunk.toString('utf8');
    const match = printed.match(/https:\/\/accounts\.google\.com\/\S+/);
    if (match && !input.writableEnded) {
      const authUrl = new URL(match[0]);
      const redirectUri = authUrl.searchParams.get('redirect_uri');
      const state = authUrl.searchParams.get('state');
      input.end(`${redirectUri}?code=synthetic-mcp-code&state=${state}\n`);
    }
  });

  const loginRes = await auth.login({ remote: true, input, output });
  assert.equal(loginRes.subscriptionTier, 'pro');
  assert.equal(termsCalled, 1, 'CLI login accepts native Gemini ToS by default after upfront disclosure');
  assert.match(printed, /accepts native Gemini Terms of Service/i);
  assert.match(printed, /--no-accept-terms/);
  assert.equal(refreshCalls, 1);
  assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
  assert.equal(auth.status().signedIn, true);
  assert.equal(auth.status().subscriptionTier, 'pro');

  // Explicit --no-accept-terms (acceptTerms: false) skips acceptGoogleMainTerms and discloses opt-out
  const optOutIn = new PassThrough();
  const optOutOut = new PassThrough();
  let optOutPrinted = '';
  optOutOut.on('data', (chunk) => {
    optOutPrinted += chunk.toString('utf8');
    const match = optOutPrinted.match(/https:\/\/accounts\.google\.com\/\S+/);
    if (match && !optOutIn.writableEnded) {
      const authUrl = new URL(match[0]);
      optOutIn.end(`${authUrl.searchParams.get('redirect_uri')}?code=synthetic-mcp-optout&state=${authUrl.searchParams.get('state')}\n`);
    }
  });
  await auth.login({ remote: true, acceptTerms: false, input: optOutIn, output: optOutOut });
  assert.equal(termsCalled, 1, 'acceptTerms: false must skip acceptGoogleMainTerms');
  assert.match(optOutPrinted, /Native Gemini Terms of Service acceptance is disabled/i);

  // Expire access token on disk and fire 3 concurrent getValidCredential calls -> single-flight refresh only calls refresh once!
  writeStoredCredential(authPath, { refresh: 'refresh-mcp-1', access: 'stale', expires: 1, subscriptionTier: 'pro' });
  const [c1, c2, c3] = await Promise.all([
    auth.getValidCredential(),
    auth.getValidCredential(),
    auth.getValidCredential(),
  ]);
  assert.equal(refreshCalls, 3);
  assert.equal(c1.access, c2.access);
  assert.equal(c2.access, c3.access);

  // Logout removes stored credentials.
  assert.equal(auth.logout(), true);
  assert.equal(auth.status().signedIn, false);
});


test('MCP authManager treats external multi-provider Pi auth.json as strictly read-only on refresh, login, and logout', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pi-auth-ro-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const piAuthPath = path.join(tmpDir, 'auth.json');
  const originalPiAuth = {
    anthropic: { type: 'api', key: 'sk-ant-keep-me' },
    'gemini-app': { type: 'oauth', refresh: 'pi-refresh-1', access: 'stale-access', expires: 1, subscriptionTier: 'pro' },
  };
  fs.writeFileSync(piAuthPath, JSON.stringify(originalPiAuth, null, 2), { mode: 0o600 });

  let refreshCount = 0;
  const auth = createMcpAuthManager({
    authPath: piAuthPath,
    env: {},
    refreshNativeCredential: async () => {
      refreshCount++;
      return { accessToken: `mem-access-${refreshCount}`, expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'ultra' }),
  });

  const cred1 = await auth.getValidCredential();
  assert.equal(cred1.access, 'mem-access-1');
  assert.equal(cred1.readOnlyExternal, true);
  // Subsequent call reuses in-memory refreshed token without re-refreshing or touching disk.
  const cred2 = await auth.getValidCredential();
  assert.equal(cred2.access, 'mem-access-1');
  assert.equal(refreshCount, 1);

  // External Pi auth.json on disk is completely untouched (anthropic key preserved!).
  const onDisk = JSON.parse(fs.readFileSync(piAuthPath, 'utf8'));
  assert.deepEqual(onDisk, originalPiAuth);

  // logout() and login() refuse to delete or overwrite the external multi-provider Pi file.
  assert.throws(() => auth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => auth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.deepEqual(JSON.parse(fs.readFileSync(piAuthPath, 'utf8')), originalPiAuth);

  // Also refuse unmanaged Pi auth.json WITHOUT gemini-app and corrupt JSON files (fail-closed ownership).
  const otherPiPath = path.join(tmpDir, 'pi-other.json');
  fs.writeFileSync(otherPiPath, JSON.stringify({ anthropic: { type: 'api', key: 'sk-keep' } }), { mode: 0o600 });
  const otherAuth = createMcpAuthManager({ authPath: otherPiPath, env: {} });
  assert.throws(() => otherAuth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => otherAuth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.deepEqual(JSON.parse(fs.readFileSync(otherPiPath, 'utf8')), { anthropic: { type: 'api', key: 'sk-keep' } });

  const corruptPath = path.join(tmpDir, 'corrupt.json');
  fs.writeFileSync(corruptPath, '{not valid json', { mode: 0o600 });
  const corruptAuth = createMcpAuthManager({ authPath: corruptPath, env: {} });
  assert.throws(() => corruptAuth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => corruptAuth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.equal(fs.readFileSync(corruptPath, 'utf8'), '{not valid json');

  // Logout during in-flight refresh on MCP-owned store must reject and never resurrect deleted file.
  const ownedPath = path.join(tmpDir, 'owned.json');
  writeStoredCredential(ownedPath, { refresh: 'owned-refresh-1', access: 'stale', expires: 1, subscriptionTier: 'pro' });
  let releaseRefresh!: () => void;
  const slowAuth = createMcpAuthManager({
    authPath: ownedPath,
    env: {},
    refreshNativeCredential: async () => {
      await new Promise<void>((r) => { releaseRefresh = r; });
      return { accessToken: 'late-token', expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  const pendingRefresh = slowAuth.getValidCredential();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(slowAuth.logout(), true);
  assert.equal(fs.existsSync(ownedPath), false);
  releaseRefresh();
  await assert.rejects(() => pendingRefresh, { code: 'OAUTH_LOGGED_OUT' });
  assert.equal(fs.existsSync(ownedPath), false);

  // Concurrent new login (rename to a new inode, even with the SAME refresh token) during refresh must not be overwritten.
  writeStoredCredential(ownedPath, { refresh: 'same-refresh-1', access: 'stale-old', expires: 1, subscriptionTier: 'pro' });
  let releaseSameRefresh!: () => void;
  const inodeAuth = createMcpAuthManager({
    authPath: ownedPath,
    env: {},
    refreshNativeCredential: async () => {
      await new Promise<void>((r) => { releaseSameRefresh = r; });
      return { accessToken: 'old-refresh-token', expiresInSeconds: 3600 };
    },
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  const pendingInodeRefresh = inodeAuth.getValidCredential();
  await new Promise((r) => setTimeout(r, 15));
  // External process completes a fresh login (renameSync -> brand new inode) with the SAME refresh token.
  writeStoredCredential(ownedPath, { refresh: 'same-refresh-1', access: 'brand-new-login-access', expires: Date.now() + 600_000, subscriptionTier: 'ultra' });
  releaseSameRefresh();
  await assert.rejects(() => pendingInodeRefresh, { code: 'OAUTH_ACCOUNT_CHANGED' });
  assert.equal(JSON.parse(fs.readFileSync(ownedPath, 'utf8')).access, 'brand-new-login-access');

  // Foreign file with version:1 + type:'oauth' + refresh BUT extra app-specific keys is refused fail-closed.
  const foreignOauthPath = path.join(tmpDir, 'foreign-oauth.json');
  const foreignPayload = { version: 1, type: 'oauth', refresh: 'foreign-r', foreignAppSecret: 'keep' };
  fs.writeFileSync(foreignOauthPath, JSON.stringify(foreignPayload), { mode: 0o600 });
  const foreignAuth = createMcpAuthManager({ authPath: foreignOauthPath, env: {} });
  assert.throws(() => foreignAuth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => foreignAuth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.deepEqual(JSON.parse(fs.readFileSync(foreignOauthPath, 'utf8')), foreignPayload);

  // Foreign file with version:1 + type:'oauth' + refresh + foreign owner is refused fail-closed.
  const foreignOwnerPath = path.join(tmpDir, 'foreign-owner.json');
  const foreignOwnerPayload = { owner: 'other-app', version: 1, type: 'oauth', refresh: 'foreign-r' };
  fs.writeFileSync(foreignOwnerPath, JSON.stringify(foreignOwnerPayload), { mode: 0o600 });
  const foreignOwnerAuth = createMcpAuthManager({ authPath: foreignOwnerPath, env: {} });
  assert.throws(() => foreignOwnerAuth.logout(), { code: 'REFUSE_DELETE_EXTERNAL_AUTH' });
  await assert.rejects(() => foreignOwnerAuth.login({ remote: true }), { code: 'UNSAFE_AUTH_OVERWRITE' });
  assert.deepEqual(JSON.parse(fs.readFileSync(foreignOwnerPath, 'utf8')), foreignOwnerPayload);

  // External read-only Pi file on a read-only directory (0o500) still refreshes & keeps rotated refresh token even when disk expires is later.
  const roDir = path.join(tmpDir, 'ro-mount');
  fs.mkdirSync(roDir, { mode: 0o700 });
  const rotPiPath = path.join(roDir, 'pi-rot.json');
  fs.writeFileSync(rotPiPath, JSON.stringify({
    anthropic: { key: 'keep' },
    'gemini-app': { type: 'oauth', refresh: 'pi-orig-refresh', access: 'stale', expires: Date.now() + 9_999_999 },
  }), { mode: 0o400 });
  fs.chmodSync(roDir, 0o500);
  try {
    const seenRefreshes: string[] = [];
    const rotAuth = createMcpAuthManager({
      authPath: rotPiPath,
      env: {},
      refreshNativeCredential: async (_cfg: unknown, r: string) => {
        seenRefreshes.push(r);
        return { refreshToken: 'pi-rotated-refresh', accessToken: `tok-${seenRefreshes.length}`, expiresInSeconds: 3600 };
      },
      fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
      decodeSubscription: () => ({ tier: 'pro' }),
    });
    const r1 = await rotAuth.getValidCredential({ forceRefresh: true });
    assert.equal(r1.access, 'tok-1');
    // Next call hits in-memory rotated credential even though disk expires is larger than r1.expires!
    const r2 = await rotAuth.getValidCredential();
    assert.equal(r2.access, 'tok-1');
    assert.equal(seenRefreshes.length, 1);
    // Forced refresh uses rotated refresh token rather than stale disk token, with zero lockfile created in roDir.
    const r3 = await rotAuth.getValidCredential({ forceRefresh: true });
    assert.equal(r3.access, 'tok-2');
    assert.deepEqual(seenRefreshes, ['pi-orig-refresh', 'pi-rotated-refresh']);
    assert.equal(fs.existsSync(`${rotPiPath}.lock`), false);
  } finally {
    fs.chmodSync(roDir, 0o700);
  }

  // Direct tool retry pins original account epoch: switching account after attempt 1 fails closed.
  const pinPath = path.join(tmpDir, 'pin-auth.json');
  writeStoredCredential(pinPath, { refresh: 'acct-A', access: 'tok-A', expires: Date.now() + 600_000, subscriptionTier: 'pro' });
  const pinAuth = createMcpAuthManager({
    authPath: pinPath,
    env: {},
    refreshNativeCredential: async (_cfg: unknown, r: string) => ({ accessToken: `fresh-${r}`, expiresInSeconds: 3600 }),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  let pinTurnCalls = 0;
  const pinTools = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: pinAuth,
    env: {},
    openTurn: () => {
      pinTurnCalls++;
      // Switch stored account on disk to acct-B before retry!
      writeStoredCredential(pinPath, { refresh: 'acct-B', access: 'tok-B', expires: Date.now() + 600_000, subscriptionTier: 'pro' });
      return {
        cancel() {},
        getSafeStatus: () => ({ httpStatus: 401, grpcStatus: 16, ended: true }),
        events: (async function* () {
          yield { type: 'end', httpStatus: 401, grpcStatus: 16 };
        })(),
      };
    },
  })));
  const pinRes = await pinTools.callTool('ask_gemini', { prompt: 'secret for A' });
  assert.equal(pinRes.isError, true);
  assert.match(pinRes.content[0]!.text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(pinTurnCalls, 1, 'must never replay Account A prompt to Account B');
});


test('MCP gemini_quota retries GetUserStatus once on SUBSCRIPTION_AUTH_REJECTED and auth refresh drops un-provenanced legacy tier on outage', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sub-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const authPath = path.join(dir, 'auth.json');

  // 1. Legacy auth.json with subscriptionTier: 'pro' (no subscriptionRpc) drops stale tier on refresh outage,
  //    while GetUserStatus-verified tier IS preserved.
  writeStoredCredential(authPath, { refresh: 'ref-leg', access: 'stale', expires: 1, subscriptionTier: 'pro' });
  const outageAuth = createMcpAuthManager({
    authPath,
    env: {},
    refreshNativeCredential: async () => ({ accessToken: 'tok-fresh', expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async () => { throw new Error('subscription down'); },
  });
  const afterLegacy = await outageAuth.getValidCredential();
  assert.equal(afterLegacy.subscriptionTier, 'unknown');
  assert.equal(afterLegacy.subscriptionRpc, undefined);

  writeStoredCredential(authPath, {
    refresh: 'ref-ver',
    access: 'stale',
    expires: 1,
    subscriptionTier: 'free',
    subscriptionRpc: 'GetUserStatus',
  });
  const afterVerified = await outageAuth.getValidCredential();
  assert.equal(afterVerified.subscriptionTier, 'free');
  assert.equal(afterVerified.subscriptionRpc, 'GetUserStatus');

  // 2. gemini_quota retries fetchGoogleSubscription once via forceRefresh when GetUsageInfo succeeds
  //    but GetUserStatus rejects auth, preserving usageInfo rows without re-fetching GetUsageInfo.
  let usageCalls = 0;
  let subCalls = 0;
  let forceRefreshCalls = 0;
  const quotaHandlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: {
      getValidCredential: async ({ forceRefresh }: { forceRefresh?: boolean } = {}) => {
        if (forceRefresh) {
          forceRefreshCalls++;
          return { access: 'tok-refreshed', subscriptionTier: 'free', accountEpoch: 1 };
        }
        return { access: 'tok-initial', subscriptionTier: 'free', accountEpoch: 1 };
      },
    },
    env: {},
    fetchGoogleUsageInfo: async (tok: string) => {
      usageCalls++;
      assert.equal(tok, 'tok-initial');
      return { payload: Buffer.from('usage-ok') };
    },
    fetchGoogleSubscription: async (tok: string) => {
      subCalls++;
      if (tok === 'tok-initial') {
        throw Object.assign(new Error('auth rejected'), { code: 'SUBSCRIPTION_AUTH_REJECTED', status: 401 });
      }
      assert.equal(tok, 'tok-refreshed');
      return { payload: Buffer.from('sub-ok') };
    },
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Daily limit', providerPercent: 10, percentMeaning: 'used' }] }),
    decodeSubscription: () => ({ tier: 'free' }),
  })));

  const qRes = await quotaHandlers.callTool('gemini_quota', {});
  assert.equal(qRes.isError, undefined, qRes.content?.[0]?.text);
  assert.equal(usageCalls, 1);
  assert.equal(subCalls, 2);
  assert.equal(forceRefreshCalls, 1);
  assert.match(qRes.content[0]!.text, /Subscription: Free/);
  assert.match(qRes.content[0]!.text, /Daily limit/);
});


test('MCP lazily backfills signed-in accountEmail for pre-existing owned and read-only external auth files without touching external disk', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-email-backfill-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Owned auth.json without accountEmail: first gemini_account call backfills and persists once
  const ownedPath = path.join(tmpDir, 'owned-auth.json');
  writeStoredCredential(ownedPath, {
    refresh: 'ref-owned-1',
    access: 'tok-owned-valid',
    expires: Date.now() + 600_000,
    subscriptionTier: 'plus',
    subscriptionRpc: 'GetUserStatus',
  });
  let ownedIdentifyCalls = 0;
  const ownedAuth = createMcpAuthManager({
    authPath: ownedPath,
    env: {},
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'plus' }),
    identifyGoogleAccount: async (tokens: { accessToken: string }) => {
      ownedIdentifyCalls += 1;
      assert.equal(tokens.accessToken, 'tok-owned-valid');
      return { email: 'plus.user@example.com', subject: 'sub_plus' };
    },
  });
  t.after(() => ownedAuth.dispose());
  const ownedHandlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: ownedAuth,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'plus' }),
  })));
  t.after(() => ownedHandlers.dispose());

  const first = await ownedHandlers.callTool('gemini_account', { action: 'status' });
  assert.equal(first.structuredContent!.accountEmail, 'plus.user@example.com');
  assert.match(first.content[0]!.text, /plus\.user@example\.com/);
  assert.equal(ownedIdentifyCalls, 1);
  assert.equal(JSON.parse(fs.readFileSync(ownedPath, 'utf8')).accountEmail, 'plus.user@example.com');

  const second = await ownedHandlers.callTool('gemini_account', { action: 'status' });
  assert.equal(second.structuredContent!.accountEmail, 'plus.user@example.com');
  assert.equal(ownedIdentifyCalls, 1, 'cached accountEmail must not re-fetch userinfo');

  // 2. External read-only Pi auth.json: backfills in memory ONLY without modifying file or creating .lock
  const extPath = path.join(tmpDir, 'pi-auth.json');
  const extOriginal = JSON.stringify({
    'gemini-app': {
      type: 'oauth',
      refresh: 'ref-ext-1',
      access: 'tok-ext-valid',
      expires: Date.now() + 600_000,
    },
    otherProvider: { apiKey: 'keep-me' },
  }, null, 2);
  fs.writeFileSync(extPath, extOriginal, { mode: 0o600 });
  let extIdentifyCalls = 0;
  const extAuth = createMcpAuthManager({
    authPath: extPath,
    env: {},
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => {
      extIdentifyCalls += 1;
      return { email: 'ext.user@example.com', subject: 'sub_ext' };
    },
  });
  t.after(() => extAuth.dispose());
  const extHandlers = asParam<McpHandlersLike>(createMcpToolHandlers(asParam<Parameters<typeof createMcpToolHandlers>[0]>({
    authManager: extAuth,
    env: {},
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })));
  t.after(() => extHandlers.dispose());

  const extRes = await extHandlers.callTool('gemini_account', { action: 'status' });
  assert.equal(extRes.structuredContent!.readOnlyExternal, true);
  assert.equal(extRes.structuredContent!.accountEmail, 'ext.user@example.com');
  assert.equal(extIdentifyCalls, 1);
  assert.equal(fs.readFileSync(extPath, 'utf8'), extOriginal, 'external auth file must never be mutated');
  assert.equal(fs.existsSync(`${extPath}.lock`), false, 'external auth file must never create a .lock file');
});

