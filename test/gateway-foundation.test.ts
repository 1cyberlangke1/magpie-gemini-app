import test from "node:test";
import { asParam } from "./gateway-fixture-types.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { StateStore, DEFAULT_OAUTH_PROFILE } from "../src/gateway/state.ts";
import { Security } from "../src/gateway/security.ts";
import { Accounts } from "../src/gateway/accounts.ts";
import { AccountPool } from "../src/gateway/pool.ts";
import type { UntypedRecord, TestStateStore } from "./gateway-fixture-types.ts";
import { must, parseJson, runAsync, textValue } from './strict-helpers.ts';
import { bestEffort } from '../src/best-effort.ts';
const root = () =>
  fs.mkdtempSync(
    path.join(
      process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()),
      "gateway-fixture-",
    ),
  );
function storeFor(t: TestContext) {
  const directory = root();
  t.after(() => { fs.rmSync(directory, { recursive: true, force: true }); });
  return (new StateStore({
    directory,
    adminPassword: "fixture-password-not-real",
  }) as TestStateStore);
}
const syntheticProfile = {
  context: 2,
  enableFst: true,
  clientId: "123456789-fixture.apps.googleusercontent.com",
  clientSecret: "synthetic-client-secret",
  scopes: ["https://www.googleapis.com/auth/assistant"],
};

void test("new state is private, atomic, idempotent; old config never read", (t) => {
  const s = storeFor(t);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(s.directory).mode & 0o777, 0o700);
  }
  s.updateSettings({ maxConcurrent: 4 });
  const before = fs.readFileSync(s.file);
  const again = (new StateStore({
    directory: s.directory,
    adminPassword: "not-the-original-password",
  }) as TestStateStore);
  assert.deepEqual(fs.readFileSync(s.file), before);
  assert.equal(again.settings().maxConcurrent, 4);
  assert.equal(again.verifyPassword("fixture-password-not-real"), true);
  assert.equal(again.verifyPassword("not-the-original-password"), false);
  assert.throws(
    () => s.updateSettings({ host: "0.0.0.0" }),
    (e) => (e as UntypedRecord).code === "UNSUPPORTED_SETTING",
  );
  assert.throws(() => s.updateSettings({ maxConcurrent: 0 }));
});
void test("missing admin password creates local state without a generated default credential", (t) => {
  const d = root();
  t.after(() => { fs.rmSync(d, { recursive: true, force: true }); });
  const store = (new StateStore({directory:d, adminPassword:""}) as TestStateStore);
  assert.equal(store.data.admin, null);
  assert.equal(store.runtimeAdminRequired, false);
  assert.equal(store.verifyPassword("any-default-password"), false);
  assert.equal(fs.existsSync(path.join(d,"state.json")), true);
});
void test("state rejects symlink/hardlink and unsafe permissions", (t) => {
  const s = storeFor(t),
    other = path.join(s.directory, "other");
  fs.linkSync(s.file, other);
  assert.throws(
    () => (new StateStore({ directory: s.directory })),
    (e) => (e as UntypedRecord).code === "UNSAFE_STATE_PERMISSIONS",
  );
  fs.unlinkSync(other);
  if (process.platform !== "win32") {
    fs.chmodSync(s.file, 0o644);
    assert.throws(
      () => (new StateStore({ directory: s.directory })),
      (e) => (e as UntypedRecord).code === "UNSAFE_STATE_PERMISSIONS",
    );
  }
});
void test("runtime lock is exclusive and released normally", (t) => {
  const s = storeFor(t),
    other = (new StateStore({ directory: s.directory }) as TestStateStore);
  s.lock();
  assert.throws(
    () => { other.lock(); },
    (e) => (e as UntypedRecord).code === "STATE_IN_USE",
  );
  s.unlock();
  other.lock();
  other.unlock();
});
void test("API keys are copyable from local 0600 state via revealKey, hashed for lookup, revocable and backward-compatible with hash-only records", (t) => {
  const s = storeFor(t),
    key = s.createKey("fixture"),
    other = s.createKey("remaining client");
  assert.equal(key.copyable, true);
  assert.match(must(key.preview), /^gsk_.+••••••/);
  assert.equal(fs.readFileSync(s.file, "utf8").includes(key.key), true);
  if (process.platform !== "win32") assert.equal(fs.statSync(s.file).mode & 0o077, 0);
  assert.doesNotMatch(JSON.stringify(s.listKeys()), /"hash"|"key"/);
  assert.deepEqual(
    s.revealKey(key.id),
    { id: key.id, label: "fixture", key: key.key },
  );
  assert.equal(must(s.authenticate(key.key)).id, key.id);
  assert.equal(s.authenticate("fixture-password-not-real"), null);
  s.revokeKey(key.id);
  assert.equal(s.authenticate(key.key), null);
  assert.equal(fs.readFileSync(s.file, "utf8").includes(key.key), false);
  assert.throws(() => s.revealKey(key.id), (e) => (e as UntypedRecord).code === "KEY_NOT_FOUND" && (e as UntypedRecord).status === 404);
  assert.deepEqual(s.listKeys().map(k => k.id), [other.id]);
  assert.equal(must(s.authenticate(other.key)).id, other.id);

  // Legacy hash-only key record (created before persisted copyable key support)
  const legacyCreated = s.createKey("legacy client");
  delete (must(s.data.keys.find((k) => k.id === legacyCreated.id)) as { key?: string }).key;
  s.save();

  const restarted = (new StateStore({ directory: s.directory }) as TestStateStore);
  assert.equal(restarted.authenticate(key.key), null);
  assert.equal(must(restarted.authenticate(other.key)).id, other.id);
  assert.equal(must(restarted.authenticate(legacyCreated.key)).id, legacyCreated.id);
  assert.deepEqual(restarted.revealKey(other.id), { id: other.id, label: "remaining client", key: other.key });
  assert.throws(() => restarted.revealKey(legacyCreated.id), (e) => (e as UntypedRecord).code === "KEY_SECRET_UNAVAILABLE" && (e as UntypedRecord).status === 409);
  const listed = restarted.listKeys();
  assert.deepEqual(listed.map(k => k.id), [other.id, legacyCreated.id]);
  assert.equal(must(listed[0]).copyable, true);
  assert.equal(must(listed[0]).preview, other.preview);
  assert.equal(must(listed[1]).copyable, false);
  assert.equal(must(listed[1]).preview, null);
  assert.doesNotMatch(JSON.stringify(listed), /"hash"|"key"/);
});
void test("admin cookie csrf origin logout expiry and throttling", (t) => {
  const s = storeFor(t);
  let now = 1000;
  const auth = new Security(s, { now: () => now });
  const login = auth.login("fixture-password-not-real", "fixture-ip");
  const req = {
    headers: {
      cookie: auth.cookie(login.token).split(";")[0],
      origin: "http://127.0.0.1:1234",
      "x-csrf-token": login.csrf,
    },
  };
  assert.ok(auth.requireMutation(req, req.headers.origin));
  assert.throws(
    () =>
      auth.requireMutation(
        { ...req, headers: { ...req.headers, origin: "https://evil.invalid" } },
        req.headers.origin,
      ),
    (e) => (e as UntypedRecord).code === "ORIGIN_REJECTED",
  );
  assert.throws(
    () =>
      auth.requireMutation(
        { ...req, headers: { ...req.headers, "x-csrf-token": "no" } },
        req.headers.origin,
      ),
    (e) => (e as UntypedRecord).code === "CSRF_REJECTED",
  );
  auth.logout(auth.requireAdmin(req));
  assert.equal(auth.session(req), null);
  for (let i = 0; i < 8; i++)
    assert.throws(() => auth.login("wrong", "attacker"));
  assert.throws(
    () => auth.login("fixture-password-not-real", "attacker"),
    (e) => (e as UntypedRecord).code === "LOGIN_RATE_LIMITED",
  );
  now += 61000;
  assert.ok(auth.login("fixture-password-not-real", "attacker"));
});
void test("account refresh is deduplicated and secrets never appear in public list", async (t) => {
  const s = storeFor(t);
  s.importProfile(syntheticProfile);
  s.data.accounts.push({
    id: "acc-fixture",
    label: "fixture",
    enabled: true,
    status: "ready",
    refreshToken: "SYNTHETIC_REFRESH",
  });
  s.save();
  let calls = 0;
  const a = new Accounts(s, ({
    refresh: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      return { accessToken: "SYNTHETIC_ACCESS", expiresInSeconds: 3600 };
    },
  }));
  assert.deepEqual(
    await Promise.all([
      a.getValidAccessToken("acc-fixture"),
      a.getValidAccessToken("acc-fixture"),
    ]),
    ["SYNTHETIC_ACCESS", "SYNTHETIC_ACCESS"],
  );
  assert.equal(calls, 1);
  assert.equal(
    fs.readFileSync(s.file, "utf8").includes("SYNTHETIC_ACCESS"),
    false,
  );
  assert.equal(JSON.stringify(a.list()).includes("SYNTHETIC"), false);
  void a.close();
});
void test("rejected refresh marks account unavailable without exposing endpoint details", async (t) => {
  const s = storeFor(t);
  s.importProfile(syntheticProfile);
  s.data.accounts.push({
    id: "a",
    label: "fixture",
    enabled: true,
    status: "ready",
    refreshToken: "fixture",
  });
  const a = new Accounts(s, ({
    refresh: () => runAsync(() => {
      throw Object.assign(new Error("SYNTHETIC_PRIVATE_DETAIL"), {
        code: "invalid_grant",
      });
    }),
  }));
  await assert.rejects(
    a.getValidAccessToken("a"),
    (e) =>
      (e as UntypedRecord).code === "NATIVE_PERMISSION_OR_AUTH" && !((e as UntypedRecord).message as string).includes("PRIVATE"),
  );
  assert.equal(must(a.list()[0]).status, "auth_error");
});
void test("transient refresh failure retries once while permanent OAuth rejection fails immediately", async (t) => {
  // Case A: transient network failure recovers on single retry
  {
    const s = storeFor(t);
    s.importProfile(syntheticProfile);
    s.data.accounts.push({ id: "a", label: "fixture", enabled: true, status: "ready", refreshToken: "fixture" });
    let calls = 0;
    const a = new Accounts(s, ({
      refreshRetryDelayMs: 1,
      refresh: () => runAsync(() => {
        calls++;
        if (calls === 1) throw new TypeError("fetch failed");
        return { accessToken: "RECOVERED_ACCESS", expiresInSeconds: 3600 };
      }),
    }));
    assert.equal(await a.getValidAccessToken("a"), "RECOVERED_ACCESS");
    assert.equal(calls, 2);
    assert.equal(must(a.list()[0]).status, "ready");
    await a.close();
  }
  // Case B: persistent HTTP 503 retries once then throws 502 OAUTH_REFRESH_FAILED without auth_error
  {
    const s = storeFor(t);
    s.importProfile(syntheticProfile);
    s.data.accounts.push({ id: "a", label: "fixture", enabled: true, status: "ready", refreshToken: "fixture" });
    let calls = 0;
    const a = new Accounts(s, ({
      refreshRetryDelayMs: 1,
      refresh: () => runAsync(() => {
        calls++;
        throw new Error("OAuth exchange rejected (HTTP 503)");
      }),
    }));
    await assert.rejects(
      a.getValidAccessToken("a"),
      (e) => (e as UntypedRecord).code === "OAUTH_REFRESH_FAILED" && (e as UntypedRecord).status === 502,
    );
    assert.equal(calls, 2);
    assert.equal(must(a.list()[0]).status, "ready");
    await a.close();
  }
  // Case C: non-retryable HTTP 400 rejection fails immediately on first attempt
  {
    const s = storeFor(t);
    s.importProfile(syntheticProfile);
    s.data.accounts.push({ id: "a", label: "fixture", enabled: true, status: "ready", refreshToken: "fixture" });
    let calls = 0;
    const a = new Accounts(s, ({
      refreshRetryDelayMs: 1,
      refresh: () => runAsync(() => {
        calls++;
        throw Object.assign(new Error("OAuth exchange rejected (HTTP 400)"), { code: "OAUTH_REJECTED" });
      }),
    }));
    await assert.rejects(
      a.getValidAccessToken("a"),
      (e) => (e as UntypedRecord).code === "OAUTH_REFRESH_FAILED" && (e as UntypedRecord).status === 502,
    );
    assert.equal(calls, 1);
    assert.equal(must(a.list()[0]).status, "ready");
    await a.close();
  }
});
void test("OAuth login saves only refresh, can cancel, requires explicit profile", async (t) => {
  const s = storeFor(t),
    a = new Accounts(s);
  s.data.profile = null;
  await assert.rejects(
    a.beginLogin("fixture"),
    (e) => (e as UntypedRecord).code === "OAUTH_PROFILE_REQUIRED",
  );
  s.importProfile(syntheticProfile);
  let done: (value: { refreshToken: string; accessToken: string; expiresInSeconds: number }) => void = () => {},
    closed = 0;
  const b = new Accounts(s, ({
    termsAccept: () => runAsync(() => ({ status: "accepted", version: 1, acceptedAt: new Date().toISOString() })),
    identify: () => runAsync(() => ({
      email: "synthetic@example.invalid",
      subject: "synthetic-subject",
    })),
    login: () => runAsync(() => ({
      authorizationUrl: "https://accounts.google.com/o/oauth2/auth?fixture",
      done: new Promise<{ refreshToken: string; accessToken: string; expiresInSeconds: number }>((r) => {
        done = r;
      }),
      close() {
        closed++;
      },
    })),
  }));
  const flow = await b.beginLogin("fixture");
  await assert.rejects(
    b.beginLogin("other"),
    (e) => (e as UntypedRecord).code === "LOGIN_ALREADY_PENDING",
  );
  done({
    refreshToken: "SYNTHETIC_REFRESH",
    accessToken: "SYNTHETIC_ACCESS",
    expiresInSeconds: 3600,
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(b.flow(flow.flowId).status, "completed");
  assert.equal(b.list().length, 1);
  const second = await b.beginLogin("other");
  b.cancelFlow(second.flowId);
  assert.equal(closed, 1);
  void b.close();
});
function fakeAccounts() {
  const list = [
    { id: "a", enabled: true, status: "ready" },
    { id: "b", enabled: true, status: "ready" },
  ];
  return {
    list: () => list.map((v) => ({ ...v })),
    invalidate(id: string) {
      must(list.find((v) => v.id === id)).status = "auth_error";
    },
  };
}
void test("soft affinity preserves owner isolation; removed cooldowns do not mask actual eligibility", async () => {
  const a = fakeAccounts(),
    p = new AccountPool(a);
  const x = await p.run({ owner: "one", sessionId: "s" }, (id) => runAsync(() => id));
  const y = await p.run({ owner: "one", sessionId: "s" }, (id) => runAsync(() => id));
  assert.equal(x.accountId, y.accountId);
  const z = await p.run({ owner: "two", sessionId: "s" }, (id) => runAsync(() => id));
  assert.notEqual(x.accountId, z.accountId);
  assert.equal(Object.hasOwn(p.stats("a"), "cooldownUntil"), false);
  assert.equal(Object.hasOwn(p.stats("b"), "cooldownUntil"), false);
  a.invalidate("a"); a.invalidate("b");
  await assert.rejects(
    p.run({ owner: "one" }, () => runAsync(() => {
      throw Error("must not run");
    })),
    (e) => (e as UntypedRecord).code === "NO_AVAILABLE_ACCOUNTS",
  );
});
void test("injected quota fails over once before any output and rebinds session", async () => {
  const p = new AccountPool(fakeAccounts());
  let attempts = 0;
  const out = await p.run(
    { owner: "one", sessionId: "sticky" },
    (id, ctx) => runAsync(() => {
      attempts++;
      if (attempts === 1)
        throw Object.assign(Error("fixture"), {
          status: 429,
          code: "NATIVE_QUOTA_EXHAUSTED",
        });
      assert.equal(ctx.failover, true);
      return "ok";
    }),
  );
  assert.equal(attempts, 2);
  assert.equal(out.result, "ok");
  assert.equal(p.failovers.length, 1);
  const again = await p.run(
    { owner: "one", sessionId: "sticky" },
    (id) => runAsync(() => id),
  );
  assert.equal(again.accountId, out.accountId);
});
void test("auth rejection not silently retried; live-validation option forbids quota switching", async () => {
  const p = new AccountPool(fakeAccounts());
  let count = 0;
  await assert.rejects(
    p.run({ owner: "a" }, () => runAsync(() => {
      count++;
      throw Object.assign(Error("fixture"), { status: 401 });
    })),
  );
  assert.equal(count, 1);
  const live = new AccountPool(fakeAccounts(), { allowFailover: false });
  await assert.rejects(
    live.run({ owner: "a" }, () => runAsync(() => {
      count++;
      throw Object.assign(Error("fixture"), { status: 429 });
    })),
  );
  assert.equal(live.failovers.length, 0);
});
void test("same-session work runs concurrently; newer routing wins and transient retries release resources", async () => {
  const p = new AccountPool(fakeAccounts());
  let release: (value: string) => void = () => {};
  const first = p.run(
    { owner: "one", sessionId: "same" },
    async () =>
      new Promise<string>((r) => {
        release = r;
      }),
  );
  assert.equal(must(p.listSessions()[0]).inFlightCount, 1);
  const second = await p.run({ owner: "one", sessionId: "same" }, id => runAsync(() => id));
  assert.equal(must(p.listSessions()[0]).inFlightCount, 1);
  assert.equal(must(p.listSessions()[0]).accountId, second.accountId);
  release("ok");
  await first;
  assert.equal(must(p.listSessions()[0]).accountId, second.accountId, "late older completion cannot replace the newer route");
  assert.equal(must(p.listSessions()[0]).inFlightCount, 0);
  let count = 0;
  await assert.rejects(
    p.run({ owner: "another" }, () => runAsync(() => {
      count++;
      throw Object.assign(Error("fixture"), {
        code: "NATIVE_CONNECTION_FAILED",
      });
    })),
  );
  assert.equal(count, 2);
  assert.equal(
    [...p.runtime.values()].every((v) => v.inFlight === 0),
    true,
  );
});
void test("sticky TTL/capacity eviction and in-flight capacity never attach old routing state", async () => {
  let now = 1000;
  const p = new AccountPool(fakeAccounts(), {
    now: () => now,
    settings: () => ({ maxSessions: 1, sessionTtlMs: 1000 }),
  });
  const run = (id: string) => p.run({ owner: "one", sessionId: id }, (a) => runAsync(() => a));
  await run("first");
  const old = must(p.listSessions()[0]).id;
  await run("first");
  assert.equal(must(p.listSessions()[0]).turns, 2);
  now += 1001;
  await run("first");
  assert.notEqual(must(p.listSessions()[0]).id, old);
  assert.equal(must(p.listSessions()[0]).turns, 1);
  const expired = must(p.listSessions()[0]).id;
  await run("replacement");
  assert.equal(p.sessions.size, 1);
  assert.notEqual(must(p.listSessions()[0]).id, expired);
  let release: (value: string) => void = () => {};
  const busy = p.run(
    { owner: "one", sessionId: "replacement" },
    () =>
      new Promise<string>((r) => {
        release = r;
      }),
  );
  await assert.rejects(
    run("over-capacity"),
    (e) => (e as UntypedRecord).code === "SESSION_CAPACITY",
  );
  release("done");
  await busy;
  assert.equal(p.sessions.size, 1);
});

void test("valid admin logins do not self-lockout, reset prior failed counts, and session() skips stale duplicate cookies", (t) => {
  const s = storeFor(t);
  const now = 5000;
  const auth = new Security(s, { now: () => now });
  for (let i = 0; i < 12; i++) {
    const res = auth.login("fixture-password-not-real", "legit-admin");
    assert.ok(res.token);
  }
  assert.equal(auth.attempts.has("legit-admin"), false);

  for (let i = 0; i < 7; i++) {
    assert.throws(() => auth.login("wrong-password", "mixed-ip"), { code: "INVALID_ADMIN_LOGIN" });
  }
  assert.equal(auth.attempts.get("mixed-ip")?.count, 7);
  const valid = auth.login("fixture-password-not-real", "mixed-ip");
  assert.equal(auth.attempts.has("mixed-ip"), false);
  for (let i = 0; i < 7; i++) {
    assert.throws(() => auth.login("wrong-password", "mixed-ip"), { code: "INVALID_ADMIN_LOGIN" });
  }
  assert.throws(() => auth.login("wrong-password", "mixed-ip"), { code: "INVALID_ADMIN_LOGIN" });
  assert.throws(() => auth.login("fixture-password-not-real", "mixed-ip"), { code: "LOGIN_RATE_LIMITED" });

  const validCookie = auth.cookie(valid.token).split(";")[0];
  const resolved = auth.session({
    headers: {
      cookie: `gateway_admin=stale_tossed_token; theme=dark; ${textValue(validCookie)}; gateway_admin=another_stale`,
    },
  });
  assert.ok(resolved);
  assert.equal(resolved.token, valid.token);
  assert.equal(resolved.csrf, valid.csrf);
});

void test("StateStore fences save() after unlock() with STATE_CLOSED until re-locked", (t) => {
  const s = storeFor(t);
  s.lock();
  s.updateSettings({ maxConcurrent: 6 });
  s.unlock();
  assert.throws(() => { s.save(); }, (e) => (e as UntypedRecord).code === "STATE_CLOSED" && (e as UntypedRecord).status === 503);
  assert.throws(() => s.createKey("after-unlock"), (e) => (e as UntypedRecord).code === "STATE_CLOSED" && (e as UntypedRecord).status === 503);
  s.lock();
  const key = s.createKey("after-relock");
  assert.ok(key.id);
  s.unlock();
});

void test("AccountPool skips session map persistence when sessionId is absent, maintains true LRU, and rechecks live inFlight on failover", async () => {
  let now = 1000;
  const p = new AccountPool(fakeAccounts(), {
    now: () => now++,
    settings: () => ({ maxSessions: 2, sessionTtlMs: 60000 }),
  });
  await p.run({ owner: "one", sessionId: "s1" }, (id) => runAsync(() => id));
  const s1InternalId = must(p.listSessions()[0]).id;
  await p.run({ owner: "one", sessionId: "s2" }, (id) => runAsync(() => id));
  const s2InternalId = must(p.listSessions().find((s) => s.id !== s1InternalId)).id;
  assert.equal(p.sessions.size, 2);

  for (let i = 0; i < 6; i++) {
    const stateless = await p.run({ owner: "one" }, (id) => runAsync(() => id));
    assert.match(stateless.sessionId, /^[0-9a-f-]{36}$/i);
  }
  assert.equal(p.sessions.size, 2);

  // Touch s1 so s1 becomes MRU and s2 becomes LRU.
  await p.run({ owner: "one", sessionId: "s1" }, (id) => runAsync(() => id));
  await p.run({ owner: "one", sessionId: "s3" }, (id) => runAsync(() => id));
  assert.equal(p.sessions.size, 2);
  await p.run({ owner: "one", sessionId: "s1" }, (id) => runAsync(() => id));
  const listed = p.listSessions();
  const retainedS1 = listed.find((s) => s.id === s1InternalId);
  const evictedS2 = listed.find((s) => s.id === s2InternalId);
  assert.ok(retainedS1);
  assert.equal(retainedS1.turns, 3, "MRU session s1 must survive capacity eviction");
  assert.equal(evictedS2, undefined, "LRU session s2 must be evicted first");

  // Live inFlight < 2 check across failover attempts:
  const livePool = new AccountPool(fakeAccounts());
  livePool.stats("b").inFlight = 2;
  const seenAccounts: UntypedRecord[] = [];
  const recovered = await livePool.run({ owner: "caller", sessionId: "live-failover" }, (id, ctx) => runAsync(() => {
    seenAccounts.push({ id, failover: ctx.failover });
    if (id === "a") {
      // Account b finishes its busy turns while attempt 0 is running on account a.
      livePool.stats("b").inFlight = 0;
      throw Object.assign(new Error("quota"), { status: 429, code: "NATIVE_QUOTA_EXHAUSTED" });
    }
    return "recovered-on-" + id;
  }));
  assert.equal(recovered.result, "recovered-on-b");
  assert.equal(recovered.accountId, "b");
  assert.deepEqual(seenAccounts, [
    { id: "a", failover: false },
    { id: "b", failover: true },
  ]);
});

void test("Accounts.cancelFlow and Accounts.close drain backgroundTasks immediately when login.done never settles", async (t) => {
  const s = storeFor(t);
  s.importProfile(syntheticProfile);
  let closedCalls = 0;
  const accounts = new Accounts(s, ({
    login: () => runAsync(() => ({
      authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic",
      done: new Promise(() => {}),
      close() {
        closedCalls++;
      },
    })),
  }));

  const first = await accounts.beginLogin("first-never-settles");
  assert.equal(accounts.backgroundTasks.size, 1);
  accounts.cancelFlow(first.flowId);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accounts.flow(first.flowId).status, "cancelled");
  assert.equal(accounts.backgroundTasks.size, 0);
  assert.equal(closedCalls, 1);

  const second = await accounts.beginLogin("second-never-settles");
  assert.equal(accounts.backgroundTasks.size, 1);
  const drained = await Promise.race([
    accounts.close().then(() => "drained"),
    new Promise((resolve) => setTimeout(() => { resolve("hung"); }, 500)),
  ]);
  assert.equal(drained, "drained");
  assert.equal(accounts.flow(second.flowId).status, "cancelled");
  assert.equal(accounts.backgroundTasks.size, 0);
  assert.equal(closedCalls, 2);
});

void test("default OAuth profile enables fresh installs and heals legacy null-profile empty states cleanly", async (t) => {
  // DEFAULT_OAUTH_PROFILE (unfilled template or populated constant) never fails store construction.
  assert.equal(typeof DEFAULT_OAUTH_PROFILE, "object");
  const defaultDir = root();
  t.after(() => { fs.rmSync(defaultDir, { recursive: true, force: true }); });
  const defaultStore = (new StateStore({
    directory: defaultDir,
    adminPassword: "fixture-password-not-real",
  }) as TestStateStore);
  assert.ok(
    defaultStore.data.profile === null ||
      (typeof defaultStore.data.profile.clientId === "string" &&
        defaultStore.data.profile.clientId.length > 0),
  );

  // Fresh install with populated defaultProfile persists it and allows login immediately.
  const freshDir = root();
  t.after(() => { fs.rmSync(freshDir, { recursive: true, force: true }); });
  const fresh = (new StateStore({
    directory: freshDir,
    adminPassword: "fixture-password-not-real",
    defaultProfile: syntheticProfile,
  }) as TestStateStore);
  assert.deepEqual(fresh.data.profile, syntheticProfile);
  assert.deepEqual(
    parseJson<{ profile?: unknown }>(fs.readFileSync(fresh.file, "utf8")).profile,
    syntheticProfile,
  );
  const freshAccounts = new Accounts(fresh, asParam<ConstructorParameters<typeof Accounts>[1]>({
    login: (cfg: { clientId: string; clientSecret: string; refreshScopes: string[]; [key: string]: unknown }) => runAsync(() => {
      assert.equal(cfg.clientId, syntheticProfile.clientId);
      assert.equal(cfg.clientSecret, syntheticProfile.clientSecret);
      assert.deepEqual(cfg.refreshScopes, syntheticProfile.scopes);
      return {
        authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic",
        done: new Promise(() => {}),
        close() {},
      };
    }),
  }));
  const loginFlow = await freshAccounts.beginLogin("zero-config");
  freshAccounts.cancelFlow(loginFlow.flowId);
  await freshAccounts.close();

  // Upgrade healing: legacy 0600 state with profile: null and empty accounts receives defaultProfile
  // in memory on passive open without mutating state.json bytes, and preserves API keys & settings.
  const upgradeDir = root();
  t.after(() => { fs.rmSync(upgradeDir, { recursive: true, force: true }); });
  const legacy = (new StateStore({
    directory: upgradeDir,
    adminPassword: "fixture-password-not-real",
    defaultProfile: null,
  }) as TestStateStore);
  const createdKey = legacy.createKey("legacy-operator-key");
  legacy.updateSettings({ maxConcurrent: 5 });
  assert.equal(parseJson<{ profile?: unknown }>(fs.readFileSync(legacy.file, "utf8")).profile, null);
  const beforeUpgradeBytes = fs.readFileSync(legacy.file);

  const reopened = (new StateStore({
    directory: upgradeDir,
    defaultProfile: syntheticProfile,
  }) as TestStateStore);
  assert.deepEqual(reopened.data.profile, syntheticProfile);
  assert.deepEqual(fs.readFileSync(reopened.file), beforeUpgradeBytes);
  assert.equal(reopened.settings().maxConcurrent, 5);
  assert.equal(must(reopened.authenticate(createdKey.key)).id, createdKey.id);

  // Subsequent state mutation persists the healed profile alongside preserved state.
  reopened.updateSettings({ maxConcurrent: 6 });
  const persistedAfterSave = parseJson<{ profile?: unknown; settings?: { maxConcurrent?: number } }>(fs.readFileSync(reopened.file, "utf8"));
  assert.deepEqual(persistedAfterSave.profile, syntheticProfile);
  assert.equal(must(persistedAfterSave.settings).maxConcurrent, 6);
  assert.equal(must(reopened.authenticate(createdKey.key)).id, createdKey.id);

  // Custom profiles and non-empty account stores are never overwritten by defaultProfile,
  // while importProfile can still override a default profile before accounts are added.
  const customProfile = {
    context: 2,
    enableFst: true,
    clientId: "987654321-custom.apps.googleusercontent.com",
    clientSecret: "synthetic-custom-secret",
    scopes: ["openid", "email"],
  };
  const customDir = root();
  t.after(() => { fs.rmSync(customDir, { recursive: true, force: true }); });
  const customStore = (new StateStore({
    directory: customDir,
    adminPassword: "fixture-password-not-real",
    defaultProfile: syntheticProfile,
  }) as TestStateStore);
  customStore.importProfile(customProfile);
  const reopenedCustom = (new StateStore({
    directory: customDir,
    defaultProfile: syntheticProfile,
  }) as TestStateStore);
  assert.deepEqual(reopenedCustom.data.profile, customProfile);

  const nonEmptyNullDir = root();
  t.after(() => { fs.rmSync(nonEmptyNullDir, { recursive: true, force: true }); });
  const nonEmptyNull = (new StateStore({
    directory: nonEmptyNullDir,
    adminPassword: "fixture-password-not-real",
    defaultProfile: null,
  }) as TestStateStore);
  nonEmptyNull.data.accounts.push({
    id: "acc-existing",
    label: "existing",
    enabled: true,
    status: "ready",
    refreshToken: "SYNTHETIC_REFRESH",
  });
  nonEmptyNull.save();
  const reopenedNonEmpty = (new StateStore({
    directory: nonEmptyNullDir,
    defaultProfile: syntheticProfile,
  }) as TestStateStore);
  assert.equal(reopenedNonEmpty.data.profile, null);

  // Malformed non-empty defaultProfile fails fast rather than silently falling back to null.
  for (const invalidDefault of [
    { ...syntheticProfile, clientId: "bad-client-id" },
    { ...syntheticProfile, clientSecret: "" },
    { ...syntheticProfile, scopes: [] },
    { context: 2, enableFst: false, clientId: "", clientSecret: "", scopes: [] },
  ]) {
    const badDir = root();
    t.after(() => { fs.rmSync(badDir, { recursive: true, force: true }); });
    assert.throws(
      () => (new StateStore({ directory: badDir, defaultProfile: invalidDefault })),
      (e) => (e as UntypedRecord).code === "INVALID_OAUTH_PROFILE",
    );
  }
});

void test("runtime lock uses kernel directory locking across threads/processes, races safely, fails closed on unsafe locks, and preserves unlock ownership", async (t) => {
  const { spawn, spawnSync } = await import("node:child_process");
  const { Worker } = await import("node:worker_threads");
  const { pathToFileURL } = await import("node:url");
  const stateModuleUrl = pathToFileURL(
    path.resolve(import.meta.dirname, "../src/gateway/state.ts"),
  ).href;
  const dir = root();
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const s = (new StateStore({ directory: dir, adminPassword: "fixture-password-not-real" }) as TestStateStore);
  const other = (new StateStore({ directory: dir }) as TestStateStore);
  const lockFile = path.join(dir, "runtime.lock");

  // 1. Dead PID & same-PID (reused container PID) stale runtime.lock files are reclaimed and unlock leaves clean dir.
  const dead = spawnSync(process.execPath, ["-e", ""], { env: {} }).pid;
  fs.writeFileSync(lockFile, String(dead), { mode: 0o600 });
  s.lock();
  assert.equal(fs.readFileSync(lockFile, "utf8"), String(process.pid));
  s.unlock();
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);

  fs.writeFileSync(lockFile, String(process.pid), { mode: 0o600 });
  s.lock();
  assert.equal(fs.readFileSync(lockFile, "utf8"), String(process.pid));

  // 2. Worker thread cannot acquire the lock while main thread holds it, and can once released.
  const runWorkerLock = () =>
    new Promise((resolve, reject) => {
      const worker = new Worker(
        `
        import { parentPort, workerData } from "node:worker_threads";
        import { StateStore } from ${JSON.stringify(stateModuleUrl)};
        const store = new StateStore({ directory: workerData.dir });
        try {
          store.lock();
          store.unlock();
          parentPort.postMessage({ ok: true });
        } catch (error) {
          parentPort.postMessage({ ok: false, code: error?.code ?? null });
        }
        `,
        { eval: true, workerData: { dir } },
      );
      worker.once("message", resolve);
      worker.once("error", reject);
    });
  assert.deepEqual(await runWorkerLock(), { ok: false, code: "STATE_IN_USE" });

  // 3. Stale/repeated unlock() never steals or deletes a later holder's runtime.lock.
  s.unlock();
  other.lock();
  const lockStat = fs.lstatSync(lockFile);
  s.unlock();
  assert.equal(fs.existsSync(lockFile), true);
  assert.equal(fs.lstatSync(lockFile).ino, lockStat.ino);
  assert.throws(() => { (new StateStore({ directory: dir }) as TestStateStore).lock(); }, (e) => (e as UntypedRecord).code === "STATE_IN_USE");
  other.unlock();
  assert.deepEqual(await runWorkerLock(), { ok: true });

  // 4. Live external child holding StateStore.lock() blocks parent until SIGKILL, then parent auto-reclaims stale file.
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import { StateStore } from ${JSON.stringify(stateModuleUrl)};
      const st = new StateStore({ directory: process.argv[1] });
      st.lock();
      process.stdout.write("LOCKED\\n");
      setInterval(() => {}, 10000);
      `,
      dir,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => { bestEffort(() => { holder.kill("SIGKILL"); }); });
  await new Promise<void>((resolve, reject) => {
    let out = "";
    holder.stdout.on("data", (c: Buffer | string) => {
      out += c.toString("utf8");
      if (out.includes("LOCKED\n")) resolve();
    });
    holder.once("exit", (code) => { reject(new Error(`holder exited early: ${textValue(code)}`)); });
  });
  assert.throws(() => { s.lock(); }, (e) => (e as UntypedRecord).code === "STATE_IN_USE");
  holder.kill("SIGKILL");
  await new Promise((resolve) => holder.once("exit", resolve));
  assert.equal(fs.existsSync(lockFile), true);
  s.lock();
  s.unlock();
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);

  // 5. 4-way concurrent reclaim race on a stale runtime.lock yields exactly 1 winner and 3 STATE_IN_USE losers.
  fs.writeFileSync(lockFile, String(dead), { mode: 0o600 });
  const racers = Array.from({ length: 4 }, () =>
    spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { StateStore } from ${JSON.stringify(stateModuleUrl)};
        const st = new StateStore({ directory: process.argv[1] });
        process.send({ type: "ready" });
        process.once("message", (msg) => {
          if (msg !== "go") return;
          try {
            st.lock();
            // Keep the winner alive holding dirFd/flock until the parent explicitly SIGKILLs it.
            setInterval(() => {}, 60_000);
            process.send({ type: "result", ok: true, pid: process.pid });
          } catch (error) {
            process.send({ type: "result", ok: false, code: error?.code ?? null });
            process.exit(0);
          }
        });
        `,
        dir,
      ],
      { stdio: ["ignore", "pipe", "pipe", "ipc"] },
    ),
  );
  t.after(() => {
    for (const r of racers) {
      bestEffort(() => { r.kill("SIGKILL"); });
    }
  });
  interface RaceResult { child: typeof racers[number]; type?: string; ok?: boolean; code?: string | null; pid?: number; [key: string]: unknown }
  const results = await new Promise<RaceResult[]>((resolve, reject) => {
    const out: RaceResult[] = [];
    let readyCount = 0;
    for (const r of racers) {
      r.on("message", (rawMsg) => {
        const msg = rawMsg as { type?: string; ok?: boolean; code?: string | null; pid?: number; [key: string]: unknown };
        if (msg.type === "ready") {
          readyCount++;
          if (readyCount === racers.length) {
            for (const target of racers) target.send("go");
          }
        } else if (msg.type === "result") {
          out.push({ child: r, ...msg });
          if (out.length === racers.length) resolve(out);
        }
      });
      r.once("error", reject);
    }
  });
  const winners = results.filter((r) => r.ok);
  const losers = results.filter((r) => !r.ok);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 3);
  assert.ok(losers.every((r) => r.code === "STATE_IN_USE"));
  assert.equal(fs.readFileSync(lockFile, "utf8"), String(must(winners[0]).pid));
  must(winners[0]).child.kill("SIGKILL");
  await new Promise((resolve) => must(winners[0]).child.once("exit", resolve));
  s.lock();
  s.unlock();

  // 6. Symlink, hardlink, permissive mode, oversized lock, and FIFO all fail closed without unlinking targets.
  const target = path.join(dir, "do-not-delete.txt");
  fs.writeFileSync(target, String(dead), { mode: 0o600 });
  fs.symlinkSync(target, lockFile);
  assert.throws(() => { s.lock(); }, (e) => (e as UntypedRecord).code === "STATE_IN_USE");
  assert.equal(fs.existsSync(target), true);
  fs.unlinkSync(lockFile);

  fs.linkSync(target, lockFile);
  assert.throws(() => { s.lock(); }, (e) => (e as UntypedRecord).code === "STATE_IN_USE");
  assert.equal(fs.existsSync(lockFile), true);
  fs.unlinkSync(lockFile);
  fs.unlinkSync(target);

  if (process.platform !== "win32") {
    fs.writeFileSync(lockFile, String(dead), { mode: 0o644 });
    assert.throws(() => { s.lock(); }, (e) => (e as UntypedRecord).code === "STATE_IN_USE");
    assert.equal(fs.existsSync(lockFile), true);
    fs.unlinkSync(lockFile);
  }

  fs.writeFileSync(lockFile, "1".repeat(100), { mode: 0o600 });
  assert.throws(() => { s.lock(); }, (e) => (e as UntypedRecord).code === "STATE_IN_USE");
  assert.equal(fs.existsSync(lockFile), true);
  fs.unlinkSync(lockFile);

  const fifo = spawnSync("mkfifo", ["-m", "0600", lockFile]);
  if (process.platform !== "win32" && fifo.status === 0) {
    const startedAt = Date.now();
    assert.throws(() => { s.lock(); }, (e) => (e as UntypedRecord).code === "STATE_IN_USE");
    assert.ok(Date.now() - startedAt < 1000, "FIFO lock must not block");
    assert.equal(fs.existsSync(lockFile), true);
    fs.unlinkSync(lockFile);
  }

  // 7. Missing or unusable kernel flock helper fails closed (STATE_LOCK_UNAVAILABLE) without PID fallback.
  const noHelper = (new StateStore({
    directory: dir,
    flockHelper: { command: "/nonexistent/flock-binary", args: [] },
  }) as TestStateStore);
  if (process.platform !== "win32") {
    assert.throws(
      () => { noHelper.lock(); },
      (e) => (e as UntypedRecord).code === "STATE_LOCK_UNAVAILABLE" && (e as UntypedRecord).status === 503,
    );
    assert.equal(fs.existsSync(lockFile), false);
    const unsupportedHelper = (new StateStore(asParam<ConstructorParameters<typeof StateStore>[0]>({ directory: dir, flockHelper: false })) as TestStateStore);
    assert.throws(
      () => { unsupportedHelper.lock(); },
      (e) => (e as UntypedRecord).code === "STATE_LOCK_UNAVAILABLE" && (e as UntypedRecord).status === 503,
    );
    assert.equal(fs.existsSync(lockFile), false);
  }

  // 8. Live pre-flock legacy PID-only holder holding runtime.lock open blocks lock(); dead PID or invalid PID content fails closed properly.
  const legacyHolder = spawn(
    process.execPath,
    [
      "-e",
      `
      const fs = require("node:fs");
      const fd = fs.openSync(process.argv[1], "wx", 0o600);
      fs.writeFileSync(fd, String(process.pid));
      process.stdout.write("LEGACY_LOCKED\\n");
      setInterval(() => {}, 10000);
      `,
      lockFile,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => { bestEffort(() => { legacyHolder.kill("SIGKILL"); }); });
  await new Promise<void>((resolve, reject) => {
    let out = "";
    legacyHolder.stdout.on("data", (c: Buffer | string) => {
      out += c.toString("utf8");
      if (out.includes("LEGACY_LOCKED\n")) resolve();
    });
    legacyHolder.once("exit", (code) => { reject(new Error(`legacy holder exited early: ${textValue(code)}`)); });
  });
  if (process.platform !== "win32") {
    assert.throws(() => { s.lock(); }, (e) => (e as UntypedRecord).code === "STATE_IN_USE");
    assert.equal(fs.readFileSync(lockFile, "utf8"), String(legacyHolder.pid));
  }
  legacyHolder.kill("SIGKILL");
  await new Promise((resolve) => legacyHolder.once("exit", resolve));
  s.lock();
  s.unlock();

  for (const badContent of ["", "not-a-pid"]) {
    fs.writeFileSync(lockFile, badContent, { mode: 0o600 });
    assert.throws(() => { s.lock(); }, (e) => (e as UntypedRecord).code === "STATE_IN_USE");
    assert.equal(fs.existsSync(lockFile), true);
    fs.unlinkSync(lockFile);
  }

  // 9. In-lock inode replacement leaves the swapped runtime.lock untouched when unlock() runs.
  s.lock();
  const swapFile = path.join(dir, "runtime.lock.swap");
  fs.writeFileSync(swapFile, "99999", { mode: 0o600 });
  const replacedIno = fs.lstatSync(swapFile).ino;
  assert.notEqual(replacedIno, fs.lstatSync(lockFile).ino);
  fs.renameSync(swapFile, lockFile);
  s.unlock();
  assert.equal(fs.existsSync(lockFile), true);
  assert.equal(fs.lstatSync(lockFile).ino, replacedIno);
  fs.unlinkSync(lockFile);

  // 10. Repeated lock/unlock and failed attempts leak zero file descriptors and enforce O_CLOEXEC.
  const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  const countFds = () => (fs.existsSync(fdDir) ? fs.readdirSync(fdDir).length : null);
  const beforeFds = countFds();
  for (let i = 0; i < 10; i++) {
    s.lock();
    if (i === 0) {
      const heldFd = s.lockFd;
      assert.equal(Number.isInteger(heldFd) && must(heldFd) > 2, true);
      const cloexec = spawnSync(
        process.execPath,
        [
          "-e",
          "try{require('fs').fstatSync(Number(process.argv[1]));process.exit(2)}catch(e){process.exit(e.code==='EBADF'?0:3)}",
          String(heldFd),
        ],
        { stdio: "ignore" },
      );
      assert.equal(cloexec.status, 0, "dirFd must have O_CLOEXEC and not leak into child processes");
    }
    assert.throws(() => { other.lock(); }, (e) => (e as UntypedRecord).code === "STATE_IN_USE");
    if (process.platform !== "win32") assert.throws(() => { noHelper.lock(); }, (e) => (e as UntypedRecord).code === "STATE_LOCK_UNAVAILABLE");
    s.unlock();
  }
  const afterFds = countFds();
  if (beforeFds !== null) assert.equal(afterFds, beforeFds);
});
