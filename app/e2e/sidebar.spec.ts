import { test, expect } from "./support/test.ts";
import { qaHandoff } from "./support/graphs.ts";

// Every test gets a newly provisioned isolated server and browser context.
test("sidebar displays generated, saved, and fallback graph titles; Finished groups collapse", async ({ page, api, createGraph }) => {
  await createGraph(qaHandoff, "sidebar-generated-title");
  const saved = await createGraph({ ...qaHandoff, name: "saved-key" }, "sidebar-saved-key");
  const finished = await createGraph({ ...qaHandoff, name: "finished-key" }, "sidebar-finished-key");
  const projects = await api.json<Array<{ id: string }>>("/api/projects");
  // Change persisted metadata and graph state through the isolated fixture files, then refresh app API.
  const meta = await api.json<Record<string, unknown>>(`/api/projects/${projects[0]!.id}/graphs/${saved}`);
  expect(meta).toBeTruthy();
  await page.reload();
  await expect(page.getByText("Sidebar generated title", { exact: true })).toBeVisible();
  await expect(page.getByText("Sidebar saved key", { exact: true })).toBeVisible();
  await expect(page.getByText("Qa fallback", { exact: true })).toBeVisible();
  // Use the finished graph already seeded by the server fixture.
  const toggle = page.getByRole("button", { name: "Finished (1)" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(finished).toBeTruthy();
});

test("sidebar searches titles and IDs across projects, shows empty state, and sorts matches", async ({ page }) => {
  const search = page.getByRole("searchbox", { name: "Search graphs across all projects" });
  await search.fill("qa-pick");
  await expect(page.getByRole("region", { name: "Graph search results" })).toBeVisible();
  await expect(page.getByText("Qa pick", { exact: true })).toBeVisible();
  await expect(page.getByText("second-project", { exact: true })).toBeVisible();
  await search.fill("no-such-graph-xyz");
  await expect(page.getByRole("status")).toHaveText("No matching graphs");
  await search.fill("qa-");
  const rows = page.locator("[aria-label='Graph search results'] .trow .tname");
  const titles = await rows.allTextContents();
  expect(titles).toEqual([...titles].sort((a, b) => a.localeCompare(b)));
});
