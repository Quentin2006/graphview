import { test, expect } from "./support/test.ts";
import { qaHandoff, qaPick } from "./support/graphs.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const json = { "content-type": "application/json" };

test("sidebar displays generated, saved, and fallback graph titles; the Settled (finished) section collapses", async ({ page, api, createGraph, server, waitFor }) => {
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
  // The finished graphs live behind the shared "Settled" shelf, collapsed by default and showing its count.
  const shelf = page.getByRole("button", { name: "Settled" });
  await expect(shelf).toHaveAttribute("aria-expanded", "false");
  await expect(shelf).toContainText("1");
  await shelf.click();
  await expect(shelf).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText(finished, { exact: true })).toBeVisible();
  await shelf.click();
  await expect(shelf).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText(finished, { exact: true })).toHaveCount(0);
});

test("the expanded Settled shelf stays expanded across reloads", async ({ page, api, createGraph, waitFor }) => {
  const finished = await createGraph(qaHandoff, "sidebar-settle-persist");
  await api.json(`/api/graphs/${finished}/run`, { method: "POST" });
  await waitFor(async () => (await api.json<any>(`/api/graphs/${finished}`)).live?.status, (status) => status === "done");
  await api.json(`/api/graphs/${finished}/finish`, { method: "POST" });
  const sidebar = page.getByRole("navigation", { name: "Projects and activity" });
  const shelf = sidebar.getByRole("button", { name: "Settled" });
  await expect(shelf).toHaveAttribute("aria-expanded", "false"); // collapsed by default on a fresh profile
  await shelf.click();
  await expect(shelf).toHaveAttribute("aria-expanded", "true");
  await expect(sidebar.getByText(finished, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("navigation", { name: "Projects and activity" }).getByRole("button", { name: "Settled" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect(sidebar.getByText(finished, { exact: true })).toBeVisible();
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
  // Single-project results carry no project prefix (prefix only spans >1 project).
  await expect(match).toContainText("Qa pick");
  await search.fill("no-such-graph-xyz");
  await expect(page.getByRole("status")).toHaveText("No matching graphs");
  await search.fill("qa-");
  const rows = results.locator(".trow .tname");
  await expect(rows).toHaveCount(3);
  // Flat search results prefix the project name; compare the graph titles themselves.
  const titles = await rows.evaluateAll((els) => els.map((el) => {
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll(".tproj").forEach((n) => n.remove());
    return (copy.textContent ?? "").trim();
  }));
  expect(titles).toEqual(["qa-alpha", "qa-zulu", "Qa pick"]); // sorted by title within each project
});

test("New graph with several projects starts a draft in the picked project, not a scope switch", async ({ page, api, server, createGraph }) => {
  await createGraph(qaHandoff, "qa-existing");
  const dir = join(server.projectDir, "second-project");
  const second = await api.json<{ id: string }>("/api/projects", { method: "POST", headers: json, body: JSON.stringify({ path: dir }) });

  await page.reload();
  // With more than one usable project the header button opens the Projects popover.
  const sidebar = page.getByRole("navigation", { name: "Projects and activity" });
  await sidebar.getByRole("button", { name: "New graph", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Projects" });
  await expect(menu).toBeVisible();
  // Picking a project in "new graph" intent starts a draft there (was: silently switched scope).
  await menu.getByRole("menuitem", { name: "second-project" }).click();
  await expect(page.locator("h2").filter({ hasText: "New graph" })).toBeVisible();
  expect(second.id).toBeTruthy();

  // Opening the menu from the scope button must NOT carry the "new" intent: selecting
  // a project only switches scope, with no draft panel.
  await page.reload();
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await menu.getByRole("menuitem", { name: "second-project" }).click();
  await expect(page.locator("h2").filter({ hasText: "New graph" })).toHaveCount(0);
});
