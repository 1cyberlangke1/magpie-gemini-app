/// <reference lib="dom" />
import { test, expect, type Page } from "@playwright/test";
import { fixture, PASSWORD } from "../gateway-fixture.ts";
import { asGatewayFixture, type GatewayFixture } from "./fixture-types.ts";
import fs from "node:fs/promises";
let f: GatewayFixture;
let errors: string[] = [];
test.beforeEach(async ({ page, context }) => {
  // Legacy explicit-action safety tests opt out; daily-admin.spec proves default auto.
  await context.addInitScript(() => localStorage.setItem('gemini_quota_auto', 'false'));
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

test("demo is network-free, responsive, bilingual, themed and keyboard reachable", async ({
  page, context,
}) => {
  const network: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/") || !r.url().startsWith(f.base))
      network.push(r.url());
  });
  await page.goto(f.base + "/admin/?demo=1");
  await expect(page.locator("#demo-banner")).toBeVisible();
  await page.locator("#theme-toggle").click();
  await page.locator("#lang-zh-HK").click();
  await route(page, "accounts");
  const demoPopups: Page[] = []; context.pages().forEach(p => { if (p !== page) demoPopups.push(p); });
  page.on("popup", popup => demoPopups.push(popup));
  await expect(page.locator("#add-account")).toHaveText("Google 登入");
  await page.locator("#add-account").click();
  await expect(page.locator("#action-dialog")).toContainText("不會開啟視窗");
  await expect(page.locator("#dialog-label")).toHaveCount(0);
  await page.locator("#dialog-cancel").click();
  expect(demoPopups).toEqual([]);
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-HK");
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const name of [
      "overview",
      "accounts",
      "sessions",
      "requests",
      "models",
      "keys",
      "settings",
    ]) {
      await page.goto(f.base + "/admin/?demo=1#" + name);
      await expect(page.locator(`[data-page="${name}"]`)).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
  }
  await page.keyboard.press("Tab");
  expect(
    await page.evaluate(() => document.activeElement !== document.body),
  ).toBe(true);
  expect(network).toEqual([]);
  expect(f.seen.length).toBe(0);
});

