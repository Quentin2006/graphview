// Running a graph: one durable Pi Durable task per graph ("gv.run"). Node statuses, the command-lock queue and
// the inbox are session document families of the same SQLite file, so a restart resumes the schedule.
// Nodes share the project folder: they edit it directly and the app never commits. The user reviews with git diff.
import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  defineDocFamily, defineExtension, defineSignal, defineTask, defineTool, hook,
  type Extension, type Harness, type Task, ROOT_CONVERSATION_ID, LiveDoc, SubmissionSettled, ToolTask,
} from "@earendil-works/pi-durable";
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import picomatch from "picomatch";
import { normalizePath, pathProblem } from "../../shared/validate.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState, NodeStatus } from "../../shared/runstate.ts";
import { parseModel } from "./settings.ts";
import { readJson } from "../fsutil.ts";

// ---- durable shapes -----------------------------------------------------------------

export const AskAnswer = defineSignal({ name: "gv.answer", version: 1, schema: obj({ text: str() }) });
export const GateDecision = defineSignal({ name: "gv.gate", version: 1, schema: obj({ allow: bool() }) });
export const Grant = defineSignal({ name: "gv.grant", version: 1, schema: obj({ ok: bool() }) });
export const RunPoke = defineSignal({ name: "gv.poke", version: 1, schema: obj({ ok: bool() }) });

/** Doc values use null, not undefined: Pi Durable stores strict JSON. */
export type NodeRunRec = {
  status: NodeStatus;
  conversationId: number | null;
  finishedAt: string | null;
  summary: string | null;
  outputFiles: string[] | null;
  failure: string | null;
  /** Increments per (re)start; the submission notify key `node.<id>.<seq>` derives from it. */
  seq: number;
  /** Fresh per (re)start: a Pi signal key serves at most one sleep. */
  notifyKey: string | null;
  /** Set once the start submission is admitted; startup reconcile heals a crash in that window. */
  submitted: boolean;
  /** Repair notes for the node's next first message (a retry after failure). */
  nextNotes: string | null;
};

export type InboxRec = {
  id: string;
  kind: "question" | "held" | "failed";
  node: string;
  conversationId: number;
  taskId: number | null;
  text: string;
  reason?: string;
  resolved: boolean;
};

export type RunDocState = {
  runTaskId: number | null;
  status: "running" | "paused" | "done" | "attention";
  /** Increments with every sleep the run task commits; a retry pokes the current key. */
  pokeSeq: number;
  nodes: Record<string, NodeRunRec>;
  inbox: InboxRec[];
};

export const RunDoc = defineDocFamily<RunDocState, string>({
  kind: "gv.run", version: 1, scope: "session", family: true,
  initial: () => ({ runTaskId: null, status: "paused" as const, pokeSeq: 0, nodes: {}, inbox: [] }),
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
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
const testMode = () => process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

/** One durable command-lock queue per graph: install/test/build and submit checks take turns. */
export class LockManager {
  harness!: Harness;
  readonly graph: string;
  constructor(graph: string) { this.graph = graph; }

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
        const result = await tx.signal(next.taskId as never, Grant, next.key, { ok: true });
        if (result === "delivered" || result === "duplicate") { holder = next; break; }
      }
    }
    doc.holder = holder;
    doc.queue = queue;
  }
}

// ---- command classification ------------------------------------------------------------
// Best effort, not an sandbox: scripts, `node -e` and npm lifecycle scripts can still run git.
// Both the raw command and the inside of `bash -c "…"` / `eval "…"` are checked.

const GIT_BLOCK = /\bgit(?:\s+(?:-C\s+\S+|-c\s+\S+|--git-dir(?:=\S+|\s+\S+)|--work-tree(?:=\S+|\s+\S+)))*\s+(commit|push|reset|checkout|switch|branch|merge|rebase|restore|clean|worktree|update-ref)\b/i;
const OUTSIDE_WRITE = /\b(rm|mv|cp|mkdir|touch|tee|ln)\b[^;&|]*\s(\/[A-Za-z0-9_]|\.\.\/)/;
const HOLD = /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b|curl[^|;&]*\|\s*(sudo\s+)?(ba)?sh\b|wget[^|;&]*\|\s*(ba)?sh\b|\bnpm\s+publish\b/;
const LOCK = /\b(npm|pnpm|yarn|bun)\s+(install|ci|publish|test|run\s+build|run\s+test)\b|\bnpx\s+(?:--yes\s+)?prisma\s+(migrate|db)\b|\bdocker(\s+compose)?\s+/;
const SHELL_WRAP = /(?:^|[\s;&|`(])(?:(?:bash|sh|zsh|dash)\s+-c|eval)\s+(['"])([\s\S]*?)\1/i;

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
  if (GIT_BLOCK.test(command) || GIT_BLOCK.test(inner))
    return { block: "the user owns git history; Graphview never commits, pushes, resets, checks out, branches, cleans or edits worktrees/refs" };
  if (OUTSIDE_WRITE.test(command) || OUTSIDE_WRITE.test(inner))
    return { block: "the command writes outside the project folder" };
  // Hold and lock are independent: an approved `npm publish` still waits for the graph's command lock.
  return {
    ...(HOLD.test(command) || HOLD.test(inner) ? { hold: true } : {}),
    ...(LOCK.test(command) || LOCK.test(inner) ? { lock: true } : {}),
  };
}

// ---- prompts ------------------------------------------------------------------------

export function nodePrompt(node: GraphNode): string {
  return `${node.prompt}

# Graphview node rules (fixed)
- Work in the shared project folder. Write the files in your output contract and keep your changes to them: other nodes work in the same folder.
- When your work is done, call submit_output(files, summary): the files you wrote, and a short written summary the next node reads. The app checks that each declared output exists (globs must match at least one file), runs your check command if any, and records the result.
- When you need a decision from the user, call ask_user(question, options?). The answer comes back as the tool result; keep working after it.
- NEVER run git commit, push, reset, checkout, switch, branch, merge, clean, worktree or update-ref: the user owns git history. Blocked commands return an error.
- Commands that touch shared state (install, test, build, migrate, docker) wait for a lock and run one at a time per graph.`;
}

/** The node's first message: its input contract, upstream summaries, and repair notes on a retry. */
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

// ---- output validation (no git) -----------------------------------------------------

const isLiteralPath = (p: string) => !picomatch.scan(p).isGlob;

/** Every path we record must be a real file under projectDir, with no symlink escape. */
function safeFile(root: string, rel: string): boolean {
  const p = normalizePath(rel);
  if (pathProblem(p, "output")) return false;
  const base = resolve(root);
  const full = resolve(base, p);
  if (full !== base && !full.startsWith(base + sep)) return false;
  try {
    const real = realpathSync(full);
    if (real !== base && !real.startsWith(base + sep)) return false;
    return lstatSync(full).isFile();
  } catch { return false; }
}

/** Walk the project without following symlinks; only ordinary files are candidates for glob outputs. */
async function projectFiles(root: string, limit = 20_000): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (out.length >= limit) return;
      if (e.isSymbolicLink() || [".git", ".graph", "node_modules"].includes(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out.push(normalizePath(full.slice(resolve(root).length + 1)));
    }
  };
  await walk(resolve(root));
  return out;
}

// ---- the run engine ------------------------------------------------------------------

export interface RunEngineOptions {
  projectDir: string;
  /** The engine's background context. */
  context: Context;
}

export interface RunApi {
  startRun(name: string): Promise<{ ok: true } | { ok: false; error: string }>;
  pauseRun(name: string): Promise<{ ok: true } | { ok: false; error: string }>;
  runView(name: string): Promise<LiveRunState | null>;
  watchRun(name: string, listener: (run: LiveRunState | null) => void): Promise<() => Promise<void>>;
  answerQuestion(name: string, node: string, taskId: number, text: string): Promise<boolean>;
  decideHeld(name: string, node: string, taskId: number, allow: boolean): Promise<boolean>;
  /** Re-run a failed node in place: its files stay, the scheduler starts it again with repair notes. */
  retryNode(name: string, node: string): Promise<{ ok: true } | { ok: false; error: string }>;
  nodeConversation(name: string, node: string): Promise<number | null>;
  reconcile(): Promise<void>;
  /** Stop any check processes before the engine/server closes. */
  close(): Promise<void>;
  setHarness(h: Harness): void;
}

const text = (t: string, isError = false) => ({ output: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

interface RunTaskInput { name: string }
interface RunTaskCheckpoint { phase: "schedule"; name: string }
type RunTaskDef = Task<RunTaskInput, RunTaskCheckpoint, { graph: string; done: boolean }, object>;

export function createRunEngine(opts: RunEngineOptions): {
  nodeExtension: Extension;
  runTask: RunTaskDef;
  api: RunApi;
} {
  const { projectDir } = opts;
  const ctx = opts.context;
  let harness: Harness;
  const locks = new Map<string, LockManager>();
  const lockFor = (graph: string) => {
    let l = locks.get(graph);
    if (!l) locks.set(graph, (l = new LockManager(graph)));
    if (harness) l.harness = harness;
    return l;
  };
  const graphJsonPath = (name: string) => join(projectDir, ".graph", name, "graph.json");
  const readGraph = (name: string): Promise<Graph | null> => readJson<Graph>(graphJsonPath(name));
  const nodeOf = (g: Graph, id: string) => g.nodes.find((n) => n.id === id);

  const pushInbox = (state: RunDocState, item: InboxRec): void => {
    if (state.inbox.some((i) => i.id === item.id)) return; // replay-safe dedupe
    state.inbox = [...state.inbox, item];
  };

  /** Fail a node durably (status + inbox) and return the text the model sees. */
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

  /** A finished or re-run node must not leave its old failure card in the user's inbox. */
  const resolveFailItems = (doc: RunDocState, nodeId: string): void => {
    for (const i of doc.inbox) if (i.node === nodeId && i.kind === "failed" && !i.resolved) i.resolved = true;
  };

  /** The completion boundary: status, summary and recorded files land in ONE commit. */
  const markDone = (doc: RunDocState, nodeId: string, summary: string, files: string[]): void => {
    const rec = doc.nodes[nodeId];
    if (!rec) return;
    rec.status = "done";
    rec.summary = summary;
    rec.outputFiles = files;
    rec.finishedAt = new Date().toISOString();
    resolveFailItems(doc, nodeId);
  };

  /** Wake (or recreate) the durable scheduler after an outside change to node statuses. */
  async function wakeRun(name: string): Promise<void> {
    const doc = await harness.snapshot(RunDoc, name, ctx);
    if (!doc) return;
    if (!doc.runTaskId || (await taskState(doc.runTaskId)) !== "live") {
      await createRunTask(name);
      return;
    }
    const now = await harness.snapshot(RunDoc, name, ctx);
    await harness.signal(doc.runTaskId as never, RunPoke, `poke.${now?.pokeSeq ?? 0}`, { ok: true }, ctx).catch(() => {});
  }

  /** Conversation ids aborted by an explicit Pause/Retry, whose in-flight failure is no longer relevant. */
  const requestedNodeAborts = new Set<number>();

  /** Abort a node's previous conversation and wait until its tools have stopped before reusing the node. */
  async function abortConversation(rec: NodeRunRec): Promise<void> {
    if (rec.conversationId === null) return;
    const id = rec.conversationId;
    const conv = await harness.conversation(id as never, ctx).catch(() => undefined);
    if (!conv) return;
    requestedNodeAborts.add(id);
    try {
      await conv.abort(ctx).catch(() => {});
      await activeChecks.get(id)?.catch(() => {}); // the signal kills the check child; wait for it to exit
      for (let i = 0; i < 100; i++) {
        const live = await harness.snapshot(LiveDoc, id as never, ctx).catch(() => undefined);
        if (!live || (live as { run?: unknown }).run === undefined) return;
        await nap(50); // bounded: a stuck tool must not block Retry forever
      }
    } finally {
      requestedNodeAborts.delete(id);
    }
  }

  /** A check child can outlive an aborted tool call: track it so abort/lock release wait for its exit. */
  const activeChecks = new Map<number, Promise<void>>();
  const activeCheckGroups = new Map<number, { stop: () => void; exited: Promise<void> }>();
  const trackCheck = <T,>(conversationId: number, check: Promise<T>): Promise<T> => {
    const exited = check.then(() => {}, () => {});
    activeChecks.set(conversationId, exited);
    return check.finally(() => { if (activeChecks.get(conversationId) === exited) activeChecks.delete(conversationId); });
  };

  const groupAlive = (pid: number | undefined): boolean => {
    if (!pid) return false;
    try { process.kill(-pid, 0); return true; }
    catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; } // EPERM still means it exists
  };

  /** Run `bash -c <command>` in its own process group; abort/timeout kills the whole group, TERM then KILL. */
  const runShell = (command: string, timeoutMs: number, signal?: AbortSignal): Promise<{
    ok: boolean; out: string; code: number; pid: number | undefined; groupAlive: boolean;
  }> =>
    new Promise((resolve) => {
      // A hard server crash cannot run close(): this detached group may survive until manually stopped.
      const child = spawn("bash", ["-c", command], {
        cwd: projectDir, detached: true, stdio: ["ignore", "pipe", "pipe"],
      });
      const pid = child.pid;
      let resolveExited!: () => void;
      const exited = new Promise<void>((r) => { resolveExited = r; });
      const group = { stop: () => {}, exited };
      const tailBytes = 64 * 1024;
      let out = Buffer.alloc(0);
      let childError = "";
      let settled = false;
      let forceKill: NodeJS.Timeout | undefined;
      let closeWait: NodeJS.Timeout | undefined;
      let exitPoll: NodeJS.Timeout | undefined;
      const append = (chunk: Buffer) => {
        const bytes = chunk.length > tailBytes ? chunk.subarray(-tailBytes) : chunk;
        out = out.length === 0 ? Buffer.from(bytes) : Buffer.concat([out, bytes]).subarray(-tailBytes);
      };
      const confirmExit = (): boolean => {
        if (groupAlive(pid)) return false;
        if (pid && activeCheckGroups.get(pid) === group) activeCheckGroups.delete(pid);
        resolveExited();
        return true;
      };
      const decodeTail = (extra: string): string => {
        const bytes = Buffer.concat([out, Buffer.from(extra)]).subarray(-tailBytes);
        let start = 0;
        while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++; // skip a cut UTF-8 sequence
        return bytes.subarray(start).toString("utf8");
      };
      const finish = (ok: boolean, code: number, extra = "") => {
        if (settled) return;
        const alive = !confirmExit();
        settled = true;
        clearTimeout(timer);
        if (forceKill) clearTimeout(forceKill);
        if (closeWait) clearTimeout(closeWait);
        if (!alive && exitPoll) clearTimeout(exitPoll);
        signal?.removeEventListener("abort", stop);
        resolve({ ok, out: decodeTail(extra + (childError ? ` ${childError}` : "")), code, pid, groupAlive: alive });
      };
      const pollExit = () => {
        if (confirmExit()) { if (exitPoll) clearTimeout(exitPoll); exitPoll = undefined; return; }
        exitPoll = setTimeout(pollExit, 100);
        exitPoll.unref();
      };
      const stop = () => {
        if (!pid || !groupAlive(pid)) { confirmExit(); return; }
        try { process.kill(-pid, "SIGTERM"); } catch {}
        if (!forceKill) forceKill = setTimeout(() => {
          forceKill = undefined;
          try { process.kill(-pid, "SIGKILL"); } catch {}
        }, 3000);
        // Bound the tool's wait; the caller reports a surviving group and releases its lock anyway.
        if (!closeWait) closeWait = setTimeout(() => {
          closeWait = undefined;
          const alive = groupAlive(pid);
          finish(false, 0, alive ? "\ncheck process could not be stopped" : "\ncheck did not exit after SIGKILL");
        }, 6000);
        if (!exitPoll) pollExit();
      };
      group.stop = stop;
      if (pid) activeCheckGroups.set(pid, group);
      const timer = setTimeout(stop, timeoutMs);
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
      child.stdout!.on("data", append);
      child.stderr!.on("data", append);
      child.on("error", (e: NodeJS.ErrnoException) => {
        childError ||= String(e.message);
        if (pid) stop(); else finish(false, 0);
      });
      child.on("close", (code, sig) => {
        if (!confirmExit()) { stop(); return; } // a detached descendant inherited the group
        finish(code === 0 && !sig, code ?? 0, sig ? ` (${sig})` : "");
      });
    });

  // ---- the app tools a node conversation gets ----------------------------------------

  const askUser = defineTool({
    name: "ask_user",
    description: "Ask the user a question and wait for the answer. The question appears in their inbox; the reply comes back as this tool's result.",
    parameters: obj({ question: str(), options: opt(arr(str())) }),
    replay: "safe",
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

  const submitOutput = defineTool({
    name: "submit_output",
    description: "Finish your node: the files you wrote and a short summary. The app checks your declared outputs and check command, then records the result atomically.",
    parameters: obj({ files: arr(str()), summary: str() }),
    replay: "safe",
    execute: async (args, api, context) => {
      const where = await lookupNode(api.conversationId);
      if (!where) return text("this conversation is not a graph node", true);
      const name = where.graph;
      const graph = await readGraph(name);
      const node = graph && nodeOf(graph, where.node);
      if (!graph || !node) return text("the graph design is unreadable", true);
      const rec = (await harness.snapshot(RunDoc, name, ctx))?.nodes[where.node];
      if (!rec) return text("this node has no run record", true);
      // Replay after the done commit: return what was recorded, without re-validating or re-checking.
      if (rec.status === "done")
        return text(`Already recorded as done. Summary: ${rec.summary ?? ""} Files: ${(rec.outputFiles ?? []).join(", ")}`);

      const fail = async (why: string) => {
        if (testMode() && process.env.GV_TEST_ABORT_NODE === where.node) {
          void harness.abortTask(Number(api.taskId) as never, ctx).catch(() => {});
          for (let i = 0; i < 100 && !context.abortSignal?.aborted; i++) await nap(5);
          if (!context.abortSignal?.aborted) throw new Error("test abort did not reach the tool task");
        }
        // A concurrent task abort must not erase a real failure; only this node's Pause/Retry makes it irrelevant.
        await harness.commit(async (tx) => {
          const doc = await tx.doc(RunDoc, name, name);
          const current = doc.nodes[where.node];
          const requested = requestedNodeAborts.has(Number(api.conversationId)) ||
            (current?.status === "waiting" && current.conversationId === null);
          if (!requested) failNode(doc, where.node, current?.seq ?? 0, why);
        }, ctx);
        return text(why, true);
      };

      // Check commands go through the same gate as bash. A blocked check fails the node; a held one needs Allow.
      if (node.output.check) {
        const cls = classify(node.output.check);
        if (cls.block) return fail(`Check command blocked: ${cls.block} (${node.output.check})`);
        if (cls.hold) {
          const key = `held.${api.taskId}`;
          const state = await api.readSignal(GateDecision, key, context);
          if (state?.kind === "value" && !state.value.allow) return fail(`The user denied the check command: ${node.output.check}`);
          if (state === undefined) {
            await api.commit(async (tx) => {
              const doc = await tx.doc(RunDoc, name, name);
              pushInbox(doc, {
                id: `held-${api.taskId}`, kind: "held", node: where.node,
                conversationId: Number(api.conversationId), taskId: Number(api.taskId),
                text: node.output.check!, reason: "risky check command", resolved: false,
              });
            }, context);
            return { kind: "sleep", signals: [GateDecision.key(key)] } as any;
          }
        }
      }

      // The whole tail (validation + check + commit) holds the graph's lock: parallel checks never overlap.
      const held = await lockFor(name).acquire(Number(api.taskId), "lock.submit", context);
      if (!held.granted) return { kind: "sleep", signals: [Grant.key(held.key)] } as any;

      try {
        // Validation without git: every literal output exists; every glob matches a safe file.
        const found: string[] = [];
        let files: string[] = [];
        for (const raw of node.output.files) {
          const pattern = normalizePath(raw);
          if (pathProblem(pattern, "output")) return fail(`Unsafe declared output "${raw}".`);
          if (isLiteralPath(pattern)) {
            if (!safeFile(projectDir, pattern)) return fail(`Declared output "${pattern}" does not exist.`);
            found.push(pattern);
          } else {
            let matcher: (s: string) => boolean;
            try { matcher = picomatch(pattern, { dot: true }); } catch { return fail(`Invalid output glob "${pattern}".`); }
            // picomatch's second argument means "return index", so never pass filter's index into it.
            const hits = (await projectFiles(projectDir)).filter((f) => matcher(f));
            if (hits.length === 0) return fail(`Declared output "${pattern}" did not match any file in the project.`);
            found.push(...hits);
          }
        }
        files = [...new Set(found)];

        if (node.output.check) {
          // An aborted conversation kills the check child; the await below keeps the lock until it exits.
          const check = await trackCheck(Number(api.conversationId), runShell(node.output.check, 10 * 60_000, context.abortSignal));
          if (check.groupAlive) {
            return fail(`check process could not be stopped (pid ${check.pid}); kill it manually`);
          }
          if (!check.ok || check.code !== 0) {
            return fail(`Check command failed (${node.output.check}, exit ${check.ok ? check.code : "none"}):\n${check.out}`);
          }
        }

        // Test-only: die after the check but before the durable completion commit.
        if (testMode() && process.env.GV_TEST_CRASH_AT === "before-done" && process.env.GV_TEST_CRASH_NODE === where.node) {
          process.kill(process.pid, "SIGKILL");
        }
        await api.commit(async (tx) => {
          markDone(await tx.doc(RunDoc, name, name), where.node, String(args.summary), files);
        }, context);
        // Test-only: die right after the durable completion commit, before the tool result is returned.
        if (testMode() && process.env.GV_TEST_CRASH_AT === "after-done" && process.env.GV_TEST_CRASH_NODE === where.node) {
          process.kill(process.pid, "SIGKILL");
        }
        return text(`Accepted. ${files.join(", ")}. The node is done.`);
      } finally {
        await activeChecks.get(Number(api.conversationId))?.catch(() => {});
        await lockFor(name).release(Number(api.taskId), withoutAbortSignal(context)).catch(() => {});
      }
    },
  });

  const bashTool = defineTool({
    name: "bash",
    description: "Run a shell command in the project folder. Git history commands and writes outside the project are blocked; risky commands wait for Allow/Deny; install/test/build commands wait for a per-graph lock.",
    parameters: obj({ command: str(), timeout: opt(num({ description: "Timeout in seconds" })) }),
    replay: "safe",
    outputLimits: { retain: "tail" },
    execute: async (args, api, context) => {
      const command = String(args.command ?? "");
      const cls = classify(command);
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
        cwd: env.cwd, env: {}, inheritEnv: true,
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
    tools: [createReadTool(), createWriteTool(), createEditTool(), bashTool, askUser, submitOutput] as any,
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, _api, _context) => {
          if (call.name !== "bash") return undefined;
          const block = classify(String((call.arguments as { command?: string }).command ?? "")).block;
          return block ? { block } : undefined;
        },
        afterTool: async (call, _result, api, context) => {
          if (call.name !== "bash" && call.name !== "submit_output") return undefined;
          const command = String((call.arguments as { command?: string }).command ?? "");
          if (call.name !== "submit_output" && !classify(command).lock) return undefined;
          const where = await lookupNode(api.conversationId);
          if (where) {
            // afterTool also runs on abort: wait for the tracked check before handing off its lock.
            await activeChecks.get(Number(api.conversationId))?.catch(() => {});
            await lockFor(where.graph).release(Number(api.taskId), withoutAbortSignal(context)).catch(() => {});
          }
          return undefined;
        },
      }),
    ],
  });

  async function lookupNode(conversationId: number): Promise<{ graph: string; node: string } | null> {
    const idx = await harness.snapshot(NodeIndex, String(conversationId), ctx);
    return idx && idx.graph ? { graph: idx.graph, node: idx.node } : null;
  }

  // ---- starting one node -------------------------------------------------------------

  /** Create the node's conversation (when missing) and submit its first message with a durable notify key. */
  async function startNodeSubmission(name: string, nodeId: string, runTaskId: number): Promise<void> {
    const doc = (await harness.snapshot(RunDoc, name, ctx))!;
    const rec = doc.nodes[nodeId];
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    if (!rec || !graph || !node || rec.submitted) return;

    let convId = rec.conversationId;
    if (convId === null) {
      const conv = await harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: {
          model: parseModel(node.model ?? graph.defaultModel ?? "anthropic/claude-sonnet-5-5"),
          instructions: nodePrompt(node),
          cwd: projectDir,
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

        // A conversation that settled while its status stayed "running" ended without a valid submit_output.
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

        const afterFails = await runtime.snapshot(RunDoc, name, context);
        const statusOf = (id: string): NodeStatus => afterFails?.nodes[id]?.status ?? "waiting";
        const done = (id: string) => statusOf(id) === "done";
        const cap = graph.parallelCap > 0 ? graph.parallelCap : 2;
        let slots = cap - graph.nodes.filter((n) => statusOf(n.id) === "running").length;
        for (const node of graph.nodes) {
          if (slots <= 0) break;
          if (statusOf(node.id) !== "waiting") continue;
          if (!graph.edges.filter((e) => e.to === node.id).every((e) => done(e.from))) continue;
          const seq = (afterFails?.nodes[node.id]?.seq ?? 0) + 1;
          await runtime.commit(async (tx) => {
            const d = await tx.doc(RunDoc, name, name);
            const prev = d.nodes[node.id];
            d.nodes[node.id] = {
              ...(prev ?? {}),
              conversationId: prev?.conversationId ?? null,
              status: "running", submitted: false, seq,
              notifyKey: `node.${node.id}.${seq}`,
            };
          }, context);
          await startNodeSubmission(name, node.id, Number(task.id));
          slots -= 1;
        }

        const now = await runtime.snapshot(RunDoc, name, context);
        const running = Object.entries(now?.nodes ?? {}).filter(([, r]) => r.status === "running" && r.notifyKey);
        const waiting = graph.nodes.filter((n) => statusOf(n.id) === "waiting");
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

  async function createRunTask(name: string): Promise<void> {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(RunDoc, name, name);
      const graph = await readGraph(name);
      doc.status = "running";
      for (const node of graph?.nodes ?? []) {
        if (!doc.nodes[node.id]) {
          doc.nodes[node.id] = {
            status: "waiting", conversationId: null, submitted: false, seq: 0,
            finishedAt: null, summary: null, outputFiles: null, failure: null,
            notifyKey: null, nextNotes: null,
          };
        }
      }
      doc.runTaskId = Number(await tx.createTask(runTask, { name }, { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID }));
    }, ctx);
    harness.resume();
  }

  const toView = (doc: RunDocState | undefined): LiveRunState | null =>
    doc && (doc.runTaskId !== null || Object.keys(doc.nodes).length > 0 || doc.status !== "paused")
      ? {
        status: doc.status,
        nodes: Object.fromEntries(Object.entries(doc.nodes).map(([id, r]) => [id, {
          status: r.status,
          conversationId: r.conversationId,
          finishedAt: r.finishedAt ?? undefined,
          summary: r.summary ?? undefined,
          outputFiles: r.outputFiles ?? undefined,
          failure: r.failure ?? undefined,
        }])),
        inbox: doc.inbox,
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

  const api: RunApi = {
    setHarness(h: Harness): void {
      harness = h;
      for (const l of locks.values()) l.harness = h;
    },

    async startRun(name) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      if (doc?.runTaskId && (await taskState(doc.runTaskId)) === "live") return { ok: true };
      const graph = await readGraph(name);
      const stale = graph ? Object.keys(doc?.nodes ?? {}).filter((id) => !graph.nodes.some((n) => n.id === id)) : [];
      if (stale.length) await harness.commit(async (tx) => {
        const d = await tx.doc(RunDoc, name, name);
        for (const id of stale) delete d.nodes[id];
      }, ctx);
      await createRunTask(name);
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
          d.nodes[id].status = "waiting"; // resume re-runs them
          d.nodes[id].submitted = false;
          d.nodes[id].conversationId = null;
        }
        d.inbox = d.inbox.map((i) => (running.some(([id]) => id === i.node) && !i.resolved ? { ...i, resolved: true } : i));
      }, ctx);
      for (const [, r] of running) await abortConversation(r);
      if (doc.runTaskId) await harness.abortTask(doc.runTaskId as never, ctx).catch(() => {});
      return { ok: true };
    },

    async runView(name) { return toView(await harness.snapshot(RunDoc, name, ctx)); },

    async watchRun(name, listener) {
      const w = await harness.watchDoc(RunDoc, name, ctx);
      if (!w) { listener(null); return () => Promise.resolve(); }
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

    async retryNode(name, node) {
      const doc = await harness.snapshot(RunDoc, name, ctx);
      const rec = doc?.nodes[node];
      if (!doc || !rec || rec.status === "running") return { ok: false, error: `node "${node}" cannot be retried now` };
      // Stop the old attempt (including its parked tools) before the scheduler can start a new one.
      await abortConversation(rec);
      const notes = `Your previous attempt failed${rec.failure ? `: ${rec.failure}` : ""}. Inspect the files you already wrote in the project folder, repair them, then call submit_output again.`;
      await harness.commit(async (tx) => {
        const d = await tx.doc(RunDoc, name, name);
        const r = d.nodes[node];
        r.status = "waiting";
        r.submitted = false;
        r.conversationId = null;
        r.failure = null;
        r.finishedAt = null;
        r.nextNotes = notes;
        resolveFailItems(d, node);
        if (d.status === "attention" || d.status === "done") d.status = "running";
      }, ctx);
      await wakeRun(name);
      return { ok: true };
    },

    async nodeConversation(name, node) {
      return (await harness.snapshot(RunDoc, name, ctx))?.nodes[node]?.conversationId ?? null;
    },

    async close() {
      for (const group of [...activeCheckGroups.values()]) group.stop();
      await Promise.race([
        Promise.all([
          ...activeChecks.values(),
          ...[...activeCheckGroups.values()].map((group) => group.exited),
        ].map((p) => p.catch(() => {}))),
        nap(6000),
      ]);
    },

    async reconcile() {
      let dirs: Array<{ name: string; isDirectory: () => boolean }> = [];
      try { dirs = await readdir(join(projectDir, ".graph"), { withFileTypes: true }); } catch { return; }
      for (const d of dirs.filter((x) => x.isDirectory())) {
        const name = d.name;
        const doc = await harness.snapshot(RunDoc, name, ctx);
        const graph = await readGraph(name);
        if (doc && graph) {
          const stale = Object.keys(doc.nodes).filter((id) => !graph.nodes.some((n) => n.id === id));
          if (stale.length) await harness.commit(async (tx) => {
            const x = await tx.doc(RunDoc, name, name);
            for (const id of stale) delete x.nodes[id];
          }, ctx);
        }
        if (!doc || doc.status !== "running") {
          if (doc) await lockFor(name).reconcile(ctx);
          continue;
        }
        for (const [id, rec] of Object.entries(doc.nodes)) {
          if (rec.status === "running" && !rec.submitted) await startNodeSubmission(name, id, doc.runTaskId ?? 0);
        }
        await lockFor(name).reconcile(ctx);
      }
    },
  };

  return { nodeExtension, runTask, api };
}
