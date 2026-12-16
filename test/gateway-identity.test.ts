import test from "node:test";
import assert from "node:assert/strict";
import { identifyGoogleAccount } from "../src/gateway/oauth-identity.ts";
import { startLoopbackLogin } from "../native-wire/oauth-loopback.ts";
import { fixture } from "./gateway-fixture.ts";
import type { UntypedRecord, ApiErrorBody, AccountsBody, OverviewBody } from "./gateway-fixture-types.ts";
import { must, parseJson, responseJson, runAsync, textValue } from './strict-helpers.ts';
interface LoginStartBody { flowId: string; authorizationUrl: string; [key: string]: unknown }
// 输入：网关登录响应；输出：登录流程字段；预期：通过严格 JSON 边界读取。
async function loginFlow(res: Response): Promise<LoginStartBody> {
  return responseJson<LoginStartBody>(res);
}
const identity = {
  email: "verified@example.invalid",
  sub: "synthetic-subject",
  email_verified: true,
};
const tick = () => new Promise((r) => setImmediate(r));

void test("identity uses fixed TLS endpoint, bearer, no redirects and verified email only", async () => {
  const result = await identifyGoogleAccount(
    { accessToken: "SYNTHETIC" },
    {
      fetchImpl: (url, options) => runAsync(() => {
        assert.equal(url, "https://www.googleapis.com/oauth2/v3/userinfo");
        assert.equal(options.headers.Authorization, "Bearer SYNTHETIC");
        assert.equal(options.redirect, "error");
        assert.ok(options.signal);
        return Response.json(identity);
      }),
    },
  );
  assert.deepEqual(result, { email: identity.email, subject: identity.sub });
  for (const data of [
    { ...identity, email_verified: false },
    { ...identity, sub: "bad\nsubject" },
    { ...identity, email: "not-email" },
  ]) {
    await assert.rejects(
      identifyGoogleAccount(
        { accessToken: "SYNTHETIC" },
        { fetchImpl: () => runAsync(() => Response.json(data)) },
      ),
      (e) => (e as UntypedRecord).code === "GOOGLE_VERIFIED_EMAIL_REQUIRED",
    );
  }
});
void test("identity bounds data, hides upstream errors and performs no retries", async () => {
  for (const response of [
    new Response("PRIVATE", { status: 403 }),
    new Response("x".repeat(32769)),
    new Response("PRIVATE_INVALID_JSON"),
  ]) {
    let calls = 0;
    await assert.rejects(
      identifyGoogleAccount(
        { accessToken: "SYNTHETIC" },
        {
          fetchImpl: () => runAsync(() => {
            calls++;
            return response;
          }),
        },
      ),
      (e) =>
        (e as UntypedRecord).code === "GOOGLE_IDENTITY_UNAVAILABLE" &&
        !(e as { message: string }).message.includes("PRIVATE"),
    );
    assert.equal(calls, 1);
  }
});
void test("one-click HTTP login uses verified email, reconnects subject and never exposes subject/tokens", async (t) => {
  const f = await fixture({ accountCount: 0 });
  t.after(() => f.close());
  let resolve: ((value: { accessToken: string; refreshToken: string }) => void) | undefined;
  f.app.accounts.login = () => runAsync(() => ({
    authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic",
    done: new Promise<{ accessToken: string; refreshToken: string }>((r) => { resolve = r; }),
    close() {},
  }));
  f.app.accounts.identify = () => runAsync(() => ({
    email: identity.email,
    subject: identity.sub,
  }));
  for (let i = 0; i < 2; i++) {
    const response = await f.admin("accounts/login", {
      method: "POST",
      body: {},
    });
    assert.equal(response.status, 201);
    const flow = await loginFlow(response);
    must(resolve)({
      accessToken: "SYNTHETIC_ACCESS",
      refreshToken: "SYNTHETIC_REFRESH",
    });
    await tick();
    assert.equal(f.app.accounts.flow(flow.flowId).status, "completed");
    assert.equal(f.store.data.accounts.length, 1);
  }
  const list = await responseJson<AccountsBody>(await f.admin("accounts"));
  assert.equal(must(list.accounts[0]).label, identity.email);
  assert.doesNotMatch(
    JSON.stringify(list),
    /synthetic-subject|SYNTHETIC_ACCESS|SYNTHETIC_REFRESH/,
  );
  assert.equal(f.seen.length, 0);
});
void test("cancel during asynchronous identity lookup prevents account save", async (t) => {
  const f = await fixture({ accountCount: 0 });
  t.after(() => f.close());
  let identify: ((value: { email: string; subject: string }) => void) | undefined;
  f.app.accounts.login = () => runAsync(() => ({
    authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic",
    done: Promise.resolve({
      accessToken: "SYNTHETIC",
      refreshToken: "SYNTHETIC",
    }),
    close() {},
  }));
  f.app.accounts.identify = () => new Promise<{ email: string; subject: string }>((r) => { identify = r; });
  const flow = await f.app.accounts.beginLogin();
  await tick();
  f.app.accounts.cancelFlow(flow.flowId);
  must(identify)({ email: identity.email, subject: identity.sub });
  await tick();
  assert.equal(f.app.accounts.flow(flow.flowId).status, "cancelled");
  assert.equal(f.store.data.accounts.length, 0);
});
void test("identity failure is safe; backfill retains accounts and rejects duplicate subjects", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const response = await f.admin("accounts/acc-0/identity", {
    method: "POST",
    body: {},
  });
  assert.equal(response.status, 200);
  assert.equal(must(f.store.data.accounts[0]).label, "synthetic@example.invalid");
  assert.equal(
    (await f.admin("accounts/acc-1/identity", { method: "POST", body: {} }))
      .status,
    409,
  );
  assert.equal(f.store.data.accounts.length, 2);
  f.app.accounts.identify = () => runAsync(() => {
    throw Error("PRIVATE");
  });
  f.app.accounts.login = () => runAsync(() => ({
    authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic",
    done: Promise.resolve({
      accessToken: "SYNTHETIC",
      refreshToken: "SYNTHETIC",
    }),
    close() {},
  }));
  const flow = await f.app.accounts.beginLogin();
  await tick();
  assert.equal(f.app.accounts.flow(flow.flowId).status, "failed");
  assert.doesNotMatch(
    JSON.stringify(f.app.accounts.flow(flow.flowId)),
    /PRIVATE/,
  );
  assert.equal(f.store.data.accounts.length, 2);
});

void test("targeted reconnect rejects mismatched Google subject, preserves disabled/custom label, and works at 64-account limit", async (t) => {
  const f = await fixture({ accountCount: 0 });
  t.after(() => f.close());
  // Seed 64 accounts, with acc_target disabled, custom-renamed, and auth_error
  for (let i = 0; i < 64; i++) {
    f.store.data.accounts.push({
      id: i === 0 ? "acc_target" : `acc_seed_${textValue(i)}`,
      label: i === 0 ? "Custom Work Label" : `seed-${textValue(i)}@example.invalid`,
      googleSubject: i === 0 ? "sub-target" : `sub-seed-${textValue(i)}`,
      enabled: i !== 0,
      status: i === 0 ? "auth_error" : "ready",
      refreshToken: `old-refresh-${textValue(i)}`,
      createdAt: Date.now(),
    });
  }
  f.store.save();

  let nextIdentity = { email: "wrong@example.invalid", subject: "sub-wrong" };
  let termsCalled = 0;
  f.app.accounts.acceptTerms = () => runAsync(() => { termsCalled++; });
  f.app.accounts.login = () => runAsync(() => ({
    authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic",
    done: Promise.resolve({ accessToken: "NEW_ACCESS", refreshToken: "NEW_REFRESH" }),
    close() {},
  }));
  f.app.accounts.identify = () => runAsync(() => nextIdentity);

  // 1. Targeted reconnect with wrong Google subject fails closed (OAUTH_ACCOUNT_MISMATCH), writes nothing, and runs no terms acceptance.
  const mismatchRes = await f.admin("accounts/login", {
    method: "POST",
    body: { accountId: "acc_target", acceptTerms: true },
  });
  assert.equal(mismatchRes.status, 201);
  const mismatchFlow = await loginFlow(mismatchRes);
  await tick();
  const mismatchStatus = f.app.accounts.flow(mismatchFlow.flowId);
  assert.equal(mismatchStatus.status, "failed");
  assert.equal(mismatchStatus.errorCode, "OAUTH_ACCOUNT_MISMATCH");
  assert.equal(termsCalled, 0);
  assert.equal(f.store.data.accounts.length, 64);
  assert.equal(must(f.store.data.accounts[0]).status, "auth_error");
  assert.equal(must(f.store.data.accounts[0]).refreshToken, "old-refresh-0");

  // 2. Targeted reconnect with matching subject succeeds even at 64 accounts, preserving enabled=false and custom label.
  nextIdentity = { email: "target-original@example.invalid", subject: "sub-target" };
  const okRes = await f.admin("accounts/login", {
    method: "POST",
    body: { accountId: "acc_target", acceptTerms: false },
  });
  assert.equal(okRes.status, 201);
  const okFlow = await loginFlow(okRes);
  await tick();
  assert.equal(f.app.accounts.flow(okFlow.flowId).status, "completed");
  assert.equal(f.store.data.accounts.length, 64);
  assert.equal(must(f.store.data.accounts[0]).status, "ready");
  assert.equal(must(f.store.data.accounts[0]).enabled, false);
  assert.equal(must(f.store.data.accounts[0]).label, "Custom Work Label");
  assert.equal(must(f.store.data.accounts[0]).refreshToken, "NEW_REFRESH");

  // 3. Adding a 65th brand-new account (no accountId, new subject) still fails with ACCOUNT_LIMIT.
  nextIdentity = { email: "brand-new-65@example.invalid", subject: "sub-new-65" };
  const limitRes = await f.admin("accounts/login", {
    method: "POST",
    body: { acceptTerms: false },
  });
  assert.equal(limitRes.status, 201);
  const limitFlow = await loginFlow(limitRes);
  await tick();
  const limitStatus = f.app.accounts.flow(limitFlow.flowId);
  assert.equal(limitStatus.status, "failed");
  assert.equal(limitStatus.errorCode, "ACCOUNT_LIMIT");
  assert.equal(f.store.data.accounts.length, 64);
});

void test("manual OAuth callback completes remote sign-in, preserves flow on typos, and leaks zero secrets", async (t) => {
  const f = await fixture({ accountCount: 0 });
  t.after(() => f.close());
  let tokenCalls = 0;
  f.app.accounts.login = (cfg) =>
    startLoopbackLogin(
      { ...cfg, clientId: "1234567890-synthetic.apps.googleusercontent.com", port: 0 },
      {
        fetchImpl: () => runAsync(() => {
          tokenCalls++;
          return Response.json({
            access_token: "SYNTHETIC_MANUAL_ACCESS",
            refresh_token: "SYNTHETIC_MANUAL_REFRESH",
            expires_in: 3600,
          });
        }),
      },
    );
  f.app.accounts.identify = () => runAsync(() => ({
    email: "remote-user@example.invalid",
    subject: "sub-remote-1",
  }));

  const startRes = await f.admin("accounts/login", { method: "POST", body: {} });
  assert.equal(startRes.status, 201);
  const flow = await loginFlow(startRes);
  const realState = new URL(flow.authorizationUrl).searchParams.get("state");
  assert.ok(realState);

  // Unknown extra JSON key must fail with 400 INVALID_CALLBACK_URL and never echo key name.
  const extraKeyRes = await f.admin(`accounts/login/${flow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: `?state=${realState}&code=x`, SECRET_EXTRA_KEY: "1" },
  });
  assert.equal(extraKeyRes.status, 400);
  const extraKeyText = await extraKeyRes.text();
  assert.match(extraKeyText, /INVALID_CALLBACK_URL/);
  assert.doesNotMatch(extraKeyText, /SECRET_EXTRA_KEY/);
  assert.equal(parseJson<ApiErrorBody>(extraKeyText).error.param, null);

  // Malformed callback URL and missing code keep the flow pending.
  for (const badInput of ["http://[invalid", `?state=${realState}`]) {
    const badUrlRes = await f.admin(`accounts/login/${flow.flowId}/callback`, {
      method: "POST",
      body: { callbackUrl: badInput },
    });
    assert.equal(badUrlRes.status, 400);
    assert.equal(((await badUrlRes.json()) as ApiErrorBody).error.code, "INVALID_CALLBACK_URL");
    assert.equal(f.app.accounts.flow(flow.flowId).status, "pending");
  }

  // Wrong state keeps the flow pending and never echoes the code.
  const badStateRes = await f.admin(`accounts/login/${flow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: "http://localhost:12345/?state=wrong-state&code=SECRET_WRONG_CODE" },
  });
  assert.equal(badStateRes.status, 400);
  const badStateText = await badStateRes.text();
  assert.match(badStateText, /INVALID_LOGIN_STATE/);
  assert.doesNotMatch(badStateText, /SECRET_WRONG_CODE|wrong-state/);
  assert.equal(f.app.accounts.flow(flow.flowId).status, "pending");
  assert.equal(tokenCalls, 0);

  // Valid query-only paste completes the flow and returns zero tokens/emails/codes.
  const okRes = await f.admin(`accounts/login/${flow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: `?state=${realState}&code=SECRET_VALID_CODE` },
  });
  assert.equal(okRes.status, 200);
  const okText = await okRes.text();
  const okBody = parseJson<{ ok: boolean }>(okText);
  assert.equal(okBody.ok, true);
  assert.doesNotMatch(
    okText,
    /SYNTHETIC_MANUAL_ACCESS|SYNTHETIC_MANUAL_REFRESH|SECRET_VALID_CODE|remote-user@example\.invalid|sub-remote-1/,
  );
  assert.equal(tokenCalls, 1);

  for (let i = 0; i < 20 && f.app.accounts.flow(flow.flowId).status === "pending"; i++) {
    await tick();
  }
  assert.equal(f.app.accounts.flow(flow.flowId).status, "completed");
  assert.equal(f.store.data.accounts.length, 1);
  assert.equal(must(f.store.data.accounts[0]).label, "remote-user@example.invalid");

  // Duplicate paste after completion fails cleanly without re-exchanging tokens.
  const dupRes = await f.admin(`accounts/login/${flow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: `?state=${realState}&code=SECRET_VALID_CODE` },
  });
  assert.equal(dupRes.status, 409);
  assert.equal(tokenCalls, 1);

  // Overview audit trail & diagnostics record sanitized event with zero tokens or callback URLs.
  const overview = await responseJson<OverviewBody>(await f.admin("overview"));
  const auditEntry = must(must(overview.audit).find((e) => e.action === "account.login.callback"));
  assert.ok(auditEntry);
  assert.equal(auditEntry.target, null);
  const diagText = await (await f.admin("diagnostics")).text();
  const auditText = JSON.stringify(overview.audit);
  for (const text of [diagText, auditText]) {
    assert.doesNotMatch(
      text,
      /SYNTHETIC_MANUAL_ACCESS|SYNTHETIC_MANUAL_REFRESH|SECRET_VALID_CODE|SECRET_WRONG_CODE/,
    );
  }
});

void test("manual OAuth callback normalizes decline, token failure, loopback race, expiry, cancel, missing handler, and CSRF", async (t) => {
  const f = await fixture({ accountCount: 0 });
  t.after(() => f.close());
  let nextFetch: (url: string | URL | Request, options?: RequestInit) => Promise<Response> = () =>
    runAsync(() => Response.json({
      access_token: "SYNTHETIC_RACE_ACCESS",
      refresh_token: "SYNTHETIC_RACE_REFRESH",
      expires_in: 3600,
    }));
  f.app.accounts.login = (cfg) =>
    startLoopbackLogin(
      { ...cfg, clientId: "1234567890-synthetic.apps.googleusercontent.com", port: 0 },
      { fetchImpl: (url: string | URL | Request, options?: RequestInit) => nextFetch(url, options) },
    );
  f.app.accounts.identify = () => runAsync(() => ({
    email: "race@example.invalid",
    subject: "sub-race-1",
  }));

  // 1. Unknown flow -> 404 LOGIN_NOT_FOUND
  const missingRes = await f.admin("accounts/login/00000000-0000-0000-0000-000000000000/callback", {
    method: "POST",
    body: { callbackUrl: "?state=a&code=b" },
  });
  assert.equal(missingRes.status, 404);
  assert.equal(((await missingRes.json()) as ApiErrorBody).error.code, "LOGIN_NOT_FOUND");

  // 2. ?error=access_denied -> 400 LOGIN_DECLINED on POST and LOGIN_DECLINED on GET poll
  const declFlow = await responseJson<LoginStartBody>(await f.admin("accounts/login", { method: "POST", body: {} }));
  const declState = new URL(declFlow.authorizationUrl).searchParams.get("state");
  const declRes = await f.admin(`accounts/login/${declFlow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: `http://localhost:12345/?state=${textValue(declState)}&error=access_denied` },
  });
  assert.equal(declRes.status, 400);
  assert.equal(((await declRes.json()) as ApiErrorBody).error.code, "LOGIN_DECLINED");
  await tick();
  assert.equal(f.app.accounts.flow(declFlow.flowId).status, "failed");
  assert.equal(f.app.accounts.flow(declFlow.flowId).errorCode, "LOGIN_DECLINED");

  // 3. Upstream invalid_grant (lowercase code, no .status) -> 502 OAUTH_LOGIN_FAILED (never 500)
  nextFetch = () =>
    runAsync(() => Response.json({ error: "invalid_grant", error_description: "SECRET_UPSTREAM_MSG" }, { status: 400 }));
  const failFlow = await responseJson<LoginStartBody>(await f.admin("accounts/login", { method: "POST", body: {} }));
  const failState = new URL(failFlow.authorizationUrl).searchParams.get("state");
  const failRes = await f.admin(`accounts/login/${failFlow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: `?state=${textValue(failState)}&code=bad-grant` },
  });
  assert.equal(failRes.status, 502);
  const failText = await failRes.text();
  assert.match(failText, /OAUTH_LOGIN_FAILED/);
  assert.doesNotMatch(failText, /SECRET_UPSTREAM_MSG|invalid_grant/);
  await tick();
  assert.equal(f.app.accounts.flow(failFlow.flowId).status, "failed");
  assert.equal(f.app.accounts.flow(failFlow.flowId).errorCode, "OAUTH_LOGIN_FAILED");

  // 4. Expired flow -> 409 OAUTH_FLOW_EXPIRED and GET poll shows OAUTH_EXPIRED
  const expFlow = await responseJson<LoginStartBody>(await f.admin("accounts/login", { method: "POST", body: {} }));
  const expState = new URL(expFlow.authorizationUrl).searchParams.get("state");
  must(f.app.accounts.flows.get(expFlow.flowId)).expiresAt = Date.now() - 1;
  const expRes = await f.admin(`accounts/login/${expFlow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: `?state=${textValue(expState)}&code=late` },
  });
  assert.equal(expRes.status, 409);
  assert.equal(((await expRes.json()) as ApiErrorBody).error.code, "OAUTH_FLOW_EXPIRED");
  assert.equal(f.app.accounts.flow(expFlow.flowId).status, "failed");
  assert.equal(f.app.accounts.flow(expFlow.flowId).errorCode, "OAUTH_EXPIRED");

  // 5. Cancel mid-exchange (after token exchange has deterministically started) -> 409 OAUTH_FLOW_NOT_PENDING (never 500)
  let notifyCancelExchangeStarted: (() => void) | undefined;
  const cancelExchangeStarted = new Promise<void>((resolve) => { notifyCancelExchangeStarted = () => { resolve(undefined); }; });
  nextFetch = (_url: string | URL | Request, opts?: RequestInit) => {
    notifyCancelExchangeStarted?.();
    return new Promise((_, reject) => {
      opts?.signal?.addEventListener("abort", () => { reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
    });
  };
  const cancelFlow = await responseJson<LoginStartBody>(await f.admin("accounts/login", { method: "POST", body: {} }));
  const cancelState = new URL(cancelFlow.authorizationUrl).searchParams.get("state");
  const pendingPost = f.admin(`accounts/login/${cancelFlow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: `?state=${textValue(cancelState)}&code=mid-cancel` },
  });
  await cancelExchangeStarted;
  const delRes = await f.admin(`accounts/login/${cancelFlow.flowId}`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  const cancelPostRes = await pendingPost;
  assert.equal(cancelPostRes.status, 409);
  assert.equal(((await cancelPostRes.json()) as ApiErrorBody).error.code, "OAUTH_FLOW_NOT_PENDING");
  assert.equal(f.store.data.accounts.length, 0);

  // 6. True in-flight loopback vs manual POST race -> token endpoint called once; manual POST returns 409 LOGIN_ALREADY_USED
  let raceTokenCalls = 0;
  let notifyRaceStarted: (() => void) | undefined, releaseRaceToken: (() => void) | undefined;
  const raceExchangeStarted = new Promise<void>((resolve) => { notifyRaceStarted = () => { resolve(undefined); }; });
  const raceTokenGate = new Promise<void>((resolve) => { releaseRaceToken = () => { resolve(undefined); }; });
  nextFetch = async () => {
    raceTokenCalls++;
    notifyRaceStarted?.();
    await raceTokenGate;
    return Response.json({
      access_token: "SYNTHETIC_RACE_ACCESS",
      refresh_token: "SYNTHETIC_RACE_REFRESH",
      expires_in: 3600,
    });
  };
  const raceFlow = await responseJson<LoginStartBody>(await f.admin("accounts/login", { method: "POST", body: {} }));
  const raceAuthUrl = new URL(raceFlow.authorizationUrl);
  const raceRedirect = raceAuthUrl.searchParams.get("redirect_uri");
  const raceState = raceAuthUrl.searchParams.get("state");
  const loopbackPromise = fetch(`${textValue(raceRedirect)}?state=${encodeURIComponent(must(raceState))}&code=loopback-code`);
  await raceExchangeStarted;
  const concurrentManualRes = await f.admin(`accounts/login/${raceFlow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: `?state=${textValue(raceState)}&code=loopback-code` },
  });
  assert.equal(concurrentManualRes.status, 409);
  assert.equal(((await concurrentManualRes.json()) as ApiErrorBody).error.code, "LOGIN_ALREADY_USED");
  releaseRaceToken?.();
  const loopbackRes = await loopbackPromise;
  assert.equal(loopbackRes.status, 200);
  assert.equal(raceTokenCalls, 1);

  // 7. Missing CSRF header rejected with 403
  const noCsrfRes = await fetch(`${f.base}/admin/api/accounts/login/${raceFlow.flowId}/callback`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: f.base, cookie: must(f.cookie) },
    body: JSON.stringify({ callbackUrl: "?state=a&code=b" }),
  });
  assert.equal(noCsrfRes.status, 403);

  // 8. Stub login without completeCallbackUrl -> 503 OAUTH_LISTENER_UNAVAILABLE
  f.app.accounts.login = () => runAsync(() => ({
    authorizationUrl: "https://accounts.google.com/o/oauth2/auth?stub",
    done: new Promise(() => {}),
    close() {},
  }));
  const stubFlow = await responseJson<LoginStartBody>(await f.admin("accounts/login", { method: "POST", body: {} }));
  const stubRes = await f.admin(`accounts/login/${stubFlow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: "?state=x&code=y" },
  });
  assert.equal(stubRes.status, 503);
  assert.equal(((await stubRes.json()) as ApiErrorBody).error.code, "OAUTH_LISTENER_UNAVAILABLE");
  await f.admin(`accounts/login/${stubFlow.flowId}`, { method: "DELETE" });
});

void test("manual OAuth callback preserves acceptTerms and targeted reconnect mismatch checks", async (t) => {
  const f = await fixture({ accountCount: 0 });
  t.after(() => f.close());
  let nextIdentity = { email: "terms-user@example.invalid", subject: "sub-terms-1" };
  f.app.accounts.login = (cfg) =>
    startLoopbackLogin(
      { ...cfg, clientId: "1234567890-synthetic.apps.googleusercontent.com", port: 0 },
      {
        fetchImpl: () =>
          runAsync(() => Response.json({
            access_token: "SYNTHETIC_TERMS_ACCESS",
            refresh_token: "SYNTHETIC_TERMS_REFRESH",
            expires_in: 3600,
          })),
      },
    );
  f.app.accounts.identify = () => runAsync(() => nextIdentity);
  f.app.accounts.termsAccept = () => runAsync(() => ({
    status: "accepted",
    acceptedAt: new Date().toISOString(),
    version: 1,
    legacyVersion: null,
  }));

  // 1. acceptTerms=true completes via manual callback
  const termsFlow = await responseJson<LoginStartBody>(await f.admin("accounts/login", { method: "POST", body: { acceptTerms: true } }));
  const termsState = new URL(termsFlow.authorizationUrl).searchParams.get("state");
  const termsRes = await f.admin(`accounts/login/${termsFlow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: `?state=${textValue(termsState)}&code=terms-code` },
  });
  assert.equal(termsRes.status, 200);
  for (let i = 0; i < 30 && f.app.accounts.flow(termsFlow.flowId).status === "pending"; i++) {
    await tick();
  }
  const doneTerms = f.app.accounts.flow(termsFlow.flowId);
  assert.equal(doneTerms.status, "completed");
  assert.equal(doneTerms.termsStatus, "accepted");
  const savedAccountId = must(f.store.data.accounts[0]).id;

  // 2. Targeted reconnect with mismatched subject still rejects via manual callback
  nextIdentity = { email: "wrong-person@example.invalid", subject: "sub-different" };
  const reconFlow = await responseJson<LoginStartBody>(await f.admin("accounts/login", {
    method: "POST",
    body: { accountId: savedAccountId, acceptTerms: false },
  }));
  const reconState = new URL(reconFlow.authorizationUrl).searchParams.get("state");
  const reconRes = await f.admin(`accounts/login/${reconFlow.flowId}/callback`, {
    method: "POST",
    body: { callbackUrl: `?state=${textValue(reconState)}&code=wrong-acct` },
  });
  assert.equal(reconRes.status, 200);
  for (let i = 0; i < 30 && f.app.accounts.flow(reconFlow.flowId).status === "pending"; i++) {
    await tick();
  }
  const failedRecon = f.app.accounts.flow(reconFlow.flowId);
  assert.equal(failedRecon.status, "failed");
  assert.equal(failedRecon.errorCode, "OAUTH_ACCOUNT_MISMATCH");
  assert.equal(f.store.data.accounts.length, 1);
  assert.equal(must(f.store.data.accounts[0]).googleSubject, "sub-terms-1");
});
