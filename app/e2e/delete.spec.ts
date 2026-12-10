import { test, expect } from "./support/test.ts";

async function confirmDelete(page: import("@playwright/test").Page, title: string): Promise<void> {
  // Row actions are hover-gated; hover the row first (as a real mouse would) so they receive events.
  await page.locator(".trow").filter({ hasText: title }).first().hover();
  await page.getByRole("button", { name: `More actions for ${title}` }).click();
  await page.getByRole("menuitem", { name: "Delete graph" }).click();
  const confirmation = page.getByText(`Delete “${title}”?`, { exact: false });
  await expect(confirmation).toBeVisible();
  await page.waitForTimeout(400); // confirm grace guard eats sub-350ms clicks (double-click protection)
  await confirmation.locator("..") // confirmbox parent
    .getByRole("button", { name: "Delete graph", exact: true }).click();
}

test("delete a completed graph and refuse deletion while a graph is running", async ({ page, api, createGraph, waitFor }) => {
  const doneName = await createGraph("qa-handoff", "delete-done-graph");
  const projects = await api.json<Array<{ id: string }>>("/api/projects");
  const projectId = projects[0]?.id;
  expect(projectId).toBeTruthy();

  const sidebar = page.getByRole("navigation", { name: "Projects and activity" });
  // Complete a real run before exercising deletion.
  const completed = await api.request(`/api/projects/${encodeURIComponent(projectId!)}/graphs/${encodeURIComponent(doneName)}/run`, { method: "POST" });
  expect(completed.status).toBe(200);
  await waitFor(async () => {
    const listing = await api.json<Array<{ name: string; status: string }>>("/api/graphs");
    return listing.find((graph) => graph.name === doneName)?.status;
  }, (status) => status === "done", "fixture graph should complete");
  await page.reload();
  await expect(sidebar.getByText(doneName, { exact: true })).toBeVisible();
  await confirmDelete(page, doneName);
  await expect(sidebar.getByText(doneName, { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(sidebar.getByText(doneName, { exact: true })).toHaveCount(0);
  // Poll: the sidebar count can drop as soon as the confirm box replaces the row, while the DELETE is still in flight.
  await expect.poll(async () => (await api.request(`/api/projects/${encodeURIComponent(projectId!)}/graphs/${encodeURIComponent(doneName)}`)).status, { timeout: 15_000 }).toBe(404);

  const runningName = await createGraph("qa-question", "delete-running-graph");
  const started = await api.request(`/api/projects/${encodeURIComponent(projectId!)}/graphs/${encodeURIComponent(runningName)}/run`, { method: "POST" });
  expect(started.status).toBe(200);
  await waitFor(async () => {
    const result = await api.json<{ live?: { status?: string } }>(`/api/graphs/${encodeURIComponent(runningName)}`);
    return result.live?.status;
  }, (status) => status === "running", "fixture graph should be running");
  await page.reload();
  await expect(sidebar.getByText(runningName, { exact: true })).toBeVisible();
  await confirmDelete(page, runningName);
  await expect(page.getByText(/graph is running.*pause the run first/i)).toBeVisible();
  const remainsRunning = await api.json<{ graph: { name: string }; live: { status: string } }>(`/api/graphs/${encodeURIComponent(runningName)}`);
  expect(remainsRunning.graph.name).toBe(runningName);
  expect(remainsRunning.live.status).toBe("running");

  const paused = await api.request(`/api/projects/${encodeURIComponent(projectId!)}/graphs/${encodeURIComponent(runningName)}/run/pause`, { method: "POST" });
  expect(paused.status).toBe(200);
  await waitFor(async () => {
    const result = await api.json<{ live?: { status?: string } }>(`/api/graphs/${encodeURIComponent(runningName)}`);
    return result.live?.status;
  }, (status) => status === "paused", "graph should pause before deletion");
  await page.reload();
  await page.locator(".trow").filter({ hasText: runningName }).first().hover();
  await expect(page.getByRole("button", { name: `More actions for ${runningName}` })).toBeVisible();
  await confirmDelete(page, runningName);
  await expect(sidebar.getByText(runningName, { exact: true })).toHaveCount(0);
  await expect.poll(async () => (await api.request(`/api/projects/${encodeURIComponent(projectId!)}/graphs/${encodeURIComponent(runningName)}`)).status, { timeout: 15_000 }).toBe(404);
});
