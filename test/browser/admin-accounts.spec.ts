/// <reference lib="dom" />
import { test, expect, type Page } from "@playwright/test";
import { fixture, PASSWORD } from "../gateway-fixture.ts";
import { asGatewayFixture, type GatewayFixture } from "./fixture-types.ts";

import { must } from '../strict-helpers.ts';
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

test("account confirmation/cancel/removal, unknown quota, settings and sanitized diagnostics", async ({
  page,
}) => {
  await login(page);
  await route(page, "accounts");
  await expect(page.locator("main")).toContainText("Unknown");
  const toggle = page.locator(
    '[data-action="toggle-account"][data-id="acc-0"]',
  );
  await toggle.click();
  await expect(toggle).toHaveText("Enable");
  expect(must(f.store.data.accounts[0]).enabled).toBe(false);
  await toggle.click();
  await expect(toggle).toHaveText("Disable");
  expect(must(f.store.data.accounts[0]).enabled).toBe(true);
  await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
  await expect(page.locator('#account-drawer')).toBeVisible();
  await page.locator('#account-drawer [data-action="remove-account"][data-id="acc-1"]').click();
  await expect(page.locator("#action-dialog")).toContainText("does NOT revoke");
  await page.locator("#dialog-cancel").click();
  expect(f.store.data.accounts).toHaveLength(2);
  await expect(page.locator('#account-drawer')).toBeVisible();
  await page.locator('#account-drawer [data-action="remove-account"][data-id="acc-1"]').click();
  await page.locator("#dialog-confirm").click();
  await expect(
    page.locator('[data-account-card="acc-1"]'),
  ).toHaveCount(0);
  await expect(page.locator('#account-drawer')).toBeHidden();
  await expect(page).toHaveURL(/#accounts$/);
  expect(await page.evaluate(() => must(document.getElementById('app')).inert)).toBe(false);
  await expect(page.locator('#account-search')).toBeFocused();
  f.store.data.profile = null;
  const profilePopup = page.waitForEvent("popup");
  await page.locator("#add-account").click();
  const unavailablePopup = await profilePopup;
  await expect(page.locator("#oauth-error")).toContainText("OAuth client profile");
  await expect.poll(() => unavailablePopup.isClosed()).toBe(true);
  await expect(page.locator("#dialog-label")).toHaveCount(0);
  await page.locator("#dialog-cancel").click();
  await route(page, "settings");
  await expect(page.locator("#setting-continuation")).toContainText('unsupported');
  await expect(page.locator("#setting-continuation input")).toHaveCount(0);
  await page.locator("#setting-timeoutMs").fill("92000");
  await page.locator("#save-settings").click();
  await expect(page.locator("#settings-feedback")).toBeVisible();
  expect(f.store.settings().timeoutMs).toBe(92000);
  await page.locator("#setting-maxConcurrent").fill("99999");
  await page.locator("#save-settings").click();
  await expect(page.locator("#settings-feedback")).toHaveAttribute(
    "role",
    "alert",
  );
  await page.locator("#discard-settings").click();
  await page.locator('#advanced > summary').click();
  await page.locator("#load-diagnostics").click();
  await expect(page.locator("#diagnostics-output")).toBeVisible();
  const output = await page.locator("#diagnostics-output").textContent();
  expect(output).not.toMatch(
    /synthetic-refresh|synthetic-access|clientSecret|password|Fixture/,
  );
  expect(f.seen.length).toBe(0);
});
