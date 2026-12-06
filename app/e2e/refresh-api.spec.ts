import { test, expect } from "./support/test.ts";
import { catalogFor } from "./support/catalog.ts";

type ModelRow = {
  ref: string;
  provider: string;
  providerName: string;
  id: string;
  name: string;
  contextWindow?: number;
  images: boolean;
};

const refs = (rows: ModelRow[]) => rows.map(({ ref }) => ref).sort();

test("refresh API request shape, catalog changes, and restart persistence", async ({ api, server, page, installCatalog, restartServer }) => {
  const initialCatalog = await installCatalog("initial");
  // The refresh operation is the provider catalog endpoint, with no body or query.
  const first = await api.request("/api/models/refresh", { method: "POST" });
  expect(first.status).toBe(200);
  const initial = await first.json() as ModelRow[];
  expect(initial).toEqual(expect.arrayContaining(catalogFor("initial").map((model) => expect.objectContaining({
    ref: `${model.provider}/${model.id}`, provider: model.provider, providerName: model.providerName,
    id: model.id, name: model.name, images: model.input.includes("image"), contextWindow: model.contextWindow,
  }))));
  expect(refs(initial)).toEqual(["fixture/text-pro", "fixture/text-small"]);
  expect(initialCatalog.requests).toBeGreaterThan(0);

  const repeat = await api.request("/api/models/refresh", { method: "POST" });
  expect(repeat.status).toBe(200);
  const unchanged = await repeat.json() as ModelRow[];
  expect(unchanged).toEqual(initial);
  expect(refs(unchanged)).toEqual(refs(initial));
  await initialCatalog.dispose();

  const changedCatalog = await installCatalog("added-vision");
  const changedResponse = await api.request("/api/models/refresh", { method: "POST" });
  expect(changedResponse.status).toBe(200);
  const changed = await changedResponse.json() as ModelRow[];
  expect(refs(changed)).toEqual(["fixture/text-pro", "fixture/text-small", "fixture/vision-new"]);
  expect(changed.find(({ ref }) => ref === "fixture/vision-new")).toMatchObject({
    provider: "fixture", providerName: "Fixture Provider", id: "vision-new", name: "Fixture Vision New", images: true,
    contextWindow: 128_000,
  });
  expect(changed.find(({ ref }) => ref === "fixture/text-small")?.images).toBe(false);
  expect(changedCatalog.requests).toBeGreaterThan(0);
  await changedCatalog.dispose();

  // A partial provider error must preserve the last successful catalog.
  const partialCatalog = await installCatalog("partial-failure");
  const failed = await api.request("/api/models/refresh", { method: "POST" });
  expect(failed.status).toBeGreaterThanOrEqual(400);
  expect(await api.json<ModelRow[]>("/api/models")).toEqual(changed);
  expect(partialCatalog.requests).toBeGreaterThan(0);
  await partialCatalog.dispose();

  const settingsBefore = await api.json<Record<string, unknown>>("/api/settings");
  const modelsBefore = await api.json<ModelRow[]>("/api/models");
  const timeBefore = Date.now();
  await restartServer();
  await expect(page.locator("body")).toContainText("Graphview");
  expect(await api.json<Record<string, unknown>>("/api/settings")).toEqual(settingsBefore);
  expect(await api.json<ModelRow[]>("/api/models")).toEqual(modelsBefore);
  expect(Date.now()).toBeGreaterThanOrEqual(timeBefore);
});
