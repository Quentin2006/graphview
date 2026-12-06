import { test, expect } from "./support/test.ts";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { qaHandoff, qaStableRun } from "./support/graphs.ts";

async function initializeProject(projectDir: string): Promise<void> {
  execFileSync("git", ["init", "-q"], { cwd: projectDir });
  execFileSync("git", ["config", "user.email", "e2e@example.invalid"], { cwd: projectDir });
  execFileSync("git", ["config", "user.name", "E2E"], { cwd: projectDir });
  await writeFile(join(projectDir, ".gitignore"), ".graph/\n");
  execFileSync("git", ["add", "README.md", ".gitignore"], { cwd: projectDir });
  execFileSync("git", ["commit", "-qm", "initial fixture"], { cwd: projectDir });
}

test("a killed server resumes its run once from the same scratch root", async ({ page, server, api, createGraph, waitFor }) => {
  const graphName = await createGraph({ ...qaHandoff, nodes: qaHandoff.nodes.map((node) => ({ ...node, isolation: "host" as const })) }, "restart-recovery");
  await initializeProject(server.projectDir);
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const path = `/api/projects/${project.id}/graphs/${graphName}`;
  const start = await api.request(`${path}/run`, { method: "POST" });
  expect(start.status, await start.clone().text()).toBe(200);
  const runView = async () => (await api.json<{ live: { status: string; nodes: Record<string, { status: string }> } }>(path)).live;
  await waitFor(async () => (await runView()).nodes.seed?.status, (status) => status === "done", "seed checkpoint did not complete");

  const oldChild = server.process;
  const oldPid = oldChild.pid;
  oldChild.kill("SIGKILL");
  await new Promise<void>((resolve, reject) => {
    if (oldChild.exitCode !== null) return resolve();
    const timer = setTimeout(() => reject(new Error("killed server child did not exit")), 5_000);
    oldChild.once("exit", () => { clearTimeout(timer); resolve(); });
  });
  await server.restart();
  expect(server.process.pid).not.toBe(oldPid);
  await page.goto(server.baseURL);
  await expect(page.locator("body")).not.toContainText("Internal Server Error");
  await waitFor(async () => (await runView()).status, (status) => status === "done", "recovered run did not finish");
  expect((await runView()).nodes).toMatchObject({ seed: { status: "done" }, draft: { status: "done" }, review: { status: "done" } });
  expect(await readFile(join(server.projectDir, "draft.md"), "utf8")).toContain("Built from the seed.");
  const laneRoot = join(server.root, "data", "lanes");
  const entries = await readdir(laneRoot, { recursive: true });
  const repos = entries.filter((entry) => entry.endsWith(".git"));
  expect(repos.length).toBeGreaterThan(0);
  let draftCommits = 0;
  for (const entry of repos) {
    const repo = join(laneRoot, entry.slice(0, -"/.git".length));
    const messages = execFileSync("git", ["-C", repo, "log", "--format=%s"], { encoding: "utf8" }).split("\n");
    draftCommits += messages.filter((message) => message.includes("restart-recovery/draft")).length;
    expect(execFileSync("git", ["-C", repo, "stash", "list", "--format=%H"], { encoding: "utf8" }).trim()).toBe("");
  }
  expect(draftCommits).toBe(1);
});

test("a paused run stays paused across a server restart until resumed", async ({ page, server, api, createGraph, waitFor }) => {
  const graphName = await createGraph({
    ...qaStableRun,
    nodes: qaStableRun.nodes.map((node) => ({ ...node, isolation: "host" as const,
      ...(node.id === "held" ? { prompt: "DIRECTIVE: WRITE held.md|# Held\\nA benign result.\\n" } : {}) })),
  }, "restart-paused");
  await initializeProject(server.projectDir);
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const path = `/api/projects/${project.id}/graphs/${graphName}`;
  const start = await api.request(`${path}/run`, { method: "POST" });
  expect(start.status, await start.clone().text()).toBe(200);
  const runView = async () => (await api.json<{ live: { status: string; nodes: Record<string, { status: string }> } }>(path)).live;
  await waitFor(async () => (await runView()).nodes.held?.status, (status) => status === "running", "held checkpoint did not start");
  const pause = await api.request(`${path}/run/pause`, { method: "POST" });
  expect(pause.status, await pause.clone().text()).toBe(200);
  await waitFor(async () => (await runView()).status, (status) => status === "paused", "run did not pause");

  await server.restart();
  await page.goto(server.baseURL);
  await waitFor(async () => (await runView()).status, (status) => status === "paused", "paused state was not durable");
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect((await runView()).status).toBe("paused");
  expect((await runView()).nodes.held?.status).toBe("waiting");
  const resume = await api.request(`${path}/run`, { method: "POST" });
  expect(resume.status, await resume.clone().text()).toBe(200);
  await waitFor(async () => (await runView()).status, (status) => status === "done", "explicitly resumed run did not complete");
  expect((await runView()).nodes).toMatchObject({ stable: { status: "done" }, held: { status: "done" } });
});
