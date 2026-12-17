import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMagpieToolAuth,
  type MagpieStoredAuthRecord,
  type MagpieToolAuthClient,
} from '../extensions/opencode/tool-auth.ts';
import { asParam } from './gateway-fixture-types.ts';
import { must, runAsync } from './strict-helpers.ts';

const BASE_NOW = 1_800_000_000_000;

function makeClient(initial: MagpieStoredAuthRecord | undefined) {
  let current = initial;
  let lockCalls = 0;
  let setCalls = 0;
  const client: MagpieToolAuthClient = {
    auth: {
      lock: (request, fn) =>
        runAsync(async () => {
          assert.deepEqual(request, { path: { id: 'gemini-app' } });
          lockCalls++;
          return await fn(current ? structuredClone(current) : undefined);
        }),
      set: (request) =>
        runAsync(() => {
          assert.deepEqual(request.path, { id: 'gemini-app' });
          setCalls++;
          current = request.body;
          return { data: true };
        }),
    },
  };
  return {
    client,
    get current() {
      return current;
    },
    setCurrent(value: MagpieStoredAuthRecord | undefined) {
      current = value;
    },
    lockCalls: () => lockCalls,
    setCalls: () => setCalls,
  };
}

void test('Magpie tool auth reads valid stored credentials through client.auth.lock', async () => {
  const stored: MagpieStoredAuthRecord = {
    type: 'oauth',
    refresh: 'refresh-1',
    access: 'access-1',
    expires: BASE_NOW + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountId: 'dev@example.invalid',
  };
  const fake = makeClient(stored);
  const auth = createMagpieToolAuth(fake.client, { now: () => BASE_NOW });

  const cred = await auth.getValidCredential({});

  assert.equal(cred.access, 'access-1');
  assert.equal(cred.refresh, 'refresh-1');
  assert.equal(cred.expires, stored.expires);
  assert.equal(cred.subscriptionTier, 'pro');
  assert.equal(cred.subscriptionRpc, 'GetUserStatus');
  assert.equal(cred.accountId, 'dev@example.invalid');
  assert.equal(cred.accountEpoch, 1);
  assert.equal(fake.lockCalls(), 1);
  assert.equal(fake.setCalls(), 0);
});

void test('Magpie tool auth refreshes expired credentials, probes tier, and writes back through auth.set', async () => {
  const stored: MagpieStoredAuthRecord = {
    type: 'oauth',
    refresh: 'refresh-old',
    access: 'access-old',
    expires: BASE_NOW + 1_000,
    subscriptionTier: 'unknown',
    accountId: 'dev@example.invalid',
  };
  const fake = makeClient(stored);
  let refreshCalls = 0;
  const auth = createMagpieToolAuth(fake.client, {
    now: () => BASE_NOW,
    refreshNativeCredential: (_config, refreshToken, options) =>
      runAsync(() => {
        assert.equal(refreshToken, 'refresh-old');
        assert.equal(options?.signal, undefined);
        refreshCalls++;
        return { accessToken: 'fresh-access', refreshToken: 'refresh-new', expiresInSeconds: 3600 };
      }),
    fetchGoogleSubscription: (accessToken, options) =>
      runAsync(() => {
        assert.equal(accessToken, 'fresh-access');
        assert.equal(options.timeoutMs, 8000);
        return { payload: new Uint8Array([1, 2, 3]) };
      }),
    decodeSubscription: (payload) => {
      assert.deepEqual([...payload], [1, 2, 3]);
      return { tier: 'pro' };
    },
  });

  const cred = await auth.getValidCredential({});

  assert.equal(refreshCalls, 1);
  assert.equal(cred.access, 'fresh-access');
  assert.equal(cred.refresh, 'refresh-new');
  assert.equal(cred.expires, BASE_NOW + 3300 * 1000);
  assert.equal(cred.subscriptionTier, 'pro');
  assert.equal(cred.subscriptionRpc, 'GetUserStatus');
  assert.equal(cred.accountEpoch, 1);
  assert.equal(fake.setCalls(), 1);
  const written = must(fake.current);
  assert.equal(written.type, 'oauth');
  assert.equal(written.refresh, 'refresh-new');
  assert.equal(written.access, 'fresh-access');
  assert.equal(written.expires, BASE_NOW + 3300 * 1000);
  assert.equal(written.subscriptionTier, 'pro');
  assert.equal(written.subscriptionRpc, 'GetUserStatus');
  assert.equal(written.accountId, 'dev@example.invalid');
});

void test('Magpie tool auth rejects signed-out, missing lock, and switched-account retries', async () => {
  const fake = makeClient(undefined);
  const auth = createMagpieToolAuth(fake.client, { now: () => BASE_NOW });
  await assert.rejects(auth.getValidCredential({}), { code: 'MCP_AUTH_REQUIRED' });
  await assert.rejects(auth.getValidCredential({ expectedAccountEpoch: 1 }), { code: 'OAUTH_LOGGED_OUT' });

  fake.setCurrent({
    type: 'oauth',
    refresh: 'refresh-a',
    access: 'access-a',
    expires: BASE_NOW + 600_000,
  });
  const first = await auth.getValidCredential({});
  fake.setCurrent({
    type: 'oauth',
    refresh: 'refresh-b',
    access: 'access-b',
    expires: BASE_NOW + 600_000,
  });
  await assert.rejects(
    auth.getValidCredential({ expectedAccountEpoch: first.accountEpoch }),
    { code: 'OAUTH_ACCOUNT_CHANGED' },
  );

  const missingLock = createMagpieToolAuth(asParam<MagpieToolAuthClient>({ auth: {} }), {
    now: () => BASE_NOW,
  });
  await assert.rejects(missingLock.getValidCredential({}), { code: 'MAGPIE_AUTH_UNAVAILABLE' });
});
