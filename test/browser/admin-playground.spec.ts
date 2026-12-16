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

test("playground requires explicit review and confirmation; navigation makes no inference", async ({
  page,
}) => {
  await login(page);
  for (const name of [
    "accounts",
    "sessions",
    "requests",
    "models",
    "keys",
    "settings",
    "playground",
  ])
    await route(page, name);
  expect(f.seen.length).toBe(0);
  await expect(page.locator('#playground-model')).toBeVisible();
  await page.locator("#playground-prompt").fill("Synthetic manual request");
  await page.locator("#playground-review").click();
  expect(f.seen.length).toBe(0);
  await page.locator("#dialog-cancel").click();
  expect(f.seen.length).toBe(0);
  await page.locator("#playground-review").click();
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#playground-output")).toHaveText(
    "Synthetic answer",
  );
  expect(f.seen.length).toBe(1);
});
