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
  await waitFor(async () => (await api.json<{ live: { inbox: Array<{kind: string; node: string; resolved: boolean}> } }>(`/api/projects/${project.id}/graphs/${name}`)).live?.inbox.some((item) => item.kind === "question" && item.node === "asker" && !item.resolved), Boolean, "Question node did not reach a user decision");

  await page.reload();
  // Select the asker node on the canvas.
  await page.getByText("asker", { exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "asker" })).toBeVisible();
  await page.locator("summary").filter({ hasText: /^Spec/ }).first().click();
  await expect(page.getByRole("heading", { name: "Input contract" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Output contract" })).toBeVisible();
  await expect(page.getByText("ask.md", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "blue", exact: true })).toBeVisible();
  const live = async () => (await api.json<any>(`/api/projects/${project.id}/graphs/${name}`)).live;
  const before = (await live()).nodes.asker;
  await page.getByRole("button", { name: "Start fresh", exact: true }).click();
  const fresh = await waitFor(async () => (await live()).nodes.asker, (n) => n.conversationId && n.conversationId !== before.conversationId, "fresh session must use a new conversation");
  expect(fresh.attempt).toBeGreaterThan(before.attempt);
  await expect(page.getByRole("button", { name: "blue", exact: true })).toBeVisible();
  // Server-supplied options hide the free-text composer; answer by clicking the option.
  await page.getByRole("button", { name: "blue", exact: true }).click();
  await waitFor(async () => (await live()).nodes.asker.status, (s) => s === "done", "Question node did not complete after answer");
  await page.getByRole("button", { name: /tools · ask_user/ }).click();
  await page.locator(".tl-row").filter({ hasText: "ask_user" }).click();
  await expect(page.locator(".tl-out").filter({ hasText: "blue" })).toBeVisible();

  // Ensure node-model picker exists in the panel meta line, then return to Architect.
  await expect(page.getByRole("button", { name: /Node model/ }).first()).toBeVisible();
  await page.getByRole("button", { name: "Back to Architect" }).click();
  await expect(page.getByPlaceholder("Talk to the Architect: ask why, request changes, re-plan…")).toBeVisible();
});
