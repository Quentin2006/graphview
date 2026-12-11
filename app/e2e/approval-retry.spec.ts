import { test, expect } from "./support/test.ts";
import type { Graph } from "../src/shared/types.ts";

const approvalGraph = (name: string, marker: string): Graph => ({
  name,
  goal: "Exercise a harmless held check and deterministic failed-check retry",
  version: 1,
  nodes: [
    {
      id: "held", title: "Held check", prompt: "DIRECTIVE: WRITE held.md|# Held\nHarmless output.\n; SUBMIT",
      isolation: "host", input: { files: [] }, output: { files: ["held.md"], summary: true,
        check: `printf approved > ${marker} # npm publish (classifier fixture only)` },
    },
    {
      id: "failing", title: "Check retry", prompt: "DIRECTIVE: WRITE failed.md|# Failed check\nDeterministic output.\n; SUBMIT",
      isolation: "host", input: { files: [] }, output: { files: ["failed.md"], summary: true,
        // Always fails: reaching maxAttempts is deterministic and the harmless command only reads a file.
        check: "printf 'intentional deterministic check failure\\n'; exit 1" },
    },
  ],
  edges: [],
});

test("Allow/Deny held command and retry after deterministic check maxAttempts", async ({ page, api, createGraph, waitFor, server }) => {
  const graphName = await createGraph(approvalGraph("approval-retry", "allow-marker"));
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
  const heldCard = page.locator(".dock code").filter({ hasText: "printf approved > allow-marker # npm publish (classifier fixture only)" });

  await run();
  await expect.poll(async () => (await view()).inbox?.some((item: any) => item.node === "held" && item.kind === "held" && !item.resolved)).toBe(true);
  await page.reload();
  await page.getByTestId("rf__node-held").click();
  await expect(heldCard).toBeVisible();
  await page.getByRole("button", { name: /^Allow/ }).click();
  await expect.poll(async () => {
    const state = await view();
    return state.inbox?.some((item: any) => item.node === "held" && item.kind === "held" && !item.resolved) ?? false;
  }).toBe(false);
  await expect.poll(async () => (await view()).nodes.held.status).toBe("done");
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  expect(await readFile(join((await view()).nodes.held.workspaceDir, "allow-marker"), "utf8")).toBe("approved");

  // Start a second graph so the Deny branch is exercised independently; denied commands must not create markers.
  const denyName = await createGraph(approvalGraph("approval-retry-deny", "deny-marker"));
  const denyRun = await api.request(`${graphPath(denyName)}/run`, { method: "POST" });
  expect(denyRun.ok).toBeTruthy();
  const denyView = async () => (await api.json<any>(graphPath(denyName))).live;
  await expect.poll(async () => (await denyView()).inbox?.some((item: any) => item.node === "held" && item.kind === "held" && !item.resolved)).toBe(true);
  await page.reload();
  await page.getByRole("navigation", { name: "Projects and activity" }).getByText(denyName, { exact: true }).click();
  await expect(page.locator("header .crumb b")).toHaveText(denyName);
  // The canvas can re-render right after navigation and swallow the first click, so retry until the
  // node panel for the held node is actually open before acting on it.
  await expect(async () => {
    await page.getByTestId("rf__node-held").click();
    await expect(page.getByRole("button", { name: "Deny", exact: true })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole("button", { name: "Deny", exact: true }).click();
  await expect.poll(async () => {
    const state = await denyView();
    return state.inbox?.some((item: any) => item.node === "held" && item.kind === "held" && !item.resolved) ?? false;
  }).toBe(false);
  await expect(readFile(join((await denyView()).nodes.held.workspaceDir, "deny-marker"))).rejects.toMatchObject({ code: "ENOENT" });

  // Use the first graph's independent failed-check node. Its automatic budget is fixed by the fixture settings;
  // observe the surfaced max-attempts feedback before manually retrying.
  const failed = await waitFor(async () => (await view()).nodes?.failing, (node) => node?.status === "needs-user", "Failed check did not reach its attempt limit");
  expect(failed.attempt).toBe(failed.maxAttempts);
  expect(failed.checkFailures).toBe(1);
  await page.getByRole("navigation", { name: "Projects and activity" }).getByText(graphName, { exact: true }).click();
  await expect(page.locator("header .crumb b")).toHaveText(graphName);
  await page.getByTestId("rf__node-failing").click();
  await expect(page.getByText(/Check command failed.*intentional deterministic check failure/s).first()).toBeVisible();
  await expect(page.getByText(new RegExp(`Attempt ${failed.attempt} reached the limit`)).last()).toBeVisible();
  await page.getByRole("button", { name: "Retry", exact: true }).last().click();
  await expect.poll(async () => (await view()).nodes?.failing?.attempt).toBeGreaterThan(failed.attempt);
  const retried = await waitFor(async () => (await view()).nodes?.failing,
    (node) => node?.status === "needs-user" && node.attempt > failed.attempt,
    "Manual Retry did not advance the check node attempt");
  expect(retried.attempt).toBe(failed.attempt + 1);
});
