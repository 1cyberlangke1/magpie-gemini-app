/// <reference lib="dom" />
import { test, expect, type Page } from "@playwright/test";
import { fixture, PASSWORD } from "../gateway-fixture.ts";
import { asGatewayFixture, type GatewayFixture } from "./fixture-types.ts";
import type { AccountsBody, ApiErrorBody } from "../gateway-fixture-types.ts";
import fs from "node:fs/promises";
import { asyncFromSync, must, parseJson, responseJson, runAsync, textValue, throwingAsyncIterable } from '../strict-helpers.ts';
let f: GatewayFixture;
let errors: string[] = [];
test.beforeEach(async ({ page, context }) => {
  // Legacy explicit-action safety tests opt out; daily-admin.spec proves default auto.
  await context.addInitScript(() => { localStorage.setItem('gemini_quota_auto', 'false'); });
  // Fulfill the first popup navigation locally: never connect to Google or inspect its pages.
  await context.route("https://accounts.google.com/**", route => route.fulfill({
    status: 200, contentType: "text/html", body: "<!doctype html><title>Synthetic OAuth fixture</title><p>Synthetic sign-in window. No Google connection.</p>",
  }));
  f = asGatewayFixture(await fixture());
  errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
});
test.afterEach(async () => {
  await f.close();
  expect(errors).toEqual([]);
});
async function login(page: Page) {
  await page.goto(f.base + "/admin");
  await expect(page).toHaveURL(/\/admin\/$/);
  await page.locator("#admin-password").fill(PASSWORD);
  await page.locator("#login-submit").click();
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
}
async function route(page: Page, name: string) {
  await page.evaluate((n: string) => { location.hash = n; }, name);
  await expect(page.locator(`[data-page="${name}"]`)).toBeVisible();
  await expect(page.locator('[data-page]')).toHaveAttribute('aria-busy', 'false');
}
function syntheticOAuth() {
  let complete!: (value: { accessToken: string; refreshToken: string; expiresInSeconds: number; email: string; subject: string }) => void;
  let rejectLogin!: (error: unknown) => void;
  f.app.accounts.identify = () => runAsync(() => ({ email: "synthetic@example.invalid", subject: "synthetic-subject" }));
  f.app.accounts.login = () => runAsync(() => ({
    authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic=1",
    done: new Promise<{ accessToken: string; refreshToken: string; expiresInSeconds: number; email: string; subject: string }>((resolve, reject) => { complete = resolve; rejectLogin = reject; }),
    close() { rejectLogin(Error("synthetic cancellation")); },
  }));
  return {
    complete: () => { complete({ accessToken: "synthetic-new-access", refreshToken: "synthetic-new-refresh", expiresInSeconds: 3600, email: "synthetic@example.invalid", subject: "synthetic-subject" }); },
    fail: () => { rejectLogin(Object.assign(Error("synthetic failed sign-in"), { code: "OAUTH_REJECTED" })); },
  };
}
async function oneClickOAuth(page: Page) {
  await page.evaluate(() => {
    const original = window.open.bind(window);
    window.open = function (...args: [url?: string | URL, target?: string, features?: string]) {
      window.__signInOpenArgs = args;
      return original(...args);
    };
  });
  const popupPromise = page.waitForEvent("popup");
  const begin = page.waitForRequest(r => r.url() === f.base + "/admin/api/accounts/login" && r.method() === "POST");
  await page.locator("#add-account").click();
  const popup = await popupPromise;
  expect(await page.evaluate(() => window.__signInOpenArgs)).toEqual(['about:blank', '_blank']);
  expect(page.context().pages()).toContain(popup);
  expect((await begin).postDataJSON()).toEqual({ acceptTerms: false });
  await expect(popup).toHaveURL(/^https:\/\/accounts\.google\.com\//);
  await expect(page.locator("#oauth-waiting")).toBeVisible();
  await expect(page.locator("#dialog-label")).toHaveCount(0);
  await expect(page.locator("#dialog-confirm")).toHaveCount(0);
  await expect(page.locator("#oauth-open")).toHaveCount(0); // no normal second click
  return popup;
}

test("one-click Google sign-in requests a new tab, cancels cleanly and shows verified email only after completion", async ({ page }) => {
  const oauth = syntheticOAuth();
  await login(page); await route(page, "accounts");
  await expect(page.locator("#add-account")).toHaveText("Google sign-in");
  let statusReads = 0;
  page.on("request", r => { if (/\/admin\/api\/accounts\/login\//.test(r.url()) && r.method() === "GET") statusReads++; });
  const cancelledPopup = await oneClickOAuth(page);
  expect(f.store.data.accounts).toHaveLength(2);
  await expect(page.locator("main")).not.toContainText("synthetic@example.invalid");
  await page.locator("#dialog-cancel").click();
  await expect.poll(() => [...f.app.accounts.flows.values()][0]?.status).toBe("cancelled");
  await expect.poll(() => cancelledPopup.isClosed()).toBe(true);
  const cancelledReads = statusReads;
  await page.waitForTimeout(1200);
  expect(statusReads).toBe(cancelledReads);
  const completedPopup = await oneClickOAuth(page);
  expect(f.store.data.accounts).toHaveLength(2);
  oauth.complete();
  await expect.poll(() => f.store.data.accounts.length).toBe(3);
  await expect(page.locator("#action-dialog")).not.toBeVisible();
  await expect.poll(() => completedPopup.isClosed()).toBe(true);
  await expect(page.locator("#accounts-results")).toContainText("synthetic@example.invalid");
  expect(must(f.store.data.accounts.at(-1)).label).toBe("synthetic@example.invalid");
  // Manual rename remains available after automatic identity labelling.
  const createdId = must(f.store.data.accounts.at(-1)).id;
  await page.locator(`[data-account-card="${createdId}"] [data-action="open-drawer"]`).click();
  await expect(page.locator('#account-drawer')).toBeVisible();
  await page.locator(`#account-drawer [data-action="rename-account"][data-id="${createdId}"]`).click();
  await expect(page.locator("#dialog-label")).toHaveValue("synthetic@example.invalid");
  await page.locator("#dialog-cancel").click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();
  expect(f.seen.length).toBe(0);
});

test("blocked OAuth popup exposes fallback only and still completes automatically", async ({ page }) => {
  const oauth = syntheticOAuth();
  await login(page); await route(page, "accounts");
  await page.evaluate(() => { window.open = () => null; });
  await page.locator("#add-account").click();
  await expect(page.locator("#oauth-open")).toBeVisible();
  await expect(page.locator("#oauth-open")).toHaveAttribute("href", /^https:\/\/accounts\.google\.com\//);
  await expect(page.locator("#action-dialog")).toContainText("could not open");
  await expect(page.locator("#dialog-label")).toHaveCount(0);
  const fallbackPopup = page.waitForEvent('popup');
  await page.locator('#oauth-open').click();
  const fallback = await fallbackPopup;
  await expect(fallback).toHaveURL(/^https:\/\/accounts\.google\.com\//);
  oauth.complete();
  await expect(page.locator("#action-dialog")).not.toBeVisible();
  await expect(page.locator("#accounts-results")).toContainText("synthetic@example.invalid");
  expect(f.seen.length).toBe(0);
});

test("OAuth failure and expiry are recoverable and do not invent account success", async ({ page }) => {
  const oauth = syntheticOAuth();
  await login(page); await route(page, "accounts");
  const failedPopup = await oneClickOAuth(page);
  oauth.fail();
  await expect(page.locator("#oauth-error")).toBeVisible();
  await expect(page.locator("#dialog-description")).toContainText("did not complete");
  await expect.poll(() => failedPopup.isClosed()).toBe(true);
  expect(f.store.data.accounts).toHaveLength(2);
  await expect(page.locator("#oauth-retry")).toBeEnabled();
  await page.locator("#dialog-cancel").click();
  const expiredPopup = await oneClickOAuth(page);
  must([...f.app.accounts.flows.values()].at(-1)).expiresAt = Date.now() - 1;
  await expect(page.locator("#dialog-description")).toContainText("expired");
  await expect.poll(() => expiredPopup.isClosed()).toBe(true);
  await expect(page.locator("#oauth-retry")).toBeEnabled();
  expect(f.store.data.accounts).toHaveLength(2);
  expect(f.seen.length).toBe(0);
});

test("cancelling while OAuth POST is pending retires the eventual flow without navigating Google", async ({ page }) => {
  syntheticOAuth(); await login(page); await route(page, "accounts");
  let release!: () => void; const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/admin/api/accounts/login", async route => { await ready; await route.continue(); });
  const popupPromise = page.waitForEvent("popup");
  await page.locator("#add-account").click(); const popup = await popupPromise;
  await page.locator("#dialog-cancel").click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  release();
  await expect.poll(() => [...f.app.accounts.flows.values()][0]?.status).toBe("cancelled");
  expect(f.store.data.accounts).toHaveLength(2);
  await expect(page.locator("#action-dialog")).not.toBeVisible();
  expect(f.seen.length).toBe(0);
});

test("remote manual OAuth callback paste recovers from bad state and completes sign-in", async ({ page }) => {
  let resolveDone!: (value: { accessToken: string; refreshToken: string; expiresInSeconds: number }) => void;
  let rejectDone!: (error: unknown) => void;
  let used = false;
  f.app.accounts.identify = () => runAsync(() => ({ email: "remote-manual@example.invalid", subject: "remote-manual-subject" }));
  f.app.accounts.login = () => Promise.resolve({
    authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic=manual&state=valid-state",
    done: new Promise<{ accessToken: string; refreshToken: string; expiresInSeconds: number }>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; }),
    close() { used = true; rejectDone(Error("synthetic cancellation")); },
    completeCallbackUrl(rawInput: string) { return runAsync(() => {
      if (used) throw Object.assign(Error("already used"), { code: "LOGIN_ALREADY_USED" });
      const trimmed = rawInput.trim();
      const parsed = trimmed.startsWith("http://") || trimmed.startsWith("https://")
        ? new URL(trimmed)
        : new URL(trimmed.startsWith("?") ? trimmed : `?${trimmed}`, "http://127.0.0.1");
      if (parsed.searchParams.get("state") !== "valid-state") {
        throw Object.assign(Error("bad state"), { code: "INVALID_LOGIN_STATE" });
      }
      if (!parsed.searchParams.get("code")) {
        throw Object.assign(Error("missing code"), { code: "INVALID_CALLBACK_URL" });
      }
      used = true;
      const tokens = { accessToken: "synthetic-manual-access", refreshToken: "synthetic-manual-refresh", expiresInSeconds: 3600 };
      resolveDone(tokens);
      return tokens;
    }); },
  });
  await login(page); await route(page, "accounts");
  const popup = await oneClickOAuth(page);
  await expect(page.locator("#oauth-manual-callback")).toBeVisible();
  await expect(page.locator("#oauth-manual-callback")).not.toHaveAttribute("open", "");
  await page.locator("#oauth-manual-callback > summary").click();
  await expect(page.locator("#oauth-callback-url")).toBeVisible();
  await expect(page.locator("#oauth-callback-url")).toBeEnabled();
  await expect(page.locator("#oauth-callback-submit")).toBeEnabled();

  // Bad state submitted with Enter keeps dialog open and shows inline error.
  await page.locator("#oauth-callback-url").fill("http://localhost:54321/?state=wrong&code=abc");
  await page.locator("#oauth-callback-url").press("Enter");
  await expect(page.locator("#oauth-callback-feedback")).toContainText("INVALID_LOGIN_STATE");
  await expect(page.locator("#oauth-waiting")).toBeVisible();
  await expect(page.locator("#oauth-callback-url")).toBeEnabled();

  // Valid query-only paste completes the flow and adds the account.
  await page.locator("#oauth-callback-url").fill("?state=valid-state&code=valid-code");
  await page.locator("#oauth-callback-submit").click();
  await expect.poll(() => f.store.data.accounts.length).toBe(3);
  await expect(page.locator("#action-dialog")).not.toBeVisible();
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(page.locator("#accounts-results")).toContainText("remote-manual@example.invalid");
  expect(f.seen.length).toBe(0);
});

test("OAuth rejects non-Google authorization URLs and permits an explicit retry", async ({ page }) => {
  syntheticOAuth();
  f.app.accounts.login = () => runAsync(() => ({
    authorizationUrl: 'https://accounts.google.com.attacker.invalid/authorize',
    done: new Promise(() => {}), close() {},
  }));
  await login(page); await route(page, 'accounts');
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#add-account').click(); const popup = await popupPromise;
  await expect(page.locator('#oauth-error')).toContainText('INVALID_RESPONSE');
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(page.locator('#oauth-open')).toHaveCount(0);
  await expect.poll(() => [...f.app.accounts.flows.values()][0]?.status).toBe('cancelled');
  const oauth = syntheticOAuth();
  const retryPopup = page.waitForEvent('popup');
  await page.locator('#oauth-retry').click(); const retry = await retryPopup;
  await expect(retry).toHaveURL(/^https:\/\/accounts\.google\.com\//);
  oauth.complete();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(page.locator('#accounts-results')).toContainText('synthetic@example.invalid');
  expect(f.seen.length).toBe(0);
});

test("OAuth status authentication expiry closes only the owned popup and returns to admin login", async ({ page }) => {
  syntheticOAuth(); await login(page); await route(page, 'accounts');
  const popup = await oneClickOAuth(page);
  await page.route('**/admin/api/accounts/login/*', route => route.request().method() === 'GET'
    ? route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({error:{code:'ADMIN_LOGIN_REQUIRED',message:'Synthetic expiry'}}) })
    : route.continue());
  await expect(page.locator('#login-form')).toBeVisible();
  await expect(page.locator('#login-error')).toContainText('expired');
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(page.locator('#oauth-waiting')).toHaveCount(0);
  expect(f.store.data.accounts).toHaveLength(2);
  expect(f.seen.length).toBe(0);
});

test("upstream Google 401 errors on account actions never expire admin session or wipe drafts", async ({ page }) => {
  await login(page);
  await route(page, 'settings');
  await page.locator('#setting-timeoutMs').fill('91000');
  await route(page, 'playground');
  await page.locator('#playground-prompt').fill('Retained synthetic operator prompt');
  await route(page, 'accounts');
  await expect(page.locator('#settings-draft-indicator')).toBeVisible();

  await page.route('**/admin/api/accounts/acc-0/subscription', r => r.fulfill({
    status: 401, contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'SUBSCRIPTION_AUTH_REJECTED', message: 'Upstream Google 401' } }),
  }));
  await page.route('**/admin/api/accounts/acc-0/test', r => r.fulfill({
    status: 401, contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'NATIVE_PERMISSION_OR_AUTH', message: 'Upstream Google 401' } }),
  }));

  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(page.locator('#account-drawer')).toBeVisible();
  await page.locator('#account-drawer [data-subscription="acc-0"] [data-action="refresh-subscription"]').click();
  await expect(page.locator('#account-drawer [data-subscription="acc-0"] [data-subscription-feedback]')).toContainText('SUBSCRIPTION_AUTH_REJECTED');
  await expect(page.locator('#login-form')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();

  await page.locator('[data-account-card="acc-0"] .daily-test [data-action="test-model"]').click();
  await expect(page.locator('[data-account-card="acc-0"] .daily-test [data-model-test-result]')).toHaveText('Failed');
  await expect(page.locator('#login-form')).toHaveCount(0);
  await expect(page.locator('#settings-draft-indicator')).toBeVisible();

  await route(page, 'playground');
  await expect(page.locator('#playground-prompt')).toHaveValue('Retained synthetic operator prompt');
  expect(f.seen).toHaveLength(0);
});

test("Google error original and HTTP/gRPC statuses are shown as text in accounts and request inspection", async ({page}) => {
  const message="com.google.assistant.boq.bard.application.utils.BardStatusException: Before proceeding, please accept our terms of service.";
  const markup=" <img src=x onerror=window.UPSTREAM_ERROR_EXECUTED=true>";
  let opened=0;
  f.app.provider.openTurn=()=>{opened++;return {
    events:{[Symbol.asyncIterator](){ return asyncFromSync((function* () {yield {type:"end",httpStatus:200,grpcStatus:9};})()); }},
    getSafeStatus:()=>({httpStatus:200,grpcStatus:9,grpcMessage:message+markup,ended:true,receivedBytes:123}),cancel(){},
  };};
  const r=await f.api("/v1/chat/completions",{method:"POST",body:{model:"gemini-neon",messages:[{role:"user",content:"private synthetic prompt"}]}});
  expect(r.status).toBe(502);const requestId=r.headers.get("x-request-id");await r.text();
  await login(page);await route(page,"accounts");
  await expect(page.locator('[data-account-upstream-error] [data-upstream-message]')).toHaveCount(0);
  const erroredId=must((await responseJson<AccountsBody>(await f.admin("accounts"))).accounts.find((a) => a.lastError)).id;
  await page.locator(`[data-account-card="${textValue(erroredId)}"] [data-action="open-drawer"]`).click();
  await expect(page.locator('#account-drawer')).toBeVisible();
  await expect(page.locator('#account-drawer [data-account-upstream-error] [data-upstream-message]')).toBeVisible();
  await expect(page.locator("#account-drawer [data-account-upstream-error] [data-upstream-message]")).toHaveText(message+markup);
  await expect(page.locator("#account-drawer [data-account-upstream-error]")).toContainText("Google HTTP 200 · gRPC 9");
  expect(await page.evaluate(()=>Boolean(window.UPSTREAM_ERROR_EXECUTED))).toBe(false);
  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();
  await route(page,"requests");
  await page.locator(`[data-request-id="${textValue(requestId)}"]`).click();
  await page.locator('#request-provider-details-toggle').click();
  await expect(page.locator("#action-dialog [data-upstream-message]")).toHaveText(message+markup);
  await expect(page.locator("#action-dialog")).toContainText("Google HTTP 200 · gRPC 9");
  await expect(page.locator("#action-dialog img")).toHaveCount(0);
  await page.locator("#dialog-cancel").click();
  const download=page.waitForEvent("download");await page.locator("#export-requests").click();
  const exported=await fs.readFile(await(await download).path(),"utf8");
  expect(exported).not.toMatch(/BardStatusException|private synthetic prompt|UPSTREAM_ERROR_EXECUTED/);
  expect(opened).toBe(1);
});

test("new-user rejection remains observable without a local retry allowance or background generation", async ({page}) => {
  await f.admin("accounts/acc-1",{method:"PATCH",body:{enabled:false}});
  const normal=f.app.provider.openTurn;let opened=0, fail=true;
  const message="com.google.assistant.boq.bard.application.utils.BardStatusException: Before proceeding, please accept our terms of service.";
  f.app.provider.openTurn=(...args: unknown[])=>{opened++;return fail?{events:{[Symbol.asyncIterator](){ return asyncFromSync((function* () {yield {type:"end",httpStatus:200,grpcStatus:9};})()); }},getSafeStatus:()=>({httpStatus:200,grpcStatus:9,ended:true,receivedBytes:123,grpcMessage:message}),cancel(){}}:normal(...args);};
  await login(page);await route(page,"accounts");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(page.locator('#account-drawer')).toBeVisible();
  const state=()=>page.locator('#account-drawer [data-account-model-states="acc-0"] [data-provider-model="gemini-neon"]');
  await expect(state()).toHaveAttribute("data-provider-state","unverified");expect(opened).toBe(0);
  const body={model:"gemini-neon",messages:[{role:"user",content:"Synthetic first-user check"}]};
  const response=await f.api("/v1/chat/completions",{method:"POST",body});expect(response.status).toBe(502);await response.text();
  await page.keyboard.press('Escape');await expect(page.locator('#account-drawer')).toBeHidden();
  await route(page,"overview");await route(page,"accounts");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(state()).toHaveAttribute("data-provider-state","rejected");
  await expect(page.locator('#account-drawer [data-account-upstream-error="acc-0"] [data-upstream-message]')).toHaveText(message);
  const allow=()=>page.locator('[data-action="provider-retry"][data-id="acc-0"][data-model="gemini-neon"]');
  await expect(allow()).toHaveCount(0);
  const retired = await f.admin('accounts/acc-0/provider-retry', { method: 'POST', body: { model: 'gemini-neon' } });
  expect(retired.status).toBe(404); await retired.text();
  await page.keyboard.press('Escape');await expect(page.locator('#account-drawer')).toBeHidden();
  await route(page, 'overview'); await route(page, 'accounts');
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(state()).toHaveAttribute('data-provider-state', 'rejected'); expect(opened).toBe(1);
  await expect(page.locator('#account-drawer [data-account-upstream-error="acc-0"] [data-upstream-message]')).toHaveText(message);
  fail=false;const next=await f.api("/v1/chat/completions",{method:"POST",body});expect(next.status).toBe(200);await next.text();
  await page.keyboard.press('Escape');await expect(page.locator('#account-drawer')).toBeHidden();
  await route(page,"overview");await route(page,"accounts");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(state()).toHaveAttribute("data-provider-state","verified");expect(opened).toBe(2);
  await page.keyboard.press('Escape');await expect(page.locator('#account-drawer')).toBeHidden();
  await page.locator("#lang-zh-HK").click();
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(state()).toContainText("曾成功驗證");
  await page.keyboard.press('Escape');
});

test("HTTP2 reset code is distinct from gRPC status in admin and does not imply quota or tool execution", async ({page}) => {
  let opened=0;
  f.app.provider.openTurn=()=>{opened++;return {
    events:{[Symbol.asyncIterator](){ return throwingAsyncIterable(() => Object.assign(Error("SYNTHETIC_PRIVATE_TRANSPORT_DETAIL"),{code:"NATIVE_STREAM_RESET"})); }},
    getSafeStatus:()=>({httpStatus:200,grpcStatus:null,http2ResetCode:8,ended:false,receivedBytes:100}),cancel(){},
  };};
  const response=await f.api("/v1/chat/completions",{method:"POST",body:{model:"gemini-neon",messages:[{role:"user",content:"Synthetic request"}],stream:true}});
  expect(response.status).toBe(422);const requestId=response.headers.get("x-request-id");const error=(await responseJson<ApiErrorBody>(response)).error;expect(error.code).toBe("GENERATION_FAILED");expect(error.upstream_code).toBe("NATIVE_STREAM_RESET");
  await login(page);await route(page,"accounts");
  const erroredId=must((await responseJson<AccountsBody>(await f.admin("accounts"))).accounts.find((a) => a.lastError)).id;
  await page.locator(`[data-account-card="${textValue(erroredId)}"] [data-action="open-drawer"]`).click();
  await expect(page.locator('#account-drawer [data-account-upstream-error] [data-http2-reset]')).toContainText('HTTP/2 RST_STREAM 8');
  await expect(page.locator('#account-drawer [data-account-upstream-error]')).toContainText('gRPC —');
  await expect(page.locator('#account-drawer [data-account-upstream-error]')).toContainText('Google did not return an error message.');
  await expect(page.locator('body')).not.toContainText('SYNTHETIC_PRIVATE_TRANSPORT_DETAIL');
  await page.keyboard.press('Escape');await expect(page.locator('#account-drawer')).toBeHidden();
  await route(page,"requests");await page.locator(`[data-request-id="${textValue(requestId)}"]`).click();
  await expect(page.locator('#action-dialog [data-http2-reset]')).toContainText('HTTP/2 RST_STREAM 8');
  await expect(page.locator('#action-dialog')).toContainText('not gRPC status');
  expect(opened).toBe(1);
});

test("local passwordless admin skips login but keeps session, CSRF and API-key boundaries", async ({page,context}) => {
  await f.close();
  f = asGatewayFixture(await fixture({adminPassword:""}));
  let loginPosts = 0;
  page.on("request", request => { if (request.method() === "POST" && request.url().endsWith("/admin/api/login")) loginPosts++; });
  await page.goto(f.base + "/admin/");
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
  await expect(page.locator("#admin-password")).toHaveCount(0);
  await expect(page.locator("#logout")).toHaveCount(0);
  await expect(page.locator("#sidebar-logout")).toHaveCount(0);
  expect(loginPosts).toBe(0);
  const cookie = (await context.cookies()).find(item => item.name === "gateway_admin");
  expect(cookie).toMatchObject({httpOnly:true,sameSite:"Strict"});
  const rejected = await page.evaluate(async () => {
    const response = await fetch("/admin/api/settings", {method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({timeoutMs:123000})});
    const payload = await response.json() as { error: { code: string } };
    return {status:response.status,code:payload.error.code};
  });
  expect(rejected).toEqual({status:403,code:"CSRF_REJECTED"});
  expect((await page.request.get(f.base + "/v1/models")).status()).toBe(401);
  await route(page,"keys");
  await page.locator("#create-key").click();
  await page.locator("#dialog-label").fill("Passwordless browser fixture");
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#created-key-secret")).toBeVisible();
  await page.locator("#dialog-cancel").click();
  await context.clearCookies();
  await page.reload();
  await expect(page.locator('[data-page="keys"]')).toBeVisible();
  await expect(page.locator("#admin-password")).toHaveCount(0);
  expect(loginPosts).toBe(0);
  expect(f.seen.length).toBe(0);
});


test("account reconnect sends target accountId with acceptTerms=false, preserves retry target, and restores focus on drawer cancel and card completion", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const state: { broken: boolean; loginPosts: unknown[]; pollMode: string } = {
    broken: true,
    loginPosts: [],
    pollMode: "pending",
  };
  const makeAccounts = () => [
    {
      id: "acc-broken",
      label: "Custom Broken Account",
      enabled: true,
      authenticationStatus: state.broken ? "auth_error" : "signed_in",
      status: state.broken ? "auth_error" : "ready",
      routingAllowed: true,
      requests: 5,
      failures: 1,
      inFlight: 0,
      modelStates: { "gemini-neon": { state: "unverified" } },
    },
  ];
  await page.route("**/admin/api/overview", async r => {
    const res = await r.fetch();
    const data = parseJson<Record<string, unknown>>(await res.text());
    await r.fulfill({ json: { ...data, accounts: makeAccounts() } });
  });
  await page.route("**/admin/api/accounts", async r => {
    if (r.request().method() !== "GET") return r.continue();
    await r.fulfill({ json: { accounts: makeAccounts() } });
  });
  await page.route("**/admin/api/accounts/login", async r => {
    if (r.request().method() !== "POST") return r.continue();
    state.loginPosts.push(r.request().postDataJSON());
    await r.fulfill({
      status: 201,
      json: {
        flowId: `flow-${textValue(state.loginPosts.length)}`,
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?synthetic=1",
        expiresAt: new Date(Date.now() + 600000).toISOString(),
        acceptTerms: false,
      },
    });
  });
  await page.route("**/admin/api/accounts/login/*", async r => {
    if (r.request().method() === "DELETE") return r.fulfill({ status: 200, json: { cancelled: true } });
    if (state.pollMode === "mismatch") {
      return r.fulfill({ status: 200, json: { status: "failed", errorCode: "OAUTH_ACCOUNT_MISMATCH" } });
    }
    if (state.pollMode === "completed") {
      state.broken = false;
      return r.fulfill({ status: 200, json: { status: "completed", termsStatus: "unknown" } });
    }
    return r.fulfill({ status: 200, json: { status: "pending", phase: "oauth" } });
  });
  await page.addInitScript(() => {
    window.open = (() => ({ closed: false, close() {}, location: { replace() {} } })) as never;
  });

  await login(page);
  // Check topbar Accept Gemini ToS — reconnect must NOT inherit it.
  await page.locator("#login-accept-terms").check();

  // 1. Drawer reconnect -> Escape cancel returns focus to #drawer-reconnect (NOT document.body)
  await page.locator('[data-account-card="acc-broken"] [data-action="open-drawer"]').click();
  const drawerReconnect = page.locator("#drawer-reconnect");
  await expect(drawerReconnect).toBeVisible();
  await expect(drawerReconnect).toHaveClass(/reconnect-btn/);
  await drawerReconnect.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#action-dialog")).toContainText("Custom Broken Account");
  expect(state.loginPosts[0]).toEqual({ acceptTerms: false, accountId: "acc-broken" });
  await page.keyboard.press("Escape");
  await expect(page.locator("#action-dialog")).toBeHidden();
  await expect(drawerReconnect).toBeFocused();
  await page.locator("#drawer-close").click();
  await expect(page.locator("#account-drawer")).toBeHidden();

  // 2. Card reconnect -> mismatch shows clear error & retry keeps target accountId -> completion moves focus to same card's open-drawer
  state.pollMode = "mismatch";
  const cardReconnect = page.locator('[data-account-card="acc-broken"] [data-action="reconnect-account"]');
  await expect(cardReconnect).toBeVisible();
  await cardReconnect.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#oauth-error")).toContainText("OAUTH_ACCOUNT_MISMATCH");
  await expect(page.locator("#oauth-retry")).toHaveAttribute("data-target-account-id", "acc-broken");

  state.pollMode = "completed";
  await page.locator("#oauth-retry").click();
  await expect(page.locator("#action-dialog")).toBeHidden();
  expect(state.loginPosts[2]).toEqual({ acceptTerms: false, accountId: "acc-broken" });
  await expect(cardReconnect).toHaveCount(0);
  await expect(page.locator('[data-account-card="acc-broken"] [data-action="open-drawer"]')).toBeFocused();
});
