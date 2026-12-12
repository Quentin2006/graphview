import { expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";
import { createApp } from "../app.ts";
import { createEngine, type Engine, type EngineOptions } from "../engine/engine.ts";
import { resetTestFakePodman, testFakePodman } from "../engine/run.ts";
import { resetPodmanCache } from "../engine/podman.ts";
import { directiveModels } from "../engine/directive-model.ts";

export async function until<T>(label: string, read: () => T | Promise<T>, ms = 12_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= end) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export const agent = (id: string, plan: string, files: string[] = [], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, isolation: "host", prompt: `DIRECTIVE: ${plan}`, input: { files: [] }, output: { files, summary: true }, ...extra,
});
export const milestone = (id: string, verdict = "approve", feedback = "Reviewed the graph") =>
  agent(id, `VERDICT ${verdict}|${feedback}`, [], { kind: "milestone" });
export const edge = (from: string, to: string) => ({ from, to, label: "work" });
export const graphOf = (nodes: GraphNode[], edges: Graph["edges"] = []): Graph => ({ name: "delivery", goal: "Delivery tests", version: 1, nodes, edges });

export function deliveryFixture(graph: Graph, built = directiveModels()) {
  const root = mkdtempSync(join(tmpdir(), "gv-delivery-"));
  const repo = join(root, "repo");
  const dataDir = join(root, "data");
  mkdirSync(repo);
  const git = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf8", env: {
    ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com",
  } }).trim();
  git(["init", "-qb", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(repo, "tracked.txt"), "initial\n");
  git(["add", "."]);
  git(["commit", "-qm", "initial"]);
  mkdirSync(join(repo, ".graph", graph.name), { recursive: true });
  writeFileSync(join(repo, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${built.model.provider}/${built.model.modelId}` }));
  vi.stubEnv("GV_TEST_HOST_ISOLATION", "0");
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "1");
  resetTestFakePodman();
  resetPodmanCache();
  const podman = testFakePodman();
  let active: Engine | undefined;
  let app: ReturnType<typeof createApp>;
  const close = async () => { await active?.close(); active = undefined; };
  const path = `/api/graphs/${graph.name}`;
  const post = (suffix: string, body?: unknown) => app.request(`${path}${suffix}`, { method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  const view = async () => (await active!.run.runView(graph.name))!;
  return {
    root, repo, dataDir, graph, git, podman, close, view, post, branch: `gv/${graph.name}/main`, models: built.models,
    get engine() { return active!; },
    async open(extra: Partial<EngineOptions> = {}) {
      active = await createEngine({ projectDir: repo, dataDir, models: built.models, onPropose: async () => ({ ok: true, text: "stub" }), ...extra });
      app = createApp({ projectDir: repo, engine: active, defaultModel: built.model });
    },
    async start() { expect((await post("/run")).status).toBe(200); },
    async dispose() { await close(); rmSync(root, { recursive: true, force: true }); },
    done: () => until("done or attention", async () => { const v = await view(); return v && ["done", "attention"].includes(v.status) ? v : undefined; }),
    inbox: (node: string, kind: LiveRunState["inbox"][number]["kind"], excluded?: string) => until(`${kind} for ${node}`, async () => {
      const v = await view();
      const item = v?.inbox.find((i) => i.node === node && i.kind === kind && !i.resolved && i.id !== excluded);
      if (!item && v?.status === "attention") throw new Error(JSON.stringify(v));
      return item;
    }),
  };
}
