import { test, expect } from "./support/test.ts";
import { catalogFor } from "./support/catalog.ts";

test("model role pickers preserve exact catalog refs and custom endpoints complete create/edit/delete", async ({ page, api, installCatalog }) => {
  const catalog = await installCatalog("initial");
  const settingsButton = page.getByRole("button", { name: "Settings" });
  await settingsButton.click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Models", exact: true }).click();

  const roles = [
    { label: "Architect model", ref: "fixture/text-small", name: "Fixture Text Small" },
    { label: "Default agent model", ref: "fixture/text-pro", name: "Fixture Text Pro" },
    { label: "Title model", ref: "fixture/text-small", name: "Fixture Text Small" },
  ];
  for (const role of roles) {
    const picker = dialog.getByRole("button", { name: role.label });
    await picker.click();
    await page.getByRole("option", { name: role.name, exact: true }).click();
    await expect(picker).toContainText(role.name);
  }

  await expect.poll(async () => {
    const settings = await api.json<Record<string, unknown>>("/api/settings");
    return [settings.architectModel, settings.defaultNodeModel, settings.titleModel];
  }).toEqual(roles.map((r) => r.ref));
  expect(await api.json("/api/models")).toEqual(catalogFor("initial"));

  await dialog.getByRole("button", { name: "Endpoints", exact: true }).click();
  await dialog.getByRole("button", { name: "+ Add endpoint" }).click();
  await dialog.getByLabel("Name").fill("Loopback Catalog");
  await dialog.getByLabel("Base URL").fill("http://127.0.0.1:9/v1");
  await dialog.getByLabel("No key needed (local server)").check();
  await dialog.getByLabel("Model id").fill("local/alpha");
  await dialog.getByLabel("Display name (optional)").fill("Local Alpha");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();

  const created = await api.json<Array<{ id: string; name: string; baseUrl: string; keyless: boolean; models: Array<{ id: string; name?: string }> }>>("/api/endpoints");
  expect(created).toHaveLength(1);
  expect(created[0]).toMatchObject({ name: "Loopback Catalog", baseUrl: "http://127.0.0.1:9/v1", keyless: true, models: [{ id: "local/alpha", name: "Local Alpha" }] });
  await expect(dialog.getByText("Loopback Catalog", { exact: true })).toBeVisible();

  await dialog.getByRole("button", { name: "Edit", exact: true }).click();
  await dialog.getByLabel("Name").fill("Loopback Catalog Edited");
  await dialog.getByLabel("Model id").fill("local/beta");
  await dialog.getByLabel("Display name (optional)").fill("Local Beta");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  const edited = await api.json<typeof created>("/api/endpoints");
  expect(edited).toHaveLength(1);
  expect(edited[0]).toMatchObject({ id: created[0]!.id, name: "Loopback Catalog Edited", models: [{ id: "local/beta", name: "Local Beta" }] });
  await expect(dialog.getByText("Loopback Catalog Edited", { exact: true })).toBeVisible();

  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect.poll(() => api.json<Array<unknown>>("/api/endpoints")).toHaveLength(0);
  await expect(dialog.getByText("No custom endpoints yet.")).toBeVisible();

  // The fixture provides only its deterministic catalog. The endpoint test deliberately uses a
  // loopback address and keyless mode; no credentials or external provider are ever contacted.
  expect(catalog.requests).toBeGreaterThan(0);
});
