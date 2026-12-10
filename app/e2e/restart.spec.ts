import { test, expect } from "./support/test.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { qaHandoff, qaStableRun } from "./support/graphs.ts";

test("a killed server resumes its run once from the same scratch root", async ({ page, server, api, createGraph, waitFor }) => {
  const graphName = await createGraph({ ...qaHandoff, nodes: qaHandoff.nodes.map((node) => ({ ...node, isolation: "host" as const, ...(node.id === "draft" ? { prompt: node.prompt.replace("DIRECTIVE: ", "DIRECTIVE: ASK Continue the recovered draft?; ") } : {}) })) }, "restart-recovery");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const path = `/api/projects/${project.id}/graphs/${graphName}`;
  const start = await api.request(`${path}/run`, { method: "POST" });
  expect(start.status, await start.clone().text()).toBe(200);
  const runView = async () => (await api.json<{ live: { status: string; nodes: Record<string, { status: string }> } }>(path)).live;
  await waitFor(async () => (await runView()).nodes.seed?.status, (status) => status === "done", "seed checkpoint did not complete");

  const pending = await waitFor(async () => (await api.json<any>(path)).live?.inbox.find((i: any) => i.node === "draft" && i.kind === "question" && !i.resolved), Boolean);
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
  await api.json(`${path}/nodes/draft/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskId: pending.taskId, text: "Continue" }) });
  await waitFor(async () => (await runView()).status, (status) => status === "done", "recovered run did not finish");
  expect((await runView()).nodes).toMatchObject({ seed: { status: "done" }, draft: { status: "done" }, review: { status: "done" } });
  expect(await readFile(join(server.projectDir, "draft.md"), "utf8")).toContain("Built from the seed.");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: server.projectDir, encoding: "utf8" }).trim();
  expect(git("log", "--format=%s").split("\n").filter((message) => message.includes("restart-recovery/draft"))).toHaveLength(1);
  expect(git("stash", "list", "--format=%H")).toBe("");
});

test("a paused run stays paused across a server restart until resumed", async ({ page, server, api, createGraph, waitFor }) => {
  const graphName = await createGraph({
    ...qaStableRun,
    nodes: qaStableRun.nodes.map((node) => ({ ...node, isolation: "host" as const,
      ...(node.id === "held" ? { prompt: "DIRECTIVE: WRITE held.md|A benign result.; ASK Continue after the pause?; SUBMIT", output: { files: ["held.md"], summary: true } } : {}) })),
  }, "restart-paused");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const path = `/api/projects/${project.id}/graphs/${graphName}`;
  const start = await api.request(`${path}/run`, { method: "POST" });
  expect(start.status, await start.clone().text()).toBe(200);
  const runView = async () => (await api.json<{ live: { status: string; nodes: Record<string, { status: string }> } }>(path)).live;
  const live = async () => (await api.json<any>(path)).live;
  await waitFor(async () => (await live()).inbox.some((i: any) => i.node === "held" && i.kind === "question" && !i.resolved), Boolean, "node did not park before pause");
  const pause = await api.request(`${path}/run/pause`, { method: "POST" });
  expect(pause.status, await pause.clone().text()).toBe(200);
  await waitFor(async () => (await runView()).status, (status) => status === "paused", "run did not pause");

  await server.restart();
  await page.goto(server.baseURL);
  await waitFor(async () => (await runView()).status, (status) => status === "paused", "paused state was not durable");
  const pausedUntil = Date.now() + 1_000;
  while (Date.now() < pausedUntil) {
    expect((await runView()).status, "run did not stay paused after restart").toBe("paused");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect((await runView()).nodes.held?.status).toBe("waiting");
  const resume = await api.request(`${path}/run`, { method: "POST" });
  expect(resume.status, await resume.clone().text()).toBe(200);
  // Pause resolves the parked question and aborts its tool, so resume continues the node
  // instead of re-asking it: there is no question left to answer here.
  const finished = await waitFor(live, (run) => run.status === "done" || run.status === "attention");
  expect(finished.status, JSON.stringify(finished.inbox)).toBe("done");
  expect((await runView()).nodes).toMatchObject({ stable: { status: "done" }, held: { status: "done" } });
});

test("a parked question survives a server restart and is answered in the same conversation", async ({ page, server, api, createGraph, waitFor }) => {
  const graphName = await createGraph({
    ...qaStableRun,
    nodes: qaStableRun.nodes.map((node) => ({ ...node, isolation: "host" as const,
      ...(node.id === "held" ? { prompt: "DIRECTIVE: ASK Continue after the restart?; WRITE held.md|A benign result.; SUBMIT", output: { files: ["held.md"], summary: true } } : {}) })),
  }, "restart-question");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const path = `/api/projects/${project.id}/graphs/${graphName}`;
  const start = await api.request(`${path}/run`, { method: "POST" });
  expect(start.status, await start.clone().text()).toBe(200);
  const live = async () => (await api.json<any>(path)).live;
  const parked = await waitFor(async () => (await live()).inbox.find((i: any) => i.node === "held" && i.kind === "question" && !i.resolved), Boolean, "node did not park on its question");

  await server.restart();
  await page.goto(server.baseURL);
  const question = await waitFor(async () => (await live()).inbox.find((i: any) => i.node === "held" && i.kind === "question" && !i.resolved), Boolean, "parked question did not survive the restart");
  expect(question.taskId).toBe(parked.taskId);
  expect((await live()).status).not.toBe("done");
  await api.json(`${path}/nodes/held/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskId: question.taskId, text: "Continue" }) });
  const finished = await waitFor(live, (run) => run.status === "done" || run.status === "attention");
  expect(finished.status, JSON.stringify(finished.inbox)).toBe("done");
  expect((await live()).nodes.held).toMatchObject({ status: "done", conversationId: parked.conversationId });
  expect(await readFile(join(server.projectDir, "held.md"), "utf8")).toContain("A benign result.");
});
