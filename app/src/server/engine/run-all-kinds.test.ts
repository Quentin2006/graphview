// One end-to-end unit run that exercises every node kind and edge type with the deterministic faux model.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { directiveModels } from "./directive-model.ts";
import { KnowledgeStore } from "../knowledge.ts";
import { createApp } from "../app.ts";
import { shellNode } from "../testing/shellnode.ts";
import { createEngine, type Engine } from "./engine.ts";
import { setRunSettings } from "./settings.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(pathJoin(tmpdir(), "graphview-allkinds-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GV_TEST_HOST_ISOLATION = "0";
  process.env.GV_TEST_FAKE_PODMAN = "1";
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.GV_TEST_HOST_ISOLATION;
  delete process.env.GV_TEST_FAKE_PODMAN;
});

const agent = (id: string, directive: string, files: string[] = [], inputs: string[] = [], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs }, output: { files, summary: true }, ...extra,
});
const command = shellNode;
const join = (id: string, directive: string, spec: GraphNode["join"], files: string[] = [], inputs: string[] = [], check?: string): GraphNode => ({
  id, title: id, kind: "join", join: spec, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs },
  output: { files, summary: true, ...(check ? { check } : {}) },
});
const milestone = (id: string, directive: string): GraphNode => ({
  id, title: id, kind: "milestone", prompt: `DIRECTIVE: ${directive}`, input: { files: [] }, output: { files: [], summary: true },
});
const fork = (from: string, to: string, label = from) => ({ from, to, label, fork: true });
const edge = (from: string, to: string, label: string) => ({ from, to, label });
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const read = (p: string) => readFileSync(pathJoin(dir, p), "utf8");
const view = async () => (await (await app!.request("/api/graphs/all-kinds")).json() as any).live as LiveRunState;
const waitDone = () => until("all-kinds run to finish", async () => {
  const v = await view();
  if (v?.inbox.some((i) => i.kind === "failed" && !i.resolved)) throw new Error(JSON.stringify(v));
  return v && (v.status === "done" || v.status === "attention") ? v : null;
});

function graph(): Graph {
  const merged = ["left.md", "right.txt", "shared.md", "n1.txt", "n2.txt"];
  return {
    name: "all-kinds", goal: "one graph with every node kind and edge type", version: 1, 
    nodes: [
      agent("seed", "WRITE seed.md|seed; SUBMIT", ["seed.md"]),
      command("cmd", "printf 'CMD' > cmd.txt", ["cmd.txt"], ["seed.md"]),
      // Outer fork G1: an agent and a command branch, with a nested fork in the agent branch.
      agent("left", "WRITE left.md|L; WRITE shared.md|LEFT; SUBMIT", ["left.md", "shared.md"], ["cmd.txt"]),
      command("right", "printf 'RIGHT' > shared.md; printf 'R' > right.txt", ["shared.md", "right.txt"], ["cmd.txt"]),
      agent("n1", "WRITE n1.txt|N1; SUBMIT", ["n1.txt"], ["left.md"]),
      command("n2", "printf 'N2' > n2.txt", ["n2.txt"], ["left.md"]),
      join("nestedJoin", "", { mode: "merge-all" }, ["n1.txt", "n2.txt"], ["n1.txt", "n2.txt"]),
      join("mergeJoin", "WRITE shared.md|resolved; SUBMIT", { mode: "merge-all" }, merged, merged, "test \"$(cat shared.md)\" = resolved"),
      // Pick-one by agent: only the chosen branch's file reaches main.
      agent("pickA", "WRITE choice.md|A; SUBMIT", ["choice.md"], ["shared.md"]),
      agent("pickB", "WRITE choice.md|B; SUBMIT", ["choice.md"], ["shared.md"]),
      join("agentPick", "PICK pickB|prefer B; SUBMIT", { mode: "pick-one", pickBy: "agent", criteria: "prefer B" }, ["choice.md"], ["choice.md"]),
      // Pick-one by user: answered programmatically, never by a human.
      agent("userA", "WRITE user.md|A; SUBMIT", ["user.md"], ["choice.md"]),
      agent("userB", "WRITE user.md|B; SUBMIT", ["user.md"], ["choice.md"]),
      join("userPick", "ASKOPT Which branch?|userA,userB; PICK userB|user chose B; SUBMIT", { mode: "pick-one", pickBy: "user" }, ["user.md"], ["user.md"]),
      // A check that fails once, then passes in the same attempt.
      agent("flaky", "WRITE flaky.md|flaky; SUBMIT; SUBMIT; SUBMIT", ["flaky.md"], ["choice.md", "user.md"], {
        output: { files: ["flaky.md"], summary: true, check: "test -f flaky-marker || { touch flaky-marker; exit 1; }" },
      }),
      milestone("commitAll", "VERDICT approve|Graph work verified"),
      agent("final", "WRITE final.txt|final; SUBMIT", ["final.txt"], ["flaky.md"]),
      milestone("commitApproved", "VERDICT approve|Final work verified"),
    ],
    edges: [
      edge("seed", "cmd", "seed.md"),
      fork("cmd", "left"), fork("cmd", "right"),
      fork("left", "n1"), fork("left", "n2"),
      edge("n1", "nestedJoin", "n1.txt"), edge("n2", "nestedJoin", "n2.txt"),
      edge("nestedJoin", "mergeJoin", "nested files"), edge("left", "mergeJoin", "left.md"), edge("right", "mergeJoin", "right.txt"),
      fork("mergeJoin", "pickA"), fork("mergeJoin", "pickB"),
      edge("pickA", "agentPick", "A"), edge("pickB", "agentPick", "B"),
      fork("agentPick", "userA"), fork("agentPick", "userB"),
      edge("userA", "userPick", "A"), edge("userB", "userPick", "B"),
      edge("agentPick", "flaky", "choice.md"), edge("userPick", "flaky", "user.md"),
      edge("flaky", "commitAll", "commit"), edge("commitAll", "final", "committed"), edge("final", "commitApproved", "final.txt"),
    ],
  };
}

describe("one graph with every node kind and edge type", () => {
  it("runs unattended to completion with all merges, retries and both milestones", async () => {
    const systems: string[] = [];
    const { models, model } = directiveModels(undefined, (s) => systems.push(s));
    dir = mkdtempSync(pathJoin(tmpdir(), "graphview-allkinds-"));
    mkdirSync(pathJoin(dir, ".graph", "all-kinds"), { recursive: true });
    writeFileSync(pathJoin(dir, ".graph/all-kinds/graph.json"), JSON.stringify({ ...graph(), nodes: graph().nodes.map((n) => ({ ...n, isolation: "host" })), defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Example", GIT_AUTHOR_EMAIL: "example@example.invalid", GIT_COMMITTER_NAME: "Example", GIT_COMMITTER_EMAIL: "example@example.invalid" };
    const gitInit = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv });
    gitInit("init", "-qb", "main");
    gitInit("config", "user.name", "Example");
    gitInit("config", "user.email", "example@example.invalid");
    writeFileSync(pathJoin(dir, "seed-original.txt"), "untouched\n");
    writeFileSync(pathJoin(dir, ".gitignore"), "node_modules/\n");
    gitInit("add", "seed-original.txt", ".gitignore");
    gitInit("commit", "-qm", "initial");
    mkdirSync(pathJoin(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(pathJoin(dir, "node_modules/pkg/index.js"), "dependency\n");
    writeFileSync(pathJoin(dir, "unrelated.txt"), "user edit, never committed\n");
    setRunSettings({ maxAttempts: 5, parallelCap: 6, mergeNeedsApproval: false });
    // Approved knowledge must reach every LLM-backed node kind, not just agents.
    const knowledge = new KnowledgeStore({ dir: dataDir });
    await knowledge.save({ kind: "constitution", title: "No emojis", body: "Never use emojis in code." });
    engine = await createEngine({ projectDir: dir, dataDir, models, knowledge, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: model });

    // force: this fixture deliberately leaves unrelated.txt uncommitted (dirty-tree warn).
    expect((await app.request("/api/graphs/all-kinds/run", { method: "POST", body: JSON.stringify({ force: true }), headers: { "content-type": "application/json" } })).status).toBe(200);
    const question = await until("user pick question", async () => {
      const v = await view();
      return v?.inbox.find((i) => i.node === "userPick" && i.kind === "question" && !i.resolved);
    });
    expect(question.text).toContain("Which branch?");
    expect((question as any).options).toEqual(["userA", "userB"]);
    expect(await engine.run.answerQuestion("all-kinds", "userPick", question.taskId!, "userB")).toBe(true);
    const v = await waitDone();
    expect(v.status).toBe("done");
    for (const id of ["seed", "cmd", "left", "right", "n1", "n2", "nestedJoin", "mergeJoin", "pickA", "pickB", "agentPick", "userA", "userB", "userPick", "flaky", "commitAll", "final", "commitApproved"])
      expect(v.nodes[id]?.status, `${id} status`).toBe("done");
    expect(v.nodes.nestedJoin.conversationId).toBeNull(); // clean nested merge: no LLM
    expect(v.nodes.mergeJoin.conversationId).not.toBeNull(); // conflict went to the resolver
    expect(v.nodes.mergeJoin.conflicts).toEqual(["shared.md"]);
    expect(v.nodes.mergeJoin.mergedBranches).toEqual(["left", "right"]);
    expect(v.nodes.agentPick.picked).toBe("pickB");
    expect(v.nodes.agentPick.mergedBranches).toEqual(["pickB"]);
    expect(v.nodes.userPick.picked).toBe("userB");
    expect(v.nodes.userPick.mergedBranches).toEqual(["userB"]);
    expect(v.nodes.flaky.attempt).toBe(1);
    expect(v.nodes.flaky.checkFailures).toBe(1);
    expect(existsSync(pathJoin(v.nodes.flaky.workspaceDir!, "flaky-marker"))).toBe(true);
    expect(v.inbox.filter((i) => i.kind === "failed" && !i.resolved)).toEqual([]);

    // Knowledge reaches an agent, a join resolver and a milestone conversation alike.
    for (const marker of ["WRITE seed.md|seed", "# Join rules (merge-all)", "# Milestone rules"]) {
      const sys = systems.find((s) => s.includes(marker));
      expect(sys, marker).toBeTruthy();
      expect(sys).toContain("# Project knowledge (approved by the user)");
      expect(sys).toContain("Never use emojis in code.");
    }

    // File contents from branches, nested join, resolver, both picks and the retrying agent.
    expect(read("seed.md")).toBe("seed");
    expect(read("cmd.txt")).toBe("CMD");
    expect(read("left.md")).toBe("L");
    expect(read("right.txt")).toBe("R");
    expect(read("n1.txt")).toBe("N1");
    expect(read("n2.txt")).toBe("N2");
    expect(read("shared.md")).toBe("resolved");
    expect(read("choice.md")).toBe("B"); // agent-picked branch only
    expect(read("user.md")).toBe("B"); // user-picked branch only
    expect(read("flaky.md")).toBe("flaky");
    expect(read("final.txt")).toBe("final");
    expect(read("unrelated.txt")).toBe("user edit, never committed\n");
    expect(read("node_modules/pkg/index.js")).toBe("dependency\n");
    expect(git("status", "--porcelain")).toContain("?? unrelated.txt");

    // Each agent commit is present; milestones never commit the user's local files.
    expect(git("log", "--format=%s")).toContain("all-kinds/final");
    expect(git("log", "--format=%s")).toContain("all-kinds/flaky");
    expect(git("ls-tree", "--name-only", "main")).not.toContain("unrelated.txt");
    expect(git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
  }, 180_000);
});
