// One end-to-end unit run that exercises every node kind and edge type with the deterministic faux model.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { directiveModels } from "./directive-model.ts";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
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
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
});

const agent = (id: string, directive: string, files: string[] = [], inputs: string[] = [], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs }, output: { files, summary: true }, ...extra,
});
const command = (id: string, cmd: string, files: string[] = [], inputs: string[] = []): GraphNode => ({
  id, title: id, kind: "command", command: cmd, prompt: "", input: { files: inputs }, output: { files, summary: true },
});
const join = (id: string, directive: string, spec: GraphNode["join"], files: string[] = [], inputs: string[] = [], check?: string): GraphNode => ({
  id, title: id, kind: "join", join: spec, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs },
  output: { files, summary: true, ...(check ? { check } : {}) },
});
const milestone = (id: string, directive: string, approve = false): GraphNode => ({
  id, title: id, kind: "milestone", milestone: { approve }, prompt: `DIRECTIVE: ${directive}`, input: { files: [] }, output: { files: [], summary: true },
});
const fork = (from: string, to: string, label = from) => ({ from, to, label, fork: true });
const edge = (from: string, to: string, label: string) => ({ from, to, label });
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const read = (p: string) => readFileSync(pathJoin(dir, p), "utf8");
const view = async () => (await (await app!.request("/api/graphs/all-kinds")).json() as any).live as LiveRunState;
const waitDone = () => until("all-kinds run to finish", async () => {
  const v = await view();
  return v && (v.status === "done" || v.status === "attention") ? v : null;
});

function graph(): Graph {
  const merged = ["left.md", "right.txt", "shared.md", "n1.txt", "n2.txt"];
  return {
    name: "all-kinds", goal: "one graph with every node kind and edge type", version: 1, parallelCap: 6,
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
      // A check that fails once, then passes on attempt 2.
      agent("flaky", "WRITE flaky.md|flaky; SUBMIT; SUBMIT; SUBMIT", ["flaky.md"], ["choice.md", "user.md"], {
        output: { files: ["flaky.md"], summary: true, check: "test -f flaky-marker || { touch flaky-marker; exit 1; }" },
      }),
      milestone("commitAll", `COMMIT feat: graph work|seed.md,cmd.txt,${merged.join(",")},choice.md,user.md,flaky.md; SUBMIT`),
      agent("final", "WRITE final.txt|final; SUBMIT", ["final.txt"], ["flaky.md"]),
      milestone("commitApproved", "COMMIT feat: final|final.txt; SUBMIT", true),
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
    const { models, model } = directiveModels();
    dir = mkdtempSync(pathJoin(tmpdir(), "graphview-allkinds-"));
    mkdirSync(pathJoin(dir, ".graph", "all-kinds"), { recursive: true });
    writeFileSync(pathJoin(dir, ".graph/all-kinds/graph.json"), JSON.stringify({ ...graph(), defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Example", GIT_AUTHOR_EMAIL: "example@example.invalid", GIT_COMMITTER_NAME: "Example", GIT_COMMITTER_EMAIL: "example@example.invalid" };
    const gitInit = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv });
    gitInit("init", "-q");
    gitInit("config", "user.name", "Example");
    gitInit("config", "user.email", "example@example.invalid");
    writeFileSync(pathJoin(dir, "seed-original.txt"), "untouched\n");
    gitInit("add", "-A");
    gitInit("commit", "-qm", "initial");
    writeFileSync(pathJoin(dir, ".gitignore"), "node_modules/\n");
    mkdirSync(pathJoin(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(pathJoin(dir, "node_modules/pkg/index.js"), "dependency\n");
    writeFileSync(pathJoin(dir, "unrelated.txt"), "user edit, never committed\n");
    engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: model });

    expect((await app.request("/api/graphs/all-kinds/run", { method: "POST" })).status).toBe(200);
    const question = await until("user pick question", async () => {
      const v = await view();
      return v?.inbox.find((i) => i.node === "userPick" && i.kind === "question" && !i.resolved);
    });
    expect(question.text).toContain("Which branch?");
    expect((question as any).options).toEqual(["userA", "userB"]);
    expect(await engine.run.answerQuestion("all-kinds", "userPick", question.taskId!, "userB")).toBe(true);
    const held = await until("approval for second milestone", async () => {
      const v = await view();
      return v?.inbox.find((i) => i.node === "commitApproved" && i.kind === "held" && !i.resolved);
    });
    expect(held.reason).toBe("milestone commit");
    expect(held.text).toContain("final.txt");
    expect(await engine.run.decideHeld("all-kinds", "commitApproved", held.taskId!, true)).toBe(true);

    const v = await waitDone();
    expect(v.status).toBe("done");
    for (const id of ["seed", "cmd", "left", "right", "n1", "n2", "nestedJoin", "mergeJoin", "pickA", "pickB", "agentPick", "userA", "userB", "userPick", "flaky", "commitAll", "final", "commitApproved"])
      expect(v.nodes[id]?.status, `${id} status`).toBe("done");
    expect(v.nodes.cmd.kind).toBe("command");
    expect(v.nodes.cmd.exitCode).toBe(0);
    expect(v.nodes.cmd.conversationId).toBeNull();
    expect(v.nodes.n2.exitCode).toBe(0);
    expect(v.nodes.nestedJoin.conversationId).toBeNull(); // clean nested merge: no LLM
    expect(v.nodes.mergeJoin.conversationId).not.toBeNull(); // conflict went to the resolver
    expect(v.nodes.mergeJoin.conflicts).toEqual(["shared.md"]);
    expect(v.nodes.mergeJoin.mergedBranches).toEqual(["left", "right"]);
    expect(v.nodes.agentPick.picked).toBe("pickB");
    expect(v.nodes.agentPick.mergedBranches).toEqual(["pickB"]);
    expect(v.nodes.userPick.picked).toBe("userB");
    expect(v.nodes.userPick.mergedBranches).toEqual(["userB"]);
    expect(v.nodes.flaky.attempt).toBe(2);
    expect(existsSync(pathJoin(dir, "flaky-marker"))).toBe(true);
    expect(v.nodes.commitAll.commits).toHaveLength(1);
    expect(v.nodes.commitApproved.commits).toHaveLength(1);
    expect(v.inbox.filter((i) => i.kind === "failed" && !i.resolved)).toEqual([]);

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

    // The milestone commits only graph-produced files, never the user's edit.
    expect(git("log", "--format=%s").split("\n")).toEqual(["feat: final", "feat: graph work", "initial"]);
    const firstCommit = git("show", "--name-only", "--format=", "HEAD~1").split("\n").filter(Boolean).sort();
    expect(firstCommit).toEqual([
      "choice.md", "cmd.txt", "flaky.md", "left.md", "n1.txt", "n2.txt", "right.txt", "seed.md", "shared.md", "user.md",
    ].sort());
    expect(git("show", "--name-only", "--format=", "HEAD").trim()).toBe("final.txt");
    expect(git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
  }, 180_000);
});
