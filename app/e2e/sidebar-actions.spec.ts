import { test, expect, type ApiFixture } from "./support/test.ts";
import { qaQuestion } from "./support/graphs.ts";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const post = (api: ApiFixture, name: string, path: string) => api.json(`/api/graphs/${name}/${path}`, { method: "POST" });
const view = async (api: ApiFixture, name: string) => (await api.json<any>(`/api/graphs/${name}`)).live;

// Park a real run at a durable question. Asking before writing leaves the worktree clean.
async function park(api: ApiFixture, name: string) {
  await post(api, name, "run");
  await expect.poll(async () => (await view(api, name)).inbox.some((i: any) => i.kind === "question" && !i.resolved)).toBe(true);
  await post(api, name, "run/pause");
  expect((await view(api, name)).status).toBe("paused");
}

test("Finish moves a row to Finished and Reopen restores its prior paused state", async ({ page, createGraph, api }) => {
  const name = await createGraph(qaQuestion, "sidebar-finish-reopen");
  await park(api, name);
  await page.reload();
  await page.locator(".trow").filter({ hasText: name }).first().hover();
  await page.getByRole("button", { name: `More actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: `Finish graph ${name}` }).click();
  // Clean finishes execute from a 5s Undo toast instead of a confirm box.
  await expect.poll(async () => (await view(api, name)).status, { timeout: 15_000 }).toBe("finished");
  await page.getByRole("button", { name: "Settled" }).click(); // finished graphs live behind the Settled shelf
  await page.locator(".trow").filter({ hasText: name }).first().hover();
  await page.getByRole("button", { name: `More actions for ${name}` }).click();
  await expect(page.getByRole("menuitem", { name: `Reopen graph ${name}` })).toBeVisible();
  await page.getByRole("menuitem", { name: `Reopen graph ${name}` }).click();
  await page.locator(".trow").filter({ hasText: name }).first().hover();
  await page.getByRole("button", { name: `More actions for ${name}` }).click();
  await expect(page.getByRole("menuitem", { name: `Finish graph ${name}` })).toBeVisible();
  expect((await view(api, name)).status).toBe("paused");
});

test("Reset a paused run clears only its node state", async ({ page, createGraph, api }) => {
  const first = await createGraph(qaQuestion, "sidebar-reset-first");
  const second = await createGraph(qaQuestion, "sidebar-reset-second");
  await park(api, first);
  await park(api, second);
  const before = await view(api, second);
  // In the sidebar Reset is exposed after Finish; the run was paused without completing it.
  await post(api, first, "finish");
  await page.reload();
  await page.getByRole("button", { name: "Settled" }).click();
  await page.locator(".trow").filter({ hasText: first }).first().hover();
  await page.getByRole("button", { name: `More actions for ${first}` }).click();
  await page.getByRole("menuitem", { name: `Reset run for graph ${first}` }).click();
  await page.waitForTimeout(400); // confirm grace guard eats sub-350ms clicks (double-click protection)
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect.poll(() => view(api, first), { timeout: 15_000 }).toBeNull();
  expect((await view(api, second)).nodes).toEqual(before.nodes);
  expect(before.nodes).toHaveProperty("asker");
});

test("Force tooltips distinguish finishing from resetting when the guard offers Force", async ({ page, createGraph, api, server }) => {
  const finishName = await createGraph(qaQuestion, "sidebar-force-finish");
  const resetName = await createGraph(qaQuestion, "sidebar-force-reset");
  await park(api, finishName);
  const lane = (await view(api, finishName)).nodes.asker.workspaceDir;
  await writeFile(join(lane, "uncommitted.md"), "Unsaved fixture work\n");
  await park(api, resetName);
  await post(api, resetName, "finish");
  // Model an externally recovered lane holding unsaved work after the run was finished.
  const { attachLaneClone, systemGitRunner } = await import("../src/server/engine/gitflow.ts");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const recovered = join(server.root, "data", project.id, "lanes", project.id, resetName, "recovered");
  expect((await attachLaneClone({ hostRepo: server.projectDir, laneDir: recovered, branch: `gv/${resetName}/l/recovered`, from: "main", runner: systemGitRunner })).ok).toBe(true);
  await writeFile(join(recovered, "recovered.md"), "Recovered fixture work\n");
  await page.reload();
  await page.locator(".trow").filter({ hasText: finishName }).first().hover();
  await page.getByRole("button", { name: `More actions for ${finishName}` }).click();
  await page.getByRole("menuitem", { name: `Finish graph ${finishName}` }).click();
  // Unsaved work: the delayed finish executes after the Undo toast, is refused, and surfaces the Force confirm box.
  const force = page.getByRole("button", { name: "Force", exact: true });
  await expect(force).toBeVisible({ timeout: 15_000 });
  await expect(force).toHaveAttribute("title", "Skip the unsaved-work check and finish the graph anyway (unmerged work is lost)");
  await page.waitForTimeout(400); // confirm grace guard
  await page.getByRole("button", { name: "Keep", exact: true }).click();
  await page.getByRole("button", { name: "Settled" }).click();
  await page.locator(".trow").filter({ hasText: resetName }).first().hover();
  await page.getByRole("button", { name: `More actions for ${resetName}` }).click();
  await page.getByRole("menuitem", { name: `Reset run for graph ${resetName}` }).click();
  await page.waitForTimeout(400); // confirm grace guard
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(force).toHaveAttribute("title", "Skip the unsaved-work check and reset the run anyway (unmerged work is lost)");
});

test("Delete confirm text spans the sidebar width, not a squeezed column (Q-201)", async ({ page, createGraph }) => {
  const name = await createGraph(qaQuestion, "sidebar-delete-readable");
  await page.reload();
  await page.locator(".trow").filter({ hasText: name }).first().hover();
  await page.getByRole("button", { name: `More actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: `Delete graph ${name}` }).click();
  const question = page.locator(".confirmbox > span").first();
  await expect(question).toContainText("Delete");
  const box = await question.boundingBox();
  expect(box).not.toBeNull();
  // Sidebar is 256px; the question must get (almost) the full row width, not the
  // ~30px left over after the side-by-side buttons (one character per line).
  expect(box!.width).toBeGreaterThan(150);
  await page.waitForTimeout(400); // confirm grace guard
  await page.getByRole("button", { name: "Keep graph", exact: true }).click();
  await expect(page.locator(".trow").filter({ hasText: name }).first()).toBeVisible();
});

test("Enter on the focused Keep button closes the confirm immediately (Q-183)", async ({ page, createGraph }) => {
  const name = await createGraph(qaQuestion, "sidebar-keep-enter");
  await page.reload();
  // Freeze Date.now before the confirm opens: the 350ms pointer guard then always
  // sees a fresh box, so a swallowed Enter fails deterministically instead of
  // depending on how fast the test reaches the key press.
  await page.clock.setFixedTime(new Date("2026-01-01T00:00:00Z"));
  await page.locator(".trow").filter({ hasText: name }).first().hover();
  await page.getByRole("button", { name: `More actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: `Delete graph ${name}` }).click();
  const keep = page.getByRole("button", { name: "Keep graph", exact: true });
  await expect(keep).toBeFocused();
  await keep.press("Enter");
  await expect(keep).toHaveCount(0);
  await expect(page.locator(".trow").filter({ hasText: name }).first()).toBeVisible();
});

test("clicking elsewhere during rename does not steal focus back to the row (Q-140)", async ({ page, createGraph }) => {
  const name = await createGraph(qaQuestion, "sidebar-rename-focus");
  await page.reload();
  const row = page.locator(".trow").filter({ hasText: name }).first();
  await expect(row).toBeVisible();
  await row.hover();
  await page.getByRole("button", { name: `More actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: `Rename graph ${name}` }).click();
  const input = page.getByRole("textbox", { name: `Rename graph ${name}` });
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();
  // Real mouse click: mousedown focuses the search field, blur commits the rename.
  const search = page.getByRole("searchbox", { name: "Search graphs across all projects" });
  await search.click();
  await expect(input).toHaveCount(0);
  await page.waitForTimeout(300); // let any rAF focus-steal land before asserting
  await expect(search).toBeFocused();

  // Keyboard commit still returns focus to the row.
  await row.hover();
  await page.getByRole("button", { name: `More actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: `Rename graph ${name}` }).click();
  const input2 = page.getByRole("textbox", { name: `Rename graph ${name}` });
  await expect(input2).toBeFocused();
  await input2.press("Enter");
  await expect(input2).toHaveCount(0);
  await expect(row).toBeFocused();
});

test("a parked question marks its row with the needYou bang and tooltip", async ({ page, createGraph, api }) => {
  const name = await createGraph(qaQuestion, "sidebar-need-you");
  await post(api, name, "run");
  await expect.poll(async () => (await view(api, name)).inbox.some((i: any) => i.kind === "question" && !i.resolved)).toBe(true);
  // The needYou count merges from the live run, so the parked graph must be the open one.
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId: project.id, name });
  await page.reload();
  const sidebar = page.getByRole("navigation", { name: "Projects and activity" });
  const row = sidebar.locator(".trow").filter({ hasText: name });
  await expect(row).toBeVisible();
  // Attention kind carries the count on the status icon; the separate "!" bang is suppressed for it.
  await expect(row.locator(".tstat")).toHaveAttribute("aria-label", "1 need you");
  await expect(row.locator(".bang")).toHaveCount(0);
  await expect(row).toHaveAttribute("title", new RegExp(`1 need you`));
});
