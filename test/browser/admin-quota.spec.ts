/// <reference lib="dom" />
import { test, expect, type Page } from "@playwright/test";
import { fixture, PASSWORD } from "../gateway-fixture.ts";
import { asGatewayFixture, type GatewayFixture } from "./fixture-types.ts";

import { must, runAsync, textValue } from '../strict-helpers.ts';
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

test("per-account quota display and explicit refresh do not query other accounts", async ({ page }) => {
  const old = new Date(Date.now() - 3600000).toISOString();
  const next = new Date(Date.now() + 3600000).toISOString();
  must(f.store.data.accounts[0]).quota = {
    source: "official", provider: "google-robin", status: "ok", updatedAt: old, lastAttemptAt: old,
    budgets: [{ sourcePath: "clientGenerateResponse.20.1[0]", available: 12, max: 20, remainingPercent: 60, unit: 1, refillAt: next, scope: "unknown" }],
    refills: [], usageRows: [{ label: "Weekly limit", providerPercent: 25, providerTimestamp: next }, { label: "Current usage", providerPercent: 0, providerTimestamp: next, helpTitle: "How limits work", helpItems: [{ label: "Current usage", description: "Your usage over a 5-hour window." }] }],
  };
  f.store.save();
  const queried: Array<string | undefined> = [];
  await page.route("**/admin/api/accounts/*/quota", async request => {
    queried.push(request.request().url().split("/").at(-2));
    expect(request.request().method()).toBe("POST");
    expect(request.request().postDataJSON()).toEqual({});
    await request.fulfill({ json: { quota: must(f.store.data.accounts[0]).quota } });
  });
  await login(page);
  await route(page, "accounts");
  const drawer = page.locator("#account-drawer");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(drawer).toBeVisible();
  const a = drawer.locator('[data-quota="acc-0"]'), b = drawer.locator('[data-quota="acc-1"]');
  await expect(a).toContainText("12 / 20");
  await expect(a).toContainText("Remaining: 60%");
  await expect(a).toContainText("Next refill:");
  await expect(a).not.toContainText(/Google reported|Stale|Cached/);
  await expect(a).toContainText("Weekly limit");
  await expect(a).toContainText("Current usage");
  await expect(a.locator('[data-quota-percent]').nth(0)).toHaveText("25%");
  await expect(a.locator('[data-quota-percent]').nth(1)).toHaveText("0%");
  await expect(a.locator('[data-quota-provider-time] time').first()).toHaveAttribute("datetime", next);
  await a.locator('[data-quota-details] > summary').click();
  await expect(a).toContainText("Your usage over a 5-hour window.");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
  await expect(b).toContainText("No usage data yet");
  await expect(b).toContainText("Refill / reset time not supplied");
  expect(queried).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await a.locator('[data-action="refresh-quota"]').click();
  await expect.poll(() => queried).toEqual(["acc-0"]);
  await expect(a.locator('[data-action="refresh-quota"]')).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
  await expect(b).not.toContainText("12 / 20");
  await page.keyboard.press("Escape");
  expect(f.seen).toHaveLength(0);
});


test('account quota pending, failed and successful refresh retain cached values and disclosure state', async ({ page }) => {
  const observed = new Date().toISOString();
  must(f.store.data.accounts[0]).quota = {source:'official', status:'ok', updatedAt:observed, usageUpdatedAt:observed, usageRows:[{label:'Provider supplied label', providerPercent:17}], budgets:[], refills:[]};
  f.store.save();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const calls: Array<string | undefined> = [];
  await page.route('**/admin/api/accounts/*/quota', async r => {
    calls.push(r.request().url().split('/').at(-2));
    await pending;
    await r.fulfill({status:503, json:{error:{code:'QUOTA_FIXTURE_FAILED', message:'PRIVATE_FIXTURE_MESSAGE'}}});
  });
  await login(page); await route(page, 'accounts');
  const drawer = page.locator('#account-drawer');
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(drawer).toBeVisible();
  const quota = drawer.locator('[data-quota="acc-0"]'), refresh = quota.locator('[data-action="refresh-quota"]');
  await expect(quota.locator('[data-quota-provider-time]')).toHaveText('Google quota time: —');
  await quota.locator('summary').click();
  await refresh.focus(); await page.keyboard.press('Enter');
  await expect(refresh).toBeDisabled(); await expect(refresh).toContainText('Refreshing');
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('account-drawer');
  await expect(quota.locator('.quota-tiles')).toHaveAttribute('aria-busy','true');
  await expect(quota.locator('[data-quota-feedback]')).toContainText('Updating usage');
  await expect(quota.locator('[data-quota-percent]')).toHaveText('17%');
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
  await expect(drawer.locator('[data-quota="acc-1"] [data-action="refresh-quota"]')).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  release();
  await expect(refresh).toBeEnabled(); await expect(refresh).toBeFocused();
  await expect(quota).toContainText('Update failed. Showing previous values.');
  await expect(quota.locator('[data-quota-details]')).toHaveAttribute('open','');
  await expect(quota.locator('[data-quota-feedback]')).toContainText('QUOTA_FIXTURE_FAILED');
  await expect(page.locator('body')).not.toContainText('PRIVATE_FIXTURE_MESSAGE');
  await page.unroute('**/admin/api/accounts/*/quota');
  await page.route('**/admin/api/accounts/*/quota', r => {calls.push(r.request().url().split('/').at(-2));return r.fulfill({json:{quota:must(f.store.data.accounts[0]).quota}});});
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(quota).not.toContainText('Update failed');
  await expect(quota.locator('[data-quota-percent]')).toHaveText('17%');
  await page.keyboard.press('Escape');
  expect(calls).toEqual(['acc-0','acc-0']);
  expect(f.seen).toHaveLength(0);
});

for (const width of [390, 1440]) test(`technical quota and model evidence stay accessible in details at ${textValue(width)}px`, async ({ page }) => {
  const now = new Date().toISOString(), old = new Date(Date.now() - 3600000).toISOString();
  const base = { enabled: true, authenticationStatus: 'signed_in', status: 'ready', requests: 12, failures: 1, inFlight: 0, modelStates: {} };
  const accounts = [
    { ...base, id: 'acc-0', quota: { source: 'official', status: 'ok', updatedAt: now, usageRows: [{ label: 'Provider alpha', providerPercent: 0 }, { label: 'Provider beta', providerPercent: 37 }] }, modelStates: { 'gemini-neon': { state: 'verified', checkedAt: now } } },
    { ...base, id: 'acc-1', label: 'Synthetic attention', status: 'cooldown', quota: { source: 'official', status: 'error', errorCode: 'QUOTA_FIXTURE_FAILED', updatedAt: old, usageRows: [{ label: 'Different observation A', providerPercent: 10, observedAt: old }, { label: 'Different observation B', providerPercent: 20, observedAt: now }] }, modelStates: { 'gemini-neon': { state: 'rejected', checkedAt: now } } },
    { ...base, id: 'acc-2', label: 'Synthetic sign-in', status: 'login_required', authenticationStatus: 'login_required' },
    { ...base, id: 'acc-3', label: 'Synthetic disabled', enabled: false, status: 'disabled' },
  ];
  let quotaRequests = 0;
  await page.route('**/admin/api/accounts', r => r.fulfill({ json: { accounts } }));
  await page.route('**/admin/api/accounts/*/quota', r => { quotaRequests++; return r.abort(); });
  await page.setViewportSize({ width, height: 1000 }); await login(page);
  const card = page.locator('[data-account-card="acc-0"]'), drawer = page.locator('#account-drawer');
  await expect(card.locator('[data-slot="current"]')).toContainText('Unknown');

  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('[data-quota-value-note]')).toContainText('not a remaining balance');
  await expect(drawer.locator('[data-quota-percent]')).toHaveText(['0%', '37%']);
  await expect(drawer.locator('[data-model-checked-at]')).toContainText('Last verified:');
  await drawer.locator('[data-action="remove-account"]').click();
  await expect(page.locator('#action-dialog')).toContainText('does NOT revoke'); await page.locator('#dialog-cancel').click();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();

  await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
  await expect(drawer.locator('[data-quota-observed]')).toHaveCount(2);
  await expect(drawer.locator('[data-quota-feedback]')).toContainText('QUOTA_FIXTURE_FAILED');
  await expect(drawer.locator('[data-model-checked-at]')).toContainText('Last rejected:');
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();

  await page.locator('[data-account-card="acc-2"] [data-action="open-drawer"]').click();
  await expect(drawer.locator('[data-quota-block-reason]')).toHaveText('Sign in again to refresh.');
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();

  await page.locator('[data-account-card="acc-3"] [data-action="open-drawer"]').click();
  await expect(drawer.locator('[data-quota-block-reason]')).toHaveText('Enable this account to refresh.');
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();

  await page.locator('#lang-zh-HK').click();
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(drawer.locator('[data-quota-value-note]')).toContainText('不等於剩餘額度');
  await expect(drawer.locator('[data-model-checked-at]')).toContainText('上次成功驗證');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(quotaRequests).toBe(0); expect(f.seen).toHaveLength(0);
});


test("delayed key copy never leaks across logout, bulk refresh syncs focused drawer and attention filter, and drawer restores opener focus", async ({
  page,
}) => {
  await login(page);
  await route(page, 'keys');
  await page.locator('#create-key').click();
  await page.locator('#dialog-label').fill('Delayed copy client');
  await page.locator('#dialog-confirm').click();
  await expect(page.locator('#created-key-secret')).toBeVisible();
  const key = await page.locator('#created-key-secret').textContent();
  await page.locator('#dialog-cancel').click();
  const record = f.store.listKeys().find(k => k.label === 'Delayed copy client');

  await page.evaluate(() => {
    window.__writeTextCalls = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        write: () => runAsync(() => { throw new Error('Clipboard write blocked'); }),
        writeText: (value: string) => runAsync(() => {
          must(window.__writeTextCalls).push(value);
          throw new Error('Clipboard writeText blocked');
        }),
      },
    });
  });

  let releaseReveal!: () => void;
  let revealSeenResolve!: () => void;
  const revealGate = new Promise<void>(resolve => { releaseReveal = resolve; });
  const revealSeen = new Promise<void>(resolve => { revealSeenResolve = resolve; });
  await page.route('**/admin/api/keys/*/reveal', async r => {
    if (r.request().method() !== 'POST') return r.continue();
    revealSeenResolve();
    await revealGate;
    await r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: must(record).id, label: must(record).label, key }),
    });
  });

  await page.locator(`[data-action="copy-key"][data-id="${must(record).id}"]`).click();
  await revealSeen;
  await page.locator('#logout').click();
  await page.locator('#dialog-confirm').click();
  await expect(page.locator('#login-form')).toBeVisible();
  releaseReveal();
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => must(window.__writeTextCalls).length)).toBe(0);
  expect(await page.locator('#action-dialog').evaluate((n) => (n as HTMLDialogElement).open)).toBe(false);
  await expect(page.locator('.key-fallback-secret')).toHaveCount(0);
  expect(await page.evaluate((secret: string) => must(must(document.body).textContent).includes(secret), must(key))).toBe(false);
  await page.unroute('**/admin/api/keys/*/reveal');

  await page.locator('#admin-password').fill(PASSWORD);
  await page.locator('#login-submit').click();
  await expect(page.locator('[data-page="keys"]')).toBeVisible();

  for (const action of ['copy-key', 'reveal-key']) {
    let releaseRouteReveal!: () => void;
    let routeRevealSeenResolve!: () => void;
    const routeRevealGate = new Promise<void>(resolve => { releaseRouteReveal = resolve; });
    const routeRevealSeen = new Promise<void>(resolve => { routeRevealSeenResolve = resolve; });
    await page.route('**/admin/api/keys/*/reveal', async r => {
      if (r.request().method() !== 'POST') return r.continue();
      routeRevealSeenResolve();
      await routeRevealGate;
      await r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: must(record).id, label: must(record).label, key }),
      });
    });
    await page.locator(`[data-action="${action}"][data-id="${must(record).id}"]`).click();
    await routeRevealSeen;
    await route(page, 'accounts');
    await route(page, 'keys');
    releaseRouteReveal();
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => must(window.__writeTextCalls).length)).toBe(0);
    expect(await page.locator('#action-dialog').evaluate((n) => (n as HTMLDialogElement).open)).toBe(false);
    await expect(page.locator('.key-fallback-secret')).toHaveCount(0);
    expect(await page.evaluate((secret: string) => must(must(document.body).textContent).includes(secret), must(key))).toBe(false);
    await page.unroute('**/admin/api/keys/*/reveal');
  }
  await route(page, 'accounts');

  const opener = page.locator('[data-action="open-drawer"][data-id="acc-0"]');
  await opener.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#account-drawer')).toBeVisible();
  expect(await page.locator('#app').evaluate((n) => (n as HTMLElement).inert)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();
  expect(await page.locator('#app').evaluate((n) => (n as HTMLElement).inert)).toBe(false);
  await expect(opener).toBeFocused();

  await page.locator('#lang-zh-HK').click();
  await opener.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#account-drawer')).toContainText('請求 · ');
  await expect(page.locator('#account-drawer')).toContainText('錯誤 · ');
  await expect(page.locator('#account-drawer')).toContainText('執行中');
  await expect(page.locator('#account-drawer')).not.toContainText('reqs');
  await expect(page.locator('#account-drawer')).not.toContainText('in flight');
  await expect(page.locator('[data-account-card="acc-0"] .m-chip').first()).toHaveAttribute('title', /未驗證/);
  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();
  await expect(opener).toBeFocused();
  await page.locator('#lang-en').click();

  await page.locator('#quick-filter-attention').click();
  await expect(page.locator('#quick-filter-attention')).toHaveText('Attention (0)');
  await expect(page.locator('[data-account-card]')).toHaveCount(0);

  const makeQuota = (currentPct: number, weeklyPct: number = 50) => ({
    source: 'official',
    provider: 'google-robin',
    status: 'ok',
    updatedAt: '2026-11-14T04:00:00.000Z',
    usageUpdatedAt: '2026-11-14T04:00:00.000Z',
    usageRows: [
      { label: 'Current usage', sourcePath: 'getUsageInfo.3[0]', providerPercent: currentPct, percentMeaning: 'used', timestampMeaning: 'window_refresh', providerTimestamp: '2026-11-14T09:00:00.000Z' },
      { label: 'Weekly limit', providerPercent: weeklyPct, percentMeaning: 'used', timestampMeaning: 'window_refresh', providerTimestamp: '2026-11-20T09:00:00.000Z' },
    ],
  });
  let mode = 'one_fail';
  let releaseClearAttn!: () => void;
  let clearAttnSeenResolve!: () => void;
  const clearAttnGate = new Promise<void>(resolve => { releaseClearAttn = resolve; });
  const clearAttnSeen = new Promise<void>(resolve => { clearAttnSeenResolve = resolve; });
  let releasePoll!: () => void;
  let pollSeenResolve!: () => void;
  const pollGate = new Promise<void>(resolve => { releasePoll = resolve; });
  const pollSeen = new Promise<void>(resolve => { pollSeenResolve = resolve; });
  await page.route('**/admin/api/accounts/quota-refresh', async r => {
    if (r.request().method() !== 'POST') return r.continue();
    if (mode === 'one_fail') {
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          job: {
            id: 'job-one-fail',
            status: 'completed',
            total: 2,
            completed: 2,
            updated: 1,
            missing: 0,
            failed: 1,
            skipped: 0,
            results: [
              { accountId: 'acc-0', status: 'updated', quota: makeQuota(42, 50) },
              { accountId: 'acc-1', status: 'failed', reason: 'QUOTA_TIMEOUT' },
            ],
          },
          reused: false,
        }),
      });
    }
    if (mode === 'clear_attn') {
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          job: {
            id: 'job-clear-attn',
            status: 'running',
            total: 2,
            completed: 0,
            updated: 0,
            missing: 0,
            failed: 0,
            skipped: 0,
            results: [
              { accountId: 'acc-0', status: 'queued' },
              { accountId: 'acc-1', status: 'queued' },
            ],
          },
          reused: false,
        }),
      });
    }
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        job: {
          id: 'job-drawer-sync',
          status: 'running',
          total: 2,
          completed: 0,
          updated: 0,
          missing: 0,
          failed: 0,
          skipped: 0,
          results: [
            { accountId: 'acc-0', status: 'queued' },
            { accountId: 'acc-1', status: 'queued' },
          ],
        },
        reused: false,
      }),
    });
  });
  await page.route('**/admin/api/accounts/quota-refresh/job-clear-attn', async r => {
    clearAttnSeenResolve();
    await clearAttnGate;
    await r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        job: {
          id: 'job-clear-attn',
          status: 'completed',
          total: 2,
          completed: 2,
          updated: 2,
          missing: 0,
          failed: 0,
          skipped: 0,
          results: [
            { accountId: 'acc-0', status: 'updated', quota: makeQuota(42, 50) },
            { accountId: 'acc-1', status: 'updated', quota: makeQuota(20, 40) },
          ],
        },
      }),
    });
  });
  await page.route('**/admin/api/accounts/quota-refresh/job-drawer-sync', async r => {
    pollSeenResolve();
    await pollGate;
    await r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        job: {
          id: 'job-drawer-sync',
          status: 'completed',
          total: 2,
          completed: 2,
          updated: 2,
          missing: 0,
          failed: 0,
          skipped: 0,
          results: [
            { accountId: 'acc-0', status: 'updated', quota: makeQuota(64, 50) },
            { accountId: 'acc-1', status: 'updated', quota: makeQuota(20, 40) },
          ],
        },
      }),
    });
  });

  await page.locator('#refresh-all').click();
  await expect(page.locator('#quick-filter-attention')).toHaveText('Attention (1)');
  await expect(page.locator('[data-account-card]')).toHaveCount(1);
  await expect(page.locator('[data-account-card="acc-1"]')).toBeVisible();

  mode = 'clear_attn';
  await page.locator('#refresh-all').click();
  const attnInspect = page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]');
  await attnInspect.focus();
  await expect(attnInspect).toBeFocused();
  await clearAttnSeen;
  releaseClearAttn();
  await expect(page.locator('#quick-filter-attention')).toHaveText('Attention (0)');
  await expect(page.locator('[data-account-card]')).toHaveCount(0);
  await expect(page.locator('#quick-filter-attention')).toBeFocused();

  mode = 'async_drawer';
  await page.locator('#quick-filter-all').click();
  await expect(page.locator('[data-account-card]')).toHaveCount(2);
  await page.locator('#refresh-all').click();
  await opener.click();
  const drawerRefresh = page.locator('#account-drawer [data-action="refresh-quota"][data-id="acc-0"]');
  await drawerRefresh.focus();
  await expect(drawerRefresh).toBeFocused();
  await pollSeen;
  releasePoll();

  await expect(page.locator('#account-drawer .account-quota[data-quota="acc-0"]')).toContainText('64%');
  await expect(page.locator('#account-drawer .account-quota[data-quota="acc-0"]')).toContainText('Usage updated');
  await expect(page.locator('[data-account-card="acc-0"] [data-daily-quota="acc-0"] [data-slot="current"]')).toContainText('64% used');
  await expect(page.locator('#pool-pulse')).toContainText('42%');
  await expect(drawerRefresh).toBeFocused();
  expect(f.seen).toHaveLength(0);
});

