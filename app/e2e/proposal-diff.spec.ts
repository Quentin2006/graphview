import { test, expect } from "./support/test.ts";
import { qaHandoff } from "./support/graphs.ts";
import { join } from "node:path";
import type { Graph, GraphEdge, GraphNode } from "../src/shared/types.ts";

test("preview and apply v2 proposal diff with added node and edge", async ({ page, api, server, createGraph, openGraph, waitFor, architectSend }) => {
  const shared = "\n" + Array.from({ length: 9 }, (_, i) => `Keep fixture requirement ${i + 1}.`).join("\n");
  const name = await createGraph({ ...qaHandoff, nodes: qaHandoff.nodes.map((n) => n.id === "seed" ? { ...n, prompt: n.prompt + shared } : n) }, "proposal-diff");
  await page.reload();
  await openGraph(name);

  const projectId = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!.id;
  const graphPath = `/api/projects/${encodeURIComponent(projectId)}/graphs/${encodeURIComponent(name)}`;
  const original = await api.json<{ graph: Graph }>(graphPath);
  expect(original.graph.version).toBe(1);
  const addedNode: GraphNode = {
    id: "publish", title: "Publish", prompt: "DIRECTIVE: WRITE publish.md|# Publish\\nReady for review.\\n",
    input: { files: ["review.md"] }, output: { files: ["publish.md"], summary: true },
  };
  const addedEdge: GraphEdge = { from: "review-gate", to: "publish", label: "approved" };
  const proposed: Graph = { ...original.graph, version: 2, nodes: [...original.graph.nodes, addedNode], edges: [...original.graph.edges, addedEdge] };

  await architectSend("Propose a publish node");
  const { readFile } = await import("node:fs/promises");
  const stateDir = join(server.root, "data", projectId, "graphs", name);
  await expect(page.getByRole("heading", { name: "Proposal v2" })).toBeVisible();
  await expect(page.getByText(/Proposal v2 — \+1 node/)).toBeVisible();
  // Already auto-entered Proposed mode on proposal arrival; the button now toggles back.
  await expect(page.getByRole("button", { name: "Back to current graph" })).toBeVisible();
  await page.getByRole("button", { name: "Back to current graph" }).click();
  await page.getByRole("button", { name: "Review changes" }).click();
  await expect(page.getByRole("button", { name: "Proposed changes", pressed: true })).toBeVisible();
  await expect(page.getByText("+ new", { exact: true })).toBeVisible();
  await expect(page.getByTestId("rf__node-publish").getByText("Publish", { exact: true })).toBeVisible();
  await expect(page.getByText("added", { exact: true }).first()).toBeVisible();

  await page.getByTestId("rf__node-seed").click();
  await expect(page.getByRole("heading", { name: "Proposed changes" })).toBeVisible();
  const unchanged = page.getByRole("button", { name: /unchanged lines/i });
  await expect(unchanged.first()).toBeVisible();
  await unchanged.first().click();
  await expect(page.getByRole("button", { name: "Collapse unchanged lines" })).toBeVisible();

  // Confirm no duplicate declared outputs and no broad-mount validator diagnostic; this is pure
  // validation of data and deliberately does not mount anything.
  const { validateGraph } = await import("../src/shared/validate.ts");
  const diagnostics = validateGraph(proposed);
  expect(diagnostics.ok, (diagnostics.ok ? [] : diagnostics.errors).join("\n")).toBe(true);
  const outputs = proposed.nodes.flatMap((node) => node.output.files);
  expect(new Set(outputs).size, "proposal must not duplicate output files").toBe(outputs.length);
  expect((diagnostics.ok ? [] : diagnostics.errors).join("\n")).not.toMatch(/mount|host access|broad/i);
  expect(proposed.nodes.every((node) => !node.mounts?.length)).toBe(true);

  await page.getByRole("button", { name: "Back to Architect" }).click();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Proposal applied — review git diff and commit it yourself.")).toBeVisible();
  await waitFor(async () => (await api.json<{ graph: Graph }>(graphPath)).graph.version, (version) => version === 2);
  const saved = await api.json<{ graph: Graph }>(graphPath);
  expect(saved.graph.nodes.map((node) => node.id)).toEqual([...original.graph.nodes.map((node) => node.id), "publish"]);
  expect(saved.graph.edges).toHaveLength(original.graph.edges.length + 1);
  expect(saved.graph.edges.at(-1)).toMatchObject({ ...addedEdge });
  expect(await readFile(join(stateDir, "proposal.json")).then(() => true, () => false)).toBe(false);
});
