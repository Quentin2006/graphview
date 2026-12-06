import { test, expect } from "./support/test.ts";
import { qaHandoff } from "./support/graphs.ts";
import { join } from "node:path";
import type { Graph, GraphEdge, GraphNode } from "../src/shared/types.ts";

test("preview and apply v2 proposal diff with added node and edge", async ({ page, api, server, createGraph, openGraph, waitFor }) => {
  const name = await createGraph(qaHandoff, "proposal-diff");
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

  // proposal.json is Architect-owned state. Seed it in the isolated test server only; review and
  // approval below use the real production UI and approve API. No graph execution or mounts occur.
  const { mkdir, writeFile, readFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const graphFile = join(server.projectDir, ".graph", name, "graph.json");
  const graphBytes = await readFile(graphFile);
  const base = { sha256: createHash("sha256").update(graphBytes).digest("hex") };
  const proposal = { graph: proposed, diff: [], createdAt: new Date().toISOString(), base };
  const stateDir = join(server.root, "data", "graphs", name);
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "proposal.json"), `${JSON.stringify(proposal, null, 2)}\n`);

  await page.reload();
  await expect(page.getByRole("heading", { name: "Proposal v2" })).toBeVisible();
  await expect(page.getByText("5 nodes · 4 edges")).toBeVisible();
  await page.getByRole("button", { name: "Review changes" }).click();
  await expect(page.getByRole("heading", { name: "Proposed changes" })).toBeVisible();
  await expect(page.getByText("+ new node", { exact: true })).toBeVisible();
  await expect(page.getByText("publish", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("added", { exact: true }).first()).toBeVisible();

  const unchanged = page.getByRole("button", { name: /unchanged lines/i });
  await expect(unchanged.first()).toBeVisible();
  await unchanged.first().click();
  await expect(page.getByRole("button", { name: "Collapse unchanged lines" })).toBeVisible();

  // Confirm no duplicate declared outputs and no broad-mount validator diagnostic; this is pure
  // validation of data and deliberately does not mount anything.
  const { validateGraph } = await import("../src/shared/validate.ts");
  const diagnostics = validateGraph(proposed);
  expect(diagnostics.ok, diagnostics.errors.join("\n")).toBe(true);
  const outputs = proposed.nodes.flatMap((node) => node.output.files);
  expect(new Set(outputs).size, "proposal must not duplicate output files").toBe(outputs.length);
  expect(diagnostics.errors.join("\n")).not.toMatch(/mount|host access|broad/i);
  expect(proposed.nodes.every((node) => !node.mounts?.length)).toBe(true);

  await page.getByRole("button", { name: "Back to Architect" }).click();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Applied. Review git diff and commit it yourself.")).toBeVisible();
  await waitFor(async () => (await api.json<{ graph: Graph }>(graphPath)).graph.version, (version) => version === 2);
  const saved = await api.json<{ graph: Graph }>(graphPath);
  expect(saved.graph.nodes.map((node) => node.id)).toEqual([...original.graph.nodes.map((node) => node.id), "publish"]);
  expect(saved.graph.edges).toHaveLength(original.graph.edges.length + 1);
  expect(saved.graph.edges.at(-1)).toMatchObject(addedEdge);
  expect(await readFile(join(stateDir, "proposal.json")).then(() => true, () => false)).toBe(false);
});
