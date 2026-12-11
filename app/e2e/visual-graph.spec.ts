import { test, expect } from "./support/test.ts";
import { qaLoop, qaStableRun, qaLegacy } from "./support/graphs.ts";
import type { Graph } from "../src/shared/types.ts";

// These screenshots are review artifacts only; e2e/screenshots is gitignored.
test("@visual graph and Architect states 08–14", async ({ page, api, createGraph, waitFor }) => {
  test.setTimeout(120_000);
  const name = await createGraph({ ...qaLoop, nodes: qaLoop.nodes.map((n) => n.id === "plan" ? { ...n, prompt: n.prompt.replace("DIRECTIVE: ", "DIRECTIVE: ASK Continue the visual run?; ") } : n) }, "visual-graph");
  const projects = await api.json<Array<{ id: string }>>("/api/projects");
  const projectId = projects[0]!.id;
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId, name });
  await page.reload();
  await expect(page.getByTitle("Repeat a build until the condition passes", { exact: true })).toBeVisible();

  // 08 — proposal diff. Ask Architect for a harmless, explicit graph edit; capture once
  // the proposal is actually present rather than relying on a timing delay.
  await page.getByPlaceholder("Talk to the Architect: ask why, request changes, re-plan…").fill("Add a small documentation node named proposal-note that writes proposal.md, connected after finish.");
  await page.getByRole("button", { name: "Send" }).last().click();
  await expect(page.getByText(/Proposal v\d+/)).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: "e2e/screenshots/08-proposal.png", fullPage: true });

  // 09 — running nodes, reached through the real run control and observed via API state.
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("button", { name: "Run graph", exact: true }).click();
  await waitFor(async () => (await api.json<any>(`/api/projects/${projectId}/graphs/${name}`)).live?.status, (s) => s === "running", "graph enters running state");
  await expect(page.getByTestId("rf__node-plan")).toContainText(/running|needs you/i);
  await page.screenshot({ path: "e2e/screenshots/09-running.png", fullPage: true });

  // 10 — Architect action cards: capture after a real Architect conversation/action is rendered.
  await page.getByPlaceholder("Talk to the Architect: ask why, request changes, re-plan…").fill("Please explain the current graph and its flow.");
  await page.getByRole("button", { name: "Send" }).last().click();
  await expect(page.locator(".tl-action.pause_run")).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: "e2e/screenshots/10-action-cards.png", fullPage: true });

  // Use a separate graph with the harness's deliberate held-node check. The node becomes held
  // on its first check failure, a deterministic live state.
  await api.json("/api/settings/run", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ raiseAfter: 1 }) });
  const heldName = await createGraph({ ...qaStableRun, nodes: qaStableRun.nodes.map((n) => n.id === "held" ? { ...n, isolation: "host", output: { ...n.output, check: "test -f missing-fixture-marker" } } : n) }, "visual-held");
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId, name: heldName });
  await page.reload();
  await expect(page.getByTitle("Exercise running and held node lifecycle", { exact: true })).toBeVisible();
  const heldRun = page.getByRole("button", { name: /Run graph|Start run|Run/ }).first();
  await heldRun.click();
  await waitFor(async () => (await api.json<any>(`/api/projects/${projectId}/graphs/${heldName}`)).live?.nodes?.held?.status,
    (s) => s === "held", "held node state");
  await expect(page.getByText(/held/i).first()).toBeVisible();
  await page.screenshot({ path: "e2e/screenshots/11-held.png", fullPage: true });

  // 12 — loop count: run the loop fixture (its gate routes `again` once, then `pass`) and
  // capture the back edge after it has been taken exactly once.
  const loopName = await createGraph(qaLoop, "visual-loop-count");
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId, name: loopName });
  await page.reload();
  const loopGraph = await api.json<{ graph: Graph }>(`/api/projects/${projectId}/graphs/${loopName}`);
  expect(loopGraph.graph.edges.filter((edge) => edge.from === "gate" && edge.to === "build")).toHaveLength(1);
  await expect(page.locator(".elabel.loop")).toContainText("↶ again · 0 passes");
  await page.getByRole("button", { name: "Run graph", exact: true }).click();
  await expect(page.locator(".elabel.loop")).toContainText("↶ again · 1 pass", { timeout: 30_000 });
  await page.screenshot({ path: "e2e/screenshots/12-loop-count.png", fullPage: true });

  // 13 — legacy graph is displayed read-only, never executed.
  const legacyName = await createGraph(qaLegacy as unknown as Graph, "visual-legacy");
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId, name: legacyName });
  await page.reload();
  await expect(page.getByRole("note")).toContainText("Legacy graph: display only");
  await page.screenshot({ path: "e2e/screenshots/13-legacy.png", fullPage: true });

  // 14 — select a real node and assert its inspector/panel is open.
  const card = page.locator(".node").first();
  await expect(card).toBeVisible();
  await card.click();
  await expect(page.getByRole("button", { name: "Back to Architect" })).toBeVisible();
  await page.screenshot({ path: "e2e/screenshots/14-node-panel.png", fullPage: true });
});
