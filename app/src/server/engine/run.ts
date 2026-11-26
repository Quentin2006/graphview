// Phase 3: running a graph. The scheduler is one durable Pi Durable task per run ("gv.run"); node statuses, the
// command-lock queue and the inbox live in session document families of the same SQLite file, so a restart resumes
// the schedule. Ported from the spike: the command lock (holder/queue/seq in a doc changed in one harness.commit
// with tx.signal, per-acquire grant keys, the execute()-level re-check that Pi Durable's replay needs because
// beforeTool is never re-run for a call that already passed it, and withoutAbortSignal release in afterTool).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  defineDocFamily, defineExtension, defineSignal, defineTask, defineTool, hook,
  type Extension, type Harness, type Task, ROOT_CONVERSATION_ID, SubmissionSettled, ToolTask,
} from "@earendil-works/pi-durable";
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import picomatch from "picomatch";
import { readArchitect } from "../architect.ts";
import { git, withRepoGit } from "../git.ts";
import { canonical, readJson } from "../fsutil.ts";
import { NODE_ID_RE } from "../../shared/validate.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState, NodeStatus } from "../../shared/runstate.ts";
import { parseModel } from "./settings.ts";
import { projectId } from "./paths.ts";

// ---- durable shapes -----------------------------------------------------------------

export const AskAnswer = defineSignal({ name: "gv.answer", version: 1, schema: obj({ text: str() }) });
export const GateDecision = defineSignal({ name: "gv.gate", version: 1, schema: obj({ allow: bool() }) });
export const Grant = defineSignal({ name: "gv.grant", version: 1, schema: obj({ ok: bool() }) });
export const RunPoke = defineSignal({ name: "gv.poke", version: 1, schema: obj({ ok: bool() }) });

// Doc value types are type aliases with every field present (null, not undefined): Pi Durable stores strict JSON.

export type NodeRunRec = {
  status: NodeStatus;
  conversationId: number | null;
  finishedAt: string | null;
  summary: string | null;
  outputFiles: string[] | null;
  failure: string | null;
  checkpoint: boolean;
  /** Increments per (re)start; the submission notify key `node.<id>.<seq>` derives from it. */
  seq: number;
  /** The submission notify key. Fresh per (re)start: a Pi signal key serves at most one sleep. */
  notifyKey: string | null;
  /** Set once the start submission is admitted; the startup reconcile heals a crash in that window. */
  submitted: boolean;
  /** The graph-branch commit the node's worktree was created from; submit diffs everything against it. */
  baseCommit: string | null;
  /** Node-branch commit held at a checkpoint until approval. */
  pendingCommit: string | null;
  /** After approval a checkpoint can still be sent back with notes. */
  checkpointApproved: boolean;
  /** Durable explanation shown in the node panel after a stale re-run. */
  staleReason: string | null;
  /** Notes for the next submission (checkpoint send-back / spec-issue resume). */
  nextNotes: string | null;
  /** A re-run is pending: its commit must not be reverted until the user answers "Re-run?". */
  pendingRevert: boolean;
  /** Status and causes remembered when a node went stale, so Skip can restore it safely. */
  priorStatus: NodeStatus | null;
  staleCauses: string[] | null;
  skipNote: string | null;
};

/** Durable git intent: written before the git work, cleared only once it has landed. */
export type GitOp = {
  kind: "revert" | "apply";
  node: string;
  hash: string;
  title: string;
  summary: string;
  files: string[];
  nodes: string[];
  hashes: string[];
};

export type InboxRec = {
  id: string;
  kind: "question" | "held" | "spec-issue" | "failed" | "checkpoint" | "rerun";
  node: string;
  conversationId: number;
  /** The parked tool task to signal for question/held items; null for the other kinds. */
  taskId: number | null;
  /** The question, command, issue, failure, checkpoint summary or re-run prompt. */
  text: string;
  /** Changed files on a checkpoint card. */
  files?: string[];
  reason?: string;
  resolved: boolean;
};

export type RunDocState = {
  runTaskId: number | null;
  status: "running" | "paused" | "done" | "attention";
  branch: string;
  /** Increments with every sleep the run task commits; a retry pokes the current key. */
  pokeSeq: number;
  nodes: Record<string, NodeRunRec>;
  inbox: InboxRec[];
  /** In-flight graph-branch write, committed before git so a crash can finish or redo it deterministically. */
  gitOp: GitOp | null;
};

export const RunDoc = defineDocFamily<RunDocState, string>({
  kind: "gv.run", version: 1, scope: "session", family: true,
  initial: () => ({ runTaskId: null, status: "paused" as const, branch: "", pokeSeq: 0, nodes: {}, inbox: [], gitOp: null }),
  checkpointWhen: () => false,
});

/** conversationId → the graph and node it runs (overwritten when a node re-runs in a new conversation). */
export const NodeIndex = defineDocFamily<{ graph: string; node: string }, string>({
  kind: "gv.node-index", version: 1, scope: "session", family: true,
  initial: () => ({ graph: "", node: "" }),
  checkpointWhen: () => false,
});

type LockEntry = { taskId: number; key: string };
type LockState = { holder: LockEntry | null; queue: LockEntry[]; seq: number };

export const LockDoc = defineDocFamily<LockState, string>({
  kind: "gv.lock", version: 1, scope: "session", family: true,
  initial: () => ({ holder: null, queue: [], seq: 0 }),
  checkpointWhen: () => false,
});

const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v));

export { repoGitStats, resetRepoGitStats, withRepoGit } from "../git.ts";

/** Crash hooks are test-only; a production process must never be killed by a stray GV_TEST_* variable. */
const testMode = () => process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

/** The spike's command lock, one instance per graph (doc family key = graph name). */
export class LockManager {
  harness!: Harness;
  readonly graph: string;
  constructor(graph: string) {
    this.graph = graph;
  }

  async acquire(taskId: number, base: string, context: Context): Promise<{ granted: true } | { granted: false; key: string }> {
    return this.harness.commit(async (tx) => {
      const doc = await tx.doc(LockDoc, this.graph, this.graph);
      if (doc.holder?.taskId === taskId) return { granted: true } as const;
      const queued = doc.queue.find((e) => e.taskId === taskId);
      if (queued) return { granted: false, key: queued.key } as const;
      const key = `${base}.${doc.seq}`;
      doc.seq = doc.seq + 1;
      if (doc.holder === null && doc.queue.length === 0) {
        doc.holder = { taskId, key };
        return { granted: true } as const;
      }
      doc.queue = [...plain(doc.queue), { taskId, key }];
      return { granted: false, key } as const;
    }, context);
  }

  /** Remove `taskId` (holder or waiter) and hand the lock to the next live waiter, all in one commit. */
  release(taskId: number, context: Context): Promise<void> {
    return this.harness.commit((tx) => LockManager.rebalance(tx, this.graph, (id) => id !== taskId), context);
  }

  /** Startup, before resume(): drop holder/waiters whose task is no longer live and hand over. */
  async reconcile(context: Context): Promise<void> {
    const watch = await this.harness.watchTaskGraph(context);
    const live = new Set(Object.values(watch.value.tasks).map((n) => Number(n.id)));
    await watch.stop();
    await this.harness.commit((tx) => LockManager.rebalance(tx, this.graph, (id) => live.has(id)), context);
  }

  static async rebalance(tx: Parameters<Parameters<Harness["commit"]>[0]>[0], graph: string, keep: (taskId: number) => boolean): Promise<void> {
    const doc = await tx.doc(LockDoc, graph, graph);
    let holder: LockEntry | null = plain(doc.holder);
    const queue: LockEntry[] = plain(doc.queue).filter((e) => keep(e.taskId));
    if (holder !== null && !keep(holder.taskId)) holder = null;
    if (holder === null) {
      while (queue.length > 0) {
        const next = queue.shift()!;
        // `closed` / `not_found` / `invalid`: that waiter can never run; drop it and try the next one.
        const result = await tx.signal(next.taskId as never, Grant, next.key, { ok: true });
        if (result === "delivered" || result === "duplicate") {
          holder = next;
          break;
        }
      }
    }
    doc.holder = holder;
    doc.queue = queue;
  }
}

// ---- command classification ------------------------------------------------------------
// Best effort, not a sandbox: scripts, `node -e` and npm lifecycle scripts can still run git, and symlinks
// can escape a worktree. A hard guarantee needs an OS sandbox. With per-node worktrees the app still commits
// only contract files and graph/<name> is written only by the app.

// Un-anchored so `cd x && npm test`, `GIT_DIR=.git git commit` and `git -C . commit` are all caught.
const GIT_BLOCK = /\bgit(?:\s+(?:-C\s+\S+|-c\s+\S+|--git-dir(?:=\S+|\s+\S+)|--work-tree(?:=\S+|\s+\S+)))*\s+(commit|push|reset|checkout|switch|branch|merge|rebase|restore)\b/i;
const OUTSIDE_WRITE = /\b(rm|mv|cp|mkdir|touch|tee|ln)\b[^;&|]*\s(\/[A-Za-z0-9_]|\.\.\/)/;
const HOLD = /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b|curl[^|;&]*\|\s*(sudo\s+)?(ba)?sh\b|wget[^|;&]*\|\s*(ba)?sh\b|\bnpm\s+publish\b/;
const LOCK = /\b(npm|pnpm|yarn|bun)\s+(install|ci|publish|test|run\s+build|run\s+test)\b|\bnpx\s+(?:--yes\s+)?prisma\s+(migrate|db)\b|\bdocker(\s+compose)?\s+/;
const SHELL_WRAP = /(?:^|[\s;&|`(])(?:(?:bash|sh|zsh|dash)\s+-c|eval)\s+(['"])([\s\S]*?)\1/i;

/** Look inside `bash -c "…"` / `eval "…"` strings too (bounded so a hostile string cannot spin). */
function unwrap(command: string): string {
  let s = command;
  for (let i = 0; i < 3; i++) {
    const m = SHELL_WRAP.exec(s);
    if (!m) break;
    s = m[2]!;
  }
  return s;
}

export interface Classified { block?: string; hold?: boolean; lock?: boolean }

export function classify(command: string): Classified {
  const inner = unwrap(command);
  if (GIT_BLOCK.test(inner) || GIT_BLOCK.test(command)) return { block: "git history is the app's; never commit, push, reset, check out or branch" };
  if (OUTSIDE_WRITE.test(inner)) return { block: "the command writes outside the node's worktree" };
  // Hold and lock are independent: an approved `npm publish` still waits for the graph's command lock.
  return { ...(HOLD.test(inner) ? { hold: true } : {}), ...(LOCK.test(inner) ? { lock: true } : {}) };
}

// ---- prompts ------------------------------------------------------------------------

export function nodePrompt(node: GraphNode): string {
  return `${node.prompt}

# Graphview node rules (fixed)
- Write ONLY the files in your output contract. Changes outside it fail the node.
- When your work is done, call submit_output(files, summary): the files you wrote, and a short written summary the next node reads.
- When you need a decision from the user, call ask_user(question, options?). The answer comes back as the tool result; keep working after it.
- If your input or the spec is wrong, call flag_spec_issue(message) instead of guessing.
- NEVER run git commit, push, reset, checkout or branch: only the app commits. Blocked commands return an error.
- Commands that touch shared state (install, test, build, migrate, docker) wait for a lock and run one at a time per graph.`;
}

/** The node's first message: its input contract plus each upstream node's summary and output file list. */
export function nodeFirstMessage(graph: Graph, node: GraphNode, upstreamSummaries: string[], attempt: number, notes?: string): string {
  return `Node "${node.id}" — ${node.title} — of graph "${graph.name}". This is run ${attempt}.

# Your input contract
${node.input.files.length ? node.input.files.map((f) => `- ${f}`).join("\n") : "- (none: work from the repository and your instructions)"}

# Upstream handoffs
${upstreamSummaries.length ? upstreamSummaries.join("\n\n") : "- (none: you have no upstream nodes)"}

# Your output contract
${node.output.files.map((f) => `- ${f}`).join("\n")}
Plus a written summary (pass it to submit_output).

${notes ? `\n# [Graphview notes] from the user\n${notes}\n\nKeep working from here and call submit_output when done.` : ""}
Do the work now.`;
}

// ---- the run engine ------------------------------------------------------------------

export interface RunEngineOptions {
  projectDir: string;
  /** Where this project's SQLite file and the per-node worktrees live. */
  dataDir: string;
  /** The engine's background context. */
  context: Context;
  /** The engine's note() into the Architect conversation (spec issues are routed there). */
  note: (conversationId: number, text: string) => Promise<void>;
}

export interface RunApi {
  startRun(name: string, branch: string): Promise<{ ok: true } | { ok: false; error: string }>;
  pauseRun(name: string): Promise<{ ok: true } | { ok: false; error: string }>;
  runView(name: string): Promise<LiveRunState | null>;
  watchRun(name: string, listener: (run: LiveRunState | null) => void): Promise<() => Promise<void>>;
  answerQuestion(name: string, node: string, taskId: number, text: string): Promise<boolean>;
  decideHeld(name: string, node: string, taskId: number, allow: boolean): Promise<boolean>;
  resolveItem(name: string, item: string): Promise<boolean>;
  retryNode(name: string, node: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Checkpoint decisions. */
  approveCheckpoint(name: string, node: string): Promise<{ ok: true } | { ok: false; error: string }>;
  sendBackCheckpoint(name: string, node: string, notes: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Resume a node that flagged a spec issue, with the user's notes. */
  resumeSpecIssue(name: string, node: string, notes: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Answer a stale checkpoint's "Re-run?" question. */
  decideRerun(name: string, node: string, yes: boolean): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Non-mutating preview for a proposed graph: nodes to re-run and nodes that would go stale. */
  previewStale(name: string, proposed: Graph): Promise<{ rerun: string[]; stale: string[] }>;
  /** Apply an approved Architect edit to a running graph, invalidating what it changes. */
  applyGraphChange(name: string, graph: Graph, impact: { rerun: string[]; stale: string[] }): Promise<{ ok: true } | { ok: false; error: string }>;
  nodeConversation(name: string, node: string): Promise<number | null>;
  /** Startup, before resume(): heal unsubmitted nodes, prune every graph's command lock. */
  reconcile(): Promise<void>;
  /** The engine calls this right after Harness.open: the closures above need the live handle. */
  setHarness(h: Harness): void;
}

const text = (t: string, isError = false) => ({ output: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });
const matchGlob = (glob: string, path: string) => {
  try { return picomatch(glob, { dot: true })(path); } catch { return glob === path; }
};
const matchesAny = (globs: string[], path: string) => globs.some((g) => matchGlob(g, path));
const isLiteralPath = (p: string) => !picomatch.scan(p).isGlob;

interface RunTaskInput { name: string }
interface RunTaskCheckpoint { phase: "schedule"; name: string }
type RunTaskDef = Task<RunTaskInput, RunTaskCheckpoint, { graph: string; done: boolean }, object>;

export function createRunEngine(opts: RunEngineOptions): {
  /** Conversations that select this extension get the node tools and the gate/lock hooks. */
  nodeExtension: Extension;
  /** Registered as an extension so the registry knows the task kind (selection-free: no tools, no hooks). */
  runTask: RunTaskDef;
  api: RunApi;
} {
  const { projectDir, dataDir } = opts;
  const ctx = opts.context;
  /** One queue per project+graph for graph/<name>; all of them share the repository-wide lock. */
  const gitWriters = new Map<string, Promise<void>>();
  async function withGitWrite<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const key = `${projectId(projectDir)}/${name}`;
    return withRepoGit(projectDir, async () => {
      const previous = gitWriters.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      gitWriters.set(key, gate);
      await previous;
      try {
        return await fn();
      } finally {
        release();
        if (gitWriters.get(key) === gate) gitWriters.delete(key);
      }
    });
  }
  let harness: Harness;
  const locks = new Map<string, LockManager>();
  const lockFor = (graph: string) => {
    let l = locks.get(graph);
    if (!l) locks.set(graph, (l = new LockManager(graph)));
    // setHarness() only wired the locks that existed at the time; fresh ones need it too.
    if (harness) l.harness = harness;
    return l;
  };

  const graphJsonPath = (name: string) => join(projectDir, ".graph", name, "graph.json");
  const readGraph = (name: string): Promise<Graph | null> => readJson<Graph>(graphJsonPath(name));
  const nodeOf = (g: Graph, id: string) => g.nodes.find((n) => n.id === id);

  // ---- one worktree per node ------------------------------------------------------------
  const graphBranch = (name: string) => `graph/${name}`;
  // Git forbids refs/heads/graph/<name>/node/<id> while refs/heads/graph/<name> exists, so use a sibling tree.
  const nodeBranch = (name: string, id: string) => `node/${name}/${id}`;
  const worktreeDir = (name: string, id: string) => join(dataDir, "worktrees", name, id);

  async function worktreeRegistered(dir: string): Promise<boolean> {
    const list = await git(projectDir, ["worktree", "list", "--porcelain"]);
    return list.ok && list.out.split("\n").some((l) => l.startsWith("worktree ") && resolve(l.slice(9)) === resolve(dir));
  }

  /** Create or reuse the node's worktree from the current tip of the graph branch. */
  async function ensureNodeWorktree(name: string, id: string, rec: NodeRunRec): Promise<string | null> {
    return withGitWrite(name, () => ensureNodeWorktreeUnlocked(name, id, rec));
  }

  async function ensureNodeWorktreeUnlocked(name: string, id: string, rec: NodeRunRec): Promise<string | null> {
    const dir = worktreeDir(name, id);
    const branch = nodeBranch(name, id);
    // Defense in depth: graph.json may have been hand-edited past the validator.
    if (!NODE_ID_RE.test(id) || !(await git(projectDir, ["check-ref-format", "--branch", branch])).ok) return null;
    if (!(await git(projectDir, ["check-ref-format", "--branch", graphBranch(name)])).ok) return null;
    const tip = await git(projectDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${graphBranch(name)}`]);
    if (!tip.ok) return null;
    const base = tip.out.trim();
    await mkdir(dirname(dir), { recursive: true });
    if (await worktreeRegistered(dir)) {
      if (existsSync(dir)) {
        if (!rec.baseCommit) {
          const head = await git(dir, ["rev-parse", "HEAD"]);
          rec.baseCommit = head.ok ? head.out.trim() : base;
        }
        return dir;
      }
      await git(projectDir, ["worktree", "prune"]); // a stale registration would block re-adding the branch
    }
    if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
    const exists = await git(projectDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    const added = exists.ok
      ? await git(projectDir, ["worktree", "add", dir, branch])
      : await git(projectDir, ["worktree", "add", "-b", branch, dir, base]);
    if (!added.ok) return null;
    if (!rec.baseCommit) {
      const merge = await git(dir, ["merge-base", branch, graphBranch(name)]);
      rec.baseCommit = merge.ok ? merge.out.trim() : base;
    }
    return dir;
  }

  async function removeNodeWorktree(name: string, id: string): Promise<void> {
    await withGitWrite(name, async () => {
      await git(projectDir, ["worktree", "remove", "--force", worktreeDir(name, id)]).catch(() => {});
      await git(projectDir, ["branch", "-D", nodeBranch(name, id)]).catch(() => {});
    });
  }

  /** Find a node's apply commit by its trailers, not by ancestry (a cherry-pick changes the hash). */
  async function alreadyApplied(name: string, id: string, source: string): Promise<boolean> {
    const log = await git(projectDir, ["log", "--format=%B%x1e", `refs/heads/${graphBranch(name)}`]);
    return log.ok && log.out.split("\x1e").some((body) =>
      body.includes(`Graphview-Node: ${name}/${id}`) && body.includes(`Graphview-Source: ${source}`));
  }

  /** Cherry-pick the node's commit onto graph/<name> in a detached worktree; no checkout in the project dir. */
  async function applyToGraph(name: string, id: string, title: string, commit: string): Promise<{ ok: true } | { ok: false; error: string }> {
    return withGitWrite(name, () => applyToGraphUnlocked(name, id, title, commit));
  }

  async function applyToGraphUnlocked(name: string, id: string, title: string, commit: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (await alreadyApplied(name, id, commit)) return { ok: true };
    const branch = graphBranch(name);
    const tip = await git(projectDir, ["rev-parse", "--verify", `refs/heads/${branch}`]);
    if (!tip.ok) return { ok: false, error: `the graph branch ${branch} is missing` };
    const dir = join(dataDir, "worktrees", name, `_apply-${randomUUID().slice(0, 8)}`);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await mkdir(dirname(dir), { recursive: true });
    const add = await git(projectDir, ["worktree", "add", "--detach", dir, tip.out.trim()]);
    if (!add.ok) return { ok: false, error: `could not open ${branch}: ${add.out.split("\n")[0]}` };
    try {
      const pick = await git(dir, ["cherry-pick", "--no-commit", commit]);
      if (!pick.ok) {
        await git(dir, ["cherry-pick", "--abort"]).catch(() => {});
        // An already-applied patch is an empty cherry-pick, not a conflict.
        if (/now empty|nothing to commit/i.test(pick.out) && await alreadyApplied(name, id, commit)) return { ok: true };
        return { ok: false, error: `could not apply the node's output to ${branch}: ${pick.out.split("\n")[0]}` };
      }
      const message = `graphview: ${title}\n\nGraphview-Node: ${name}/${id}\nGraphview-Source: ${commit}`;
      const applied = await git(dir, ["commit", "-m", message]);
      if (!applied.ok) {
        await git(dir, ["reset", "--hard", tip.out.trim()]).catch(() => {});
        return { ok: false, error: `could not record the applied output: ${applied.out.split("\n")[0]}` };
      }
      const head = await git(dir, ["rev-parse", "HEAD"]);
      const update = await git(projectDir, ["update-ref", `refs/heads/${branch}`, head.out.trim()]);
      if (!update.ok) return { ok: false, error: `could not advance ${branch}: ${update.out.split("\n")[0]}` };
      return { ok: true };
    } finally {
      await git(projectDir, ["worktree", "remove", "--force", dir]).catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function lookupNode(conversationId: number): Promise<{ graph: string; node: string } | null> {
    const idx = await harness.snapshot(NodeIndex, String(conversationId), ctx);
    return idx && idx.graph ? { graph: idx.graph, node: idx.node } : null;
  }

  const pushInbox = (state: RunDocState, item: InboxRec): void => {
    if (state.inbox.some((i) => i.id === item.id)) return; // replay-safe dedupe
    state.inbox = [...state.inbox, item];
  };

  /** Fail the node durably (status + inbox) and return the text the model sees. */
  const failNode = (state: RunDocState, nodeId: string, seq: number, why: string): string => {
    const rec = state.nodes[nodeId];
    if (rec) {
      rec.status = "failed";
      rec.failure = why;
      rec.finishedAt = new Date().toISOString();
    }
    pushInbox(state, {
      id: `fail-${nodeId}.${seq}`, kind: "failed", node: nodeId,
      conversationId: rec?.conversationId ?? 0, taskId: null, text: why, reason: "check failure", resolved: false,
    });
    return why;
  };

  const markDone = (doc: RunDocState, nodeId: string, summary: string, files: string[] | undefined): void => {
    const rec = doc.nodes[nodeId];
    if (!rec) return;
    rec.status = "done";
    rec.summary = summary;
    if (files) rec.outputFiles = files;
    rec.finishedAt = new Date().toISOString();
  };

  const markCheckpoint = (doc: RunDocState, nodeId: string, summary: string, files: string[], commit: string): void => {
    const rec = doc.nodes[nodeId];
    if (!rec) return;
    rec.status = "checkpoint";
    rec.summary = summary;
    rec.outputFiles = files;
    rec.pendingCommit = commit;
    rec.finishedAt = new Date().toISOString();
    pushInbox(doc, {
      id: `checkpoint-${nodeId}.${rec.seq}`, kind: "checkpoint", node: nodeId,
      conversationId: rec.conversationId ?? 0, taskId: null, text: summary, files,
      reason: "awaiting approval", resolved: false,
    });
  };

  // ---- phase 4: invalidation, checkpoints, stale re-runs --------------------------------

  function descendants(graph: Graph, starts: string[]): string[] {
    const out: string[] = [];
    const seen = new Set(starts);
    const queue = [...starts];
    while (queue.length) {
      const id = queue.shift()!;
      for (const e of graph.edges.filter((edge) => edge.from === id)) {
        if (seen.has(e.to)) continue;
        seen.add(e.to);
        out.push(e.to);
        queue.push(e.to);
      }
    }
    return out;
  }

  /** Which started nodes a proposed design would re-run, and which of their consumers would go stale. */
  async function graphImpact(name: string, proposed: Graph): Promise<{ rerun: string[]; stale: string[] }> {
    const doc = await harness.snapshot(RunDoc, name, ctx);
    const old = await readGraph(name);
    if (!doc || !old) return { rerun: [], stale: [] };
    const statusOf = (id: string) => doc.nodes[id]?.status ?? "waiting";
    const incoming = (g: Graph, id: string) => g.edges.filter((e) => e.to === id).map((e) => canonical(e)).sort().join("|");
    const rerun = proposed.nodes.filter((n) => {
      if (statusOf(n.id) === "waiting") return false;
      const prev = old.nodes.find((x) => x.id === n.id);
      return !prev || canonical(prev) !== canonical(n) || incoming(proposed, n.id) !== incoming(old, n.id);
    }).map((n) => n.id);
    const stale = descendants(proposed, rerun).filter((id) => !rerun.includes(id) && statusOf(id) !== "waiting");
    return { rerun, stale };
  }

  /** Applied commit hashes for these nodes that do not yet have a Graphview revert commit. */
  async function unrevertedCommits(name: string, ids: string[]): Promise<string[]> {
    const log = await git(projectDir, ["log", "--format=%H%x1f%B%x1e", `refs/heads/${graphBranch(name)}`]);
    if (!log.ok) return [];
    const records = log.out.split("\x1e").map((r) => r.trim()).filter(Boolean).map((r) => {
      const i = r.indexOf("\x1f");
      return { hash: i < 0 ? "" : r.slice(0, i).trim(), body: i < 0 ? r : r.slice(i + 1) };
    });
    const reverted = new Set<string>();
    for (const r of records) for (const m of r.body.matchAll(/^Graphview-Revert: (\S+)/gm)) reverted.add(m[1]!);
    const trailers = ids.map((id) => `Graphview-Node: ${name}/${id}`);
    const out: string[] = [];
    for (const r of records) {
      if (!r.hash || reverted.has(r.hash) || r.body.includes("Graphview-Revert:")) continue;
      if (trailers.some((t) => r.body.includes(t)) && !out.includes(r.hash)) out.push(r.hash);
    }
    return out;
  }

  async function revertedHashes(name: string): Promise<Set<string>> {
    const log = await git(projectDir, ["log", "--format=%B%x1e", `refs/heads/${graphBranch(name)}`]);
    const out = new Set<string>();
    if (!log.ok) return out;
    for (const body of log.out.split("\x1e")) {
      for (const m of body.matchAll(/^Graphview-Revert: (\S+)/gm)) out.add(m[1]!);
    }
    return out;
  }

  /** Revert already-scheduled hashes after a checkpoint decision, keeping the intent/crash protocol. */
  async function finishPendingReverts(name: string, ids: string[]): Promise<{ ok: true } | { ok: false; error: string }> {
    return withGitWrite(name, async () => {
      const hashes = await unrevertedCommits(name, ids);
      if (!hashes.length) return { ok: true as const };
      await harness.commit(async (tx) => {
        (await tx.doc(RunDoc, name, name)).gitOp = {
          kind: "revert", node: "", hash: "", title: "", summary: "", files: [], nodes: ids, hashes,
        };
      }, ctx);
      const result = await revertHashesUnlocked(name, hashes, ids);
      await harness.commit(async (tx) => { (await tx.doc(RunDoc, name, name)).gitOp = null; }, ctx);
      return result;
    });
  }

  /** Finish or redo an in-flight graph write after a restart, then wake the scheduler. */
  async function recoverGitOp(name: string): Promise<void> {
    const op = (await harness.snapshot(RunDoc, name, ctx))?.gitOp;
    if (!op) return;
    if (op.kind === "revert") {
      const doneHashes = await revertedHashes(name);
      const missing = op.hashes.filter((h) => !doneHashes.has(h));
      if (missing.length) {
        const result = await revertHashes(name, missing, op.nodes);
        if (!result.ok) return; // leave the intent for the next restart
      }
    } else {
      if (!await alreadyApplied(name, op.node, op.hash)) {
        const applied = await applyToGraph(name, op.node, op.title, op.hash);
        if (!applied.ok) return;
      }
    }
    await harness.commit(async (tx) => {
      const d = await tx.doc(RunDoc, name, name);
      d.gitOp = null;
      if (op.kind === "apply") {
        const rec = d.nodes[op.node];
        if (rec) {
          markDone(d, op.node, op.summary, op.files);
          rec.pendingCommit = null;
          rec.checkpointApproved = true;
          for (const i of d.inbox) if (!i.resolved && i.kind === "checkpoint" && i.node === op.node) i.resolved = true;
        }
      }
    }, ctx);
    const fresh = await harness.snapshot(RunDoc, name, ctx);
    for (const id of new Set([...op.nodes, op.node].filter(Boolean))) {
      if (fresh?.nodes[id]?.status === "done") await removeNodeWorktree(name, id);
    }
    await wakeRun(name);
  }

  /** Revert the nodes' landed outputs on graph/<name> in ONE commit with Graphview-Revert trailers. */
  async function revertApplied(name: string, ids: string[]): Promise<{ ok: true } | { ok: false; error: string }> {
    return withGitWrite(name, async () => {
      const hashes = await unrevertedCommits(name, ids);
      return hashes.length ? revertHashesUnlocked(name, hashes, ids) : { ok: true as const };
    });
  }

  /** Revert an explicit set of hashes (used by intent recovery); safe to call after a partial crash. */
  async function revertHashes(name: string, hashes: string[], ids: string[]): Promise<{ ok: true } | { ok: false; error: string }> {
    return withGitWrite(name, () => revertHashesUnlocked(name, hashes, ids));
  }

  async function revertHashesUnlocked(name: string, hashes: string[], ids: string[]): Promise<{ ok: true } | { ok: false; error: string }> {
    if (hashes.length === 0) return { ok: true };
    const branch = graphBranch(name);
    const tip = await git(projectDir, ["rev-parse", "--verify", `refs/heads/${branch}`]);
    if (!tip.ok) return { ok: false, error: `the graph branch ${branch} is missing` };
    const dir = join(dataDir, "worktrees", name, `_revert-${randomUUID().slice(0, 8)}`);
    await mkdir(dirname(dir), { recursive: true });
    const add = await git(projectDir, ["worktree", "add", "--detach", dir, tip.out.trim()]);
    if (!add.ok) return { ok: false, error: `could not open ${branch}: ${add.out.split("\n")[0]}` };
    let crashAfterCommit = false;
    try {
      for (const hash of [...hashes].reverse()) {
        const reverted = await git(dir, ["revert", "--no-commit", hash]);
        if (!reverted.ok) {
          await git(dir, ["revert", "--abort"]).catch(() => {});
          return { ok: false, error: `could not revert the old output (${hash.slice(0, 8)}): ${reverted.out.split("\n")[0]}` };
        }
      }
      const message = `graphview: revert stale outputs\n\n${hashes.map((h) => `Graphview-Revert: ${h}`).join("\n")}\n${ids.map((id) => `Graphview-Node: ${name}/${id}`).join("\n")}`;
      const committed = await git(dir, ["commit", "-m", message]);
      if (!committed.ok) return { ok: false, error: `could not record the revert: ${committed.out.split("\n")[0]}` };
      const head = await git(dir, ["rev-parse", "HEAD"]);
      const update = await git(projectDir, ["update-ref", `refs/heads/${branch}`, head.out.trim()]);
      if (!update.ok) return { ok: false, error: `could not advance ${branch}: ${update.out.split("\n")[0]}` };
      // Test-only: die after the revert is durable but before the intent is marked complete.
      crashAfterCommit = testMode() && process.env.GV_TEST_CRASH_AT === "after-revert";
      return { ok: true };
    } finally {
      await git(projectDir, ["worktree", "remove", "--force", dir]).catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      if (crashAfterCommit) process.kill(process.pid, "SIGKILL");
    }
  }

  /** Wake (or recreate) the durable scheduler after an outside change to node statuses. */
  async function wakeRun(name: string): Promise<void> {
    const doc = await harness.snapshot(RunDoc, name, ctx);
    if (!doc) return;
    if (!doc.runTaskId || (await taskState(doc.runTaskId)) !== "live") {
      await createRunTask(name, doc.branch);
      return;
    }
    const now = await harness.snapshot(RunDoc, name, ctx);
    await harness.signal(doc.runTaskId as never, RunPoke, `poke.${now?.pokeSeq ?? 0}`, { ok: true }, ctx).catch(() => {});
  }

  async function abortConversation(rec: NodeRunRec): Promise<void> {
    if (rec.conversationId === null) return;
    const conv = await harness.conversation(rec.conversationId as never, ctx).catch(() => undefined);
    if (conv) await conv.abort(ctx).catch(() => {});
  }

  /** Reset the node branch/worktree to the current graph tip without changing its directory. */
  async function resetWorktreeToTip(name: string, id: string, rec: NodeRunRec): Promise<{ ok: true } | { ok: false; error: string }> {
    return withGitWrite(name, async () => {
      const tip = await git(projectDir, ["rev-parse", "--verify", `refs/heads/${graphBranch(name)}`]);
      if (!tip.ok) return { ok: false as const, error: `the graph branch ${graphBranch(name)} is missing` };
      const wt = worktreeDir(name, id);
      if (existsSync(wt)) {
        const reset = await git(wt, ["reset", "--hard", tip.out.trim()]);
        if (!reset.ok) return { ok: false as const, error: `could not reset the node worktree: ${reset.out.split("\n")[0]}` };
      }
      rec.baseCommit = tip.out.trim();
      return { ok: true as const };
    });
  }

  /** Reasons a node went stale: changed upstream nodes directly, or ask-first checkpoints on the path. */
  function staleCauseMap(graph: Graph, sources: string[]): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const source of sources) {
      const queue = [source];
      const seen = new Set([source]);
      while (queue.length) {
        const id = queue.shift()!;
        for (const e of graph.edges.filter((edge) => edge.from === id)) {
          if (seen.has(e.to)) continue;
          seen.add(e.to);
          (out[e.to] ??= []).push(source);
          // A path past an ask-first checkpoint does not invalidate its consumers until the user answers.
          if (nodeOf(graph, e.to)?.checkpoint) continue;
          queue.push(e.to);
        }
      }
    }
    return out;
  }

  function makeFresh(rec: NodeRunRec, keepConversation = false): void {
    rec.status = "waiting";
    rec.submitted = false;
    if (!keepConversation) rec.conversationId = null;
    rec.baseCommit = null;
    rec.pendingCommit = null;
    rec.checkpointApproved = false;
    rec.pendingRevert = false;
    rec.priorStatus = null;
    rec.staleCauses = null;
  }

  /**
   * Invalidate `changed` nodes and their started consumers. Nodes behind an ask-first checkpoint keep their
   * applied commits until the user answers; everyone else is reverted and re-runs from a fresh worktree.
   */
  async function invalidate(
    name: string, graph: Graph, changed: string[], reason: string,
    opts: { keepWorktree?: string[]; keepConversation?: string[]; noWake?: boolean } = {},
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const doc = await harness.snapshot(RunDoc, name, ctx);
    if (!doc) return { ok: false, error: "no such run" };
    const allStale = descendants(graph, changed).filter((id) =>
      !changed.includes(id) && (doc.nodes[id]?.status ?? "waiting") !== "waiting");
    const askFirst = allStale.filter((id) => nodeOf(graph, id)?.checkpoint);
    const askSet = new Set(askFirst);
    const deferred = descendants(graph, askFirst).filter((id) =>
      !changed.includes(id) && !askSet.has(id) && (doc.nodes[id]?.status ?? "waiting") !== "waiting");
    const deferredSet = new Set(deferred);
    const immediate = allStale.filter((id) => !askSet.has(id) && !deferredSet.has(id));
    const causes = staleCauseMap(graph, [...changed, ...askFirst]);
    const revertIds = [...changed, ...immediate];
    let failed: { ok: false; error: string } | null = null;

    // Intent first, then git, then mark complete — all under one per-graph git queue.
    await withGitWrite(name, async () => {
      const hashes = await unrevertedCommits(name, revertIds);
      const intent: GitOp = {
        kind: "revert", node: "", hash: "", title: "", summary: "", files: [],
        nodes: revertIds, hashes,
      };
      await harness.commit(async (tx) => {
        const d = await tx.doc(RunDoc, name, name);
        for (const id of askFirst) {
          const rec = d.nodes[id];
          if (!rec) continue;
          rec.priorStatus = rec.status;
          rec.status = "stale";
          rec.pendingRevert = true;
          rec.staleCauses = plain(causes[id] ?? []);
          rec.staleReason = `${reason}: ${changed.join(", ")} changed`;
          pushInbox(d, {
            id: `rerun-${id}.${rec.seq}`, kind: "rerun", node: id,
            conversationId: rec.conversationId ?? 0, taskId: null,
            text: `Re-run ${id}? ${rec.staleReason}`, resolved: false,
          });
        }
        for (const id of deferred) {
          const rec = d.nodes[id];
          if (!rec) continue;
          rec.priorStatus = rec.status;
          rec.status = "stale";
          rec.pendingRevert = true;
          rec.staleCauses = plain(causes[id] ?? []);
          rec.staleReason = `${reason}: ${changed.join(", ")} changed; waiting for checkpoint decision: ${askFirst.join(", ")}`;
        }
        for (const id of immediate) {
          const rec = d.nodes[id];
          if (!rec) continue;
          rec.staleReason = `${reason}: ${changed.join(", ")} changed`;
          makeFresh(rec);
        }
        for (const id of changed) {
          const rec = d.nodes[id];
          if (!rec) continue;
          makeFresh(rec, opts.keepConversation?.includes(id));
          rec.failure = null;
        }
        if (d.status === "done" || d.status === "attention") d.status = "running";
        if (hashes.length) d.gitOp = intent;
      }, ctx);
      if (hashes.length) {
        const reverted = await revertHashesUnlocked(name, hashes, revertIds);
        await harness.commit(async (tx) => { (await tx.doc(RunDoc, name, name)).gitOp = null; }, ctx);
        if (!reverted.ok) failed = reverted;
      }
    });
    if (failed) return failed;
    // Teardown outside the git queue: the re-run gets a fresh worktree off the reverted graph tip.
    for (const id of [...immediate, ...changed]) {
      if (opts.keepWorktree?.includes(id)) continue;
      await abortConversation(doc.nodes[id]!);
      await removeNodeWorktree(name, id);
    }
    if (!opts.noWake) await wakeRun(name);
    return { ok: true };
  }

  /** Re-submit a node in its existing conversation with the user's notes as a new durable input. */
  async function restartWithNotes(name: string, nodeId: string, notes: string, resetWorktree: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
    const doc = await harness.snapshot(RunDoc, name, ctx);
    const rec = doc?.nodes[nodeId];
    if (!doc || !rec || rec.conversationId === null) return { ok: false, error: `node "${nodeId}" has no session to resume` };
    if (resetWorktree) {
      const reset = await resetWorktreeToTip(name, nodeId, rec);
      if (!reset.ok) return reset;
    }
    const seq = rec.seq + 1;
    await harness.commit(async (tx) => {
      const d = await tx.doc(RunDoc, name, name);
      const r = d.nodes[nodeId];
      r.status = "running";
      r.submitted = false;
      r.seq = seq;
      r.notifyKey = `node.${nodeId}.${seq}`;
      r.nextNotes = notes ? `[Graphview notes] ${notes}` : null;
      r.pendingCommit = null;
      r.checkpointApproved = false;
      r.failure = null;
      r.staleReason = null;
      for (const i of d.inbox) {
        if (!i.resolved && i.node === nodeId && (i.kind === "checkpoint" || i.kind === "spec-issue")) i.resolved = true;
      }
    }, ctx);
    await wakeRun(name);
    const fresh = await harness.snapshot(RunDoc, name, ctx);
    await startNodeSubmission(name, nodeId, fresh?.runTaskId ?? 0);
    return { ok: true };
  }

  const runShell = (command: string, timeoutMs: number, cwd: string): Promise<{ ok: boolean; out: string; code: number }> =>
    new Promise((resolve) => {
      execFile("bash", ["-c", command], { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ ok: !err, out: `${stdout ?? ""}${stderr ?? ""}`.slice(-8000), code: (err as { code?: number } | null)?.code ?? 0 });
      });
    });

  // ---- the app tools a node conversation gets ----------------------------------------

  const askUser = defineTool({
    name: "ask_user",
    description: "Ask the user a question and wait for the answer. The question appears in their inbox; the reply comes back as this tool's result.",
    parameters: obj({ question: str(), options: opt(arr(str())) }),
    replay: "safe", // a crash just before parking re-asks cleanly
    execute: async (args, api, context) => {
      const key = `ask.${api.taskId}`;
      const state = await api.readSignal(AskAnswer, key, context);
      if (state?.kind === "value") return text(`The user answered: ${state.value.text}`);
      if (state !== undefined) return text("no answer came", true);
      const where = await lookupNode(api.conversationId);
      if (where) {
        await api.commit(async (tx) => {
          const doc = await tx.doc(RunDoc, where.graph, where.graph);
          pushInbox(doc, {
            id: `ask-${api.taskId}`, kind: "question", node: where.node,
            conversationId: Number(api.conversationId), taskId: Number(api.taskId),
            text: String(args.question), reason: "awaiting answer", resolved: false,
          });
        }, context);
      }
      return { kind: "sleep", signals: [AskAnswer.key(key)] } as any;
    },
  });

  const flagSpecIssue = defineTool({
    name: "flag_spec_issue",
    description: "Flag that your input or the spec is wrong, instead of guessing. The node pauses; the Architect and the user are told.",
    parameters: obj({ message: str() }),
    replay: "safe",
    execute: async (args, api, context) => {
      const where = await lookupNode(api.conversationId);
      if (!where) return text("this conversation is not a graph node", true);
      await api.commit(async (tx) => {
        const doc = await tx.doc(RunDoc, where.graph, where.graph);
        const rec = doc.nodes[where.node];
        if (rec) rec.status = "needs-you";
        pushInbox(doc, {
          id: `spec-${api.taskId}`, kind: "spec-issue", node: where.node,
          conversationId: Number(api.conversationId), taskId: Number(api.taskId),
          text: String(args.message), reason: "spec issue flagged", resolved: false,
        });
      }, context);
      const meta = await readArchitect(projectDir, where.graph).catch(() => null);
      if (meta) await opts.note(meta.conversationId, `Spec issue from node "${where.node}": ${String(args.message)}`).catch(() => {});
      return text("Flagged. The node is paused; the user and the Architect were told. Stop working until they answer.");
    },
  });

  const submitOutput = defineTool({
    name: "submit_output",
    description: "Finish your node: the files you wrote and a short written summary. The app checks the files against your output contract, runs your check command, and commits your output.",
    parameters: obj({ files: arr(str()), summary: str() }),
    replay: "safe",
    execute: async (args, api, context) => {
      const where = await lookupNode(api.conversationId);
      if (!where) return text("this conversation is not a graph node", true);
      const name = where.graph;
      const graph = await readGraph(name);
      const node = graph && nodeOf(graph, where.node);
      if (!graph || !node) return text("the graph design is unreadable; call flag_spec_issue", true);
      const lock = lockFor(name);
      const before = await harness.snapshot(RunDoc, name, ctx);
      if (before?.nodes[where.node]?.status === "done" || before?.nodes[where.node]?.status === "checkpoint") {
        return text("already recorded as done."); // crash-replay
      }

      // The whole tail (check + commit) holds the graph's command lock: parallel nodes never race the git index,
      // and a queued call survives a restart parked on a durable signal.
      const held = await lock.acquire(Number(api.taskId), "lock.submit", context);
      if (!held.granted) return { kind: "sleep", signals: [Grant.key(held.key)] } as any;

      const rec = (await harness.snapshot(RunDoc, name, ctx))?.nodes[where.node];
      const wt = rec ? await ensureNodeWorktree(name, where.node, rec) : null;
      if (!wt || !rec) return text("the node worktree is missing and could not be recreated", true);
      const baseCommit = rec.baseCommit ?? "";

      try {
        // Every change in this worktree is the node's own, including bash side effects. -uall keeps new
        // output files as files, not their untracked parent directory.
        const status = await git(wt, ["status", "--porcelain", "--untracked-files=all"]);
        if (!status.ok) return text(`git status failed: ${status.out.split("\n")[0]}`, true);
        const diff = baseCommit ? await git(wt, ["diff", "--name-only", baseCommit, "--"]) : { ok: true, out: "" };
        const changed = [...new Set([
          ...status.out.split("\n").filter(Boolean).map((l) => l.slice(3).split(" -> ").at(-1)!),
          ...diff.out.split("\n").filter(Boolean),
        ])];
        const outGlobs = node.output.files;

        // Crash-replay heal: a committed-but-not-applied node still has its commit on the node branch.
        if (changed.length === 0) {
          const head = await git(wt, ["log", "-1", "--format=%H%x1f%s"]);
          if (head.ok && head.out.split("\x1f")[1] === `graphview: ${node.title}`) {
            const hash = head.out.split("\x1f")[0];
            if (node.checkpoint) {
              const files = (await harness.snapshot(RunDoc, name, ctx))?.nodes[where.node]?.outputFiles ?? node.output.files;
              await api.commit(async (tx) => {
                markCheckpoint(await tx.doc(RunDoc, name, name), where.node, String(args.summary), files, hash);
              }, context);
              return text("accepted (recovered after a restart): your output is waiting at a checkpoint.");
            }
            // A cherry-pick changes the hash, so look for the trailers instead of asking git about ancestry.
            if (!await alreadyApplied(name, where.node, hash)) {
              const result = await applyToGraph(name, where.node, node.title, hash);
              if (!result.ok) return text(result.error, true);
            }
            await api.commit(async (tx) => {
              markDone(await tx.doc(RunDoc, name, name), where.node, String(args.summary), undefined);
            }, context);
            await removeNodeWorktree(name, where.node);
            return text("accepted (recovered after a restart): your output was already committed.");
          }
        }

        const matching = changed.filter((p) => matchesAny(outGlobs, p));
        const outside = changed.filter((p) => !matchesAny(outGlobs, p));
        if (outside.length > 0 || matching.length === 0) {
          const why = outside.length
            ? `Changes outside your output contract: ${outside.join(", ")}. Only ${outGlobs.join(", ")} may change.`
            : "No changed files match your output contract. Write your declared files, then call submit_output again.";
          await api.commit(async (tx) => {
            const doc = await tx.doc(RunDoc, name, name);
            failNode(doc, where.node, doc.nodes[where.node]?.seq ?? 0, why);
          }, context);
          return text(why, true);
        }
        for (const g of outGlobs) {
          if (isLiteralPath(g) && !existsSync(join(wt, g))) {
            const why = `Declared output "${g}" does not exist.`;
            await api.commit(async (tx) => {
              const doc = await tx.doc(RunDoc, name, name);
              failNode(doc, where.node, doc.nodes[where.node]?.seq ?? 0, why);
            }, context);
            return text(why, true);
          }
        }

        if (node.output.check) {
          const check = await runShell(node.output.check, 10 * 60_000, wt);
          if (!check.ok || check.code !== 0) {
            const why = `Check command failed (${node.output.check}, exit ${check.ok ? check.code : "none"}):\n${check.out}`;
            await api.commit(async (tx) => {
              const doc = await tx.doc(RunDoc, name, name);
              failNode(doc, where.node, doc.nodes[where.node]?.seq ?? 0, why);
            }, context);
            return text(why, true);
          }
        }

        const add = await git(wt, ["add", "--", ...matching]);
        const commit = add.ok ? await git(wt, ["commit", "-m", `graphview: ${node.title}`, "--", ...matching]) : { ok: false, out: add.out };
        if (!commit.ok) return text(`could not commit your output: ${commit.out.split("\n")[0]}`, true);
        const hash = (await git(wt, ["rev-parse", "HEAD"])).out.trim();
        if (node.checkpoint) {
          await api.commit(async (tx) => {
            markCheckpoint(await tx.doc(RunDoc, name, name), where.node, String(args.summary), matching, hash);
          }, context);
          return text(`Passed checks. Waiting at a checkpoint for approval: ${matching.join(", ")}. Nothing was applied to ${graphBranch(name)} yet.`);
        }
        await api.commit(async (tx) => {
          (await tx.doc(RunDoc, name, name)).gitOp = {
            kind: "apply", node: where.node, hash, title: node.title,
            summary: String(args.summary), files: plain(matching), nodes: [], hashes: [],
          };
        }, context);
        const applied = await applyToGraph(name, where.node, node.title, hash);
        if (!applied.ok) {
          await api.commit(async (tx) => {
            const doc = await tx.doc(RunDoc, name, name);
            doc.gitOp = null;
            failNode(doc, where.node, doc.nodes[where.node]?.seq ?? 0, applied.error);
          }, context);
          return text(applied.error, true);
        }
        // Test-only fault injection: die after the cherry-pick but before the durable done record.
        if (testMode() && process.env.GV_TEST_CRASH_AT === "after-apply" && process.env.GV_TEST_CRASH_NODE === where.node) {
          process.kill(process.pid, "SIGKILL");
        }

        await api.commit(async (tx) => {
          const d = await tx.doc(RunDoc, name, name);
          markDone(d, where.node, String(args.summary), matching);
          d.gitOp = null;
        }, context);
        await removeNodeWorktree(name, where.node);
        return text(`Accepted. Applied to ${graphBranch(name)}: ${matching.join(", ")}. The node is done.`);
      } finally {
        // An abort-marked invocation context cannot write; release with the signal stripped (as the spike does).
        await lock.release(Number(api.taskId), withoutAbortSignal(context)).catch(() => {});
      }
    },
  });

  // ---- the Graphview bash: gate + lock + run -----------------------------------------

  const bashTool = defineTool({
    name: "bash",
    description: "Run a shell command in this node's worktree. Returns combined stdout and stderr; a nonzero exit is an error. Git history commands and writes outside the worktree are blocked; risky commands wait for the user's approval; shared-state commands (install, test, build, migrate, docker, publish) wait for a per-graph lock.",
    parameters: obj({ command: str(), timeout: opt(num({ description: "Timeout in seconds" })) }),
    replay: "safe",
    outputLimits: { retain: "tail" },
    execute: async (args, api, context) => {
      const command = String(args.command ?? "");
      const cls = classify(command);

      // Everything is enforced in execute(): it re-runs on replay, which beforeTool does not (spike check 4c).
      // beforeTool blocks the same list earlier as defence in depth.
      if (cls.block) return text(`blocked: ${cls.block}`, true);

      if (cls.hold) {
        const key = `held.${api.taskId}`;
        const state = await api.readSignal(GateDecision, key, context);
        if (state?.kind === "value" && !state.value.allow) return text("The user denied this command. Do not retry it as-is.", true);
        if (state === undefined) {
          const where = await lookupNode(api.conversationId);
          if (where) {
            await api.commit(async (tx) => {
              const doc = await tx.doc(RunDoc, where.graph, where.graph);
              pushInbox(doc, {
                id: `held-${api.taskId}`, kind: "held", node: where.node,
                conversationId: Number(api.conversationId), taskId: Number(api.taskId),
                text: command, reason: "risky command", resolved: false,
              });
            }, context);
          }
          return { kind: "sleep", signals: [GateDecision.key(key)] } as any;
        }
      }

      if (cls.lock) {
        const where = await lookupNode(api.conversationId);
        if (where) {
          const lock = lockFor(where.graph);
          const base = `lock.${Buffer.from(command).toString("base64url")}`;
          const held = await lock.acquire(Number(api.taskId), base, context);
          if (!held.granted) return { kind: "sleep", signals: [Grant.key(held.key)] } as any;
        }
      }

      const env = api.env;
      if (!env) return text("no shell environment", true);
      const timeoutSec = args.timeout !== undefined && Number(args.timeout) > 0 ? Number(args.timeout) : undefined;
      const result = await env.exec(command, {
        cwd: env.cwd,
        env: {},
        inheritEnv: true,
        ...(timeoutSec === undefined ? {} : { timeout: timeoutSec * 1000 }),
        onOutput: (chunk: string, _c: Context, _info: { stream: string }) => api.output(chunk),
      }, context);
      if (!result.ok) {
        if (result.error.code === "timeout") return text(`command timed out after ${timeoutSec} seconds`, true);
        return text(`command failed to run: ${result.error.message}`, true);
      }
      const retained = api.retainedOutput();
      const exit = result.value.exitCode;
      if (exit === 0) return text(retained.text || "(no output)");
      return {
        output: [{ type: "text" as const, text: retained.text || "(no output)" }], isError: true,
        diagnostics: [{ severity: "error" as const, code: "exit_code", message: `Command exited with code ${exit}` }],
      };
    },
  });

  const nodeExtension = defineExtension({
    name: "graphview-node",
    tools: [createReadTool(), createWriteTool(), createEditTool(), bashTool, askUser, submitOutput, flagSpecIssue] as any,
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, _api, _context) => {
          if (call.name !== "bash") return undefined;
          const block = classify(String((call.arguments as { command?: string }).command ?? "")).block;
          return block ? { block } : undefined;
        },
        // Runs for results, errors and aborts alike, so aborting a queued call or the holder frees the lock.
        afterTool: async (call, _result, api, context) => {
          if (call.name !== "bash" && call.name !== "submit_output") return undefined;
          const command = String((call.arguments as { command?: string }).command ?? "");
          if (call.name !== "submit_output" && !classify(command).lock) return undefined;
          const where = await lookupNode(api.conversationId);
          if (where) await lockFor(where.graph).release(Number(api.taskId), withoutAbortSignal(context)).catch(() => {});
          return undefined;
        },
      }),
    ],
  });

  // ---- starting one node -------------------------------------------------------------

  /**
   * Create the node's conversation (when missing) and submit its first message with a durable notify key.
   * The `requestId` makes a re-run after a crash in this window deduplicate instead of double-messaging.
   */
  async function startNodeSubmission(name: string, nodeId: string, runTaskId: number): Promise<void> {
    const doc = (await harness.snapshot(RunDoc, name, ctx))!;
    const rec = doc.nodes[nodeId];
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    if (!rec || !graph || !node || rec.submitted) return;

    const wt = await ensureNodeWorktree(name, nodeId, rec);
    if (!wt) return;
    await harness.commit(async (tx) => {
      (await tx.doc(RunDoc, name, name)).nodes[nodeId].baseCommit = rec.baseCommit;
    }, ctx);

    let convId = rec.conversationId;
    if (convId === null) {
      const conv = await harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: {
          model: parseModel(node.model ?? graph.defaultModel ?? "anthropic/claude-sonnet-5-5"),
          instructions: nodePrompt(node),
          cwd: wt,
          extensions: [nodeExtension] as any,
          maxTurns: 40,
        },
      }, ctx);
      convId = Number(conv.id);
      await harness.commit(async (tx) => {
        const d = await tx.doc(RunDoc, name, name);
        d.nodes[nodeId].conversationId = convId;
        const idx = await tx.doc(NodeIndex, String(convId), String(convId));
        idx.graph = name;
        idx.node = nodeId;
      }, ctx);
    }

    const upstream = graph.edges.filter((e) => e.to === nodeId).map((e) => nodeOf(graph, e.from)!).filter(Boolean);
    const docNow = await harness.snapshot(RunDoc, name, ctx);
    const handoffs = upstream.map((u) => {
      const r = docNow?.nodes[u.id];
      return `- Node "${u.id}" (${u.title})\n  summary: ${r?.summary ?? "(none)"}\n  files: ${u.output.files.join(", ")}`;
    });
    const conv = await harness.conversation(convId as never, ctx);
    if (!conv) return;
    await conv.submit({
      type: "input",
      content: nodeFirstMessage(graph, node, handoffs, rec.seq, rec.nextNotes ?? undefined),
      requestId: `node.${nodeId}.${rec.seq}`,
      notify: { taskId: runTaskId as never, key: rec.notifyKey ?? `node.${nodeId}.${rec.seq}` },
    }, ctx);
    await harness.commit(async (tx) => {
      const r = (await tx.doc(RunDoc, name, name)).nodes[nodeId];
      r.submitted = true;
      r.nextNotes = null;
    }, ctx);
  }

  // ---- the durable run task (the scheduler) ------------------------------------------

  const runTask: RunTaskDef = defineTask({
    name: "gv.run",
    version: 1,
    initial: (input: RunTaskInput): RunTaskCheckpoint => ({ phase: "schedule", name: input.name }),
    phases: {
      schedule: async (task, runtime, context) => {
        const name = task.input.name;
        const graph = await readGraph(name);
        const doc = await runtime.snapshot(RunDoc, name, context);
        if (!graph || !doc) {
          await runtime.commit(() => ({ status: "terminal" as const, outcome: { status: "failed" as const, error: { message: "graph.json or the run state is gone" } } }), context);
          return;
        }

        // A node whose conversation settled while its status stayed "running" ended without a valid submit_output
        // (turn limit, model error, or it just stopped): fail it so the graph moves on.
        for (const [id, rec] of Object.entries(doc.nodes)) {
          if (rec.status !== "running" || !rec.notifyKey) continue;
          const settled = await runtime.readSignal(SubmissionSettled, rec.notifyKey, context);
          if (settled?.kind === "value" && (doc.nodes[id]?.status ?? "running") === "running") {
            await runtime.commit(async (tx) => {
              const d = await tx.doc(RunDoc, name, name);
              failNode(d, id, d.nodes[id]?.seq ?? 0, "The node session ended without completing its contract (no valid submit_output).");
            }, context);
          }
        }

        // Start ready nodes, up to the parallel cap.
        const afterFails = await runtime.snapshot(RunDoc, name, context);
        const statusOf = (id: string): NodeStatus => afterFails?.nodes[id]?.status ?? "waiting";
        const done = (id: string) => statusOf(id) === "done";
        // Stale ordinary nodes re-run on their own; stale checkpoints wait for the user's "Re-run?" answer.
        const ready = (id: string): boolean => {
          const s = statusOf(id);
          return s === "waiting" || (s === "stale" && !nodeOf(graph, id)?.checkpoint && !afterFails?.nodes[id]?.pendingRevert);
        };
        const cap = graph.parallelCap && graph.parallelCap > 0 ? graph.parallelCap : 3;
        let slots = cap - graph.nodes.filter((n) => statusOf(n.id) === "running").length;
        for (const node of graph.nodes) {
          if (slots <= 0) break;
          if (!ready(node.id)) continue;
          if (!graph.edges.filter((e) => e.to === node.id).every((e) => done(e.from))) continue;
          const seq = (afterFails?.nodes[node.id]?.seq ?? 0) + 1;
          await runtime.commit(async (tx) => {
            const d = await tx.doc(RunDoc, name, name);
            const prev = d.nodes[node.id];
            d.nodes[node.id] = {
              ...(prev ?? { checkpoint: node.checkpoint }),
              // A send-back / spec-issue resume keeps its conversation; every other re-run starts fresh.
              conversationId: prev?.conversationId ?? null,
              status: "running", submitted: false, seq, baseCommit: prev?.baseCommit ?? null,
              notifyKey: `node.${node.id}.${seq}`,
            };
          }, context);
          await startNodeSubmission(name, node.id, Number(task.id));
          slots -= 1;
        }

        // Park on the running nodes' notify keys plus a poke key, or finish.
        const now = await runtime.snapshot(RunDoc, name, context);
        const running = Object.entries(now?.nodes ?? {}).filter(([, r]) => r.status === "running" && r.notifyKey);
        const waiting = graph.nodes.filter((n) => ready(n.id));
        if (running.length === 0 && waiting.length === 0) {
          const allDone = graph.nodes.every((n) => (now?.nodes[n.id]?.status ?? "waiting") === "done");
          await runtime.commit(async (tx) => {
            const d = await tx.doc(RunDoc, name, name);
            d.status = allDone ? "done" : "attention";
            return { status: "terminal" as const, outcome: { status: "completed" as const, result: { graph: name, done: allDone } } };
          }, context);
          return;
        }
        const signals = [
          ...running.map(([, r]) => SubmissionSettled.key(r.notifyKey!)),
          RunPoke.key(`poke.${(now?.pokeSeq ?? 0) + 1}`),
        ];
        await runtime.commit(async (tx) => {
          const d = await tx.doc(RunDoc, name, name);
          d.pokeSeq = (d.pokeSeq ?? 0) + 1;
          return { status: "sleeping" as const, checkpoint: { phase: "schedule" as const, name } as RunTaskCheckpoint, signals };
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal" as const, outcome: { status: "aborted" as const, reason: "paused" } }), context);
    },
  });

  // ---- the outside API ---------------------------------------------------------------

  const taskState = async (runTaskId: number | null): Promise<"none" | "live" | "terminal"> => {
    if (!runTaskId) return "none";
    const rec = await harness.getTask(runTaskId as never, ctx);
    if (!rec) return "none";
    return rec.state.status === "terminal" || rec.state.status === "completing" ? "terminal" : "live";
  };

  async function createRunTask(name: string, branch: string): Promise<void> {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(RunDoc, name, name);
      const graph = await readGraph(name);
      doc.status = "running";
      if (branch) doc.branch = branch;
      for (const node of graph?.nodes ?? []) {
        if (!doc.nodes[node.id]) {
          doc.nodes[node.id] = {
            status: "waiting",
            conversationId: null,
            submitted: false,
            seq: 0,
            baseCommit: null,
            checkpoint: node.checkpoint ?? false,
            finishedAt: null,
            summary: null,
            outputFiles: null,
            failure: null,
            notifyKey: null,
            pendingCommit: null,
            checkpointApproved: false,
            staleReason: null,
            nextNotes: null,
            pendingRevert: false,
            priorStatus: null,
            staleCauses: null,
            skipNote: null,
          };
        }
      }
      doc.runTaskId = Number(await tx.createTask(runTask, { name }, { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID }));
    }, ctx);
    harness.resume();
  }

  /** Poke the sleeping run task (retry) until `predicate` holds, replacing it if it went terminal. */
  async function pokeUntil(name: string, predicate: () => Promise<boolean>, ms = 10_000): Promise<boolean> {
    const end = Date.now() + ms;
    for (;;) {
      if (await predicate()) return true;
      const doc = await harness.snapshot(RunDoc, name, ctx);
      if (!doc?.runTaskId) return false;
      if ((await taskState(doc.runTaskId)) === "terminal") {
        await createRunTask(name, doc.branch);
        continue;
      }
      const rec = await harness.getTask(doc.runTaskId as never, ctx);
      if (rec?.state.status === "sleeping") {
        const now = await harness.snapshot(RunDoc, name, ctx);
        await harness.signal(doc.runTaskId as never, RunPoke, `poke.${now?.pokeSeq ?? 0}`, { ok: true }, ctx).catch(() => {});
      }
      if (Date.now() > end) return await predicate();
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  const toView = (doc: RunDocState | undefined): LiveRunState | null =>
    doc && (doc.runTaskId !== null || Object.keys(doc.nodes).length > 0 || doc.status !== "paused")
      ? {
        status: doc.status, branch: doc.branch, inbox: doc.inbox,
        nodes: Object.fromEntries(Object.entries(doc.nodes).map(([id, r]) => [id, {
          status: r.status, conversationId: r.conversationId, 
          finishedAt: r.finishedAt ?? undefined, 
          summary: r.summary ?? undefined,
          outputFiles: r.outputFiles ?? undefined,
          failure: r.failure ?? undefined,
          checkpoint: r.checkpoint,
          pendingCommit: r.pendingCommit ?? undefined,
          checkpointApproved: r.checkpointApproved ?? undefined,
          staleReason: r.staleReason ?? undefined,
          pendingRevert: r.pendingRevert ?? undefined,
          staleCauses: r.staleCauses ?? undefined,
          skipNote: r.skipNote ?? undefined,
        }])),
      }
      : null;

  const resolveInboxItem = async (name: string, id: string): Promise<boolean> => {
    const doc = await harness.snapshot(RunDoc, name, ctx);
    if (!doc?.inbox.some((i) => i.id === id && !i.resolved)) return false;
    await harness.commit(async (tx) => {
      const d = await tx.doc(RunDoc, name, name);
      const it = d.inbox.find((i) => i.id === id);
      if (it) it.resolved = true;
    }, ctx);
    return true;
  };

  const resolveItem = resolveInboxItem; // alias for API surface

  const api: RunApi = {
    /** The engine calls this right after Harness.open: the closures above need the live handle. */
    setHarness(h: Harness): void {
      harness = h;
      for (const l of locks.values()) l.harness = h;
    },

    async startRun(name, branch) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      if (doc?.runTaskId && (await taskState(doc.runTaskId)) === "live") return { ok: true };
      const graph = await readGraph(name);
      const stale = graph ? Object.keys(doc?.nodes ?? {}).filter((id) => !graph.nodes.some((n) => n.id === id)) : [];
      for (const id of stale) await removeNodeWorktree(name, id); // deleted nodes / discarded proposals
      if (stale.length) await harness.commit(async (tx) => {
        const d = await tx.doc(RunDoc, name, name);
        for (const id of stale) delete d.nodes[id];
      }, ctx);
      for (const [id, rec] of Object.entries(doc?.nodes ?? {})) {
        if (rec.status === "done") await removeNodeWorktree(name, id);
      }
      await withRepoGit(projectDir, () => git(projectDir, ["worktree", "prune"]).catch(() => {}));
      await createRunTask(name, branch);
      return { ok: true };
    },

    async pauseRun(name) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      if (!doc || doc.status !== "running") return { ok: false, error: doc ? "the graph is not running" : "no such run" };
      const running = Object.entries(doc.nodes).filter(([, r]) => r.status === "running");
      await harness.commit(async (tx) => {
        const d = await tx.doc(RunDoc, name, name);
        d.status = "paused";
        for (const [id] of running) {
          d.nodes[id].status = "waiting"; // resume re-runs them, in a fresh conversation
          d.nodes[id].submitted = false;
          d.nodes[id].conversationId = null;
        }
        d.inbox = d.inbox.map((i) => (running.some(([id]) => id === i.node) && !i.resolved ? { ...i, resolved: true } : i));
      }, ctx);
      for (const [, r] of running) {
        if (r.conversationId === null) continue;
        const conv = await harness.conversation(r.conversationId as never, ctx).catch(() => undefined);
        if (conv) await conv.abort(ctx).catch(() => {});
      }
      if (doc.runTaskId) await harness.abortTask(doc.runTaskId as never, ctx).catch(() => {});
      return { ok: true };
    },

    async runView(name) {
      return toView(await harness.snapshot(RunDoc, name, ctx));
    },

    async watchRun(name, listener) {
      const w = await harness.watchDoc(RunDoc, name, ctx);
      if (!w) {
        listener(null);
        return () => Promise.resolve();
      }
      listener(toView(w.value as RunDocState));
      w.start(async (call: { kind: string; value?: RunDocState }) => {
        if (call.kind === "value" && call.value) listener(toView(call.value));
      });
      return () => w.stop().then(() => {});
    },

    async answerQuestion(name, node, taskId, answer) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      const item = doc?.inbox.find((i) => i.id === `ask-${taskId}` && i.node === node && !i.resolved);
      if (!item) return false;
      await resolveInboxItem(name, item.id);
      await harness.signal(taskId as never, AskAnswer, `ask.${taskId}`, { text: answer }, ctx);
      return true;
    },

    async decideHeld(name, node, taskId, allow) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      const item = doc?.inbox.find((i) => i.id === `held-${taskId}` && i.node === node && !i.resolved);
      if (!item) return false;
      await resolveInboxItem(name, item.id);
      await harness.signal(taskId as never, GateDecision, `held.${taskId}`, { allow }, ctx);
      return true;
    },

    resolveItem,

    async approveCheckpoint(name, node) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      const rec = doc?.nodes[node];
      if (!doc || !rec || rec.status !== "checkpoint" || !rec.pendingCommit) {
        return { ok: false, error: `node "${node}" has no checkpoint awaiting approval` };
      }
      const graph = await readGraph(name);
      const def = graph && nodeOf(graph, node);
      if (!graph || !def) return { ok: false, error: "the graph design is unreadable" };
      const hash = rec.pendingCommit;
      await harness.commit(async (tx) => {
        (await tx.doc(RunDoc, name, name)).gitOp = {
          kind: "apply", node, hash, title: def.title, summary: rec.summary ?? "",
          files: plain(rec.outputFiles ?? []), nodes: [], hashes: [],
        };
      }, ctx);
      const applied = await applyToGraph(name, node, def.title, hash);
      if (!applied.ok) {
        await harness.commit(async (tx) => { (await tx.doc(RunDoc, name, name)).gitOp = null; }, ctx);
        return { ok: false, error: applied.error };
      }
      await harness.commit(async (tx) => {
        const d = await tx.doc(RunDoc, name, name);
        const r = d.nodes[node];
        markDone(d, node, r.summary ?? "", r.outputFiles ?? undefined);
        r.pendingCommit = null;
        r.checkpointApproved = true;
        d.gitOp = null;
        for (const i of d.inbox) if (!i.resolved && i.kind === "checkpoint" && i.node === node) i.resolved = true;
      }, ctx);
      await removeNodeWorktree(name, node);
      await wakeRun(name);
      return { ok: true };
    },

    async sendBackCheckpoint(name, node, notes) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      const rec = doc?.nodes[node];
      if (!doc || !rec || !rec.checkpoint) return { ok: false, error: `node "${node}" is not a checkpoint node` };
      if (rec.status === "checkpoint") return restartWithNotes(name, node, notes, true);
      if (rec.status === "done" && rec.checkpointApproved) {
        const graph = await readGraph(name);
        if (!graph) return { ok: false, error: "the graph design is unreadable" };
        // Its output already landed: revert it and stale everything built on it before re-running.
        const invalidated = await invalidate(name, graph, [node], "Checkpoint send-back after approval", {
          keepWorktree: [node], keepConversation: [node], noWake: true,
        });
        if (!invalidated.ok) return invalidated;
        return restartWithNotes(name, node, notes, true);
      }
      return { ok: false, error: `node "${node}" has no checkpoint output to send back` };
    },

    async resumeSpecIssue(name, node, notes) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      const rec = doc?.nodes[node];
      if (!doc || !rec || rec.status !== "needs-you" ||
          !doc.inbox.some((i) => i.kind === "spec-issue" && i.node === node && !i.resolved)) {
        return { ok: false, error: `node "${node}" has no open spec issue` };
      }
      return restartWithNotes(name, node, notes, false);
    },

    async decideRerun(name, node, yes) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      const rec = doc?.nodes[node];
      const graph = await readGraph(name);
      if (!doc || !rec || rec.status !== "stale" || !graph || !nodeOf(graph, node)?.checkpoint) {
        return { ok: false, error: `node "${node}" has no pending re-run question` };
      }
      // Descendants held behind this checkpoint; their own commits were deliberately not reverted yet.
      const waitingBehind = Object.entries(doc.nodes)
        .filter(([id, r]) => id !== node && r.status === "stale" && r.pendingRevert && (r.staleCauses ?? []).includes(node))
        .map(([id]) => id);
      const stillStale: string[] = [];
      await harness.commit(async (tx) => {
        const d = await tx.doc(RunDoc, name, name);
        const r = d.nodes[node];
        for (const i of d.inbox) if (!i.resolved && i.kind === "rerun" && i.node === node) i.resolved = true;
        if (yes) {
          makeFresh(r); // re-run: its commit (and its consumers') may now be reverted
        } else {
          r.status = r.priorStatus ?? (r.checkpointApproved ? "done" : "checkpoint");
          r.pendingRevert = false;
          r.staleCauses = null;
          r.staleReason = null;
          r.skipNote = `skipped re-run (kept output from ${r.finishedAt ?? new Date().toISOString()})`;
        }
        for (const id of waitingBehind) {
          const behind = d.nodes[id];
          if (!behind) continue;
          if (yes) {
            makeFresh(behind);
          } else {
            const remaining = (behind.staleCauses ?? []).filter((cause) => cause !== node);
            if (remaining.length === 0) {
              behind.status = behind.priorStatus ?? (behind.checkpointApproved ? "done" : "checkpoint");
              behind.pendingRevert = false;
              behind.staleCauses = null;
              behind.staleReason = null;
            } else {
              behind.staleCauses = remaining;
              behind.staleReason = `${behind.staleReason ?? "stale"}; checkpoint "${node}" skipped; still stale from ${remaining.join(", ")}`;
              makeFresh(behind); // its remaining cause still requires a re-run
              stillStale.push(id);
            }
          }
        }
      }, ctx);
      const toRevert = yes ? [node, ...waitingBehind] : stillStale;
      if (toRevert.length) {
        const reverted = await finishPendingReverts(name, toRevert);
        if (!reverted.ok) return { ok: false, error: reverted.error };
      }
      for (const id of toRevert) {
        await abortConversation(doc.nodes[id]!);
        await removeNodeWorktree(name, id);
      }
      await wakeRun(name); // both Yes and Skip must let the scheduler move on
      return { ok: true };
    },

    async previewStale(name, proposed) {
      return graphImpact(name, proposed);
    },

    async applyGraphChange(name, graph, impact) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      if (!doc) return { ok: false, error: "no such run" };
      if (impact.rerun.length === 0) return { ok: true };
      return invalidate(name, graph, impact.rerun, "Architect graph change");
    },

    async retryNode(name, node) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      const rec = doc?.nodes[node];
      if (!doc || !rec || rec.status === "running") {
        return { ok: false, error: `node "${node}" cannot be re-run now` };
      }
      if (rec.status === "done") {
        const graph = await readGraph(name);
        if (!graph) return { ok: false, error: "the graph design is unreadable" };
        // Retrying a node whose output already landed changes it: revert that output and stale its consumers.
        return invalidate(name, graph, [node], "Retry of an already landed node", { keepWorktree: [], keepConversation: [] });
      }
      // Keep the worktree, but bring it up to the graph tip so fixes committed since the failure are visible.
      let base = rec.baseCommit;
      await withRepoGit(projectDir, async () => {
        const tip = await git(projectDir, ["rev-parse", "--verify", `refs/heads/${graphBranch(name)}`]);
        if (tip.ok && rec.baseCommit && tip.out.trim() !== rec.baseCommit) {
          const wt = worktreeDir(name, node);
          const sync = existsSync(wt)
            ? await git(wt, ["read-tree", "-u", "-m", rec.baseCommit, tip.out.trim()])
            : { ok: false, out: "worktree missing" };
          if (sync.ok) {
            await git(wt, ["reset", "--soft", tip.out.trim()]); // move HEAD so the updated files are not "outside"
            base = tip.out.trim();
          } else {
            await git(wt, ["reset", "--hard", tip.out.trim()]).catch(() => {});
            base = tip.out.trim();
          }
        }
      });
      const nextBase = base;
      await harness.commit(async (tx) => {
        const d = await tx.doc(RunDoc, name, name);
        d.nodes[node].status = "waiting";
        d.nodes[node].submitted = false;
        d.nodes[node].conversationId = null;
        d.nodes[node].failure = null;
        d.nodes[node].baseCommit = nextBase;
        if (d.status === "attention" || d.status === "done") d.status = "running";
      }, ctx);
      await pokeUntil(name, async () => {
        const now = await harness.snapshot(RunDoc, name, ctx);
        return now?.nodes[node]?.status === "running" || now?.status === "done";
      });
      return { ok: true };
    },

    async nodeConversation(name, node) {
      return (await harness.snapshot(RunDoc, name, ctx))?.nodes[node]?.conversationId ?? null;
    },

    async reconcile() {
      // Graphs come from the project's .graph folders; drafts have no run doc to heal.
      let dirs: Array<{ name: string; isDirectory: () => boolean }> = [];
      try { dirs = await readdir(join(projectDir, ".graph"), { withFileTypes: true }); } catch { return; }
      for (const d of dirs.filter((x) => x.isDirectory())) {
        const name = d.name;
        let doc = await harness.snapshot(RunDoc, name, ctx);
        const graph = await readGraph(name);
        // Deterministic crash recovery: finish or redo the git write whose intent was committed before it.
        if (doc?.gitOp) {
          await recoverGitOp(name);
          doc = await harness.snapshot(RunDoc, name, ctx);
        }
        if (doc && graph) {
          const stale = Object.keys(doc.nodes).filter((id) => !graph.nodes.some((n) => n.id === id));
          for (const id of stale) await removeNodeWorktree(name, id);
          if (stale.length) await harness.commit(async (tx) => {
            const d = await tx.doc(RunDoc, name, name);
            for (const id of stale) delete d.nodes[id];
          }, ctx);
        }
        const runnableStale = doc && graph && Object.entries(doc.nodes).some(([id, r]) =>
          r.status === "stale" && !r.pendingRevert && !graph.nodes.find((n) => n.id === id)?.checkpoint);
        if (!doc || doc.status !== "running") {
          if (doc) {
            for (const [id, rec] of Object.entries(doc.nodes)) if (rec.status === "done") await removeNodeWorktree(name, id);
            await withRepoGit(projectDir, () => git(projectDir, ["worktree", "prune"]).catch(() => {}));
            await lockFor(name).reconcile(ctx); // a paused run may still hold the lock
            if (runnableStale) await wakeRun(name);
          }
          continue;
        }
        for (const [id, rec] of Object.entries(doc.nodes)) {
          if (rec.status === "done") {
            await removeNodeWorktree(name, id);
            continue;
          }
          if (rec.status === "running") {
            if (!existsSync(worktreeDir(name, id))) {
              const created = await ensureNodeWorktree(name, id, rec);
              if (created) await harness.commit(async (tx) => {
                (await tx.doc(RunDoc, name, name)).nodes[id].baseCommit = rec.baseCommit;
              }, ctx);
            }
            if (!rec.submitted) await startNodeSubmission(name, id, doc.runTaskId ?? 0);
          }
        }
        await withRepoGit(projectDir, () => git(projectDir, ["worktree", "prune"]).catch(() => {}));
        await lockFor(name).reconcile(ctx);
        if (runnableStale) await wakeRun(name);
      }
    },
  };

  return {
    nodeExtension,
    runTask,
    api,
  };
}
