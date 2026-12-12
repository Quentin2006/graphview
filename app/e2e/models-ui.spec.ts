import { test, expect } from "./support/test.ts";
import { fixtureOptions } from "./support/catalog.ts";

test("model role pickers preserve exact catalog refs and custom endpoints complete create/edit/delete", async ({ page, api }) => {
  await api.json("/api/models/refresh", { method: "POST" });
  await expect.poll(async () => ((await api.json<any[]>("/api/models")) ?? []).some((m) => m.ref === "fixture/text-small")).toBe(true);
  const settingsButton = page.getByRole("button", { name: "Settings" });
  await settingsButton.click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("tab", { name: "Models", exact: true }).click();

  const roles = [
    { label: "Architect model", ref: "fixture/text-small", name: "Fixture Text Small" },
    { label: "Default agent model", ref: "fixture/text-pro", name: "Fixture Text Pro" },
    { label: "Title model", ref: "fixture/text-small", name: "Fixture Text Small" },
  ];
  for (const role of roles) {
    // Title model lives inside the collapsed Advanced disclosure.
    if (role.label === "Title model") await dialog.getByText("Advanced", { exact: true }).click().catch(() => {});
    const picker = dialog.getByRole("button", { name: role.label });
    await picker.click();
    await page.locator('[role="option"]').filter({ hasText: role.name }).first().waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('[role="option"]').filter({ hasText: role.name }).first().click();
    await expect(picker).toContainText(role.name);
  }

  await expect.poll(async () => {
    const settings = await api.json<Record<string, unknown>>("/api/settings");
    return [settings.architectModel, settings.defaultNodeModel, settings.titleModel];
  }).toEqual(roles.map((r) => r.ref));
  expect(await api.json("/api/models")).toEqual(expect.arrayContaining(fixtureOptions("initial")));

  // Endpoints now live inside the Models tab (Local & custom servers section).
  await dialog.getByRole("button", { name: "Add endpoint" }).click();
  // A typed key draft is cleared by a preset: local servers are keyless.
  await dialog.getByLabel("API key").fill("sk-draft");
  // A local server preset fills name, base URL and keyless mode in one click.
  await dialog.getByRole("button", { name: "Ollama", exact: true }).click();
  await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("Ollama");
  await expect(dialog.getByLabel("Base URL")).toHaveValue("http://localhost:11434/v1");
  await expect(dialog.getByLabel("No key needed (local server)")).toBeChecked();
  await expect(dialog.getByLabel("API key")).toHaveValue("");
  await dialog.getByLabel("Name", { exact: true }).fill("Loopback Catalog");
  await dialog.getByLabel("Base URL").fill("http://127.0.0.1:9/v1");
  await dialog.getByLabel("No key needed (local server)").check();
  await dialog.getByLabel("Model id").fill("local/alpha");
  await dialog.getByLabel("Display name", { exact: true }).fill("Local Alpha");
  // Webhook card also has a Save button; scope to the endpoint form.
  await dialog.locator("form.set-form").getByRole("button", { name: "Save", exact: true }).click();

  const endpoints = async () => (await api.json<import("../src/shared/settings.ts").SettingsView>("/api/settings")).customEndpoints;
  await expect(dialog.getByText("Loopback Catalog", { exact: true })).toBeVisible();
  const created = await endpoints();
  expect(created).toHaveLength(1);
  expect(created[0]).toMatchObject({ name: "Loopback Catalog", baseUrl: "http://127.0.0.1:9/v1", keyless: true, models: [{ id: "local/alpha", name: "Local Alpha" }] });
  await expect(dialog.getByText("Loopback Catalog", { exact: true })).toBeVisible();

  await dialog.getByRole("button", { name: "Edit", exact: true }).click();
  // Editing an existing endpoint has no preset row: a preset would overwrite its name, URL and keyless state.
  await expect(dialog.getByRole("button", { name: "Ollama", exact: true })).toHaveCount(0);
  await dialog.getByLabel("Name", { exact: true }).fill("Loopback Catalog Edited");
  await dialog.getByLabel("Model id").fill("local/beta");
  await dialog.getByLabel("Display name", { exact: true }).fill("Local Beta");
  await dialog.locator("form.set-form").getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByText("Loopback Catalog Edited", { exact: true })).toBeVisible();
  const edited = await endpoints();
  expect(edited).toHaveLength(1);
  expect(edited[0]).toMatchObject({ id: created[0]!.id, name: "Loopback Catalog Edited", models: [{ id: "local/beta", name: "Local Beta" }] });
  await expect(dialog.getByText("Loopback Catalog Edited", { exact: true })).toBeVisible();

  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect.poll(endpoints).toHaveLength(0);
  await expect(dialog.getByText("No custom endpoints yet.")).toBeVisible();

  // The fixture provides only its deterministic catalog. The endpoint test deliberately uses a
  // loopback address and keyless mode; no credentials or external provider are ever contacted.

});
