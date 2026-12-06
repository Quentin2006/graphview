import { test, expect } from "./support/test.ts";
import type { Page } from "@playwright/test";

async function modelsTab(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Models", exact: true }).click();
  return dialog;
}

test.describe("model refresh UI", () => {
  test("refresh result contains new selectable model without reload", async ({ page, api, server }) => {
    await api.json("/api/models/refresh", { method: "POST" });
    const dialog = await modelsTab(page);
    await server.setCatalog("added-text");
    await dialog.getByRole("button", { name: "Refresh models" }).click();
    await dialog.getByRole("button", { name: "Architect model" }).click();
    await page.getByRole("option", { name: /Fixture Text New/ }).click();
    await expect(dialog.getByRole("button", { name: "Architect model" })).toContainText("Fixture Text New");
  });

  test("partial provider failure leaves readable available model results", async ({ page, api, server }) => {
    await api.json("/api/models/refresh", { method: "POST" });
    const dialog = await modelsTab(page);
    await server.setCatalog("partial-failure");
    const refreshed = page.waitForResponse((r) => r.url().endsWith("/api/models/refresh") && r.request().method() === "POST");
    await dialog.getByRole("button", { name: "Refresh models" }).click();
    expect(await (await refreshed).json()).toMatchObject({ providers: expect.arrayContaining([expect.objectContaining({ id: "fixture", status: "error" })]) });
    await dialog.getByRole("button", { name: "Architect model" }).click();
    await expect(page.getByRole("option", { name: /Fixture Text Small/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /Fixture Text Pro/ })).toBeVisible();
  });
});
