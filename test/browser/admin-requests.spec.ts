/// <reference lib="dom" />
import { test, expect, type Page } from "@playwright/test";
import { fixture, PASSWORD } from "../gateway-fixture.ts";
import { asGatewayFixture, type GatewayFixture } from "./fixture-types.ts";
import fs from "node:fs/promises";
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

test("request filtering/pagination, safe export, sessions and audit are backend data", async ({
  page,
}) => {
  for (let i = 0; i < 12; i++)
    expect(
      (
        await f.api("/v1/chat/completions", {
          method: "POST",
          body: {
            model: "gemini-neon",
            messages: [{ role: "user", content: "private synthetic prompt" }],
          },
          headers: { "X-Session-ID": "browser-session" },
        })
      ).status,
    ).toBe(200);
  await login(page);
  await route(page, 'overview');
  await expect(page.locator("main")).toContainText("admin.login");
  await route(page, "sessions");
  await expect(page.locator("main")).toContainText("12");
  await route(page, "requests");
  await page.locator("#request-page-size").selectOption("10");
  await expect(page.locator("#request-next")).toBeEnabled();
  await page.locator("#request-next").click();
  await expect(page.locator("#request-count")).toContainText("page 2");
  await page.locator("#request-status").selectOption("errors");
  await expect(page.locator("#request-count")).toContainText("0 matching");
  await page.locator("#request-status").selectOption("");
  await page.locator("#request-model").selectOption("gemini-neon");
  const download = page.waitForEvent("download");
  await page.locator("#export-requests").click();
  const saved = await (await download).path();
  const exported = await fs.readFile(saved, "utf8");
  expect((JSON.parse(exported) as { requests: unknown[] }).requests).toHaveLength(12);
  expect(exported).not.toMatch(
    /private synthetic prompt|Synthetic answer|synthetic-refresh|Bearer/,
  );
});
