import { test, expect } from "./support/test.ts";
import { qaHandoff } from "./support/graphs.ts";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";

// All folders used by this scenario are contained in the isolated test server root.
test("folder browser adds a project, opens its graph in scope, then removes only that project", async ({ page, server, api }) => {
  await server.assertHealthy();
  const original = (await api.json<Array<{ id: string; isDefault: boolean }>>("/api/projects")).find((p) => p.isDefault)!;

  const scratchPath = join(server.projectDir, "scratch-project");
  await mkdir(scratchPath, { recursive: true });
  // Projects are managed from the sidebar's project-scope popover.
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Projects" });
  await menu.getByRole("menuitem", { name: "Add project" }).click();
  // The initial asynchronous browse populates the path input; wait for that listing
  // before typing, otherwise its response can replace the path we just entered.
  await expect(page.getByRole("button", { name: "Add this folder: home", exact: true })).toBeEnabled();
  const pathInput = page.getByRole("textbox", { name: "Folder path" });
  await pathInput.fill(server.projectDir);
  await pathInput.press("Enter");
  await expect(page.getByRole("button", { name: "Add this folder: project", exact: true })).toBeEnabled();
  const folder = page.locator("button.dir").filter({ hasText: "scratch-project" });
  await expect(folder).toBeVisible();
  await folder.click();
  await page.getByRole("button", { name: "Add this folder: scratch-project" }).click();
  await expect.poll(async () => (await api.json<Array<{ path: string }>>("/api/projects")).some((p) => p.path === scratchPath)).toBe(true);
  const added = (await api.json<Array<{ id: string; path: string }>>("/api/projects")).find((p) => p.path === scratchPath)!;
  expect(added.id).not.toBe(original.id);

  // Identically named graphs are stored separately; API reads must honor the selected project ID.
  const graphName = "same-name-project-graph";
  const originalGraph = { ...qaHandoff, name: graphName, goal: "Original project graph" };
  const scratchGraph = { ...qaHandoff, name: graphName, goal: "Scratch project graph" };
  const seed = async (projectDir: string, graph: typeof originalGraph) => {
    const dir = join(projectDir, ".graph", graphName);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "graph.json"), `${JSON.stringify(graph, null, 2)}\n`);
    await writeFile(join(dir, "meta.json"), `${JSON.stringify({ name: graphName, title: graphName, goal: graph.goal, model: "fixture/directive" }, null, 2)}\n`);
  };
  await seed(server.projectDir, originalGraph);
  await seed(scratchPath, scratchGraph);
  const originalRead = await api.json<{ graph: { goal: string } }>(`/api/projects/${original.id}/graphs/${graphName}`);
  const scratchRead = await api.json<{ graph: { goal: string } }>(`/api/projects/${added.id}/graphs/${graphName}`);
  expect(originalRead.graph.goal).toBe("Original project graph");
  expect(scratchRead.graph.goal).toBe("Scratch project graph");

  await page.reload();
  // The flat sidebar lists identically named graphs from every project; the scratch project's
  // row is the one whose tooltip carries the scratch folder path and goal.
  const scratchRow = page.locator(`.trow[title*="${scratchPath}"]`);
  await expect(scratchRow).toHaveCount(1);
  await expect(scratchRow).toContainText(graphName);
  await scratchRow.click();
  await expect(page.locator("header .crumb b")).toHaveAttribute("title", "Scratch project graph");

  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await expect(page.getByRole("menu", { name: "Projects" }).getByRole("menuitem", { name: "scratch-project" })).toBeVisible();
  await page.getByRole("button", { name: "Remove project scratch-project" }).click();
  await expect(page.getByText("Remove “scratch-project” from Graphview? Its folder and graphs stay on disk.")).toBeVisible();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.locator(`.trow[title*="${scratchPath}"]`)).toHaveCount(0);
  await expect(page.getByRole("menu", { name: "Projects" }).getByRole("menuitem", { name: "scratch-project" })).toHaveCount(0);
  const remaining = await api.json<Array<{ id: string }>>("/api/projects");
  expect(remaining.map((p) => p.id)).toContain(original.id);
  expect(remaining.map((p) => p.id)).not.toContain(added.id);
  expect(JSON.parse(await readFile(join(scratchPath, ".graph", graphName, "graph.json"), "utf8")).goal).toBe("Scratch project graph");
});
