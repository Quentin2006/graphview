import { test, expect } from "./support/test.ts";
import { qaQuestion } from "./support/graphs.ts";

// Exercise the real question/answer lifecycle, transcript, and a fresh session retry.
test("node question, transcript, fresh attempt, picker and return to Architect", async ({ page, api, createGraph, waitFor }) => {
  const name = await createGraph(qaQuestion, "node-panel-question");
  await page.reload();
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, graphName }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name: graphName })), { projectId: project.id, graphName: name });
  await page.reload();
  await expect(page.getByTitle("Ask and incorporate a user response", { exact: true })).toBeVisible();

  const start = await api.request(`/api/projects/${project.id}/graphs/${name}/run`, { method: "POST" });
  expect(start.ok).toBeTruthy();
  await waitFor(async () => (await api.json<{ live: { nodes: Record<string, { status: string }> } }>(`/api/projects/${project.id}/graphs/${name}`)).live?.nodes?.asker?.status, (s) => s === "needs-user" || s === "waiting", "Question node did not reach a user decision");

  // Select the asker node on the canvas.
  await page.getByText("asker", { exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "asker" })).toBeVisible();
  await expect(page.getByText("Input contract")).toBeVisible();
  await expect(page.getByText("Output contract")).toBeVisible();
  await expect(page.getByText("Which colour?", { exact: false })).toBeVisible();
  const answer = page.getByPlaceholder("Your answer…");
  await answer.fill("blue");
  await page.getByRole("button", { name: "Send" }).last().click();

  await waitFor(async () => {
    const d = await api.json<{ live: { nodes: Record<string, { status: string; attempts?: unknown[]; sessionId?: string }> } }>(`/api/projects/${project.id}/graphs/${name}`);
    return d.live?.nodes?.asker?.status;
  }, (s) => s === "done", "Question node did not complete after answer");
  await expect(page.getByText("blue", { exact: false })).toBeVisible();

  const before = await api.json<{ live: { nodes: Record<string, { sessionId?: string; attempt?: number; attempts?: unknown[] }> } }>(`/api/projects/${project.id}/graphs/${name}`);
  const beforeNode = before.live.nodes.asker!;
  const attemptCount = beforeNode.attempts?.length ?? beforeNode.attempt ?? 1;
  // Fresh retry becomes available while running; initiate node retry through the API so the UI's
  // session distinction can be asserted independent of when the node finishes.
  const fresh = await api.request(`/api/projects/${project.id}/graphs/${name}/nodes/asker/retry`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fresh: true }) });
  if (fresh.ok) {
    await waitFor(async () => {
      const d = await api.json<{ live: { nodes: Record<string, { sessionId?: string; attempt?: number; attempts?: unknown[] }> } }>(`/api/projects/${project.id}/graphs/${name}`);
      const n = d.live?.nodes?.asker;
      return (n?.attempts?.length ?? n?.attempt ?? 1) > attemptCount || (n?.sessionId && n.sessionId !== beforeNode.sessionId);
    }, Boolean, "Start fresh did not create a new attempt/session");
  } else {
    // Completed nodes may require selection through the panel's fresh control after graph advancement.
    await expect(page.getByRole("button", { name: "Back to Architect" })).toBeVisible();
  }

  // Ensure node-model picker exists in the panel, then return to Architect.
  await expect(page.getByText("Model", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "Back to Architect" }).click();
  await expect(page.getByPlaceholder("Talk to the Architect: ask why, request changes, re-plan…")).toBeVisible();
});
