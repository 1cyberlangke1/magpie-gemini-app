/// <reference lib="dom" />
import { test, expect, type Page } from "@playwright/test";
import { fixture, PASSWORD } from "../gateway-fixture.ts";
import { asGatewayFixture, type GatewayFixture } from "./fixture-types.ts";

import { must, parseJson, runAsync } from '../strict-helpers.ts';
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

test("drawer aria-expanded symmetry, dialog focus protection during bulk poll, model test focus retention, and deep-link Back sync", async ({ page }) => {
  const accounts = [
    {
      id: 'acc-0',
      label: 'Primary account',
      enabled: true,
      authenticationStatus: 'signed_in',
      status: 'ready',
      routingAllowed: true,
      requests: 3,
      failures: 0,
      inFlight: 0,
      modelStates: { 'gemini-neon': { state: 'unverified' } },
    },
    {
      id: 'acc-1',
      label: 'Backup account',
      enabled: true,
      authenticationStatus: 'signed_in',
      status: 'ready',
      routingAllowed: true,
      requests: 1,
      failures: 0,
      inFlight: 0,
      modelStates: { 'gemini-neon': { state: 'unverified' } },
    },
  ];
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

  await page.route('**/admin/api/accounts', r => {
    if (r.request().method() !== 'GET') return r.continue();
    return r.fulfill({ json: { accounts } });
  });

  let releasePoll!: () => void;
  let pollSeenResolve!: () => void;
  const pollGate = new Promise<void>(resolve => { releasePoll = resolve; });
  const pollSeen = new Promise<void>(resolve => { pollSeenResolve = resolve; });
  await page.route('**/admin/api/accounts/quota-refresh', async r => {
    if (r.request().method() !== 'POST') return r.continue();
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        job: {
          id: 'job-dialog-safe',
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
  await page.route('**/admin/api/accounts/quota-refresh/job-dialog-safe', async r => {
    pollSeenResolve();
    await pollGate;
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        job: {
          id: 'job-dialog-safe',
          status: 'completed',
          total: 2,
          completed: 2,
          updated: 2,
          missing: 0,
          failed: 0,
          skipped: 0,
          results: [
            { accountId: 'acc-0', status: 'updated', quota: makeQuota(55, 20) },
            { accountId: 'acc-1', status: 'updated', quota: makeQuota(20, 40) },
          ],
        },
      }),
    });
  });

  let releaseTest!: () => void;
  let testSeenResolve!: () => void;
  const testGate = new Promise<void>(resolve => { releaseTest = resolve; });
  const testSeen = new Promise<void>(resolve => { testSeenResolve = resolve; });
  await page.route('**/admin/api/accounts/acc-0/test', async r => {
    if (r.request().method() !== 'POST') return r.continue();
    testSeenResolve();
    await testGate;
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ model: 'gemini-neon', choices: [{ message: { content: 'Synthetic OK' } }] }),
    });
  });

  await login(page);

  const card0 = page.locator('[data-account-card="acc-0"]');
  const opener0 = card0.locator('[data-action="open-drawer"]');
  const card1 = page.locator('[data-account-card="acc-1"]');
  const opener1 = card1.locator('[data-action="open-drawer"]');

  await opener0.click();
  await expect(page.locator('#account-drawer')).toBeVisible();
  await expect(card0).toHaveClass(/is-selected/);
  await expect(opener0).toHaveAttribute('aria-expanded', 'true');
  await expect(page).toHaveURL(/#accounts\?account=acc-0$/);

  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();
  await expect(card0).not.toHaveClass(/is-selected/);
  await expect(opener0).toHaveAttribute('aria-expanded', 'false');
  await expect(opener0).toBeFocused();
  await expect(page).toHaveURL(/#accounts$/);

  await opener1.click();
  await expect(page.locator('#account-drawer')).toBeVisible();
  await expect(page).toHaveURL(/#accounts\?account=acc-1$/);
  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();
  await expect(page).toHaveURL(/#accounts$/);

  await page.locator('#refresh-all').click();
  await opener0.click();
  await expect(page.locator('#account-drawer')).toBeVisible();
  await page.locator('#drawer-rename').click();
  const labelInput = page.locator('#dialog-label');
  await expect(labelInput).toBeVisible();
  await labelInput.fill('Protected rename draft');
  await expect(labelInput).toBeFocused();

  await pollSeen;
  releasePoll();
  await expect(page.locator('#account-drawer .account-quota[data-quota="acc-0"]')).toContainText('55%');
  await expect(page.locator('#drawer-raw-paths-acc-0')).toContainText('getUsageInfo.3[0]');
  await expect(labelInput).toBeFocused();
  await expect(labelInput).toHaveValue('Protected rename draft');
  await page.locator('#dialog-cancel').click();
  await expect(page.locator('#drawer-rename')).toBeFocused();

  const drawerTestBtn = page.locator('#account-drawer [data-action="test-model"][data-id="acc-0"][data-model="gemini-neon"]');
  await drawerTestBtn.focus();
  await page.keyboard.press('Enter');
  await testSeen;
  await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('account-drawer');
  releaseTest();
  await expect(drawerTestBtn).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();
  await expect(page).toHaveURL(/#accounts$/);

  await page.evaluate(() => { location.hash = 'accounts?account=acc-1&model=gemini-neon'; });
  await expect(page.locator('#account-drawer')).toBeVisible();
  await expect(page.locator('#account-drawer')).toContainText('Backup account');
  await expect(card1).toHaveClass(/is-selected/);
  await expect(opener1).toHaveAttribute('aria-expanded', 'true');

  await page.goBack();
  await expect(page.locator('#account-drawer')).toBeHidden();
  expect(await page.evaluate(() => must(document.getElementById('app')).inert)).toBe(false);
  await expect(opener1).toHaveAttribute('aria-expanded', 'false');

  await page.goForward();
  await expect(page.locator('#account-drawer')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();
  await expect(page).toHaveURL(/#accounts$/);
  await expect(opener1).toBeFocused();

  await page.reload();
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
  await expect(page.locator('#account-drawer')).toBeHidden();
  expect(await page.evaluate(() => must(document.getElementById('app')).inert)).toBe(false);

  await page.evaluate(() => { location.hash = 'settings?account=acc-0'; });
  await expect(page.locator('[data-page="settings"]')).toBeVisible();
  await expect(page.locator('#account-drawer')).toBeHidden();
  expect(await page.evaluate(() => must(document.getElementById('app')).inert)).toBe(false);
  await expect(page.locator('#page-title')).toBeFocused();

  await page.evaluate(() => { location.hash = 'keys?account=acc-0'; });
  await expect(page.locator('[data-page="keys"]')).toBeVisible();
  await expect(page.locator('#account-drawer')).toBeHidden();
  expect(await page.evaluate(() => must(document.getElementById('app')).inert)).toBe(false);

  expect(f.seen).toHaveLength(0);
});

test("drawer preserves deep links across delayed account list refresh, keeps scrolled controls in view on re-render, and wraps Tab focus", async ({ page }) => {
  interface DrawerAccount {
    id: string; label: string; enabled: boolean; authenticationStatus: string; status: string;
    routingAllowed: boolean; requests: number; failures: number; inFlight: number;
    modelStates: Record<string, { state?: string }>;
    quota?: unknown; subscription?: unknown;
    [key: string]: unknown;
  }
  const acc0: DrawerAccount = {
    id: 'acc-0',
    label: 'Primary account',
    enabled: true,
    authenticationStatus: 'signed_in',
    status: 'ready',
    routingAllowed: true,
    requests: 3,
    failures: 0,
    inFlight: 0,
    modelStates: {
      'gemini-hydrogen': { state: 'unverified' },
      'gemini-neon': { state: 'unverified' },
      'gemini-flash-lite': { state: 'unverified' },
    },
  };
  const accDelayed: DrawerAccount = {
    id: 'acc-delayed',
    label: 'Delayed account',
    enabled: true,
    authenticationStatus: 'signed_in',
    status: 'ready',
    routingAllowed: true,
    requests: 2,
    failures: 0,
    inFlight: 0,
    modelStates: {
      'gemini-hydrogen': { state: 'unverified' },
      'gemini-neon': { state: 'unverified' },
    },
  };
  const accRetry: DrawerAccount = {
    id: 'acc-retry',
    label: 'Retry account',
    enabled: true,
    authenticationStatus: 'signed_in',
    status: 'ready',
    routingAllowed: true,
    requests: 1,
    failures: 0,
    inFlight: 0,
    modelStates: {
      'gemini-hydrogen': { state: 'unverified' },
      'gemini-neon': { state: 'unverified' },
    },
  };

  let currentAccounts: DrawerAccount[] = [acc0];
  let delayNextAccountsFetch = false;
  let failNextAccountsFetch = false;
  let releaseAccounts!: () => void;
  let accountsSeenResolve!: () => void;
  const accountsGate = new Promise<void>(resolve => { releaseAccounts = resolve; });
  const accountsSeen = new Promise<void>(resolve => { accountsSeenResolve = resolve; });

  await page.route('**/admin/api/overview', async r => {
    const response = await r.fetch();
    const data = parseJson<Record<string, unknown>>(await response.text());
    await r.fulfill({ json: { ...data, accounts: currentAccounts } });
  });
  await page.route('**/admin/api/accounts', async r => {
    if (r.request().method() !== 'GET') return r.continue();
    if (delayNextAccountsFetch) {
      delayNextAccountsFetch = false;
      accountsSeenResolve();
      await accountsGate;
    }
    if (failNextAccountsFetch) {
      failNextAccountsFetch = false;
      return r.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'UPSTREAM_UNAVAILABLE' } }),
      });
    }
    return r.fulfill({ json: { accounts: currentAccounts } });
  });

  let releaseQuota!: () => void;
  let quotaSeenResolve!: () => void;
  const quotaGate = new Promise<void>(resolve => { releaseQuota = resolve; });
  const quotaSeen = new Promise<void>(resolve => { quotaSeenResolve = resolve; });
  await page.route('**/admin/api/accounts/acc-0/quota', async r => {
    if (r.request().method() !== 'POST') return r.continue();
    quotaSeenResolve();
    await quotaGate;
    acc0.quota = {
      source: 'official',
      provider: 'google-robin',
      status: 'ok',
      updatedAt: new Date().toISOString(),
      usageRows: [
        { label: 'Current usage', providerPercent: 18, percentMeaning: 'used', timestampMeaning: 'window_refresh', providerTimestamp: new Date(Date.now() + 3600000).toISOString() },
      ],
    };
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ quota: acc0.quota }) });
  });

  let releaseSubscription!: () => void;
  let subscriptionSeenResolve!: () => void;
  const subscriptionGate = new Promise<void>(resolve => { releaseSubscription = resolve; });
  const subscriptionSeen = new Promise<void>(resolve => { subscriptionSeenResolve = resolve; });
  await page.route('**/admin/api/accounts/acc-0/subscription', async r => {
    if (r.request().method() !== 'POST') return r.continue();
    subscriptionSeenResolve();
    await subscriptionGate;
    acc0.subscription = {
      source: 'official',
      status: 'ok',
      tier: 'pro',
      updatedAt: new Date().toISOString(),
    };
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ subscription: acc0.subscription }) });
  });

  let releaseTest!: () => void;
  let testSeenResolve!: () => void;
  const testGate = new Promise<void>(resolve => { releaseTest = resolve; });
  const testSeen = new Promise<void>(resolve => { testSeenResolve = resolve; });
  await page.route('**/admin/api/accounts/acc-0/test', async r => {
    if (r.request().method() !== 'POST') return r.continue();
    testSeenResolve();
    await testGate;
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ model: 'gemini-neon', choices: [{ message: { content: 'Synthetic OK' } }] }),
    });
  });

  const isTargetInDrawerView = (selector: string) => page.evaluate((sel: string) => {
    const body = document.getElementById('drawer-body');
    const target = body?.querySelector(sel);
    if (!body || !target) return false;
    const br = body.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    return tr.top >= br.top && tr.bottom <= br.bottom;
  }, selector);

  await login(page);

  delayNextAccountsFetch = true;
  await page.evaluate(() => { location.hash = 'accounts?account=acc-delayed&model=gemini-neon'; });
  await accountsSeen;
  await expect(page).toHaveURL(/#accounts\?account=acc-delayed&model=gemini-neon$/);
  await expect(page.locator('#account-drawer')).toBeHidden();

  currentAccounts = [acc0, accDelayed];
  releaseAccounts();

  await expect(page.locator('#account-drawer')).toBeVisible();
  await expect(page.locator('#account-drawer')).toContainText('Delayed account');
  await expect(page.locator('#account-models-acc-delayed')).toBeFocused();
  await expect(page).toHaveURL(/#accounts\?account=acc-delayed&model=gemini-neon$/);

  await page.reload();
  await expect(page.locator('#account-drawer')).toBeVisible();
  await expect(page.locator('#account-drawer')).toContainText('Delayed account');

  await page.evaluate(() => { location.hash = 'accounts?account=acc-missing'; });
  await expect(page.locator('#account-drawer')).toBeHidden();
  expect(await page.evaluate(() => must(document.getElementById('app')).inert)).toBe(false);
  await expect(page).toHaveURL(/#accounts$/);

  await page.setViewportSize({ width: 390, height: 520 });

  failNextAccountsFetch = true;
  await page.evaluate(() => { location.hash = 'accounts?account=acc-retry&model=gemini-neon'; });
  await expect(page.locator('#page-error')).toBeVisible();
  await expect(page.locator('#account-drawer')).toBeHidden();
  expect(await page.evaluate(() => must(document.getElementById('app')).inert)).toBe(false);
  await expect(page).toHaveURL(/#accounts\?account=acc-retry&model=gemini-neon$/);

  currentAccounts = [acc0, accDelayed, accRetry];
  await page.locator('#page-error button').click();
  await expect(page.locator('#account-drawer')).toBeVisible();
  await expect(page.locator('#account-drawer')).toContainText('Retry account');
  await expect(page.locator('#account-models-acc-retry')).toBeFocused();
  await expect(page).toHaveURL(/#accounts\?account=acc-retry&model=gemini-neon$/);
  expect(await isTargetInDrawerView('#account-models-acc-retry')).toBe(true);
  await page.locator('#drawer-close').click();
  await expect(page.locator('#account-drawer')).toBeHidden();

  const opener0 = page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]');
  await opener0.focus();
  await page.keyboard.press('Space');
  await expect(page.locator('#account-drawer')).toBeVisible();

  const refreshQuotaBtn = page.locator('#account-drawer [data-action="refresh-quota"][data-id="acc-0"]');
  await refreshQuotaBtn.scrollIntoViewIfNeeded();
  await refreshQuotaBtn.focus();
  await page.keyboard.press('Enter');
  await quotaSeen;
  await page.evaluate(() => {
    const body = document.getElementById('drawer-body');
    must(body).scrollTop = must(body).scrollHeight;
  });
  releaseQuota();
  await expect(refreshQuotaBtn).toBeFocused();
  expect(await isTargetInDrawerView('[data-action="refresh-quota"][data-id="acc-0"]')).toBe(true);

  const refreshSubBtn = page.locator('#account-drawer [data-action="refresh-subscription"][data-id="acc-0"]');
  await refreshSubBtn.scrollIntoViewIfNeeded();
  await refreshSubBtn.focus();
  await page.keyboard.press('Enter');
  await subscriptionSeen;
  await page.evaluate(() => {
    const body = document.getElementById('drawer-body');
    must(body).scrollTop = must(body).scrollHeight;
  });
  releaseSubscription();
  await expect(refreshSubBtn).toBeFocused();
  expect(await isTargetInDrawerView('[data-action="refresh-subscription"][data-id="acc-0"]')).toBe(true);

  await page.evaluate(() => {
    const body = document.getElementById('drawer-body');
    must(body).scrollTop = must(body).scrollHeight;
  });
  const initialScrollTop = await page.evaluate(() => must(document.getElementById('drawer-body')).scrollTop);
  expect(initialScrollTop).toBeGreaterThan(80);

  const drawerTestBtn = page.locator('#account-drawer [data-action="test-model"][data-id="acc-0"][data-model="gemini-neon"]');
  await drawerTestBtn.focus();
  await page.keyboard.press('Enter');
  await testSeen;
  expect(await page.evaluate(() => must(document.getElementById('drawer-body')).scrollTop)).toBeGreaterThan(80);
  releaseTest();

  await expect(drawerTestBtn).toBeFocused();
  expect(await isTargetInDrawerView('[data-action="test-model"][data-id="acc-0"][data-model="gemini-neon"]')).toBe(true);

  await page.locator('#drawer-remove').focus();
  await page.keyboard.press('Tab');
  await expect(page.locator('#drawer-close')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('#drawer-remove')).toBeFocused();

  await page.locator('#drawer-close').click();
  await expect(page.locator('#account-drawer')).toBeHidden();
  await expect(page).toHaveURL(/#accounts$/);
  await expect(opener0).toBeFocused();

  expect(f.seen).toHaveLength(0);
});


test("drawer distinguishes capacity-saturated signed-in accounts from sign-in errors in en and zh-HK", async ({ page }) => {
  const busyAccount = {
    id: 'acc-busy',
    label: 'Busy workspace',
    enabled: true,
    authenticationStatus: 'signed_in',
    status: 'ready',
    routingAllowed: true,
    routingEligible: false,
    requests: 12,
    failures: 0,
    inFlight: 2,
    modelStates: {
      'gemini-neon': { state: 'unverified' },
    },
  };
  const unexplainedAccount = {
    id: 'acc-unexplained',
    label: 'Unexplained workspace',
    enabled: true,
    authenticationStatus: 'signed_in',
    status: 'unknown',
    routingAllowed: true,
    routingEligible: false,
    requests: 1,
    failures: 0,
    inFlight: 0,
    modelStates: {
      'gemini-neon': { state: 'unverified' },
    },
  };
  const mockedAccounts = [busyAccount, unexplainedAccount];

  await page.route('**/admin/api/overview', async r => {
    const response = await r.fetch();
    const data = parseJson<Record<string, unknown>>(await response.text());
    await r.fulfill({ json: { ...data, accounts: mockedAccounts } });
  });
  await page.route('**/admin/api/accounts', async r => {
    if (r.request().method() !== 'GET') return r.continue();
    return r.fulfill({ json: { accounts: mockedAccounts } });
  });

  await login(page);

  await page.locator('[data-account-card="acc-busy"] [data-action="open-drawer"]').click();
  const drawer = page.locator('#account-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('Busy (at per-account in-flight limit)');
  await expect(drawer).not.toContainText('Unavailable until signed in');
  await page.locator('#drawer-close').click();
  await expect(drawer).toBeHidden();

  await page.locator('[data-account-card="acc-unexplained"] [data-action="open-drawer"]').click();
  await expect(drawer).toContainText('Not currently eligible for new requests');
  await expect(drawer).not.toContainText('Unavailable until signed in');
  await page.locator('#drawer-close').click();

  await page.locator('#lang-zh-HK').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-HK');

  await page.locator('[data-account-card="acc-busy"] [data-action="open-drawer"]').click();
  await expect(drawer).toContainText('忙碌中（已達單一帳戶並行上限）');
  await expect(drawer).not.toContainText('需登入後方可使用');
  await page.locator('#drawer-close').click();

  await page.locator('[data-account-card="acc-unexplained"] [data-action="open-drawer"]').click();
  await expect(drawer).toContainText('目前未能接收新請求');
  await expect(drawer).not.toContainText('需登入後方可使用');

  expect(f.seen).toHaveLength(0);
});

test("overview and account drawer render bilingual metadata-only model telemetry without prompt leakage or overflow", async ({ page }) => {
  f.app.provider.runTurn = (_acc: string, canonical: { model?: string }, emit: (ev: unknown) => void) => runAsync(() => {
    if (canonical.model === "gemini-neon") {
      throw Object.assign(new Error("SOFT_ERR_SECRET"), {
        code: "NATIVE_SOFT_ERROR_RESPONSE",
        status: 502,
      });
    }
    const content = "SECRET_BROWSER_OUTPUT";
    const calls = [{ id: "c1", name: "lookup", arguments: "{\"k\":\"SECRET_BROWSER_ARG\"}" }];
    emit({ type: "delta", text: content });
    return { content, calls, nativeEvidence: { modelCompleted: true } };
  });

  const okRes = await f.api("/v1/chat/completions", {
    method: "POST",
    body: {
      model: "gemini-hydrogen",
      messages: [{ role: "user", content: "SECRET_BROWSER_PROMPT_1" }],
    },
  });
  expect(okRes.status).toBe(200);
  await okRes.text();

  const errRes = await f.api("/v1/chat/completions", {
    method: "POST",
    body: {
      model: "gemini-neon",
      messages: [{ role: "user", content: "SECRET_BROWSER_PROMPT_2" }],
    },
  });
  expect(errRes.status).toBe(502);
  await errRes.text();

  await login(page);
  await route(page, "overview");

  const panel = page.locator("#overview-model-telemetry");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Model Traffic & Reliability");
  await expect(panel).toContainText("Metadata only · Zero prompt logging");
  const hydrogenCard = panel.locator('[data-telemetry-model="gemini-hydrogen"]');
  await expect(hydrogenCard).toContainText("1/1 ok");
  const argonCard = panel.locator('[data-telemetry-model="gemini-neon"]');
  await expect(argonCard).toContainText("Soft error");
  await expect(argonCard).toContainText("1");
  const panelText = await panel.textContent();
  expect(panelText).not.toMatch(/SECRET_BROWSER_PROMPT|SECRET_BROWSER_OUTPUT|SECRET_BROWSER_ARG|SOFT_ERR_SECRET/);

  // Verify light + dark theme desktop & mobile zero overflow.
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 860 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.locator("#theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.locator("#lang-zh-HK").click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-HK");
  await expect(panel).toContainText("模型流量與穩定性分佈");
  await expect(panel).toContainText("僅統計中繼資料 · 零提示詞日誌");
  await expect(panel).toContainText("軟錯誤");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await route(page, "accounts");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  const drawer = page.locator("#account-drawer");
  const drawerTelemetry = drawer.locator('[data-account-model-telemetry="acc-0"]');
  await expect(drawerTelemetry).toBeVisible();
  await expect(drawerTelemetry).toContainText("各模型流量與錯誤分佈");
  await expect(drawerTelemetry).toContainText("gemini-hydrogen");
  await expect(drawerTelemetry).toContainText("軟錯誤");
  expect(await drawerTelemetry.textContent()).not.toMatch(/SECRET_BROWSER/);

  // Scroll drawer body and confirm re-render on in-drawer action preserves scrollTop and focus.
  const drawerTestBtn = drawer.locator('[data-action="test-model"][data-id="acc-0"][data-model="gemini-hydrogen"]');
  await drawerTestBtn.focus();
  await page.evaluate(() => {
    const body = document.getElementById("drawer-body");
    must(body).scrollTop = must(body).scrollHeight;
  });
  const scrollBefore = await page.evaluate(() => must(document.getElementById("drawer-body")).scrollTop);
  expect(scrollBefore).toBeGreaterThan(60);
  await page.keyboard.press("Enter");
  await expect(drawerTestBtn).toBeEnabled();
  await expect(drawerTestBtn).toBeFocused();
  expect(await page.evaluate(() => must(document.getElementById("drawer-body")).scrollTop)).toBe(scrollBefore);

  await page.locator("#drawer-close").click();
  await expect(drawer).toBeHidden();
  await page.locator("#lang-en").click();
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(drawerTelemetry).toContainText("Per-Model Traffic & Errors");
  await page.locator("#drawer-close").click();
  await expect(drawer).toBeHidden();
});

