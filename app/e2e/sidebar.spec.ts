import { test, expect } from "./support/test.ts";
import { qaHandoff, qaPick } from "./support/graphs.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const json = { "content-type": "application/json" };

test("sidebar displays generated, saved, and fallback graph titles; Finished groups collapse", async ({ page, api, createGraph, server, waitFor }) => {
  const generated = await api.json<{ title: string }>("/api/graphs", { method: "POST", headers: json, body: JSON.stringify({ goal: "Sidebar generated title" }) });
  expect(generated.title).toBe("Sidebar generated title");
  const saved = await createGraph(qaHandoff, "sidebar-saved-key");
  await writeFile(join(server.projectDir, ".graph", saved, "meta.json"), JSON.stringify({ title: "Sidebar saved key" }));
  const fallback = join(server.projectDir, ".graph", "qa-fallback");
  await mkdir(fallback);
  await writeFile(join(fallback, "graph.json"), JSON.stringify({ ...qaHandoff, name: "qa-fallback" }));
  const finished = await createGraph(qaHandoff, "sidebar-finished-key");
  await api.json(`/api/graphs/${finished}/run`, { method: "POST" });
  await waitFor(async () => (await api.json<any>(`/api/graphs/${finished}`)).live?.status, (status) => status === "done");
  await api.json(`/api/graphs/${finished}/finish`, { method: "POST" });
  await page.reload();
  await expect(page.getByText("Sidebar generated title", { exact: true })).toBeVisible();
  await expect(page.getByText("Sidebar saved key", { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Projects and activity" }).getByText("Qa fallback", { exact: true })).toBeVisible();
  const toggle = page.getByRole("button", { name: "Finished (1)" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText(finished, { exact: true })).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText(finished, { exact: true })).toHaveCount(0);
});

test("sidebar searches titles and IDs across projects, shows empty state, and sorts matches", async ({ page, api, server, createGraph }) => {
  await createGraph(qaHandoff, "qa-alpha");
  await createGraph(qaHandoff, "qa-zulu");
  const dir = join(server.projectDir, "second-project");
  const second = await api.json<{ id: string }>("/api/projects", { method: "POST", headers: json, body: JSON.stringify({ path: dir }) });
  await api.json(`/api/projects/${second.id}/graphs`, { method: "POST", headers: json, body: JSON.stringify({ name: "qa-pick", goal: qaPick.goal }) });
  const graphDir = join(dir, ".graph", "qa-pick");
  await writeFile(join(graphDir, "graph.json"), JSON.stringify(qaPick));
  await page.reload();
  const search = page.getByRole("searchbox", { name: "Search graphs across all projects" });
  const results = page.getByRole("region", { name: "Graph search results" });
  await search.fill("qa-pick");
  const match = results.locator(".trow").filter({ hasText: "Qa pick" });
  await expect(match).toContainText("second-project");
  await search.fill("no-such-graph-xyz");
  await expect(page.getByRole("status")).toHaveText("No matching graphs");
  await search.fill("qa-");
  const rows = results.locator(".trow .tname");
  await expect(rows).toHaveCount(3);
  const titles = await rows.allTextContents();
  expect(titles).toEqual(["qa-alpha", "qa-zulu", "Qa pick"]); // sorted by title within each project
});
