// Per-node PR + review + merge loop: approve, changes, GitHub backend via a fake gh,
// and a merge conflict handed back to the node agent.
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { resetTestFakeGh, setIsolationSettingsProvider, testFakeGh } from "./run.ts";
import * as gitflow from "./gitflow.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState, NodePrRecord } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

const textOf = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
  ? content.map((p: any) => p?.type === "text" ? p.text : "").join("") : "";

/** Node agents follow DIRECTIVE plans; reviewers submit the verdicts supplied by the test. */
function models(verdicts: string[]) {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const system = msgs.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system as any) : "";
    const firstUser = textOf(msgs.find((m) => m.role === "user")?.content);
    if (sys.includes("Graphview reviewer")) {
      if (msgs.some((m) => m.role === "toolResult")) return fauxAssistantMessage("Review submitted.");
      const round = Number(/Review round (\d+)/.exec(firstUser)?.[1] ?? 1);
      const verdict = verdicts[round - 1] ?? "approve";
      return fauxAssistantMessage(fauxToolCall("submit_review", {
        verdict: verdict.startsWith("changes") ? "changes" : "approve",
        comments: verdict.includes(":") ? verdict.slice(verdict.indexOf(":") + 1).trim() : `review round ${round}`,
      }), { stopReason: "toolUse" });
    }
    const last = msgs.at(-1);
    if (last?.role === "toolResult" && last.isError &&
      (/simulated first (push|fetch) failure/.test(textOf(last.content)) || sys.includes("Milestone rules (graph PR)"))) {
      return fauxAssistantMessage("The submission failed.");
    }
    const actions = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);
    const outputs = [...firstUser.matchAll(/^- (.+)$/gm)].map((m) => m[1]!.trim());
    const action = actions[msgs.filter((m) => m.role === "toolResult").length];
    if (!action) return fauxAssistantMessage("done.");
    if (action.startsWith("WRITE ")) {
      const rest = action.slice(6); const i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action.startsWith("ASK ")) return fauxAssistantMessage(fauxToolCall("ask_user", { question: action.slice(4) }), { stopReason: "toolUse" });
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs, summary: "done" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 500 }, () => reply as any));
  const m = faux.getModel();
  return { models: registry, model: { provider: m.provider, modelId: m.id } };
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

function git(args: string[], cwd = dir): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const node = (id: string, directive: string, outputs: string[], review = true): GraphNode => ({
  id, title: `Node ${id}`, prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files: outputs, summary: true }, review,
});

async function setup(graph: Graph, verdicts: string[], opts: {
  github?: boolean; rounds?: number; failPushOnce?: boolean; failFetchOnce?: boolean; refuseMerge?: string;
  afterBasePush?: () => void; beforeNodePush?: (refspec: string) => void;
} = {}) {
  dataDir = mkdtempSync(join(tmpdir(), "gv-review-data-"));
  vi.stubEnv("GRAPHVIEW_DATA_DIR", dataDir);
  vi.stubEnv("GV_TEST_HOST_ISOLATION", "0");
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "1");
  // The fixture and engine use real git against local repos, not the user's git config.
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(dataDir, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_COUNT", "0");
  vi.stubEnv("GIT_CONFIG_PARAMETERS", undefined);
  dir = mkdtempSync(join(tmpdir(), "gv-review-"));
  git(["init", "-b", "main", "-q"]);
  git(["config", "user.name", "Review Test"]);
  git(["config", "user.email", "review@example.com"]);
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  git(["add", "-A"]); git(["commit", "-qm", "initial"]);
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: "faux/faux-1" }, null, 2));
  const built = models(verdicts);
  setIsolationSettingsProvider(() => ({
    prBackend: opts.github ? "github" : "local", reviewRounds: opts.rounds ?? 3, reviewModel: null,
  }));
  const remoteMerges = new Map<string, { sha: string; previous: string; localBeforeMerge: string; tip: string }>();
  if (opts.github) {
    const remote = join(dataDir, "origin.git");
    git(["init", "-q", "--bare", "-b", "main", remote]);
    const origin = (...args: string[]) => git(["--git-dir", remote, ...args]);
    origin("config", "user.name", "GitHub Test");
    origin("config", "user.email", "github@example.com");
    git(["remote", "add", "origin", remote]);
    git(["push", "-q", "origin", "main"]);
    const realGit = gitflow.systemGitRunner;
    let failPush = opts.failPushOnce;
    let failFetch = opts.failFetchOnce;
    vi.spyOn(gitflow, "systemGitRunner").mockImplementation(async (args, cwd, env) => {
      if (cwd === dir && args.join(" ") === "remote get-url origin")
        return { ok: true, code: 0, stdout: "git@github.com:acme/repo.git\n", stderr: "" };
      if (failFetch && args[0] === "fetch" && args[1] === "--atomic") {
        failFetch = false;
        return { ok: false, code: 1, stdout: "", stderr: "simulated first fetch failure" };
      }
      const refspec = args.at(-1)!;
      if (args[0] === "push" && refspec.includes(":refs/heads/gv/rev/n/")) {
        if (failPush) {
          failPush = false;
          return { ok: false, code: 1, stdout: "", stderr: "simulated first push failure" };
        }
        opts.beforeNodePush?.(refspec);
      }
      const result = await realGit(args, cwd, env);
      if (result.ok && args[0] === "push" && args[3] === "refs/heads/gv/rev/main:refs/heads/gv/rev/main") opts.afterBasePush?.();
      return result;
    });
    vi.stubEnv("GV_TEST_FAKE_GH", "1");
    resetTestFakeGh();
    const fake = testFakeGh();
    const remotePrs = new Map<string, { base: string; head: string }>();
    fake.runner = async (args) => {
      expect(args).not.toContain("--approve");
      fake.calls.push(args);
      let stdout = "";
      const number = args[2]!;
      if (args[1] === "create") {
        const base = args[args.indexOf("--base") + 1]!;
        const head = args[args.indexOf("--head") + 1]!;
        origin("show-ref", "--verify", `refs/heads/${base}`);
        origin("show-ref", "--verify", `refs/heads/${head}`);
        const id = String(42 + remotePrs.size);
        remotePrs.set(id, { base, head });
        stdout = `https://github.com/acme/repo/pull/${id}\n`;
      } else if (args[1] === "merge") {
        if (number === opts.refuseMerge) return { ok: false, code: 1, stdout: "", stderr: "branch protection requires an approving review" };
        const { base, head } = remotePrs.get(number)!;
        const previous = origin("rev-parse", base);
        const localBeforeMerge = git(["rev-parse", base]);
        if (base === "main") {
          expect((await engine!.run.runView("rev"))?.nodes.m.pr).toMatchObject({
            checkoutRecovery: { before: localBeforeMerge, label: expect.stringContaining("graphview milestone rev/m pre-merge ") },
          });
        }
        const tree = origin("merge-tree", "--write-tree", base, head);
        const sha = origin("commit-tree", tree, "-p", previous, "-p", origin("rev-parse", head), "-m", `GitHub merge #${number}`);
        const tip = base === "main" ? origin("commit-tree", tree, "-p", sha, "-m", "Upstream advanced after merge") : sha;
        origin("update-ref", `refs/heads/${base}`, tip, previous);
        remoteMerges.set(number, { sha, previous, localBeforeMerge, tip });
      } else if (args[1] === "view") {
        stdout = JSON.stringify({ mergeCommit: { oid: remoteMerges.get(number)!.sha } });
      }
      return { ok: true, code: 0, stdout, stderr: "" };
    };
  }
  engine = await createEngine({ projectDir: dir, models: built.models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: built.model });
  return remoteMerges;
}

afterEach(async () => {
  await engine?.close().catch(() => {});
  vi.restoreAllMocks();
  engine = undefined; app = undefined;
  setIsolationSettingsProvider(() => ({ prBackend: "auto", reviewRounds: 3, reviewModel: null }));
  vi.unstubAllEnvs();
  resetTestFakeGh();
});

const post = (path: string) => app!.request(path, { method: "POST" });
const view = async (name: string) => (await (await app!.request(`/api/graphs/${name}`)).json()).live as LiveRunState | null;
const waitDone = (name: string) => until(`run ${name} done`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
});
const graphOf = (nodes: GraphNode[]): Graph => ({ name: "rev", goal: "review", version: 1, parallelCap: 2, nodes, edges: [] });
const withMilestone = (first: GraphNode): Graph => ({
  ...graphOf([first, { ...node("m", "SUBMIT", []), kind: "milestone", review: undefined }]),
  edges: [{ from: first.id, to: "m", label: "work" }],
});
const milestoneApproval = () => until("milestone merge approval", async () => {
  const run = await view("rev");
  if (run?.status === "attention") throw new Error(`Run failed before milestone approval: ${JSON.stringify(run.inbox)}`);
  return run?.inbox.find((entry) => entry.node === "m" && entry.kind === "held" && !entry.resolved);
}, 15_000);

describe("per-node PR review loop", () => {
  it("approves on the first round and records the PR", async () => {
    await setup(graphOf([node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])]), ["approve: looks good"]);
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const done = await waitDone("rev");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.reviewRounds).toBe(1);
    expect(done.nodes.a.pr?.rounds).toEqual([expect.objectContaining({ verdict: "approve", comments: "looks good" })]);
    expect(done.nodes.a.pr?.state).toBe("merged");
    expect(git(["log", "--oneline", "gv/rev/main"])).toMatch(/Node a/);
  }, 30_000);

  it("records requested changes and fails into the inbox when the last round is not approved", async () => {
    await setup(graphOf([node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])]), ["changes: please write good"], { rounds: 1 });
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const done = await waitDone("rev");
    expect(done.nodes.a.status).toBe("failed");
    expect(done.nodes.a.pr?.rounds).toEqual([expect.objectContaining({ verdict: "changes", comments: "please write good" })]);
    expect(done.nodes.a.pr?.state).toBe("open");
    expect(done.inbox.some((i) => i.kind === "failed" && i.node === "a")).toBe(true);
  }, 30_000);

  it("merges node and milestone PRs only on GitHub and syncs their respective local bases", async () => {
    const merges = await setup(withMilestone(node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])), ["approve: ok"], { github: true });
    writeFileSync(join(dir, "seed.txt"), "user edit\n");
    writeFileSync(join(dir, "mine.txt"), "untracked\n");
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const held = await milestoneApproval();
    const nodeMerge = merges.get("42")!;
    expect(nodeMerge.localBeforeMerge).toBe(nodeMerge.previous);
    expect(git(["rev-parse", "gv/rev/main"])).toBe(nodeMerge.sha);
    expect(git(["rev-parse", "main"])).toBe(nodeMerge.previous);
    expect(await engine!.run.decideHeld("rev", "m", held.taskId!, true)).toBe(true);
    const done = await waitDone("rev");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.pr?.backend).toBe("github");
    expect(done.nodes.a.pr?.url).toBe("https://github.com/acme/repo/pull/42");
    expect(done.nodes.a.pr?.mergeCommit).toBe(nodeMerge.sha);
    const graphMerge = merges.get("43")!;
    expect(done.nodes.m.status).toBe("done");
    expect(done.nodes.m.pr?.mergeCommit).toBe(graphMerge.sha);
    expect(graphMerge.localBeforeMerge).toBe(graphMerge.previous);
    expect(git(["rev-parse", "main"])).toBe(graphMerge.tip);
    expect(graphMerge.tip).not.toBe(graphMerge.sha);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("A");
    expect(readFileSync(join(dir, "seed.txt"), "utf8")).toBe("user edit\n");
    expect(readFileSync(join(dir, "mine.txt"), "utf8")).toBe("untracked\n");
    expect(git(["stash", "list"])).toBe("");
  const calls = testFakeGh().calls.map((c) => c.join(" "));
    expect(calls.some((c) => c.startsWith("pr create"))).toBe(true);
    expect(calls.some((c) => c.startsWith("pr review"))).toBe(false);
    expect(calls.filter((c) => c.startsWith("pr merge"))).toEqual(["pr merge 42 --merge", "pr merge 43 --merge"]);
  }, 30_000);

  it("reports a retained stash after a local milestone merge conflicts with uncommitted edits", async () => {
    await setup(withMilestone(node("a", "WRITE seed.txt|graph edit; SUBMIT", ["seed.txt"])), ["approve: ok"]);
    writeFileSync(join(dir, "seed.txt"), "user edit\n");
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const held = await milestoneApproval();
    expect(readFileSync(join(dir, "seed.txt"), "utf8")).toBe("user edit\n");
    expect(await engine!.run.decideHeld("rev", "m", held.taskId!, true)).toBe(true);
    const done = await waitDone("rev");
    expect(done.nodes.m.pr?.state).toBe("merged");
    expect(done.nodes.m.summary).toContain('stash@{0} ("graphview milestone rev/m pre-merge ');
    expect(git(["show", "stash@{0}:seed.txt"])).toBe("user edit");
    expect(git(["show", "HEAD:seed.txt"])).toBe("graph edit");
  }, 30_000);

  it("retries a failed first push from the saved lane commit, then creates and merges the PR", async () => {
    const a = { ...node("a", "WRITE a.txt|A; SUBMIT; SUBMIT", ["a.txt"], false), maxAttempts: 1 };
    await setup(graphOf([a]), [], { github: true, failPushOnce: true });
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const first = await waitDone("rev");
    expect(first.nodes.a.failure).toContain("simulated first push failure");
    expect(first.nodes.a.pr?.state).toBe("open");
    const sha = git(["rev-parse", "gv/rev/n/a"]);
    expect(first.nodes.a.pr).toMatchObject({ sha });
    expect(testFakeGh().calls.some((args) => args[1] === "create")).toBe(false);
    expect(await engine!.run.retryNode("rev", "a")).toEqual({ ok: true });
    const done = await waitDone("rev");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.pr).toMatchObject({ state: "merged", sha, url: "https://github.com/acme/repo/pull/42" });
    expect(git(["show", "gv/rev/main:a.txt"])).toBe("A");
  }, 30_000);

  it("retries a failed atomic fetch using the saved lane commit even though the host ref is missing", async () => {
    const a = { ...node("a", "WRITE a.txt|A; SUBMIT; SUBMIT", ["a.txt"], false), maxAttempts: 1 };
    const branch = "refs/heads/gv/rev/n/a";
    await setup(graphOf([a]), [], { github: true, failFetchOnce: true });
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const first = await waitDone("rev");
    expect(first.nodes.a.failure).toContain("simulated first fetch failure");
    const sha = git(["rev-parse", branch], first.nodes.a.workspaceDir);
    expect(first.nodes.a.pr).toMatchObject({ sha, fetchPending: true, state: "open" });
    expect(git(["for-each-ref", "--format=%(objectname)", branch])).toBe("");
    expect(await engine!.run.retryNode("rev", "a")).toEqual({ ok: true });
    const done = await waitDone("rev");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.pr).toMatchObject({ sha, state: "merged", url: "https://github.com/acme/repo/pull/42" });
    expect(done.nodes.a.pr).not.toHaveProperty("fetchPending");
    expect(git(["rev-parse", branch])).toBe(sha);
    expect(git(["show", "gv/rev/main:a.txt"])).toBe("A");
  }, 30_000);

  it("pushes the verified node SHA even if the branch moves just before native git push", async () => {
    const branch = "refs/heads/gv/rev/n/a";
    let sent: string | undefined;
    let verified: string | undefined;
    await setup(graphOf([node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"], false)]), [], {
      github: true, beforeNodePush: (refspec) => {
        sent = refspec;
        verified = git(["rev-parse", branch]);
        git(["update-ref", branch, git(["rev-parse", "main"])]);
      },
    });
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const done = await waitDone("rev");
    expect(done.nodes.a.status).toBe("done");
    expect(verified).toMatch(/^[a-f0-9]{40}$/);
    expect(sent).toBe(`${verified}:${branch}`);
    expect(git(["ls-remote", "origin", branch])).toBe(`${verified}\t${branch}`);
    expect(git(["show", "gv/rev/main:a.txt"])).toBe("A");
  }, 30_000);

  it.each([false, true])("refuses a stale node ref on push retry (moved after lane checkout: %s)", async (late) => {
    const a = { ...node("a", "WRITE a.txt|A; SUBMIT; SUBMIT", ["a.txt"], false), maxAttempts: 1 };
    const branch = "refs/heads/gv/rev/n/a";
    let stale: string | undefined;
    await setup(graphOf([a]), [], {
      github: true, failPushOnce: true, afterBasePush: () => {
        if (late && stale) git(["update-ref", branch, stale]);
      },
    });
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const first = await waitDone("rev");
    expect(first.nodes.a.failure).toContain("simulated first push failure");
    const saved = git(["rev-parse", branch]);
    stale = git(["rev-parse", "main"]);
    if (!late) git(["update-ref", branch, stale]);
    expect(await engine!.run.retryNode("rev", "a")).toEqual({ ok: true });
    const retried = await waitDone("rev");
    expect(retried.nodes.a.failure).toContain(`Stale node branch ${branch}: expected saved lane commit ${saved}, found ${stale}`);
    expect(git(["rev-parse", "HEAD"], first.nodes.a.workspaceDir)).toBe(saved);
    expect(git(["ls-remote", "origin", branch])).toBe("");
    expect(testFakeGh().calls.some((args) => args[1] === "create")).toBe(false);
  }, 30_000);

  it("clears checkout recovery after a rejected merge and retries normally after the base advances", async () => {
    const graph = withMilestone(node("a", "WRITE seed.txt|graph edit; SUBMIT", ["seed.txt"]));
    graph.nodes[1]!.prompt += "; SUBMIT";
    await setup(graph, ["approve: ok"]);
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const held = await milestoneApproval();
    writeFileSync(join(dir, "seed.txt"), "conflicting base commit\n");
    git(["commit", "-qam", "conflicting base commit"]);
    writeFileSync(join(dir, "mine.txt"), "keep this untracked work\n");
    expect(await engine!.run.decideHeld("rev", "m", held.taskId!, true)).toBe(true);
    const rejected = await waitDone("rev");
    expect(rejected.nodes.m.failure).toMatch(/conflicts.*seed\.txt/);
    expect(rejected.nodes.m.pr).not.toHaveProperty("checkoutRecovery");
    expect(git(["stash", "list"])).toBe("");
    expect(readFileSync(join(dir, "mine.txt"), "utf8")).toBe("keep this untracked work\n");

    git(["revert", "--no-edit", "HEAD"]);
    expect(await engine!.run.retryNode("rev", "m")).toEqual({ ok: true });
    const retry = await milestoneApproval();
    expect(await engine!.run.decideHeld("rev", "m", retry.taskId!, true)).toBe(true);
    const done = await waitDone("rev");
    expect(done.nodes.m.pr?.state).toBe("merged");
    expect(done.nodes.m.summary).toBe("Graph PR main merged");
    expect(readFileSync(join(dir, "seed.txt"), "utf8")).toBe("graph edit");
    expect(readFileSync(join(dir, "mine.txt"), "utf8")).toBe("keep this untracked work\n");
    expect(git(["stash", "list"])).toBe("");
  }, 30_000);

  it("records the GitHub milestone merge even when its local base has diverged", async () => {
    const merges = await setup(withMilestone(node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])), ["approve: ok"], { github: true });
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const held = await milestoneApproval();
    writeFileSync(join(dir, "local.txt"), "local commit\n");
    git(["add", "local.txt"]);
    git(["commit", "-qm", "local only"]);
    const localSha = git(["rev-parse", "main"]);
    writeFileSync(join(dir, "mine.txt"), "untracked work\n");
    expect(await engine!.run.decideHeld("rev", "m", held.taskId!, true)).toBe(true);
    const done = await waitDone("rev");
    expect(done.nodes.m.status).toBe("done");
    expect(done.nodes.m.pr).toMatchObject({ state: "merged", mergeCommit: merges.get("43")!.sha });
    expect(done.nodes.m.summary).toContain("diverged from origin/main and was not updated");
    expect(git(["rev-parse", "main"])).toBe(localSha);
    expect(git(["show", "main:local.txt"])).toBe("local commit");
    expect(readFileSync(join(dir, "mine.txt"), "utf8")).toBe("untracked work\n");
    expect(git(["stash", "list"])).toBe("");
  }, 30_000);

  it.each(["42", "43"])("surfaces a GitHub merge refusal and leaves PR #%s open", async (number) => {
    const first = node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]);
    await setup(number === "42" ? graphOf([first]) : withMilestone(first), ["approve: ok"], { github: true, refuseMerge: number });
    const sha = git(["rev-parse", "main"]);
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    if (number === "43") {
      const held = await milestoneApproval();
      expect(await engine!.run.decideHeld("rev", "m", held.taskId!, true)).toBe(true);
    }
    const done = await waitDone("rev");
    const failed = done.nodes[number === "42" ? "a" : "m"];
    expect(failed.failure).toContain("branch protection requires an approving review");
    expect(failed.pr?.state).toBe("open");
    expect(failed.pr?.mergeCommit).toBeUndefined();
    expect(git(["rev-parse", number === "42" ? "gv/rev/main" : "main"])).toBe(sha);
    expect(testFakeGh().calls.some((args) => args.includes("--approve"))).toBe(false);
  }, 30_000);

  it("reports a merge conflict on the node's PR and hands it back", async () => {
    await setup({ name: "rev", goal: "conflict", version: 1, parallelCap: 2,
      edges: [{ from: "a", to: "j", label: "a" }, { from: "b", to: "j", label: "b" }],
      nodes: [
        node("a", "WRITE shared.txt|from-a; ASK Ready to submit a?; SUBMIT", ["shared.txt"], false),
        node("b", "WRITE shared.txt|from-b; ASK Ready to submit b?; SUBMIT", ["shared.txt"], false),
        node("j", "WRITE result.txt|J; SUBMIT", ["result.txt"], false),
      ],
    }, []);
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    // Wait for both lanes to branch and write before merging either one. Otherwise b
    // can fetch a's already-merged commit and submit a clean fast-forward instead.
    const ready = await until("both lanes ready to submit", async () => {
      const run = await view("rev");
      const questions = run?.inbox.filter((entry) => entry.kind === "question" && !entry.resolved);
      return questions?.length === 2 ? run : null;
    });
    expect(git(["rev-parse", "HEAD"], ready.nodes.a.workspaceDir)).toBe(
      git(["rev-parse", "HEAD"], ready.nodes.b.workspaceDir),
    );
    const answer = async (id: string) => {
      const question = ready.inbox.find((entry) => entry.kind === "question" && entry.node === id)!;
      expect(await engine!.run.answerQuestion("rev", id, question.taskId!, "Submit now")).toBe(true);
    };
    await answer("a");
    await until("a merged", async () => (await view("rev"))?.nodes.a.pr?.state === "merged");
    await answer("b");
    const conflicted = await until("b's PR conflict", async () => {
      const v = await view("rev");
      const pr = v?.nodes.b.pr as (NodePrRecord & { conflicted?: string[] }) | undefined;
      if (pr?.conflicted?.length) return pr;
      if (pr?.state === "merged" || v?.status === "attention") throw new Error(`Expected b's PR to conflict: ${JSON.stringify(v?.nodes.b)}`);
      return null;
    });
    expect(conflicted).toMatchObject({ state: "open", head: "gv/rev/n/b", conflicted: expect.arrayContaining(["shared.txt"]) });
    await until("conflict instructions in b's conversation", async () => {
      const { items } = await engine!.items(ready.nodes.b.conversationId!);
      return items.some((item) => item.kind === "user" && /merge into gv\/rev\/main conflicted:.*shared\.txt/s.test(item.text));
    });
    expect(git(["show", "gv/rev/main:shared.txt"])).toBe("from-a");
    expect(readFileSync(join(dir, "seed.txt"), "utf8")).toBe("seed\n"); // the user's checkout was untouched
  }, 30_000);
});
