/// <reference lib="dom" />
import { test, expect, type Page } from "@playwright/test";
import { fixture, PASSWORD } from "../gateway-fixture.ts";
import { asGatewayFixture, type GatewayFixture } from "./fixture-types.ts";

import { must, parseJson } from '../strict-helpers.ts';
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

test("overview attention tiles, category chip, Sign-in needed filter, i18n and primary contrast", async ({ page }) => {
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 300000).toISOString();
  const base = { enabled: true, authenticationStatus: 'signed_in', status: 'ready', requests: 4, failures: 0, inFlight: 0, modelStates: {} };
  const accounts = [
    { ...base, id: 'acc-0', label: 'Cooling account', status: 'cooldown', cooldownUntil: future },
    { ...base, id: 'acc-1', label: 'Auth error account', status: 'auth_error', authenticationStatus: 'auth_error' },
    { ...base, id: 'acc-2', label: 'Login required account', status: 'login_required', authenticationStatus: 'login_required' },
    { ...base, id: 'acc-3', label: 'Disabled account', enabled: false, status: 'disabled', authenticationStatus: 'signed_in' },
  ];
  const failovers = [
    { at: now, sessionId: 'sess-1', from: 'acc-0', to: 'acc-1', reason: 'quota' },
    { at: now, sessionId: 'sess-2', from: 'acc-1', to: 'acc-2', reason: 'precondition' },
    { at: now, sessionId: 'sess-3', from: 'acc-2', to: 'acc-0', reason: 'tool_protocol' },
  ];
  await page.route('**/admin/api/overview', async r => {
    const response = await r.fetch();
    const data = parseJson<Record<string, unknown>>(await response.text());
    await r.fulfill({ json: { ...data, accounts, failovers } });
  });
  await page.route('**/admin/api/accounts', r => r.fulfill({ json: { accounts } }));

  await login(page);
  await route(page, 'overview');
  await page.locator('#overview-details > summary').click();
  await expect(page.locator('[data-overview-category="pause"] strong')).toHaveText('1');
  await expect(page.locator('[data-overview-category="action"] strong')).toHaveText('2');

  await page.locator('[data-overview-category="pause"]').click();
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
  await expect(page.locator('#account-category-filter')).toBeVisible();
  await expect(page.locator('#account-category-filter')).toContainText('Routing paused');
  await expect(page.locator('[data-account-card]')).toHaveCount(1);
  await expect(page.locator('[data-account-card="acc-0"]')).toBeVisible();

  await page.locator('#clear-account-category').click();
  await expect(page.locator('#account-category-filter')).toHaveCount(0);
  await expect(page.locator('[data-account-card]')).toHaveCount(4);

  await page.locator('#account-status').selectOption('login_required');
  await expect(page.locator('[data-account-card]')).toHaveCount(2);
  await expect(page.locator('[data-account-card="acc-1"]')).toBeVisible();
  await expect(page.locator('[data-account-card="acc-2"]')).toBeVisible();
  await page.locator('#account-status').selectOption('');

  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(page.locator('#account-drawer')).toContainText('Cooldown');
  await expect(page.locator('#account-drawer')).toContainText('Signed in');
  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();

  const helpBtn = page.locator('.terms-help');
  await helpBtn.focus();
  await expect(page.locator('#login-terms-tooltip')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#login-terms-tooltip')).not.toBeVisible();

  for (const toggleTheme of [false, true]) {
    if (toggleTheme) await page.locator('#theme-toggle').click();
    const ratio = await page.locator('#refresh-all').evaluate(node => {
      const style = getComputedStyle(node);
      const parse = (rgb: string) => must(rgb.match(/\d+/g)).slice(0, 3).map((v: string) => {
        const s = Number(v) / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      const lum = ([r, g, b]: number[]) => 0.2126 * must(r) + 0.7152 * must(g) + 0.0722 * must(b);
      const fg = lum(parse(style.color)), bg = lum(parse(style.backgroundColor));
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    });
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  }

  await route(page, 'sessions');
  await expect(page.locator('#session-results')).toContainText('Quota exhausted');
  await expect(page.locator('#session-results')).toContainText('Upstream precondition rejected');
  await expect(page.locator('#session-results')).toContainText('Tool format recovered');

  await page.locator('#lang-zh-HK').click();
  await expect(page.locator('#session-results')).toContainText('配額耗盡');
  await expect(page.locator('#session-results')).toContainText('上游前置條件被拒');
  await expect(page.locator('#session-results')).toContainText('工具格式錯誤後重試');

  await route(page, 'accounts');
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(page.locator('#account-drawer')).toContainText('冷卻中');
  await expect(page.locator('#account-drawer')).toContainText('已登入');
  await page.keyboard.press('Escape');
  await expect(page.locator('#account-drawer')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(f.seen).toHaveLength(0);
});


test("demo mode computes ready dynamically across mutations and scenarios while displaying hydrogen telemetry", async ({ page }) => {
  await page.goto(f.base + "/admin/?demo=1");
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();

  await page.locator('[data-account-card="acct_primary"] [data-action="open-drawer"]').click();
  const drawerTelemetry = page.locator('#account-drawer [data-account-model-telemetry="acct_primary"]');
  await expect(drawerTelemetry).toBeVisible();
  await expect(drawerTelemetry).toContainText("gemini-hydrogen");
  await page.locator("#drawer-close").click();

  await route(page, "overview");
  await expect(page.locator("#overview-status")).toContainText("Local routing available");
  await expect(page.locator("#overview-status")).toContainText("2 routable accounts");
  await expect(page.locator('#overview-model-telemetry [data-telemetry-model="gemini-hydrogen"]')).toContainText("1,891/1,904 ok");

  // Disabling remaining eligible accounts updates demo.ready dynamically to false.
  await route(page, "accounts");
  await page.locator('[data-action="toggle-account"][data-id="acct_secondary"]').click();
  await expect(page.locator('[data-action="toggle-account"][data-id="acct_secondary"]')).toHaveAttribute("aria-checked", "false");
  await page.locator('[data-action="toggle-account"][data-id="acct_reserve"]').click();
  await expect(page.locator('[data-action="toggle-account"][data-id="acct_reserve"]')).toHaveAttribute("aria-checked", "false");

  await route(page, "overview");
  await expect(page.locator("#overview-status")).toContainText("Local routing unavailable");
  await expect(page.locator("#overview-status")).toContainText("0 routable accounts");

  // Scenario switching derives ready truthfully for both empty and auth fixtures.
  await page.locator("#demo-scenario").selectOption("empty");
  await expect(page.locator("#overview-status")).toContainText("Local routing unavailable");
  await expect(page.locator('#overview-model-telemetry [data-telemetry-model="gemini-hydrogen"]')).toContainText("Idle");

  await page.locator("#demo-scenario").selectOption("auth");
  await expect(page.locator("#overview-status")).toContainText("Local routing available");
  await expect(page.locator("#overview-status")).toContainText("1 routable accounts");

  // Demo mode keeps the topbar star link but never shows the dismissible star prompt banner.
  await expect(page.locator("#topbar-github-star")).toHaveAttribute("href", "https://github.com/ShawTim/gemini-app2api");
  await expect(page.locator("#star-prompt-banner")).toHaveCount(0);

  expect(f.seen).toHaveLength(0);
});

test("GitHub star topbar link and dismissible prompt banner render trilingually with zero overflow and persist dismissal", async ({ page, context }) => {
  await context.route("https://**", (r) => r.abort());
  await login(page);
  const topbarStar = page.locator("#topbar-github-star");
  await expect(topbarStar).toBeVisible();
  await expect(topbarStar).toHaveAttribute("href", "https://github.com/ShawTim/gemini-app2api");
  await expect(topbarStar).toHaveAttribute("target", "_blank");
  await expect(topbarStar).toHaveAttribute("rel", "noopener noreferrer");

  const banner = page.locator("#star-prompt-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("GitHub star");
  await expect(page.locator("#star-prompt-cta")).toHaveAttribute("href", "https://github.com/ShawTim/gemini-app2api");

  // Check zh-HK, zh-CN, and mobile 390px zero overflow in dark and light themes.
  await page.locator("#lang-zh-HK").click();
  await expect(banner).toContainText("去 GitHub 畀粒星");
  await page.locator("#lang-zh-CN").click();
  await expect(banner).toContainText("去 GitHub 点个 Star");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 860 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.locator("#theme-toggle").click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Dismissing hides banner permanently across reloads while topbar star link stays available.
  await page.locator("#star-prompt-dismiss").click();
  await expect(banner).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("gemini_star_prompt_dismissed"))).toBe("1");
  await page.reload();
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
  await expect(banner).toHaveCount(0);
  await expect(topbarStar).toBeVisible();
});

