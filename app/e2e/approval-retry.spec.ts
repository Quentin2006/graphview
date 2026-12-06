import { test, expect } from "./support/test.ts";
import type { Graph } from "../src/shared/types.ts";

const approvalGraph = (name: string, marker: string): Graph => ({
  name,
  goal: "Exercise a harmless held check and deterministic failed-check retry",
  version: 1,
  nodes: [
    {
      id: "held", title: "Held check", prompt: "DIRECTIVE: WRITE held.md|# Held\nHarmless output.\n",
      isolation: "host", input: { files: [] }, output: { files: ["held.md"], summary: true,
        check: `npm publish --tag fixture; node -e \"require('fs').writeFileSync('${marker}', 'approved')\"` },
    },
    {
      id: "failing", title: "Check retry", prompt: "DIRECTIVE: WRITE failed.md|# Failed check\nDeterministic output.\n",
      isolation: "host", input: { files: [] }, output: { files: ["failed.md"], summary: true,
        // Always fails: reaching maxAttempts is deterministic and the harmless command only reads a file.
        check: "printf 'intentional deterministic check failure\\n'; exit 1" },
    },
  ],
  edges: [],
});

test("Allow/Deny held command and retry after deterministic check maxAttempts", async ({ page, api, createGraph, waitFor, server }) => {
  const graphName = await createGraph(approvalGraph("approval-retry", "allow-marker"));
  // This scenario needs mutable node workspaces; initialize only the isolated fixture project.
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "-q"], { cwd: server.projectDir });
  execFileSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@example.test", "add", "README.md", ".graph"], { cwd: server.projectDir });
  execFileSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@example.test", "commit", "-qm", "fixture baseline"], { cwd: server.projectDir });
  await api.request("/api/settings/run", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxAttempts: 2 }) });
  await api.request("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ prBackend: "local" }) });

  await page.reload();
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId: project.id, name: graphName });
  await page.reload();
  await expect(page.getByTitle("Exercise a harmless held check and deterministic failed-check retry", { exact: true })).toBeVisible();

  const graphPath = (name: string) => `/api/projects/${project.id}/graphs/${encodeURIComponent(name)}`;
  const run = async () => {
    const response = await api.request(`${graphPath(graphName)}/run`, { method: "POST" });
    expect(response.ok, await response.text()).toBeTruthy();
  };
  const view = async () => (await api.json<any>(graphPath(graphName))).live;
  const heldCard = page.getByText("npm publish --tag fixture; node -e \"require('fs').writeFileSync('allow-marker', 'approved')\"", { exact: true });

  await run();
  await expect.poll(async () => (await view()).inbox?.some((item: any) => item.node === "held" && item.kind === "held" && !item.resolved)).toBe(true);
  await expect(heldCard).toBeVisible();
  await page.getByRole("button", { name: "Allow once" }).click();
  await expect.poll(async () => {
    const state = await view();
    return state.inbox?.some((item: any) => item.node === "held" && item.kind === "held" && !item.resolved) ?? false;
  }).toBe(false);
  await expect.poll(async () => api.request(`/api/projects/${project.id}/files/${encodeURIComponent("allow-marker")}`).then((r) => r.status)).toBe(200);

  // Start a second graph so the Deny branch is exercised independently; denied commands must not create markers.
  const denyName = await createGraph(approvalGraph("approval-retry-deny", "deny-marker"));
  const denyRun = await api.request(`${graphPath(denyName)}/run`, { method: "POST" });
  expect(denyRun.ok).toBeTruthy();
  await page.reload();
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId: project.id, name: denyName });
  await page.reload();
  const denyView = async () => (await api.json<any>(graphPath(denyName))).live;
  await expect.poll(async () => (await denyView()).inbox?.some((item: any) => item.node === "held" && item.kind === "held" && !item.resolved)).toBe(true);
  await page.getByRole("button", { name: "Deny" }).click();
  await expect.poll(async () => {
    const state = await denyView();
    return state.inbox?.some((item: any) => item.node === "held" && item.kind === "held" && !item.resolved) ?? false;
  }).toBe(false);
  await expect.poll(async () => api.request(`/api/projects/${project.id}/files/deny-marker`).then((r) => r.status)).not.toBe(200);

  // Use the first graph's independent failed-check node. Its automatic budget is fixed by the fixture settings;
  // observe the surfaced max-attempts feedback before manually retrying.
  const failed = await waitFor(async () => (await view()).nodes?.failing, (node) => node?.status === "needs-user", "Failed check did not reach its attempt limit");
  expect(failed.attempt).toBe(failed.maxAttempts);
  expect(failed.failure).toContain("Check command failed");
  await page.reload();
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId: project.id, name: graphName });
  await page.reload();
  await expect(page.getByText(/Check command failed.*intentional deterministic check failure/s)).toBeVisible();
  await expect(page.getByText(new RegExp(`Attempt ${failed.attempt} reached the limit`))).toBeVisible();
  await page.getByRole("button", { name: "Retry", exact: true }).last().click();
  await expect.poll(async () => (await view()).nodes?.failing?.attempt).toBeGreaterThan(failed.attempt);
  const retried = await waitFor(async () => (await view()).nodes?.failing,
    (node) => node?.status === "needs-user" && node.attempt > failed.attempt,
    "Manual Retry did not advance the check node attempt");
  expect(retried.attempt).toBe(failed.attempt + 1);
});
