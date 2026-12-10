import { test, expect } from "./support/test.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

test("@smoke New graph form creates an Architect proposal; Apply then Run verifies both nodes and handoff", async ({ page, api, server, waitFor }) => {
  // The sidebar also has a "New graph" scope button; this flow uses the main-column empty-state one.
  const newGraph = page.locator(".maincol").getByRole("button", { name: "New graph", exact: true });
  await expect(newGraph).toBeVisible();
  await newGraph.click();
  await expect(page.getByRole("heading", { name: "New graph" })).toBeVisible();
  const goal = "Build a tiny handoff artifact";
  await page.getByPlaceholder("Describe your goal…").fill(goal);
  await page.getByRole("button", { name: "Send" }).last().click();

  await expect(page.getByRole("heading", { name: "Architect" })).toBeVisible();
  const proposal = await waitFor(async () => {
    const items = await api.json<Array<{ name: string; goal: string; draft?: boolean }>>("/api/graphs");
    const graph = items.find((item) => item.goal === goal && item.draft);
    if (!graph) return null;
    const name = graph.name;
    const data = await api.json<{ proposal: { graph: { name: string; goal: string; nodes: Array<{ id: string; prompt: string; input: { files: string[] }; output: { files: string[] } }>; edges: Array<{ from: string; to: string; label: string }> } } | null }>(`/api/graphs/${encodeURIComponent(name)}`);
    return data.proposal ? { name, graph: data.proposal.graph } : null;
  }, Boolean, "Architect proposal was not stored");
  const name = proposal!.name;
  expect(proposal!.graph.goal).toBe(goal);
  expect(proposal!.graph.nodes.map((node) => node.id)).toEqual(["prepare", "finish"]);
  expect(proposal!.graph.edges).toEqual([{ from: "prepare", to: "finish", label: "prepare.md" }]);
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Proposal applied — review git diff and commit it yourself.")).toBeVisible();

  const applied = await api.json<{ graph: { nodes: Array<{ id: string }>; edges: Array<{ from: string; to: string; label: string }> } }>(`/api/graphs/${encodeURIComponent(name)}`);
  expect(applied.graph.nodes.map((node) => node.id)).toEqual(["prepare", "finish"]);
  expect(applied.graph.edges).toEqual([{ from: "prepare", to: "finish", label: "prepare.md" }]);
  await page.getByRole("button", { name: "Run graph" }).click();
  const finished = await waitFor(async () => {
    const data = await api.json<{ live: { status: string; nodes: Record<string, { status: string; workspaceDir?: string }> } | null }>(`/api/graphs/${encodeURIComponent(name)}`);
    return data.live?.status === "done" ? data.live : null;
  }, Boolean, "Run did not finish");
  expect(finished!.nodes.prepare?.status).toBe("done");
  expect(finished!.nodes.finish?.status).toBe("done");
  const projectFile = (file: string) => readFile(join(finished!.nodes.finish!.workspaceDir!, file), "utf8");
  expect(await projectFile("prepare.md")).toContain("A deterministic handoff.");
  expect(await projectFile("finish.md")).toContain("Uses the prepared note.");
});

test("Discarding an Architect proposal keeps the draft unchanged", async ({ page, api, waitFor, createGraph, architectSend }) => {
  const name = await createGraph("qa-handoff", "discard-draft");
  const before = await api.json<{ graph: unknown }>(`/api/graphs/${name}`);
  await page.reload();
  const graphLink = page.getByLabel("Projects and activity").getByText(name, { exact: true }).first();
  await expect(graphLink).toBeVisible();
  await graphLink.click();
  await architectSend("Propose a replacement for discard");
  await waitFor(() => api.json<{ proposal: unknown }>(`/api/graphs/${name}`), (value) => !!value.proposal, "Discard fixture proposal was not generated");
  const proposed = await api.json<{ graph: unknown; proposal: { graph: unknown } }>(`/api/graphs/${name}`);
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await page.getByRole("button", { name: "Click again to discard", exact: true }).click();
  await expect(page.getByText("Proposal discarded.")).toBeVisible();
  const after = await api.json<{ graph: unknown; proposal: unknown }>(`/api/graphs/${name}`);
  expect(after.graph).toEqual(before.graph);
  expect(proposed.proposal.graph).not.toEqual(before.graph);
  expect(after.proposal).toBeNull();
});
