import { test, expect } from "./support/test.ts";
import { fixtureOptions } from "./support/catalog.ts";
import type { ModelOption, ModelsRefreshResult, SettingsView } from "../src/shared/settings.ts";

test("refresh API request shape, catalog changes, and restart persistence", async ({ api, server, page, restartServer }) => {
  const refresh = () => api.json<ModelsRefreshResult>("/api/models/refresh", { method: "POST" });
  const fixture = async () => (await api.json<ModelOption[]>("/api/models")).filter(({ provider }) => provider === "fixture");
  const selected = ({ providers }: ModelsRefreshResult) => providers.find(({ id }) => id === "fixture");
  const first = await refresh();
  expect(first.refreshedAt).toEqual(expect.any(String));
  expect(selected(first)).toMatchObject({ status: "ok", added: ["fixture/text-small", "fixture/text-pro"], removed: [] });
  const initial = await fixture();
  expect(initial).toEqual(expect.arrayContaining(fixtureOptions("initial")));
  expect(initial).toHaveLength(2);
  expect(selected(await refresh())).toMatchObject({ status: "ok", added: [], removed: [] });
  expect(await fixture()).toEqual(initial);

  await server.setCatalog("added-vision");
  expect(selected(await refresh())).toMatchObject({ status: "ok", added: ["fixture/vision-new"], removed: [] });
  const changed = await fixture();
  expect(changed).toEqual(expect.arrayContaining(fixtureOptions("added-vision")));
  expect(changed).toHaveLength(3);
  const settingsBefore = await api.json<SettingsView>("/api/settings");
  expect(settingsBefore.modelsRefreshedAt).not.toBeNull();

  await server.setCatalog("partial-failure");
  expect(selected(await refresh())).toMatchObject({ status: "error", added: [], removed: [] });
  expect(await fixture()).toEqual(changed);
  await restartServer();
  await expect(page.locator("body")).toContainText("Graphview");
  const settingsAfter = await api.json<SettingsView>("/api/settings");
  expect(settingsAfter).toEqual({ ...settingsBefore, modelsRefreshedAt: expect.any(String) });
  expect(await fixture()).toEqual(changed);
});
