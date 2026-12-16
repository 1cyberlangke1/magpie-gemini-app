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

test("real admin login, copyable key vault, revoke, cookie isolation and logout", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(f.base + "/admin/");
  await page.locator("#admin-password").fill("wrong-password");
  await page.locator("#login-submit").click();
  await expect(page.locator("#login-error")).toBeVisible();
  await page.locator("#admin-password").fill(PASSWORD);
  await page.locator("#login-submit").click();
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
  const cookies = await context.cookies();
  expect(cookies.find((c) => c.path === "/admin")).toMatchObject({
    httpOnly: true,
    sameSite: "Strict",
  });
  await route(page, "keys");
  await page.locator("#create-key").click();
  await page.locator("#dialog-label").fill("Browser client");
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#created-key-secret")).toBeVisible();
  const key = await page.locator("#created-key-secret").textContent();
  expect(
    (
      await fetch(f.base + "/v1/models", {
        headers: { Authorization: "Bearer " + key },
      })
    ).status,
  ).toBe(200);
  await page.locator("#dialog-cancel").click();
  await expect(page.locator("#created-key-secret")).toHaveCount(0);
  expect(
    JSON.stringify(
      await page.evaluate(() => ({ ...localStorage, ...sessionStorage })),
    ),
  ).not.toContain(key);
  const record = f.store.listKeys().find((k) => k.label === "Browser client");
  await expect(page.locator('[data-page="keys"]')).not.toContainText(record!.id);
  await expect(page.locator('[data-page="keys"]')).not.toContainText("Key ID");
  await expect(page.locator(`[data-key-preview="${record!.id}"]`)).toHaveText(record!.preview);
  await page.locator(`[data-action="copy-key"][data-id="${record!.id}"]`).click();
  await expect(page.locator("#toast")).toContainText("API key copied to clipboard.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(key);
  await page.locator(`[data-action="reveal-key"][data-id="${record!.id}"]`).click();
  await expect(page.locator(`[data-key-preview="${record!.id}"]`)).toHaveText(key!);
  await page.locator(`[data-action="reveal-key"][data-id="${record!.id}"]`).click();
  await expect(page.locator(`[data-key-preview="${record!.id}"]`)).toHaveText(record!.preview);
  expect(
    JSON.stringify(
      await page.evaluate(() => ({ ...localStorage, ...sessionStorage })),
    ),
  ).not.toContain(key);
  const revoke = page.locator(
    `[data-action="revoke-key"][data-id="${record!.id}"]`,
  );
  await revoke.click();
  await page.keyboard.press("Escape");
  expect(
    (
      await fetch(f.base + "/v1/models", {
        headers: { Authorization: "Bearer " + key },
      })
    ).status,
  ).toBe(200);
  await revoke.click();
  await page.locator("#dialog-confirm").click();
  await expect(revoke).toHaveCount(0);
  await expect(page.getByRole('cell', { name: 'Browser client', exact: true })).toHaveCount(0);
  const listed: Array<{ id: string; revokedAt?: unknown; [key: string]: unknown }> = (await (await page.request.get(f.base + '/admin/api/keys')).json()).keys;
  expect(listed.some(k => k.id === record!.id)).toBe(false);
  expect(listed.every(k => !k.revokedAt && !('hash' in k) && !('key' in k))).toBe(true);
  await page.reload();
  await expect(page.locator('[data-page="keys"]')).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('cell', { name: 'Browser client', exact: true })).toHaveCount(0);
  expect((await fetch(f.base + '/v1/models', { headers: { Authorization: 'Bearer ' + f.key.key } })).status).toBe(200);
  expect(
    (
      await fetch(f.base + "/v1/models", {
        headers: { Authorization: "Bearer " + key },
      })
    ).status,
  ).toBe(401);
  await page.locator("#logout").click();
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#login-form")).toBeVisible();
  expect(
    (await page.request.get(f.base + "/admin/api/overview")).status(),
  ).toBe(401);
});
