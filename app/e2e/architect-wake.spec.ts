import { test, expect } from "./support/test.ts";
import type { GraphNode } from "../src/shared/types.ts";
const agent = (id: string, directive: string, outputFiles: string[], check?: string): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}; SUBMIT`, isolation: "host", input: { files: [] },
  output: { files: outputFiles, summary: true, ...(check ? { check } : {}) },
});

test("a check failure wakes the Architect, holds one node, and lets independent work progress", async ({ page, api, createGraph, waitFor }) => {
  const graphName = await createGraph({
    name: "qa-architect-wake", goal: "Recover a failed check while independent work progresses", version: 1,
    nodes: [
      agent("broken", "WRITE broken.md|# Broken\\nCandidate\\n", ["broken.md"], "test -f repair-marker"),
      agent("independent", "WRITE independent.md|# Independent\\nReady work\\n", ["independent.md"]),
    ], edges: [],
  }, "qa-architect-wake");
  await api.json("/api/settings/run", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ raiseAfter: 1 }) });
  await page.reload();
  await page.getByText(graphName, { exact: true }).first().click();
  await page.getByRole("button", { name: "Run graph" }).click();

  const stateUrl = `/api/graphs/${encodeURIComponent(graphName)}`;
  const raised = await waitFor(async () => (await api.json<any>(stateUrl)).live,
    (run) => run?.nodes?.broken?.status === "held" && run.nodes.independent?.status === "done" && !!run.inbox?.some((item: any) => item.node === "broken" && item.kind === "raise" && (item.to === "architect" || item.to === "user")),
    "check failure should raise and hold broken");
  expect(raised.nodes.broken.status).toBe("held");
  expect(raised.nodes.independent.status).toBe("done");
  expect(raised.inbox).toContainEqual(expect.objectContaining({ node: "broken", kind: "raise", reason: "check-failed", resolved: false }));

  const finalRun = await waitFor(async () => (await api.json<any>(stateUrl)).live,
    (run) => run?.inbox?.some((item: any) => item.node === "broken" && item.kind === "raise" && item.to === "user"),
    "unresolved raise should be handed to the user when Architect turn ends");
  expect(finalRun.nodes.broken.status).toBe("held");
  expect(finalRun.nodes.independent.status).toBe("done");
  // The T3 sidebar signals attention with the row's status icon and needYou bang (no status text line).
  const row = page.getByRole("navigation", { name: "Projects and activity" }).locator(".trow").filter({ hasText: graphName });
  await expect(row.locator(".tstat")).toHaveAttribute("aria-label", "needs you");
  await expect(row.locator(".bang")).toHaveAttribute("aria-label", /need you/);
  await expect(page.locator(".tl-action.notify_user")).toContainText("Needs you: broken (check-failed)");
});
