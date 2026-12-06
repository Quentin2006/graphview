import { test, expect } from "./support/test.ts";
import type { Graph, GraphNode } from "../src/shared/types.ts";

const runningNode: GraphNode = {
  id: "long", title: "Long-running deterministic node", prompt: "DIRECTIVE: ASK Continue working?", input: { files: [] },
  output: { files: ["long.md"], summary: true },
};
const newNode: GraphNode = {
  id: "edited", title: "Edited node", prompt: "DIRECTIVE: WRITE edited.md|# Edited\nExecuted after live edit.\n; SUBMIT", input: { files: [] },
  output: { files: ["edited.md"], summary: true },
};

// The stable fixture's held node check deliberately retries, keeping the run active while controls are exercised.
test("Architect pauses, resumes and edits a stable live run", async ({ page, api, createGraph, openGraph, architectSend, waitFor, server }) => {
  const graph: Graph = { name: "architect-control", goal: "Exercise running and held node lifecycle", version: 1, nodes: [runningNode], edges: [] };
  const name = await createGraph(graph, `architect-control-${Date.now().toString(36)}`);

  await page.reload();
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, graphName }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name: graphName })), { projectId: project.id, graphName: name });
  await page.reload();
  await openGraph(name);
  const start = await api.request(`/api/graphs/${encodeURIComponent(name)}/run`, { method: "POST" });
  expect(start.ok).toBeTruthy();
  await waitFor(async () => (await api.json<{ live: any }>(`/api/graphs/${encodeURIComponent(name)}`)).live?.nodes?.long?.status, (s) => s === "running", "node should be running");

  await architectSend("Pause this run so I can safely inspect the active node.");
  await expect(page.getByText("Paused run")).toBeVisible({ timeout: 20_000 });
  let live = (await api.json<{ live: any }>(`/api/graphs/${encodeURIComponent(name)}`)).live;
  expect(live.status).toBe("paused");
  expect(live.actions.at(-1)).toMatchObject({ tool: "pause_run", reasoning: expect.stringContaining("Pause this run") });

  await architectSend("Resume the run now; keep the current goal and node intact.");
  await expect(page.getByText("Resumed run")).toBeVisible({ timeout: 20_000 });
  live = await waitFor(async () => (await api.json<{ live: any }>(`/api/graphs/${encodeURIComponent(name)}`)).live, (v) => v?.status === "running", "run should resume");
  expect(live.actions.at(-1)).toMatchObject({ tool: "resume_run", reasoning: expect.stringContaining("Resume the run") });

  await architectSend("Edit the live graph: add a node named edited which writes edited.md with the text Executed after live edit. Do not change the goal.");
  await expect(page.getByText(/Edited node|edited graph/i).first()).toBeVisible({ timeout: 20_000 });
  await waitFor(async () => (await api.json<{ graph: Graph }>(`/api/graphs/${encodeURIComponent(name)}`)).graph.version, (v) => v === 2, "graph version should advance");
  const updated = (await api.json<{ graph: Graph }>(`/api/graphs/${encodeURIComponent(name)}`)).graph;
  expect(updated.goal).toBe(graph.goal);
  expect(updated.nodes.map((n) => n.id)).toContain("edited");
  live = await waitFor(async () => (await api.json<{ live: any }>(`/api/graphs/${encodeURIComponent(name)}`)).live, (v) => v?.actions?.some((a: any) => a.tool === "edit_graph"), "edit action should be logged");
  const action = live.actions.find((a: any) => a.tool === "edit_graph");
  expect(action.reasoning).toBeTruthy();
  await expect(page.getByText(action.reasoning)).toBeVisible();
  await expect(page.getByTestId("rf__node-edited").getByText("Edited node", { exact: true })).toBeVisible();

  const edited = await waitFor(async () => (await api.json<{ live: any }>(`/api/graphs/${encodeURIComponent(name)}`)).live?.nodes?.edited, (n) => n?.status === "done", "new edited node should execute");
  const { readFile } = await import("node:fs/promises");
  expect(await readFile(`${edited.workspaceDir}/edited.md`, "utf8")).toContain("Executed after live edit.");
  await server.assertHealthy();
});
