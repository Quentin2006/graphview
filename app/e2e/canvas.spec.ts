import { test, expect } from "./support/test.ts";
import { qaLegacy, qaLoop, qaSkipConvergence } from "./support/graphs.ts";

async function selectGraph(page: import("@playwright/test").Page, api: { json<T>(path: string): Promise<T> }, graphName: string) {
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId: project.id, name: graphName });
  await page.reload();
}

test("canvas renders distinct node-kind glyphs and node selection", async ({ page, api, createGraph }) => {
  const name = await createGraph("qa-merge-all", "canvas-kinds");
  await selectGraph(page, api, name);
  const cards = page.locator(".node");
  await expect(cards).toHaveCount(5);
  await expect(page.locator(".node .kg[title='Join']")).toHaveText("⑃");
  await expect(page.locator(".node .kg[title='Milestone']")).toHaveText("⚑");
  await expect(page.locator(".node .kg")).toHaveCount(2);
  const left = page.locator(".node").filter({ hasText: "Left" });
  await left.click();
  await expect(left).toHaveClass(/sel/);
  await expect(page.getByRole("heading", { name: "left", exact: true })).toBeVisible();
});

test("loop labels report the exact pass count", async ({ page, api, createGraph, waitFor }) => {
  const name = await createGraph(qaLoop, "canvas-loop-count");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await selectGraph(page, api, name);
  const response = await api.json<{ graph: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> } }>(`/api/projects/${project.id}/graphs/${name}`);
  const gate = response.graph.nodes.find((n) => n.id === "gate")!;
  const build = response.graph.nodes.find((n) => n.id === "build")!;
  // Exercise a rendered live loop counter without starting the graph's agents.
  const current = await page.evaluate(() => JSON.parse(localStorage.getItem("graphview:current") ?? "{}"));
  expect(current.name).toBe(name);
  await expect(page.locator(".node .kg[title='Condition']")).toHaveText("◇");
  expect(gate.id).toBe("gate");
  expect(build.id).toBe("build");
  const loopEdge = response.graph.edges.find((e) => e.from === "gate" && e.to === "build")!;
  expect(loopEdge).toMatchObject({ route: "again" });
  await expect(page.locator(".elabel.loop")).toContainText("↶ again · 0 passes");
  // The qa-loop gate routes `again` once, then `pass`: running it must take the back edge
  // exactly once, so the live label reaches 1 pass (not just the formatted zero).
  await page.getByRole("button", { name: "Run graph" }).click();
  await expect(page.locator(".elabel.loop")).toContainText("↶ again · 1 pass", { timeout: 15_000 });
  const live = await waitFor(
    async () => (await api.json<any>(`/api/projects/${project.id}/graphs/${name}`)).live,
    (l) => l?.nodes?.gate?.loopPasses?.build === 1 && l?.nodes?.gate?.route === "pass",
    "gate loops once then passes",
  );
  expect(live.nodes.build.status).toBe("done");
});

test("chosen and untaken routes, skipped branch, and live convergence are visible", async ({ page, api, createGraph }) => {
  const name = await createGraph(qaSkipConvergence, "canvas-route-convergence");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await selectGraph(page, api, name);
  const route = `/api/projects/${project.id}/graphs/${name}`;
  const data = await api.json<{ graph: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> } }>(route);
  const graph = data.graph as any;
  await page.getByRole("button", { name: "Run graph" }).click();
  await expect(page.locator(".elabel.route")).toHaveCount(2);
  // The chosen-route title only appears once live route state arrives; CI runners can be slow.
  await expect(page.getByTitle(/Chosen: skip/)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Fit View" }).click();
  await expect(page.locator(".elabel.route.chosen")).toContainText("skip");
  await expect(page.locator(".elabel.route.dim")).toContainText("pass");
  await expect(page.getByTestId("rf__node-finish")).toContainText(/Skipped/);
  await expect(page.getByTestId("rf__node-converge")).toContainText(/Done/);
  expect(graph.edges.filter((e: any) => e.to === "converge").map((e: any) => e.from)).toEqual(["gate", "finish", "seed"]);
});

test("Escape closes a sidebar row menu without clearing the canvas selection (Q-181)", async ({ page, api, createGraph }) => {
  const name = await createGraph("qa-merge-all", "canvas-escape-row-menu");
  await selectGraph(page, api, name);
  const node = page.locator(".node").filter({ hasText: "Left" });
  await node.click();
  await expect(node).toHaveClass(/sel/);
  const panelHeading = page.getByRole("heading", { name: "left", exact: true });
  await expect(panelHeading).toBeVisible();
  await page.locator(".trow").filter({ hasText: name }).first().hover();
  await page.getByRole("button", { name: `More actions for ${name}` }).click();
  const menu = page.getByRole("menu", { name: `Actions for ${name}` });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(node).toHaveClass(/sel/);
  await expect(panelHeading).toBeVisible();
});

test("Escape closes the header Projects popover without clearing the canvas selection (Q-181)", async ({ page, api, createGraph }) => {
  const name = await createGraph("qa-merge-all", "canvas-escape-projects");
  await selectGraph(page, api, name);
  const node = page.locator(".node").filter({ hasText: "Left" });
  await node.click();
  await expect(node).toHaveClass(/sel/);
  const panelHeading = page.getByRole("heading", { name: "left", exact: true });
  await expect(panelHeading).toBeVisible();
  await page.locator(".crumb-proj-btn").click();
  const menu = page.getByRole("menu", { name: "Projects" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(node).toHaveClass(/sel/);
  await expect(panelHeading).toBeVisible();
});

test("legacy graph has a read-only banner and disabled run control", async ({ page, api, createGraph }) => {
  const name = await createGraph(qaLegacy as any, "canvas-legacy");
  await selectGraph(page, api, name);
  await expect(page.getByRole("note")).toContainText("Legacy graph: display only");
  await expect(page.getByRole("button", { name: /Run graph/ })).toBeDisabled();
  await page.locator(".node").filter({ hasText: "Legacy command" }).click();
  await expect(page.getByRole("note")).toContainText("Legacy graph: display only");
  await expect(page.getByRole("heading", { name: "Legacy command", exact: true })).toBeVisible();
});
