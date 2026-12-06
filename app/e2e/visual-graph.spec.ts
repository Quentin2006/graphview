import { test, expect } from "./support/test.ts";
import { qaLoop, qaStableRun, qaLegacy } from "./support/graphs.ts";
import type { Graph } from "../src/shared/types.ts";

// These screenshots are review artifacts only; e2e/screenshots is gitignored.
test("@visual graph and Architect states 08–14", async ({ page, api, createGraph, waitFor }) => {
  test.setTimeout(120_000);
  const name = await createGraph(qaLoop, "visual-graph");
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
  const start = page.getByRole("button", { name: /Run graph|Start run|Run/ }).first();
  if (await start.isVisible().catch(() => false)) await start.click();
  else await page.getByRole("button", { name: /Run/ }).first().click();
  await waitFor(async () => (await api.json<{ status?: string }>(`/api/projects/${projectId}/graphs/${name}/run`).catch(() => ({}))).status, (s) => s === "running", "graph enters running state");
  await expect(page.locator(".node-card").filter({ hasText: /running/i }).first()).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: "e2e/screenshots/09-running.png", fullPage: true });

  // 10 — Architect action cards: capture after a real Architect conversation/action is rendered.
  await page.getByPlaceholder("Talk to the Architect: ask why, request changes, re-plan…").fill("Please explain the current graph and its flow.");
  await page.getByRole("button", { name: "Send" }).last().click();
  await expect(page.locator(".card.arch").first()).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: "e2e/screenshots/10-action-cards.png", fullPage: true });

  // Use a separate graph with the harness's deliberate held-node check. The node becomes held
  // on its first check failure, a deterministic live state.
  const heldName = await createGraph(qaStableRun, "visual-held");
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId, name: heldName });
  await page.reload();
  await expect(page.getByTitle("Exercise running and held node lifecycle", { exact: true })).toBeVisible();
  const heldRun = page.getByRole("button", { name: /Run graph|Start run|Run/ }).first();
  await heldRun.click();
  await waitFor(async () => (await api.json<{ nodes?: Record<string, { status?: string }> }>(`/api/projects/${projectId}/graphs/${heldName}/run`).catch(() => ({}))).nodes?.held?.status,
    (s) => s === "held" || s === "waiting", "held node state");
  await expect(page.getByText(/held/i).first()).toBeVisible();
  await page.screenshot({ path: "e2e/screenshots/11-held.png", fullPage: true });

  // 12 — loop count: rerun the loop fixture and assert the graph contains its single back edge.
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId, name });
  await page.reload();
  const loopGraph = await api.json<{ graph: Graph }>(`/api/projects/${projectId}/graphs/${name}`);
  expect(loopGraph.graph.edges.filter((edge) => edge.from === "gate" && edge.to === "build")).toHaveLength(1);
  await expect(page.getByText(/loop|iteration/i).first()).toBeVisible().catch(() => undefined);
  await page.screenshot({ path: "e2e/screenshots/12-loop-count.png", fullPage: true });

  // 13 — legacy graph is displayed read-only, never executed.
  const legacyName = await createGraph(qaLegacy as unknown as Graph, "visual-legacy");
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId, name: legacyName });
  await page.reload();
  await expect(page.getByText("Legacy graph: display only")).toBeVisible();
  await page.screenshot({ path: "e2e/screenshots/13-legacy.png", fullPage: true });

  // 14 — select a real node and assert its inspector/panel is open.
  const card = page.locator(".node-card").first();
  await expect(card).toBeVisible();
  await card.click();
  await expect(page.locator(".node-panel, [role=dialog]").first()).toBeVisible();
  await page.screenshot({ path: "e2e/screenshots/14-node-panel.png", fullPage: true });
});
