import { test, expect } from "./support/test.ts";

const graphRow = (page: import("@playwright/test").Page, title: string) => page.locator(".trow").filter({ has: page.locator(".tname", { hasText: title }) }).first();
const openProject = async (page: import("@playwright/test").Page) => {
  const project = page.locator(".prow").filter({ hasText: "project" });
  if (await project.evaluate((el) => el.classList.contains("open"))) return;
  await project.click();
};

test("Finish moves a row to Finished and Reopen restores its prior paused state", async ({ page, createGraph, api }) => {
  const name = await createGraph("qa-handoff", "sidebar-finish-reopen");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate((id) => localStorage.setItem("graphview:expanded", JSON.stringify({ [id]: true })), project.id);
  await page.reload();
  await openProject(page);
  const row = graphRow(page, name);
  await expect(row).toBeVisible();
  await page.getByRole("button", { name: `Finish graph ${name}` }).click();
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await expect(page.getByRole("button", { name: `Reopen graph ${name}` })).toBeVisible();
  await page.getByRole("button", { name: `Reopen graph ${name}` }).click();
  await expect(page.getByRole("button", { name: `Finish graph ${name}` })).toBeVisible();
  const view = await api.json<{ live: { status: string } | null }>(`/api/graphs/${encodeURIComponent(name)}`);
  expect(view.live?.status).toBe("paused");
});

test("Reset a paused run clears only its node state", async ({ page, createGraph, api, scratchRoot }) => {
  const first = await createGraph("qa-handoff", "sidebar-reset-first");
  const second = await createGraph("qa-handoff", "sidebar-reset-second");
  const projectId = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!.id;
  await page.evaluate((id) => localStorage.setItem("graphview:expanded", JSON.stringify({ [id]: true })), projectId);
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const stateDir = join(scratchRoot, "server", "data", projectId, "runs");
  await mkdir(stateDir, { recursive: true });
  const stateFile = join(stateDir, `${first}.json`);
  const makePausedState = (node: string) => ({
    runTaskId: null, status: "paused", pokeSeq: 0,
    nodes: { [node]: { status: "done", kind: "agent", attempt: 1, startedAt: null, finishedAt: null, summary: `${node}-state`, outputFiles: [], failure: null, conversationId: null, lane: null } },
    inbox: [], forks: {}, joins: {}, pendingJoins: [], cleanedJoins: [], lanes: {}, notes: [], graphBranch: null, baseBranch: null, baseCommit: null, graphStart: null, graphPr: null, finishedAt: null, previousStatus: null, actions: [],
  });
  await writeFile(stateFile, JSON.stringify(makePausedState("seed")));
  await writeFile(join(stateDir, `${second}.json`), JSON.stringify(makePausedState("draft")));
  await page.reload();
  await openProject(page);
  await expect(graphRow(page, first)).toBeVisible();
  await page.getByRole("button", { name: `Reset run for graph ${first}` }).click();
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  const firstView = await api.json<{ live: { nodes: Record<string, unknown> } | null }>(`/api/graphs/${encodeURIComponent(first)}`);
  const secondView = await api.json<{ live: { nodes: Record<string, unknown> } | null }>(`/api/graphs/${encodeURIComponent(second)}`);
  expect(firstView.live?.nodes ?? {}).toEqual({});
  expect(secondView.live?.nodes).toHaveProperty("draft");
});

test("Force tooltips distinguish finishing from resetting when the guard offers Force", async ({ page, createGraph, api }) => {
  const finishName = await createGraph("qa-handoff", "sidebar-force-finish");
  const resetName = await createGraph("qa-handoff", "sidebar-force-reset");
  const projectId = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!.id;
  await page.evaluate((id) => localStorage.setItem("graphview:expanded", JSON.stringify({ [id]: true })), projectId);
  await page.reload();
  await openProject(page);

  await page.getByRole("button", { name: `Finish graph ${finishName}` }).click();
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  const finishForce = page.locator("button.sm.primary").filter({ hasText: "Force" });
  if (await finishForce.count()) {
    await expect(finishForce).toHaveAttribute("title", "Skip the unsaved-work check and finish the graph anyway (unmerged work is lost)");
    await page.getByRole("button", { name: "Keep", exact: true }).click();
  }

  await page.getByRole("button", { name: `Reset run for graph ${resetName}` }).click();
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  const resetForce = page.locator("button.sm.primary").filter({ hasText: "Force" });
  if (await resetForce.count()) {
    await expect(resetForce).toHaveAttribute("title", "Skip the unsaved-work check and reset the run anyway (unmerged work is lost)");
  }
});
