// Running a graph: one durable Pi Durable task per graph ("gv.run"). Node statuses, the command-lock queue and
// the inbox are session document families of the same SQLite file, so a restart resumes the schedule.
// Agent nodes edit their workspace directly (projectDir for "main", a detached worktree for a branch);
// command nodes run in their own durable task in that same workspace. The app never commits user files.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  ConversationIdle, defineDocFamily, defineExtension, defineSignal, defineTask, defineTool, hook,
  type Extension, type Harness, type Task, ROOT_CONVERSATION_ID, LiveDoc, SubmissionSettled, ToolTask,
} from "@earendil-works/pi-durable";
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import picomatch from "picomatch";
import { conditionOf, effectiveIsolation, effectiveMaxAttempts, nodeKind, normalizePath, pathProblem } from "../../shared/validate.ts";
import type { Graph, GraphNode, NodeKind, NodeMount } from "../../shared/types.ts";
import type { GraphStatus, LaneInfo, LiveRunState, NodePrRecord, NodeStatus } from "../../shared/runstate.ts";
import type { Models } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { STEER_PREFIX, USER_WITH_IMAGES } from "./items.ts";
import { formatModel, parseModel, type ModelRef } from "./settings.ts";
import { readJson } from "../fsutil.ts";
import type { SkillStore } from "../skills.ts";
import {
  laneDir, laneExists, legacyNestedGroups, legacyRequireGit, mapLegacyWorkspaces, mapWorkspaces, prepareLegacyForkGroups,
  removeGraphLanes, removeGraphWorktrees, removeLegacyWorktrees, setupGraph,
  type ForkDoc, type GraphSetup, type WorkspaceMap,
} from "./workspaces.ts";
import { branchGroupForJoin, branchRoots, branchChanges, emptyJoinState, groupForJoin, joinInstructions, joinSummary, mergeBranch, pickerFirstMessage, resolverFirstMessage, type JoinState } from "./join.ts";
import { approvalText, candidateFiles, graphPrFirstMessage, graphPrInstructions, graphPrResumeMessage, milestoneFirstMessage, milestoneInstructions, milestoneResumeMessage } from "./milestone.ts";
import { commitFiles, gitInfo, removeWorktree, snapshot } from "./worktree.ts";
import { agentRoutes, evaluateCondition, resetRoutingDownstream, routeError, routeInstructions, routingPass, type Statuses } from "./condition.ts";
import {
  commitAll, createForkBranch, createLaneClone, deleteGraphBranches, ensureGraphBranch, fetchToHost,
  mergeForkBranches, mergeIntoTarget, mergeWithCheckout, startNodeBranch, syncRemoteBranch, systemGitRunner, verifyBranchTip,
  type CheckoutRecovery, type GitRunner,
} from "./gitflow.ts";
import { detectUnsavedWork, type UnsavedItem } from "./finish-guard.ts";
import {
  createPr, detectGitHub, mergePr, pushBranch, systemGhRunner, type GhRunner,
} from "./github.ts";
import {
  attachLaneContainer, cachedPodman, detectPodman, ensureImage, laneContainerName, listGraphviewContainers,
  reapStaleContainers, startLaneContainer, systemPodmanRunner, type CliRunner, type LaneHandle, type LaneInspection,
} from "./podman.ts";
import {
  getNodeFileRoots, nodeEditFile, nodeReadFile, nodeWriteFile, setNodeFileRoots,
} from "./confined.ts";
import { projectId } from "./paths.ts";
import { analyzeLanes } from "../../shared/lanes.ts";
import { fakeGh as fakeGhFactory, fakePodman as fakePodmanFactory } from "../testing/fakeruntime.ts";

const LLM_KINDS = new Set<NodeKind>(["agent", "join", "milestone"]);

/** Backoff for transient model errors, in ms: five resumes per attempt. Tests shrink these via GV_RESUME_DELAYS_MS. */
export const RESUME_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000] as const;
export const MAX_RESUMES = RESUME_DELAYS_MS.length;
const resumeDelays = (): readonly number[] => {
  if (testMode() && process.env.GV_RESUME_DELAYS_MS) {
    try {
      const v = JSON.parse(process.env.GV_RESUME_DELAYS_MS);
      if (Array.isArray(v) && v.length && v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return v;
    } catch { /* fall back to production delays */ }
  }
  return RESUME_DELAYS_MS;
};
const maxResumes = () => resumeDelays().length;
const resumeDelay = (n: number): number => resumeDelays()[Math.min(Math.max(0, n), resumeDelays().length - 1)]!;

let fakePodmanSingleton: ReturnType<typeof import("../testing/fakeruntime.ts").fakePodman> | undefined;
/** Test-only access to the injected fake CLI, so tests can assert exec calls and simulate port collisions. */
export function testFakePodman(): ReturnType<typeof import("../testing/fakeruntime.ts").fakePodman> {
  if (!fakePodmanSingleton) fakePodmanSingleton = fakePodmanFactory();
  return fakePodmanSingleton;
}
export function resetTestFakePodman(): void { fakePodmanSingleton = undefined; }
let fakeGhSingleton: ReturnType<typeof import("../testing/fakeruntime.ts").fakeGh> | undefined;
export function testFakeGh(): ReturnType<typeof import("../testing/fakeruntime.ts").fakeGh> {
  if (!fakeGhSingleton) fakeGhSingleton = fakeGhFactory();
  return fakeGhSingleton;
}
export function resetTestFakeGh(): void { fakeGhSingleton = undefined; }

/**
 * Is this a model/provider error worth retrying in the SAME conversation? Auth, missing models, context overflow and
 * invalid requests are fatal: they need a configuration change or a fresh context. Everything matching a network,
 * timeout, rate-limit, overload or 5xx pattern is transient.
 */
export function classifyModelFailure(reason: string | undefined, detail: string | undefined): string | null {
  const text = `${reason ?? ""} ${detail ?? ""}`;
  const lower = text.toLowerCase();
  const fatal = [
    /context (?:window|length) (?:overflow|exceeded)/, /maximum context length/, /prompt is too long/,
    /token limit/, /input.*too long/, /invalid (?:request|api key|authentication)/,
    /\b401\b/, /\b403\b/, /unauthorized/, /forbidden/, /permission[_ -]?denied/,
    /model (?:not found|does not exist|is not available|unknown)/, /unknown model/, /insufficient (?:quota|balance|credits)/,
  ];
  if (fatal.some((re) => re.test(lower))) return null;
  const transient = [
    /\btimeout\b|timed?[ -]?out/, /\bETIMEDOUT\b/i, /\bECONN(?:RESET|REFUSED|ABORTED)\b/i,
    /\bE(?:HOST|AI)_?NOTFOUND\b/i, /\bENOTFOUND\b/i, /\bEAI_AGAIN\b/i, /\bESOCKETTIMEDOUT\b/i,
    /\bUND_ERR_[A-Z0-9_]+\b/i, /socket hang up/i, /connection (?:reset|refused|closed|lost)/i,
    /network|connect(?:ion)? (?:error|failed)/i, /\bHTTP\s*(?:408|409|425|429|[5]\d\d)\b/i,
    /overload/i, /rate limit/i, /throttl/i, /service unavailable/i, /bad gateway/i,
    /temporar(?:y|ily)/i, /retry(?:able| later)/i,
  ];
  return transient.some((re) => re.test(text) || re.test(lower)) ? (detail || reason || "model error") : null;
}

// ---- durable shapes -----------------------------------------------------------------

export const AskAnswer = defineSignal({ name: "gv.answer", version: 1, schema: obj({ text: str() }) });
export const GateDecision = defineSignal({ name: "gv.gate", version: 1, schema: obj({ allow: bool() }) });
export const Grant = defineSignal({ name: "gv.grant", version: 1, schema: obj({ ok: bool() }) });
export const RunPoke = defineSignal({ name: "gv.poke", version: 1, schema: obj({ ok: bool() }) });
export const CommandDone = defineSignal({ name: "gv.command-done", version: 1, schema: obj({ ok: bool() }) });
export const PickDone = defineSignal({ name: "gv.pick-done", version: 1, schema: obj({ branch: str(), changed: arr(str()), conflicts: arr(str()) }) });
export const CommitDone = defineSignal({ name: "gv.commit-done", version: 1, schema: obj({ sha: str() }) });
export const ReviewDone = defineSignal({ name: "gv.review", version: 1, schema: obj({ verdict: str(), comments: str() }) });
export const MergeDone = defineSignal({ name: "gv.merge", version: 1, schema: obj({ sha: str() }) });

/** Runtime isolation settings. Tests set a provider directly; the server sets it from SettingsService. */
export interface ReviewSettings { prBackend: "auto" | "github" | "local"; reviewRounds: number; reviewModel: string | null }
let settingsProvider: () => ReviewSettings = () => ({ prBackend: "auto", reviewRounds: 3, reviewModel: null });
export function setIsolationSettingsProvider(fn: () => ReviewSettings): void { settingsProvider = fn; }
const isolationSettings = (): ReviewSettings => {
  const s = settingsProvider();
  return {
    prBackend: s.prBackend,
    reviewRounds: Math.min(5, Math.max(1, Math.floor(s.reviewRounds) || 3)),
    reviewModel: s.reviewModel,
  };
};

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
  // Node-kind additions. All present (null where not applicable) so durable docs have a stable shape.
  kind: NodeKind;
  workspace: string;
  workspaceDir: string;
  /** 1-based current attempt; incremented when the scheduler (re)starts the node. */
  attempt: number;
  maxAttempts: number;
  /** Set by command nodes when the process exits; null for agents. */
  exitCode: number | null;
  /** Durable command task for a command node; null for other kinds. */
  commandTaskId: number | null;
  /** Milestone: commit hashes, replay-safely recorded. */
  commits: string[];
  /** Milestone: a commit call crashed between git and its durable record. */
  pendingCommit: { key: string; message: string; files: string[] } | null;
  /** Milestone: stable identity of each recorded commit, so a replay never makes a second one. */
  commitRecords: { sha: string; message: string; files: string[] }[];
  /** Transient model-error resumes used by the current attempt; reset by recordFailure/retry. */
  resumes: number;
  /** ISO due time of a pending automatic resume; null while none is pending. */
  resumeAt: string | null;
  /** Text of the last transient model error. */
  lastModelError: string | null;
  /** Model ref the conversation was created with; null on old records (treated as unknown, so resume). */
  conversationModel: string | null;
  /** Command parent of a condition: its captured output (tail-capped), kept for route matching after a restart. */
  commandOutput: string | null;
  /** Condition: the chosen route; agent feeding a condition: the route it submitted. */
  route: string | null;
  /** Continuation message queued for the next submission into the same conversation. */
  resumeNote: string | null;
  /** Start the next submission in a brand-new conversation (context overflow, missing/changed model, fresh Retry). */
  freshNext: boolean;
  // --- lane/container isolation (all additive, null on legacy records) ---
  /** Effective isolation chosen for the current node start. */
  isolation: "container" | "host";
  /** Lane id from analyzeLanes; null for old test-mode host nodes. */
  lane: string | null;
  /** Per-node git branch in the lane clone. */
  branch: string | null;
  /** Target branch the node branch is based on. */
  laneTarget: string | null;
  /** Local/GitHub PR record (set by the auto-commit hook). */
  /** Durable PR record (loosely typed so the doc family's JSON constraint stays shallow). */
  pr: any;
  /** Review rounds used so far. */
  reviewRounds: number;
  /** Durable sha of the engine's auto-commit, for replay safety. */
  autoCommitSha: string | null;
};


export type InboxRec = {
  id: string;
  kind: "question" | "held" | "failed";
  node: string;
  conversationId: number;
  taskId: number | null;
  text: string;
  reason?: string;
  /** ask_user options, when the caller supplied them. Exposed on the inbox item for the picker UI. */
  options?: string[];
  resolved: boolean;
};

export type RunDocState = {
  runTaskId: number | null;
  status: GraphStatus;
  /** Increments with every sleep the run task commits; a retry pokes the current key. */
  pokeSeq: number;
  nodes: Record<string, NodeRunRec>;
  inbox: InboxRec[];
  /** Fork groups that have been snapshotted; keyed by the group's source node id. */
  forks: ForkDoc;
  /** Join state keyed by the join node id. */
  joins: Record<string, JoinState>;
  /** Join node ids whose parent workspace is locked until the merge is settled. */
  pendingJoins: string[];
  /** Joins whose group worktrees have already been removed. */
  cleanedJoins: string[];
  /** Lane directories/containers created for this run (optional on old docs). */
  lanes: Record<string, any>;
  /** Engine notes: dirty checkout, container recreates, ... */
  notes: string[];
  /** gv/<graph>/main and the commit it was created from. */
  graphBranch: string | null;
  baseBranch: string | null;
  baseCommit: string | null;
  prBackend: "auto" | "github" | "local";
  /** Finish/Reopen bookkeeping. */
  finishedAt: string | null;
  previousStatus: GraphStatus | null;
};

export const RunDoc = defineDocFamily<RunDocState, string>({
  kind: "gv.run", version: 1, scope: "session", family: true,
  initial: () => ({ runTaskId: null, status: "paused" as const, pokeSeq: 0, nodes: {}, inbox: [], forks: {}, joins: {}, pendingJoins: [], cleanedJoins: [], lanes: {}, notes: [], graphBranch: null, baseBranch: null, baseCommit: null, prBackend: "auto" as const, finishedAt: null, previousStatus: null }),
  checkpointWhen: () => false,
});

const NODE_KINDS = new Set<NodeKind>(["agent", "command", "join", "milestone", "condition"]);

/**
 * Fill in fields a stored run doc may lack. pi-durable only calls `initial()` when a doc is CREATED: an older
 * Graphview version stored a smaller shape, and a loaded doc is handed back untouched. Every reader must go
 * through these helpers so an old run never crashes the sidebar, the scheduler or a retry.
 * `projectDir` is the default for a node's workspace folder (the "main" workspace).
 */
export function normalizeNodeRec(rec: Partial<NodeRunRec> | undefined | null, nodeId = "", projectDir = ""): NodeRunRec {
  const r = rec ?? {};
  const status = r.status ?? "waiting";
  const kind = r.kind && NODE_KINDS.has(r.kind) ? r.kind : "agent";
  return {
    status,
    conversationId: r.conversationId ?? null,
    finishedAt: r.finishedAt ?? null,
    summary: r.summary ?? null,
    outputFiles: r.outputFiles ?? null,
    failure: r.failure ?? null,
    seq: r.seq ?? 0,
    notifyKey: r.notifyKey ?? null,
    submitted: r.submitted ?? false,
    nextNotes: r.nextNotes ?? null,
    kind,
    workspace: r.workspace ?? "main",
    workspaceDir: r.workspaceDir ?? projectDir,
    // A node that ever started has at least one attempt; a never-started node has zero.
    attempt: r.attempt ?? (status === "running" || status === "done" || status === "failed" ? 1 : 0),
    maxAttempts: r.maxAttempts ?? effectiveMaxAttempts({ kind } as GraphNode),
    exitCode: r.exitCode ?? null,
    commandTaskId: r.commandTaskId ?? null,
    commits: r.commits ?? [],
    pendingCommit: r.pendingCommit ?? null,
    commitRecords: r.commitRecords ?? [],
    resumes: r.resumes ?? 0,
    resumeAt: r.resumeAt ?? null,
    lastModelError: r.lastModelError ?? null,
    conversationModel: r.conversationModel ?? null,
    resumeNote: r.resumeNote ?? null,
    freshNext: r.freshNext ?? false,
    commandOutput: r.commandOutput ?? null,
    isolation: r.isolation ?? "host",
    lane: r.lane ?? null,
    branch: r.branch ?? null,
    laneTarget: r.laneTarget ?? null,
    pr: r.pr ?? null,
    reviewRounds: r.reviewRounds ?? 0,
    autoCommitSha: r.autoCommitSha ?? null,
    route: r.route ?? null,
  };
}

export function normalizeRunDoc(doc: Partial<RunDocState> | undefined | null, projectDir = ""): RunDocState | undefined {
  if (!doc) return undefined;
  return {
    runTaskId: doc.runTaskId ?? null,
    status: doc.status ?? "paused",
    pokeSeq: doc.pokeSeq ?? 0,
    nodes: Object.fromEntries(Object.entries(doc.nodes ?? {}).map(([id, r]) => [id, normalizeNodeRec(r, id, projectDir)])),
    inbox: doc.inbox ?? [],
    forks: doc.forks ?? {},
    joins: doc.joins ?? {},
    pendingJoins: doc.pendingJoins ?? [],
    cleanedJoins: doc.cleanedJoins ?? [],
    lanes: doc.lanes ?? {},
    notes: doc.notes ?? [],
    graphBranch: doc.graphBranch ?? null,
    baseBranch: doc.baseBranch ?? null,
    baseCommit: doc.baseCommit ?? null,
    prBackend: doc.prBackend ?? "auto",
    finishedAt: doc.finishedAt ?? null,
    previousStatus: doc.previousStatus ?? null,
  };
}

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
/**
 * In tests the historical default is host isolation: the existing run suites use plain folders with no git
 * repo or Podman. Set GV_TEST_HOST_ISOLATION=0 (or inject a fake container runtime) to exercise lanes.
 */
const legacyHostTests = () => testMode() && process.env.GV_TEST_HOST_ISOLATION !== "0";
const nodeIsolation = (node: GraphNode): "container" | "host" =>
  nodeKind(node) === "condition" || nodeKind(node) === "milestone" ? "host"
    : legacyHostTests() ? "host" : effectiveIsolation(node);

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

export function nodePrompt(node: GraphNode, workspaceDir?: string, graph?: Graph): string {
  const kind = nodeKind(node);
  const container = nodeIsolation(node) === "container";
  const base = baseNodePrompt(node, workspaceDir, container);
  if (kind === "join") return joinInstructions(node, base);
  if (kind === "milestone") return milestoneInstructions(node, base);
  // An agent feeding a condition must name a route in its submit_output call.
  const condition = graph ? agentRoutes(graph, node.id) : undefined;
  return condition ? `${base}\n\n${routeInstructions(condition)}` : base;
}

/** Render skills as the '# Skills' section appended to an agent/join node's instructions at creation.
 * Architect-only skills are listed by name but their bodies are never included. */
export function nodeSkillsSection(skills: Array<{ name: string; description: string; content: string }>, unknown: readonly string[] = [], architectOnly: readonly string[] = []): string {
  const parts = skills.map((s) => `## Skill: ${s.name}\n${s.description}\n\n${s.content}`);
  for (const name of unknown) parts.push(`## Skill: ${name}\n(unavailable: no skill with this name exists in this project)`);
  for (const name of architectOnly) parts.push(`## Skill: ${name}\n(unavailable: this skill is Architect-only and is never loaded into nodes)`);
  return `# Skills
The following skills are available to you. Use load_skill to read one again in full.

${parts.join("\n\n")}`;
}

/** Shared rules for every kind; kind-specific rules are appended by nodePrompt. */
function baseNodePrompt(node: GraphNode, workspaceDir?: string, container = false): string {
  const where = workspaceDir
    ? `- Work only in your workspace folder: \`${workspaceDir}\`. Write the files in your output contract there and keep your changes to them: other nodes work in their own workspaces.`
    : "- Work in the shared project folder. Write the files in your output contract and keep your changes to them: other nodes work in the same folder.";
  return `${node.prompt}

# Graphview node rules (fixed)
${where}
- When your work is done, call submit_output(files, summary): the files you wrote, and a short written summary the next node reads. The app checks that each declared output exists (globs must match at least one file), runs your check command if any, and records the result.
- When you need a decision from the user, call ask_user(question, options?). The answer comes back as the tool result; keep working after it.
${container ? `
# Container rules
- You are root in your OWN container; root maps to the host user, so your files stay owned by them. You may \`apt install\` anything you need (no sudo). Each node has its own clone, dependencies and ports, so no per-graph command lock applies.
- If a tool is missing, add it to \`.graph/Dockerfile\`: the engine rebuilds the image and recreates the container at the next node (the clone survives, running processes do not). Never put secrets there; use \`.graph/container.env\` (gitignored by Graphview).
- Git is yours in this clone: branches, commits and merges are allowed (no push). Graphview commits and merges for you after submit_output.
- Serve web apps on 0.0.0.0 and one of the published container ports: 3000, 3001, 4000, 4173, 5000, 5173, 8000, 8080, 8888. Host ports are assigned dynamically and read from inspection.` : `- NEVER run git commit, push, reset, checkout, switch, branch, merge, clean, worktree or update-ref: the user owns git history. Blocked commands return an error.
- Commands that touch shared state (install, test, build, migrate, docker) wait for a lock and run one at a time per graph.`}
- The user may send you steering messages mid-task (they start with "${STEER_PREFIX.trim()}"): read them, adapt your plan, and still finish with submit_output.
- Your read tool can open image files (png, jpeg, webp, gif) when your model supports images. Reference screenshots named in your task are under .graph/<graph>/refs/; look at them and compare your result to them when relevant. If you cannot see images, rely on the written description in your task.`;
}

/** The node's first message: its input contract, upstream summaries, and repair notes on a retry. */
export function nodeFirstMessage(graph: Graph, node: GraphNode, upstreamSummaries: string[], attempt: number, notes?: string, skippedUpstream: string[] = []): string {
  const skippedNote = skippedUpstream.length
    ? `\n\n# Skipped upstream nodes\nThe following upstream nodes were skipped because their route did not run: ${skippedUpstream.join(", ")}. Their declared files may be missing. Continue without them and do not fail just because they are absent.`
    : "";
  return `Node "${node.id}" — ${node.title} — of graph "${graph.name}". This is run ${attempt}.${skippedNote}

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

/** Validate a node's declared outputs against its workspace, the same way for agents and command nodes. */
async function validateOutputs(root: string, node: GraphNode): Promise<{ ok: true; files: string[] } | { ok: false; why: string }> {
  const found: string[] = [];
  for (const raw of node.output.files) {
    const pattern = normalizePath(raw);
    if (pathProblem(pattern, "output")) return { ok: false, why: `Unsafe declared output "${raw}".` };
    if (isLiteralPath(pattern)) {
      if (!safeFile(root, pattern)) return { ok: false, why: `Declared output "${pattern}" does not exist.` };
      found.push(pattern);
    } else {
      let matcher: (s: string) => boolean;
      try { matcher = picomatch(pattern, { dot: true }); } catch { return { ok: false, why: `Invalid output glob "${pattern}".` }; }
      // picomatch's second argument means "return index", so never pass filter's index into it.
      const hits = (await projectFiles(root)).filter((f) => matcher(f));
      if (hits.length === 0) return { ok: false, why: `Declared output "${pattern}" did not match any file in the project.` };
      found.push(...hits);
    }
  }
  return { ok: true, files: [...new Set(found)] };
}

// ---- the run engine ------------------------------------------------------------------

export interface RunEngineOptions {
  projectDir: string;
  /** The engine's background context. */
  context: Context;
  /** Used to check that a node's model exists. Omitted in unit tests of the scheduler alone. */
  models?: Pick<Models, "getModel">;
  /** The default node model from the settings, used when neither node.model nor graph.defaultModel is set. */
  resolveNodeModel?: () => Promise<ModelRef>;
  /** Folder for detached fork worktrees, under the per-project data dir (never inside the project). */
  worktreeRoot: string;
  /** Optional skill store; without one the engine behaves exactly as before. */
  skills?: Pick<SkillStore, "defaults" | "resolveWithUnknown" | "list" | "get">;
  /** Engine data dir (lanes and image cache); defaults to projectDataDir(projectDir). */
  dataDir?: string;
  /** Injected Podman CLI runner: tests never need Podman. */
  podmanRunner?: CliRunner;
  /** Injected git runner: tests may use a real git repo or a fake. */
  gitRunner?: GitRunner;
  /** Path to the bundled Dockerfile (defaults to app/docker/Dockerfile next to the engine). */
  bundledDockerfile?: string;
  /** Injectable `gh` CLI runner for PR tests. */
  ghRunner?: GhRunner;
  /** Stable id of this server, used to reap only its own containers. */
  serverId?: string;
}

export interface RunApi {
  startRun(name: string): Promise<{ ok: true } | { ok: false; error: string }>;
  pauseRun(name: string): Promise<{ ok: true } | { ok: false; error: string }>;
  runView(name: string): Promise<LiveRunState | null>;
  watchRun(name: string, listener: (run: LiveRunState | null) => void): Promise<() => Promise<void>>;
  answerQuestion(name: string, node: string, taskId: number, text: string): Promise<boolean>;
  decideHeld(name: string, node: string, taskId: number, allow: boolean): Promise<boolean>;
  /** Re-run a node: by default continue its conversation; `fresh: true` starts a new one. */
  retryNode(name: string, node: string, opts?: { fresh?: boolean }): Promise<{ ok: true } | { ok: false; error: string }>;
  nodeConversation(name: string, node: string): Promise<number | null>;
  /**
   * Steering: queue a message from the user for a RUNNING node's agent; it is delivered at the next turn boundary
   * (pi-durable "steer": after the current tool round) as `[User steering message] <text>`. Refused (nothing queued) for
   * a node that is not running or has no session yet, and for a node with an open question (answerQuestion applies).
   */
  sendNodeMessage(name: string, node: string, text: string): Promise<{ ok: true } | { ok: false; reason: "unknown" | "not_running" | "question"; error: string }>;
  /**
   * Forget a graph's run state (graph deletion): stop its scheduler and node sessions, then retire its run, lock and
   * node-index documents so a NEW graph of the same name starts clean (no stale status, inbox or node sessions).
   * Pi Durable cannot delete conversations; the old node transcripts stay in the database, unreachable by name.
   */
  forgetGraph(name: string): Promise<void>;
  reconcile(): Promise<void>;
  /** Stop any check processes before the engine/server closes. */
  close(): Promise<void>;
  setHarness(h: Harness): void;
  /** Podman-backed lanes for one graph, inspected fresh on every call. */
  containers(name: string): Promise<LaneInspection[] | null>;
  container(name: string, lane: string): Promise<LaneInspection | null>;
  /** Remove this server's containers whose graph no longer exists. */
  reapContainers(): Promise<string[]>;
  /** Finish: pause if needed, stop/remove containers, delete lane clones, drop gv branches.
   *  With force: true, skips the unsaved-work guard.
   *  Returns unsaved work when available (for clients to show before forcing).
   */
  finishGraph(name: string, force?: boolean): Promise<{
    ok: true; previousStatus: GraphStatus;
  } | {
    ok: false; error: string; unsaved?: UnsavedItem[];
  }>;
  /** Reopen a finished graph (lanes are recreated on the next run). */
  reopenGraph(name: string): Promise<{ ok: true; status: GraphStatus } | { ok: false; error: string }>;
  /**
   * Reset a run: refuse while running, check for unsaved work (with optional force),
   * stop/remove containers and lane clones, delete gv branches, retire run state,
   * but keep graph.json and Architect conversation so the next Run starts fresh.
   */
  resetRun(name: string, force?: boolean): Promise<{
    ok: true; previousStatus: GraphStatus;
  } | {
    ok: false; error: string; unsaved?: UnsavedItem[];
  }>;
}

const text = (t: string, isError = false) => ({ output: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

interface RunTaskInput { name: string }
interface RunTaskCheckpoint { phase: "schedule"; name: string }
type RunTaskDef = Task<RunTaskInput, RunTaskCheckpoint, { graph: string; done: boolean }, object>;

export function createRunEngine(opts: RunEngineOptions): {
  nodeExtension: Extension;
  runArchitectShell(command: string, timeoutMs: number, signal: AbortSignal | undefined, onOutput: (chunk: string) => void):
    Promise<{ ok: boolean; out: string; code: number; killed: boolean; timedOut: boolean; groupAlive: boolean; pid?: number }>;
  runTask: RunTaskDef;
  /** The durable task of one command-node attempt; register it next to runTask. */
  commandTask: Task<any, any, any, any>;
  api: RunApi;
} {
  const { projectDir } = opts;
  const worktreeRoot = opts.worktreeRoot;
  const dataDir = opts.dataDir ?? worktreeRoot.replace(/[\\/]worktrees$/, "");
  const gitRunner = opts.gitRunner ?? systemGitRunner;
  const ghRunner = opts.ghRunner ?? (testMode() && process.env.GV_TEST_FAKE_GH === "1" ? testFakeGh().runner : systemGhRunner);
  /** Diff stat of the node branch against the target, computed on the host with the engine's git runner. */
  async function prDiffStat(head: string, base: string): Promise<string> {
    const stat = await gitRunner(["diff", "--stat", `${base}..${head}`], projectDir);
    return stat.ok ? stat.stdout.trim() : "";
  }
  // A test-only fake runner can be selected without changing createEngine's public options.
  const fakePodmanRunner = testMode() && process.env.GV_TEST_FAKE_PODMAN === "1"
    ? testFakePodman().runner
    : testMode() && process.env.GV_TEST_FAKE_PODMAN === "missing"
      ? fakePodmanFactory({ unavailable: true }).runner : undefined;
  const podmanRunner = opts.podmanRunner ?? fakePodmanRunner ?? systemPodmanRunner;
  const shortHash = projectId(projectDir).slice(0, 8);
  const bundledDockerfile = opts.bundledDockerfile ?? new URL("../../../docker/Dockerfile", import.meta.url).pathname;
  /** (graph, lane id) → live container handle. Survives node boundaries; reattached by label after a restart.
   *  Keyed by graph too: lane ids (often node ids) repeat across graphs of one project. */
  const laneHandles = new Map<string, LaneHandle>();
  const laneKey = (graph: string, lane: string) => `${graph}\u0000${lane}`;
  const laneKeyGraph = (key: string) => key.slice(0, key.indexOf("\u0000"));
  /** Legacy worktrees only in the historical test default; production always uses lane clones. */
  const spacesFor = (graph: Graph, name: string): any => legacyHostTests()
    ? mapLegacyWorkspaces(graph, name, projectDir, worktreeRoot) as any
    : mapWorkspaces(graph, name, projectDir, dataDir) as any;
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

  type RunTx = Parameters<Parameters<Harness["commit"]>[0]>[0];
  /** One accessor for stored snapshots: never hand an old-shape doc to a reader. */
  const readRun = async (name: string, context: Context = ctx): Promise<RunDocState | undefined> =>
    normalizeRunDoc(await harness.snapshot(RunDoc, name, context), projectDir);

  /** Same normalization inside a commit: also writes the missing defaults into the stored doc, one field at a time. */
  async function runDoc(tx: RunTx, name: string): Promise<RunDocState> {
    const doc = await tx.doc(RunDoc, name, name);
    const full = normalizeRunDoc(doc, projectDir)!;
    for (const [key, value] of Object.entries(full))
      if ((doc as any)[key] === undefined) (doc as any)[key] = value;
    for (const [id, rec] of Object.entries(full.nodes)) {
      if (!doc.nodes[id]) { doc.nodes[id] = rec; continue; }
      for (const [key, value] of Object.entries(rec))
        if ((doc.nodes[id] as any)[key] === undefined) (doc.nodes[id] as any)[key] = value;
    }
    return doc;
  }

  const pushInbox = (state: RunDocState, item: InboxRec): void => {
    if (state.inbox.some((i) => i.id === item.id)) return; // replay-safe dedupe
    state.inbox = [...state.inbox, item];
  };

  const pushHeld = (state: RunDocState, item: Omit<InboxRec, "kind" | "resolved">): void =>
    pushInbox(state, { ...item, kind: "held", resolved: false });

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

  const retryableKinds = new Set<NodeKind>(["agent", "command", "join"]);
  const repairNotes = (why: string): string =>
    `Your previous attempt failed${why ? `: ${why}` : ""}. Inspect the files you already wrote in the project folder, repair them, then call submit_output again.`;

  /**
   * Mutate a run doc for a failure: automatic retry while attempts remain, durable failure + inbox on the last one.
   */
  const recordFailure = (d: RunDocState, nodeId: string, why: string): "retry" | "failed" | false => {
    const r = d.nodes[nodeId];
    if (!r || r.status !== "running") return false;
    const retry = retryableKinds.has(r.kind) && r.attempt < r.maxAttempts;
    if (retry) {
      r.attempt = r.attempt + 1;
      r.status = "waiting";
      r.failure = why;
      r.nextNotes = r.kind === "command" ? null : repairNotes(why);
      r.submitted = false;
      // An agent/join conversation is reused across attempts; a context overflow or a vanished conversation starts fresh.
      if (r.kind === "command" || r.conversationId === null) r.conversationId = null;
      else if (/context (?:window|length)|maximum context length|prompt is too long/i.test(why)) r.conversationId = null;
      r.exitCode = null;
      // A command must start a NEW durable task on its next attempt; the old one is terminal.
      r.commandTaskId = null;
      r.resumes = 0;
      r.resumeAt = null;
      r.resumeNote = null;
      r.freshNext = r.conversationId === null;
      resolveFailItems(d, nodeId);
      return "retry";
    }
    r.resumeAt = null;
    failNode(d, nodeId, r.seq, why);
    return "failed";
  };

  /** The agent tool's failure path (auto-retry happens in the same commit as the status change). */
  const failOrAutoRetry = async (name: string, nodeId: string, why: string, ctxForCommit: Context): Promise<"retry" | "failed" | false> => {
    let outcome: "retry" | "failed" | false = false;
    await harness.commit(async (tx) => {
      outcome = recordFailure(await runDoc(tx, name), nodeId, why);
    }, ctxForCommit);
    await wakeRun(name);
    return outcome;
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
    rec.resumeNote = null;
    resolveFailItems(doc, nodeId);
    if (rec.kind === "join") doc.pendingJoins = doc.pendingJoins.filter((id) => id !== nodeId);
  };

  /** Wake (or recreate) the durable scheduler after an outside change to node statuses. */
  async function wakeRun(name: string): Promise<void> {
    const doc = await readRun(name);
    if (!doc) return;
    if (!doc.runTaskId || (await taskState(doc.runTaskId)) !== "live") {
      await createRunTask(name);
      return;
    }
    await harness.signal(doc.runTaskId as never, RunPoke, `poke.${(await readRun(name))?.pokeSeq ?? 0}`, { ok: true }, ctx).catch(() => {});
    // A poke that lands while a scheduler pass is still committing can be missed: that pass
    // waits on the NEXT poke number. Repeat once, after the pass has had time to register it.
    const retry = setTimeout(() => {
      void (async () => {
        const latest = await readRun(name);
        if (latest?.runTaskId && (await taskState(latest.runTaskId)) === "live")
          await harness.signal(latest.runTaskId as never, RunPoke, `poke.${latest.pokeSeq ?? 0}`, { ok: true }, ctx).catch(() => {});
      })().catch(() => {});
    }, 100);
    retry.unref();
  }

  /** Conversation ids aborted by an explicit Pause/Retry/Start fresh, whose in-flight failure is no longer relevant. */
  const requestedNodeAborts = new Set<number>();
  /**
   * Seq values explicitly superseded by Pause/Retry. A resumed node keeps its conversation AND its seq can advance
   * (transient resumes), so `conversationId === null` is no longer a safe way to recognise a user-requested abort.
   */
  const supersededSeqs = new Map<string, number>();
  const markSuperseded = (name: string, nodeId: string, seq: number): void => {
    supersededSeqs.set(`${name}/${nodeId}`, seq);
  };
  const isSuperseded = (name: string, nodeId: string, seq: number): boolean =>
    (supersededSeqs.get(`${name}/${nodeId}`) ?? -1) >= seq;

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
      activeChecks.delete(id); // a resumed conversation must not wait on the aborted attempt's check again
      for (let i = 0; i < 100; i++) {
        const live = await harness.snapshot(LiveDoc, id as never, ctx).catch(() => undefined);
        if (!live || (live as { run?: unknown }).run === undefined) return;
        await nap(50); // bounded: a stuck tool must not block Retry forever
      }
    } finally {
      requestedNodeAborts.delete(id);
    }
  }

  /** Abort a command node's durable task (if any) and wait for its process group to exit. */
  async function abortCommand(rec: NodeRunRec): Promise<void> {
    if (rec.commandTaskId === null || rec.commandTaskId === undefined) return;
    const id = rec.commandTaskId;
    if ((await taskState(id)) === "live") await harness.abortTask(id as never, ctx).catch(() => {});
    await stopCommandGroups(id);
  }

  /** A check child can outlive an aborted tool call: track it so abort/lock release wait for its exit. */
  const activeChecks = new Map<number, Promise<void>>();
  const activeCheckGroups = new Map<number, { stop: () => void; exited: Promise<void> }>();
  /** Command task id → process groups it started (checked by abort/close). */
  const activeCommandGroups = new Map<number, Set<{ stop: () => void; exited: Promise<void> }>>();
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

  /** Run bash in its own process group; abort/timeout kills the whole group, TERM then KILL. */
  const runShell = (command: string, timeoutMs: number, signal?: AbortSignal, cwd = projectDir, commandTaskId?: number,
    loginOutput?: (chunk: string) => void): Promise<{
    ok: boolean; out: string; code: number; pid: number | undefined; groupAlive: boolean; killed: boolean; timedOut: boolean;
  }> =>
    new Promise((resolve) => {
      // A hard server crash cannot run close(): this detached group may survive until manually stopped.
      const child = spawn("bash", [loginOutput ? "-lc" : "-c", command], {
        cwd, detached: true, stdio: ["ignore", "pipe", "pipe"],
      });
      const pid = child.pid;
      let resolveExited!: () => void;
      const exited = new Promise<void>((r) => { resolveExited = r; });
      const group = { stop: () => {}, exited };
      const tailBytes = 64 * 1024;
      let out = Buffer.alloc(0);
      let childError = "";
      let settled = false;
      let killed = false;
      let timedOut = false;
      let forceKill: NodeJS.Timeout | undefined;
      let closeWait: NodeJS.Timeout | undefined;
      let exitPoll: NodeJS.Timeout | undefined;
      const append = (data: Buffer | string) => {
        if (typeof data === "string") loginOutput?.(data);
        const chunk = typeof data === "string" ? Buffer.from(data) : data;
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
        resolve({ ok, out: decodeTail(extra + (childError ? `\n${childError}` : "")), code, pid, groupAlive: alive, killed, timedOut });
      };
      const pollExit = () => {
        if (confirmExit()) { if (exitPoll) clearTimeout(exitPoll); exitPoll = undefined; return; }
        exitPoll = setTimeout(pollExit, 100);
        exitPoll.unref();
      };
      const stopWaiting = () => {
        finish(false, 1, groupAlive(pid) ? "" : "\nshell output pipes did not close");
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      const stop = () => {
        if (settled) return;
        killed = true;
        // A descendant outside this group can keep the pipes open after bash exits.
        if (pid && !groupAlive(pid)) { stopWaiting(); return; }
        closeWait ??= setTimeout(stopWaiting, 6000);
        if (!pid) return;
        try { process.kill(-pid, "SIGTERM"); } catch {}
        if (!forceKill) forceKill = setTimeout(() => {
          forceKill = undefined;
          try { process.kill(-pid, "SIGKILL"); } catch {}
        }, 3000);
        if (!exitPoll) pollExit();
      };
      group.stop = stop;
      if (pid) activeCheckGroups.set(pid, group);
      if (commandTaskId !== undefined) {
        // A command task's groups are stopped by its abort (Pause) even while this promise is pending.
        let set = activeCommandGroups.get(commandTaskId);
        if (!set) activeCommandGroups.set(commandTaskId, set = new Set());
        set.add(group);
      }
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
      for (const stream of [child.stdout!, child.stderr!]) {
        if (loginOutput) stream.setEncoding("utf8");
        stream.on("data", append);
      }
      child.on("error", (e: NodeJS.ErrnoException) => {
        childError ||= String(e.message);
        if (pid) stop(); else finish(false, 127);
      });
      child.on("close", (code, sig) => {
        if (settled) return;
        if (!confirmExit()) { stop(); return; } // a detached descendant inherited the group
        finish(!killed && code === 0 && !sig, code ?? 1, sig ? ` (${sig})` : "");
      });
    });

  // ---- lanes, containers and engine-owned git ----------------------------------------

  /** Union of the declared mounts of every node in a lane; rw wins over ro for the same path. */
  function laneMounts(graph: Graph, laneId: string): NodeMount[] {
    const byPath = new Map<string, "ro" | "rw">();
    for (const n of graph.nodes) {
      const lane = analyzeLanesCache(graph).laneOf[n.id];
      if (lane !== laneId) continue;
      for (const m of n.mounts ?? []) {
        const path = m.path.startsWith("~") ? join(process.env.HOME ?? "", m.path.slice(2)) : m.path;
        if (m.mode === "rw" || !byPath.has(path)) byPath.set(path, m.mode);
      }
    }
    return [...byPath].map(([path, mode]) => ({ path, mode, why: "declared by a node in this lane" }));
  }

  const laneCache = new Map<string, ReturnType<typeof import("../../shared/lanes.ts").analyzeLanes>>();
  function analyzeLanesCache(graph: Graph): ReturnType<typeof import("../../shared/lanes.ts").analyzeLanes> {
    const key = `${graph.name}\0${JSON.stringify(graph.nodes.map((n) => n.id))}\0${JSON.stringify(graph.edges)}`;
    let hit = laneCache.get(key);
    if (!hit) laneCache.set(key, hit = analyzeLanes(graph));
    return hit;
  }

  /** Keep secrets out of commits: ignore .graph/container.env in the host repo when it is used. */
  async function ensureEnvFileIgnored(): Promise<void> {
    const graphDir = join(projectDir, ".graph");
    const ignore = join(graphDir, ".gitignore");
    const entry = "container.env";
    try {
      const current = await readFile(ignore, "utf8");
      if (current.split(/\r?\n/).some((line) => line.trim() === entry)) return;
      await writeFile(ignore, `${current.endsWith("\n") || !current ? "" : "\n"}${entry}\n`, "utf8");
    } catch {
      try { await mkdir(graphDir, { recursive: true }); await writeFile(ignore, `${entry}\n`, "utf8"); }
      catch { /* a read-only project still runs; the env file simply is not ignored */ }
    }
  }

  /** Graph branch name used by gitflow (gv/<graph>/main), from the lanes module's gv/<graph>. */
  const graphBranchOf = (name: string) => `gv/${name}/main`;
  const normalizeTarget = (name: string, base: string) =>
    base === `gv/${name}` ? graphBranchOf(name) : base;

  /**
   * Create or attach the lane clone and container lazily at the first node of a lane.
   * Sequential nodes in the lane share both; a changed image hash recreates only the container.
   * Returns the absolute cwd, the effective isolation and the git branch info for this node.
   */
  async function prepareNodeLane(name: string, nodeId: string, graph: Graph, node: GraphNode): Promise<{
    ok: true; cwd: string; isolation: "container" | "host"; lane: string | null;
    branch: string | null; target: string | null; handle?: LaneHandle;
  } | { ok: false; error: string }> {
    const isolation = nodeIsolation(node);
    if (legacyHostTests()) {
      const rec = (await readRun(name))?.nodes[nodeId];
      return { ok: true, cwd: rec?.workspaceDir ?? projectDir, isolation: "host", lane: null, branch: null, target: null };
    }
    const analysis = analyzeLanesCache(graph);
    const lane = analysis.laneOf[nodeId] ?? "lane";
    const info = analysis.lanes.find((l) => l.id === lane);
    const dir = laneDir(dataDir, projectDir, name, lane);
    // A join merges fork branches into the fork source's target, never into one of the fork branches.
    const joinGroup = nodeKind(node) === "join" ? branchGroupForJoin(graph, nodeId, analysis, (base) => normalizeTarget(name, base)) : null;
    const target = normalizeTarget(name, joinGroup?.parentTarget ?? info?.target ?? graphBranchOf(name));
    const containerName = laneContainerName(shortHash, name, lane);
    let handle: LaneHandle | undefined;

    const pr = (await readRun(name))?.nodes[nodeId]?.pr as PrRecord | undefined;
    const saved = pr?.base === target && pr.state === "open" && pr.sha && (pr.fetchPending || (pr.backend === "github" && !pr.number))
      ? { branch: pr.head, sha: pr.sha, fetchPending: pr.fetchPending } : null;
    let branch: string;
    if (saved?.fetchPending) {
      // The lane may still be the only repo with this commit. Do not reset it from the host.
      const error = await verifyBranchTip(dir, saved.branch, saved.sha, gitRunner);
      if (error) return { ok: false, error };
      const current = await gitRunner(["symbolic-ref", "--quiet", "HEAD"], dir);
      if (!current.ok || current.stdout.trim() !== `refs/heads/${saved.branch}`)
        return { ok: false, error: `Cannot retry the lane fetch: ${saved.branch} is not checked out in ${dir}.` };
      branch = saved.branch;
    } else {
      if (saved) {
        const error = await verifyBranchTip(projectDir, saved.branch, saved.sha, gitRunner);
        if (error) return { ok: false, error };
      }
      const cloned = await createLaneClone({
        hostRepo: projectDir, laneDir: dir, branch: saved?.branch ?? target, expectedSha: saved?.sha, runner: gitRunner,
      });
      if (!cloned.ok) return cloned;
      if (saved) branch = saved.branch;
      else {
        const started = await startNodeBranch({ hostRepo: projectDir, laneDir: dir, graph: name, node: nodeId, target, runner: gitRunner });
        if (!started.ok) return started;
        branch = started.branch;
      }
    }

    if (isolation === "container") {
      const image = await ensureImage({ projectDir, bundledDockerfile, dataDir, runner: podmanRunner });
      if (!image.ok) return { ok: false, error: image.error };
      const prior = (await readRun(name))?.lanes[lane];
      handle = laneHandles.get(laneKey(name, lane));
      if (!handle || prior?.imageHash !== image.hash) {
        // Reattach by name/label first: containers survive a Graphview restart.
        handle = await attachLaneContainer(containerName, podmanRunner).catch(() => null) ?? undefined;
        if (handle && prior?.imageHash !== image.hash) {
          await handle.remove().catch(() => {});
          handle = undefined;
        }
        if (!handle) {
          const envFile = join(projectDir, ".graph", "container.env");
          await ensureEnvFileIgnored();
          const started = await startLaneContainer({
            name: containerName, image: image.tag, laneDir: dir, workdir: dir,
            mounts: laneMounts(graph, lane),
            ...(existsSync(envFile) ? { envFile } : {}),
            labels: { "graphview.project": shortHash, "graphview.graph": name, "graphview.lane": lane, "graphview.server": opts.serverId ?? "graphview" },
            runner: podmanRunner,
          });
          if (!started.ok) return { ok: false, error: started.error };
          handle = started.handle;
          if (started.note) await harness.commit(async (tx) => {
            const d = await runDoc(tx, name);
            d.notes = [...(d.notes ?? []), started.note!];
          }, ctx).catch(() => {});
        }
        laneHandles.set(laneKey(name, lane), handle);
      }
    }

    const lanes = (await readRun(name))?.lanes ?? {};
    const laneInfo: LaneInfo = {
      id: lane, dir, isolation, ...(handle ? { container: containerName } : {}),
      node: nodeId, ...(handle ? { imageHash: (await ensureImageCachedHash()) } : {}),
    };
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      d.lanes = { ...(d.lanes ?? {}), [lane]: laneInfo };
      const r = d.nodes[nodeId];
      if (r) {
        r.isolation = isolation; r.lane = lane; r.branch = branch;
        r.laneTarget = target; r.workspaceDir = dir;
      }
    }, ctx);
    setNodeFileRoots(Number((await readRun(name))?.nodes[nodeId]?.conversationId ?? -1), {
      readRoots: [dir, ...(node.mounts ?? []).map((m) => m.path.startsWith("~") ? join(process.env.HOME ?? "", m.path.slice(2)) : m.path)],
      writeRoots: [dir, ...(node.mounts ?? []).filter((m) => m.mode === "rw").map((m) => m.path.startsWith("~") ? join(process.env.HOME ?? "", m.path.slice(2)) : m.path)],
    });
    return { ok: true, cwd: dir, isolation, lane, branch, target, ...(handle ? { handle } : {}) };
  }

  /** Stop and remove every container labelled with this graph (including ones reattached after a restart),
   *  then forget only those lanes' handles. Other graphs' lane handles stay untouched. */
  async function removeGraphContainers(name: string): Promise<void> {
    const owned = await listGraphviewContainers(podmanRunner).catch(() => []);
    const removed = new Set<string>();
    for (const c of owned.filter((x) => x.labels["graphview.graph"] === name &&
      (!opts.serverId || !x.labels["graphview.server"] || x.labels["graphview.server"] === opts.serverId))) {
      const lane = c.labels["graphview.lane"];
      const cached = lane ? laneHandles.get(laneKey(name, lane)) : undefined;
      const handle = (cached?.name === c.name ? cached : undefined) ?? await attachLaneContainer(c.name, podmanRunner).catch(() => null);
      if (handle) { await handle.stop().catch(() => {}); await handle.remove().catch(() => {}); }
      else await podmanRunner(["rm", "-f", c.name], { timeoutMs: 60_000 }).catch(() => undefined);
      removed.add(c.name);
      if (lane) laneHandles.delete(laneKey(name, lane));
    }
    for (const [key, handle] of [...laneHandles]) {
      if (laneKeyGraph(key) === name && removed.has(handle.name)) laneHandles.delete(key);
    }
  }

  async function ensureImageCachedHash(): Promise<string> {
    const result = await ensureImage({ projectDir, bundledDockerfile, dataDir, runner: podmanRunner });
    return result.ok ? result.hash : "";
  }

  /** Every shell execution for a container node goes through `podman exec`; host nodes keep runShell. */
  async function execForNode(name: string, nodeId: string, command: string, timeoutMs: number, signal?: AbortSignal,
    onOutput?: (chunk: string) => void): Promise<{ ok: boolean; out: string; code: number; killed: boolean; groupAlive: boolean; pid?: number }> {
    const rec = (await readRun(name))?.nodes[nodeId];
    if (rec?.isolation !== "container" || !rec.lane) {
      const r = await runShell(command, timeoutMs, signal, rec?.workspaceDir ?? projectDir);
      return { ...r, killed: r.killed };
    }
    const handle = laneHandles.get(laneKey(name, rec.lane));
    if (!handle) return { ok: false, out: "lane container is not running", code: 125, killed: false, groupAlive: false };
    const result = await handle.exec(["bash", "-lc", command], { cmd: ["bash", "-lc", command], timeoutMs, signal, onOutput, cwd: rec.workspaceDir ?? undefined });
    return { ok: result.ok, out: result.out, code: result.code, killed: result.killed, groupAlive: false };
  }

  function checkFailure(command: string, result: Awaited<ReturnType<typeof execForNode>>): string | null {
    if (result.groupAlive) {
      return [`check process could not be stopped (pid ${result.pid}); kill it manually`, result.out].filter(Boolean).join("\n");
    }
    return result.ok && result.code === 0 ? null : `Check command failed (${command}, exit ${result.code}):\n${result.out}`;
  }

  /**
   * Per-node PR/review/merge loop (spec C). All side effects are recorded in `rec.pr` BEFORE the
   * next one, so a replay after a sleep/restart never commits, opens or merges twice.
   */
  type PrRecord = NodePrRecord & {
    backend: "local" | "github"; pass: number; number?: number; sha?: string;
    reviewKey?: string; approvalKey?: string; reviewer?: number; needsReview?: boolean; conflicted?: string[];
    checkoutRecovery?: CheckoutRecovery; mergeWarning?: string; fetchPending?: boolean;
  };
  const savePr = async (name: string, nodeId: string, pr: PrRecord, extra?: (r: NodeRunRec, d: RunDocState) => void): Promise<void> => {
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      const r = d.nodes[nodeId];
      if (!r) return;
      r.pr = plain(pr);
      r.reviewRounds = pr.rounds.length;
      extra?.(r, d);
    }, ctx);
  };

  /** Decide the PR backend once per run and remember it in the run state. */
  async function ensurePrBackend(name: string): Promise<"github" | "local"> {
    const doc = await readRun(name);
    if (doc?.prBackend === "github" || doc?.prBackend === "local") return doc.prBackend;
    const setting = isolationSettings().prBackend;
    const detected = await detectGitHub({ hostRepo: projectDir, prBackend: setting, runner: ghRunner, gitRunner });
    if (!detected.ok) throw new Error(detected.reason ?? "GitHub PR backend is not available");
    const backend: "github" | "local" = detected.use ? "github" : "local";
    await harness.commit(async (tx) => { (await runDoc(tx, name)).prBackend = backend; }, ctx).catch(() => {});
    return backend;
  }

  /** Commit one submission, fetch it into the host repo and open/update its PR. */
  async function startSubmission(name: string, nodeId: string, summary: string, checkResult: string, taskId: number): Promise<
    { ok: true; pr: PrRecord; sleep?: string } | { ok: false; error: string }
  > {
    const doc = await readRun(name);
    const rec = doc?.nodes[nodeId];
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    if (!rec || !node || !rec.lane || !rec.branch || !rec.laneTarget) return { ok: false, error: "the node has no lane branch" };
    const previous = rec.pr as PrRecord | undefined;
    if (previous?.state === "merged") return { ok: true, pr: previous };
    const pass = (previous?.pass ?? 0) + 1;
    let backend: "github" | "local";
    try { backend = await ensurePrBackend(name); }
    catch (e) { return { ok: false, error: (e as Error).message }; }
    const message = `${node.title}: ${summary}`;
    const committed = await commitAll({ laneDir: rec.workspaceDir!, message, runner: gitRunner });
    if (!committed.ok) return committed;
    const sha = committed.sha || previous?.sha || "";
    const pr: PrRecord = {
      ...(previous ?? {}),
      id: previous?.id ?? `local://${name}/${nodeId}`,
      backend,
      title: node.title,
      body: `${summary}${checkResult ? `\n\nCheck: ${checkResult}` : ""}`,
      base: rec.laneTarget, head: rec.branch,
      diffStat: previous?.diffStat ?? "",
      state: "open", rounds: previous?.rounds ?? [],
      pass, sha, needsReview: nodeKind(node) === "agent" && node.review !== false,
      conflicted: [],
    };
    if (!committed.nothing || previous?.fetchPending) {
      pr.fetchPending = true;
      await savePr(name, nodeId, pr, (r) => { r.autoCommitSha = sha; });
      const error = await verifyBranchTip(rec.workspaceDir!, rec.branch, sha, gitRunner);
      if (error) return { ok: false, error };
      const fetched = await fetchToHost({ hostRepo: projectDir, laneDir: rec.workspaceDir!, branch: rec.branch, runner: gitRunner });
      if (!fetched.ok) return fetched;
      if (fetched.sha !== sha)
        return { ok: false, error: `Lane branch ${rec.branch} moved after committing: expected ${sha}, fetched ${fetched.sha}.` };
      delete pr.fetchPending;
    }
    pr.diffStat = await prDiffStat(rec.branch, rec.laneTarget);
    if (committed.nothing && !sha) {
      // No work to merge (e.g. a clean join whose branches were already merged on the host).
      pr.state = "merged";
      pr.mergedAt = new Date().toISOString();
      await savePr(name, nodeId, pr, (r) => { r.autoCommitSha = "none"; });
      return { ok: true, pr };
    }
    if (backend === "github") {
      await savePr(name, nodeId, pr, (r) => { r.autoCommitSha = sha; });
      // Node PRs target Graphview-owned branches, which may only exist locally so far.
      const base = await pushBranch({ hostRepo: projectDir, branch: pr.base, runner: gitRunner });
      if (!base.ok) return base;
      const error = await verifyBranchTip(projectDir, rec.branch, sha, gitRunner);
      if (error) return { ok: false, error };
      const pushed = await pushBranch({ hostRepo: projectDir, branch: rec.branch, sha, runner: gitRunner });
      if (!pushed.ok) return pushed;
      if (!pr.number) {
        const created = await createPr({ hostRepo: projectDir, base: pr.base, head: pr.head, title: pr.title, body: pr.body, runner: ghRunner });
        if (!created.ok) return created;
        pr.number = created.number;
        pr.url = created.url;
        pr.id = String(created.number);
      }
    }
    await savePr(name, nodeId, pr, (r) => { r.autoCommitSha = sha || "none"; });
    if (!pr.needsReview) return { ok: true, pr };
    const key = `review.${nodeId}.${pass}.${pr.rounds.length + 1}`;
    pr.reviewKey = key;
    const started = await startReviewer(name, nodeId, node, pr, taskId);
    if (!started.ok) return { ok: false, error: started.error };
    pr.reviewer = started.conversation;
    await savePr(name, nodeId, pr);
    return { ok: true, pr, sleep: key };
  }

  /** The reviewer gets a fresh conversation in the same lane container, with a submit_review tool only. */
  const pendingReviews = new Map<number, { taskId: number; key: string }>();
  const submitReviewTool = defineTool({
    name: "submit_review",
    description: "Finish the review: pass verdict approve or changes, with comments explaining your decision.",
    parameters: obj({ verdict: str(), comments: str() }),
    replay: "safe",
    execute: async (args, api, context) => {
      const verdict = String(args.verdict ?? "");
      const comments = String(args.comments ?? "");
      if (verdict !== "approve" && verdict !== "changes") return text('verdict must be "approve" or "changes"', true);
      if (verdict === "changes" && !comments.trim()) return text("changes needs comments", true);
      const pending = pendingReviews.get(Number(api.conversationId));
      if (!pending) return text("this conversation is not an active review", true);
      await harness.signal(pending.taskId as never, ReviewDone, pending.key, { verdict, comments }, context);
      pendingReviews.delete(Number(api.conversationId));
      return text(`Review submitted: ${verdict}.`);
    },
  });

  async function startReviewer(name: string, nodeId: string, node: GraphNode, pr: PrRecord, taskId: number): Promise<{ ok: true; conversation: number } | { ok: false; error: string }> {
    const rec = (await readRun(name))?.nodes[nodeId];
    if (!rec) return { ok: false, error: "no run record" };
    let modelRef: ModelRef;
    const setting = isolationSettings().reviewModel;
    if (setting) {
      try { modelRef = parseModel(setting); } catch (e) { return { ok: false, error: `invalid reviewModel: ${(e as Error).message}` }; }
    } else {
      const graph = await readGraph(name);
      const resolved = graph ? await resolveModelFor(node, graph) : null;
      if (!resolved || typeof resolved === "string") return { ok: false, error: resolved ?? "no reviewer model" };
      modelRef = resolved;
    }
    if (opts.models && !opts.models.getModel(modelRef.provider, modelRef.modelId))
      return { ok: false, error: `review model ${formatModel(modelRef)} is not available` };
    const diff = await gitRunner(["diff", "--stat", `${pr.base}..${pr.head}`], projectDir);
    const patch = await gitRunner(["diff", `${pr.base}..${pr.head}`], projectDir);
    const instructions = `You are the Graphview reviewer for node "${nodeId}" of graph "${name}".
Read the node's contract and the diff below. You may read files in the lane clone, but DO NOT edit files and DO NOT run git history commands.
Judge whether the work satisfies the contract and passes the stated check. Call submit_review(verdict, comments) with verdict "approve" or "changes" and concrete comments. Always call the tool; never finish with plain text.

# Node contract
${node.prompt || "(no prompt)"}
# Declared outputs
${node.output.files.join(", ") || "(none)"}
# Check
${pr.body}`;
    const conv = await harness.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: modelRef, instructions, cwd: rec.workspaceDir ?? projectDir, extensions: [nodeExtension] as any, tools: [submitReviewTool] as any },
    }, ctx);
    const id = Number(conv.id);
    pendingReviews.set(id, { taskId, key: pr.reviewKey! });
    await conv.submit({
      type: "input",
      content: `# Review round ${pr.rounds.length + 1} of ${isolationSettings().reviewRounds}\n\n# Diff stat\n${diff.stdout.trim() || "(no changes)"}\n\n# Diff\n${patch.stdout.slice(0, 200_000) || "(no changes)"}\n\nReview now and call submit_review.`,
    }, ctx);
    return { ok: true, conversation: id };
  }

  /** Put the review/conflict text in the node's conversation: the tool result carries it to the agent. */
  async function sendBackToNode(name: string, nodeId: string, textMessage: string): Promise<void> {
    await harness.commit(async (tx) => {
      const r = (await runDoc(tx, name)).nodes[nodeId];
      if (!r || r.status !== "running") return;
      r.resumeNote = textMessage;
      r.freshNext = false;
      r.seq += 1;
      r.notifyKey = `node.${nodeId}.${r.seq}`;
      r.status = "waiting";
      r.submitted = false;
    }, ctx);
    const timer = setTimeout(() => { void wakeRun(name).catch(() => {}); }, 500);
    timer.unref();
  }

  /** Resolve a review verdict: approve merges, changes go back to the node, exhaustion fails the node. */
  async function resolveReview(name: string, nodeId: string, pr: PrRecord, verdict: string, comments: string, taskId: number): Promise<
    { ok: true; done: boolean } | { ok: false; error: string }
  > {
    const round = { round: pr.rounds.length + 1, verdict: verdict as "approve" | "changes", comments, createdAt: new Date().toISOString() };
    pr.rounds = [...pr.rounds, round];
    pr.reviewKey = undefined;
    pr.state = verdict === "approve" ? "approved" : "open";
    await savePr(name, nodeId, pr);
    if (verdict === "changes") {
      const max = isolationSettings().reviewRounds;
      if (pr.rounds.length >= max) {
        await harness.commit(async (tx) => {
          const d = await runDoc(tx, name);
          failNode(d, nodeId, d.nodes[nodeId]?.seq ?? 0, `Review did not approve after ${max} rounds: ${comments}`);
        }, ctx);
        return { ok: true, done: true };
      }
      await sendBackToNode(name, nodeId, `[Graphview review] ${comments}\nFix the requested changes and call submit_output again.`);
      return { ok: true, done: false };
    }
    const merged = await finishMerge(name, nodeId, pr);
    if (!merged.ok) return merged;
    return { ok: true, done: true };
  }

  async function mergePrTarget(name: string, nodeId: string, pr: PrRecord, syncCheckout: boolean): Promise<
    { ok: true; sha: string; warning?: string } | { ok: false; error: string; conflicted?: string[] }
  > {
    const hostRepo = projectDir, target = pr.base, runner = gitRunner;
    const merge = async () => {
      if (pr.backend === "local") return mergeIntoTarget({ hostRepo, target, head: pr.head, runner });
      if (!pr.number) return { ok: false as const, error: "the GitHub PR has no number" };
      if (!pr.mergeCommit) {
        const gh = await mergePr({ hostRepo, number: pr.number, runner: ghRunner });
        if (!gh.ok) return gh;
        pr.mergeCommit = gh.sha;
        await savePr(name, nodeId, pr);
      }
      const synced = await syncRemoteBranch({ hostRepo, target, mergeCommit: pr.mergeCommit, runner });
      return synced.ok ? synced : { ok: false as const, error: `PR #${pr.number} merged on GitHub at ${pr.mergeCommit}, but the local base could not be updated: ${synced.error}` };
    };
    const result = syncCheckout ? await mergeWithCheckout({
      hostRepo, target, runner, merge, recovery: pr.checkoutRecovery,
      stashLabel: `graphview milestone ${name}/${nodeId} pre-merge ${randomUUID()}`,
      confirmMerged: async (sha) => {
        const head = pr.backend === "github" ? pr.mergeCommit : `refs/heads/${pr.head}`;
        return Boolean(head && (await runner(["merge-base", "--is-ancestor", head, sha], hostRepo)).ok);
      },
      saveRecovery: async (recovery) => {
        pr.checkoutRecovery = recovery;
        await savePr(name, nodeId, pr);
      },
    }) : await merge();
    if (!result.ok && pr.backend === "github" && pr.mergeCommit) {
      return { ok: true, sha: pr.mergeCommit, warning: result.error };
    }
    return result;
  }

  async function recordMergedPr(name: string, nodeId: string, pr: PrRecord, result: { sha: string; warning?: string }) {
    pr.state = "merged";
    pr.mergedAt = new Date().toISOString();
    pr.mergeCommit ??= result.sha;
    pr.conflicted = [];
    pr.checkoutRecovery = undefined;
    pr.mergeWarning = result.warning;
    await savePr(name, nodeId, pr, (_, d) => {
      if (result.warning) d.notes = [...new Set([...(d.notes ?? []), result.warning])];
    });
  }

  /** Merge a node PR; local conflicts go back to the node agent. */
  async function finishMerge(name: string, nodeId: string, pr: PrRecord): Promise<{ ok: true; sha?: string } | { ok: false; error: string }> {
    if (pr.state === "merged") return { ok: true };
    const merged = await mergePrTarget(name, nodeId, pr, pr.backend === "github");
    if (!merged.ok) {
      pr.conflicted = merged.conflicted ?? [];
      pr.state = "open";
      await savePr(name, nodeId, pr);
      if (!merged.conflicted) return merged;
      const paths = merged.conflicted.join(", ") || "(unknown)";
      await sendBackToNode(name, nodeId, `[Graphview] The merge into ${pr.base} conflicted: ${paths}. Merge ${pr.base} into your branch (git fetch origin && git merge origin/${pr.base}), resolve the conflicts and call submit_output again.`);
      return { ok: false, error: `merge into ${pr.base} conflicted: ${paths}` };
    }
    await recordMergedPr(name, nodeId, pr, merged);
    return { ok: true, sha: pr.mergeCommit };
  }

  /** Milestones: open/update the graph PR and park on its reviewer verdict. */
  async function startMilestoneSubmission(name: string, nodeId: string, summary: string, taskId: number): Promise<
    { ok: true; pr: PrRecord; sleep: string } | { ok: false; error: string }
  > {
    const doc = await readRun(name);
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    if (!doc || !graph || !node) return { ok: false, error: "the graph is unreadable" };
    const previous = doc.nodes[nodeId]?.pr as PrRecord | undefined;
    if (previous?.state === "merged") return { ok: true, pr: previous, sleep: "" };
    const base = doc.baseBranch ?? "HEAD";
    const head = graphBranchOf(name);
    let backend: "github" | "local";
    try { backend = await ensurePrBackend(name); } catch (e) { return { ok: false, error: (e as Error).message }; }
    const pr: PrRecord = {
      ...(previous ?? {}),
      id: previous?.id ?? `local://${name}/graph`,
      backend,
      title: `${graph.goal || name}: graph PR`,
      body: summary,
      base, head,
      diffStat: await prDiffStat(head, base),
      state: "open", rounds: previous?.rounds ?? [], pass: (previous?.pass ?? 0) + 1,
      needsReview: true, conflicted: [],
    };
    (pr as any).graphPr = true;
    if (backend === "github") {
      const pushed = await pushBranch({ hostRepo: projectDir, branch: head, runner: gitRunner });
      if (!pushed.ok) return pushed;
      if (!pr.number) {
        const created = await createPr({ hostRepo: projectDir, base, head, title: pr.title, body: summary, runner: ghRunner });
        if (!created.ok) return { ok: false, error: created.error };
        pr.number = created.number; pr.url = created.url; pr.id = String(created.number);
      }
    }
    const key = `review.${nodeId}.graph.${pr.pass}.${pr.rounds.length + 1}`;
    pr.reviewKey = key;
    await savePr(name, nodeId, pr);
    const reviewer = await startReviewer(name, nodeId, node, pr, taskId);
    if (!reviewer.ok) return { ok: false, error: reviewer.error };
    pr.reviewer = reviewer.conversation;
    await savePr(name, nodeId, pr);
    return { ok: true, pr, sleep: key };
  }

  /** Hold the graph-PR merge in the user's inbox until Allow; Deny leaves the PR open. */
  async function holdMilestoneMerge(name: string, nodeId: string, pr: PrRecord, taskId: number): Promise<string> {
    const key = `held.${taskId}`;
    pr.approvalKey = key;
    pr.state = "approved";
    await savePr(name, nodeId, pr);
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      pushHeld(d, {
        id: `held-${taskId}`, node: nodeId, conversationId: 0, taskId,
        text: approvalText(`Merge graph PR ${pr.url ?? pr.id} from ${pr.head} into ${pr.base}`, []),
        reason: "graph PR merge",
      });
    }, ctx);
    return key;
  }

  /** Resolve a graph-PR review; approval asks the user, changes go back to the milestone agent. */
  async function resolveMilestoneReview(name: string, nodeId: string, pr: PrRecord, verdict: string, comments: string): Promise<
    { ok: true; done: boolean; approvalKey?: string } | { ok: false; error: string }
  > {
    pr.rounds = [...pr.rounds, { round: pr.rounds.length + 1, verdict: verdict as "approve" | "changes", comments, createdAt: new Date().toISOString() }];
    pr.reviewKey = undefined;
    await savePr(name, nodeId, pr);
    if (verdict !== "approve") {
      await sendBackToNode(name, nodeId, `[Graphview review] ${comments}\nRe-review the graph PR and call submit_output again.`);
      return { ok: true, done: false };
    }
    return { ok: true, done: false, approvalKey: "pending" };
  }

  /** Complete a graph PR after the user's Allow/Deny decision. */
  async function decideMilestoneMerge(name: string, nodeId: string, pr: PrRecord, allow: boolean): Promise<{ ok: true; warning?: string } | { ok: false; error: string }> {
    if (!allow) {
      pr.approvalKey = undefined;
      pr.state = "open";
      await savePr(name, nodeId, pr);
      return { ok: true };
    }
    const merged = await mergePrTarget(name, nodeId, pr, true);
    pr.approvalKey = undefined;
    if (!merged.ok) {
      pr.conflicted = merged.conflicted ?? [];
      pr.state = "open";
      await savePr(name, nodeId, pr);
      const paths = merged.conflicted?.join(", ");
      return { ok: false, error: [merged.error, paths].filter(Boolean).join(": ") };
    }
    await recordMergedPr(name, nodeId, pr, merged);
    return { ok: true, warning: merged.warning };
  }

  /** Result of a submission that reached the merge boundary (or is parked on a review signal). */
  type SubmissionResult = { ok: true; pr?: PrRecord; sleep?: string; done?: boolean; reviewText?: string } | { ok: false; error: string };

  async function afterNodeAccepted(name: string, nodeId: string, summary: string, checkResult = "", taskId = 0): Promise<SubmissionResult> {
    const rec = (await readRun(name))?.nodes[nodeId];
    // Host nodes with a lane branch must also go through the auto-commit → PR → review → merge pipeline;
    // isolation only decides WHERE commands execute and whether classify/lock gates apply.
    if (!rec || !rec.lane || !rec.branch || !rec.laneTarget) return { ok: true };
    const pr = rec.pr as PrRecord | undefined;
    if (pr?.state === "merged") return { ok: true, pr };
    if (pr?.reviewKey) return { ok: true, pr, sleep: pr.reviewKey };
    const started = await startSubmission(name, nodeId, summary, checkResult, taskId);
    if (!started.ok) return started;
    if (started.pr.needsReview && started.pr.reviewKey) return { ok: true, pr: started.pr, sleep: started.pr.reviewKey };
    if (started.pr.state === "merged") return { ok: true, pr: started.pr };
    const merged = await finishMerge(name, nodeId, started.pr);
    return merged.ok ? { ok: true, pr: started.pr } : merged;
  }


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
          const doc = await runDoc(tx, where.graph);
          pushInbox(doc, {
            id: `ask-${api.taskId}`, kind: "question", node: where.node,
            conversationId: Number(api.conversationId), taskId: Number(api.taskId),
            text: String(args.question), reason: "awaiting answer",
            ...(Array.isArray(args.options) ? { options: (args.options as unknown[]).map(String) } : {}),
            resolved: false,
          });
        }, context);
      }
      return { kind: "sleep", signals: [AskAnswer.key(key)] } as any;
    },
  });

  const submitOutput = defineTool({
    name: "submit_output",
    description: "Finish your node: the files you wrote and a short summary. The app checks your declared outputs and check command, then records the result atomically. Nodes feeding a condition must also pass a route string.",
    parameters: obj({ files: arr(str()), summary: str(), route: opt(str()) }),
    replay: "safe",
    execute: async (args, api, context) => {
      const where = await lookupNode(api.conversationId);
      if (!where) return text("this conversation is not a graph node", true);
      const name = where.graph;
      const rec = (await readRun(name))?.nodes[where.node];
      if (!rec) return text("this node has no run record", true);
      // Replay after the done commit: return what was recorded, without re-validating or re-checking.
      if (rec.status === "done")
        return text(`Already recorded as done. Summary: ${rec.summary ?? ""} Files: ${(rec.outputFiles ?? []).join(", ")}`);

      if (rec.kind === "milestone" && !legacyHostTests()) {
        // On replay the untracked graph.json itself may still be in the stash.
        const milestonePr = rec.pr as PrRecord | undefined;
        if (milestonePr?.approvalKey && (await readRun(name))?.nodes[where.node]?.pr?.approvalKey === milestonePr.approvalKey) {
          const decision = await api.readSignal(GateDecision, milestonePr.approvalKey, context);
          if (decision?.kind !== "value") return { kind: "sleep", signals: [GateDecision.key(milestonePr.approvalKey)] } as any;
          const merged = await decideMilestoneMerge(name, where.node, milestonePr, decision.value.allow);
          if (!merged.ok) {
            await failUnimplemented(name, where.node, merged.error);
            await wakeRun(name);
            return text(merged.error, true);
          }
          const summary = decision.value.allow ? `Graph PR ${milestonePr.base} merged` : "Graph PR merge denied; PR left open";
          await api.commit(async (tx) => {
            const d = await runDoc(tx, name);
            markDone(d, where.node, [summary, merged.warning].filter(Boolean).join("\n"), []);
          }, context);
          await wakeRun(name);
          return text([decision.value.allow ? "The user approved the merge; the graph PR is merged." : "The user denied the merge; the graph PR stays open.", merged.warning].filter(Boolean).join("\n"));
        }
        if (milestonePr?.reviewKey && (await readRun(name))?.nodes[where.node]?.pr?.reviewKey === milestonePr.reviewKey) {
          const verdict = await api.readSignal(ReviewDone, milestonePr.reviewKey, context);
          if (verdict?.kind !== "value") return { kind: "sleep", signals: [ReviewDone.key(milestonePr.reviewKey)] } as any;
          const reviewed = await resolveMilestoneReview(name, where.node, milestonePr, verdict.value.verdict, verdict.value.comments);
          if (!reviewed.ok) return text(reviewed.error, true);
          if (!reviewed.done && !reviewed.approvalKey)
            return text(`[Graphview review] ${verdict.value.comments}\nRe-review and call submit_output again.`);
          const key = await holdMilestoneMerge(name, where.node, milestonePr, Number(api.taskId));
          return { kind: "sleep", signals: [GateDecision.key(key)] } as any;
        }
        if (milestonePr?.state === "merged") {
          const summary = [`Graph PR ${milestonePr.base} merged`, milestonePr.mergeWarning].filter(Boolean).join("\n");
          await api.commit(async (tx) => { markDone(await runDoc(tx, name), where.node, summary, []); }, context);
          await wakeRun(name);
          return text("The graph PR is already merged.");
        }
        const opened = await startMilestoneSubmission(name, where.node, String(args.summary), Number(api.taskId));
        if (!opened.ok) return text(opened.error, true);
        return { kind: "sleep", signals: [ReviewDone.key(opened.sleep)] } as any;
      }

      const graph = await readGraph(name);
      const node = graph && nodeOf(graph, where.node);
      if (!graph || !node) return text("the graph design is unreadable", true);
      // A parked reviewer: the verdict arrives as a signal to THIS tool task. Handle it before
      // re-running validation or the check, so a replay never re-commits or re-opens the PR.
      // Any node with a lane branch goes through the same per-node PR/review loop, regardless of isolation.
      const parked = rec.lane && rec.branch && rec.laneTarget ? (rec.pr as PrRecord | undefined) : undefined;
      if (parked?.reviewKey && (await readRun(name))?.nodes[where.node]?.pr?.reviewKey === parked.reviewKey) {
        const verdict = await api.readSignal(ReviewDone, parked.reviewKey, context);
        if (verdict?.kind !== "value")
          return { kind: "sleep", signals: [ReviewDone.key(parked.reviewKey)] } as any;
        const resolved = await resolveReview(name, where.node, parked, verdict.value.verdict, verdict.value.comments, Number(api.taskId));
        if (!resolved.ok) {
          await failUnimplemented(name, where.node, resolved.error);
          await wakeRun(name);
          return text(resolved.error, true);
        }
        const after = (await readRun(name))?.nodes[where.node];
        if (after?.status === "failed") return text(`Review failed the node: ${verdict.value.comments}`, true);
        if (resolved.done) {
          await api.commit(async (tx) => {
            const d = await runDoc(tx, name);
            markDone(d, where.node, [args.summary, (after?.pr as PrRecord | undefined)?.mergeWarning].filter(Boolean).join("\n"), after?.outputFiles ?? (args.files as string[]).map(String));
          }, context);
          await wakeRun(name);
          return text(`Approved and merged. ${String(args.summary)}`);
        }
        return text(`[Graphview review] ${verdict.value.comments}\nFix the requested changes and call submit_output again.`);
      }

      // A node feeding a condition must route; nodes without a condition child may not supply a route.
      const condition = agentRoutes(graph, where.node);
      const route = args.route === undefined ? undefined : String(args.route);
      if (condition) {
        const names = (condition.condition?.routes ?? []).map((r) => r.name);
        if (!route || !names.includes(route)) return text(routeError(condition, route), true);
      } else if (route !== undefined) {
        return text(`This node does not feed a condition, so submit_output cannot take a route ("${route}"). Omit it.`, true);
      }

      const fail = async (why: string) => {
        if (testMode() && process.env.GV_TEST_ABORT_NODE === where.node) {
          void harness.abortTask(Number(api.taskId) as never, ctx).catch(() => {});
          for (let i = 0; i < 100 && !context.abortSignal?.aborted; i++) await nap(5);
          if (!context.abortSignal?.aborted) throw new Error("test abort did not reach the tool task");
        }
        // A concurrent task abort must not erase a real failure; only this node's Pause/Retry makes it irrelevant.
        const current = (await readRun(name))?.nodes[where.node];
        const requested = requestedNodeAborts.has(Number(api.conversationId)) ||
          isSuperseded(name, where.node, rec.seq) ||
          (current?.status === "waiting" && current.conversationId === null && current.seq !== rec.seq);
        if (!requested) {
          const outcome = await failOrAutoRetry(name, where.node, why, ctx);
          if (outcome === "retry") {
            // The next attempt reuses this conversation for LLM kinds: do NOT abort it. The model stops on this
            // result and the scheduler submits the continuation with a fresh notify key.
            return text(`${why}\nThis attempt failed; Graphview restarts the node automatically with repair notes. Stop here.`, true);
          }
        }
        return text(why, true);
      };

      const isolation = rec.isolation ?? nodeIsolation(node);
      // Container nodes have no command gate and no graph lock; checks run inside the lane container.
      if (node.output.check && isolation !== "container") {
        const cls = classify(node.output.check);
        if (cls.block) return fail(`Check command blocked: ${cls.block} (${node.output.check})`);
        if (cls.hold) {
          const key = `held.${api.taskId}`;
          const state = await api.readSignal(GateDecision, key, context);
          if (state?.kind === "value" && !state.value.allow) return fail(`The user denied the check command: ${node.output.check}`);
          if (state === undefined) {
            await api.commit(async (tx) => {
              const doc = await runDoc(tx, name);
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
      const held = isolation === "container" ? { granted: true as const }
        : await lockFor(name).acquire(Number(api.taskId), "lock.submit", context);
      if (!held.granted) return { kind: "sleep", signals: [Grant.key(held.key)] } as any;

      try {
        const validated = await validateOutputs(rec.workspaceDir ?? projectDir, node);
        if (!validated.ok) return fail(validated.why);
        const files = validated.files;

        if (node.output.check) {
          // An aborted conversation kills the check child; the await below keeps the lock until it exits.
          const check = await execForNode(name, where.node, node.output.check, 10 * 60_000, context.abortSignal);
          const failure = checkFailure(node.output.check, check);
          if (failure) return fail(failure);
        }

        // Test-only: die after the check but before the durable completion commit.
        if (testMode() && process.env.GV_TEST_CRASH_AT === "before-done" && process.env.GV_TEST_CRASH_NODE === where.node) {
          process.kill(process.pid, "SIGKILL");
        }
        const accepted = await afterNodeAccepted(name, where.node, String(args.summary), "", Number(api.taskId));
        if ("sleep" in accepted && accepted.sleep) return { kind: "sleep", signals: [ReviewDone.key(accepted.sleep)] } as any;
        if (!accepted.ok) {
          const current = (await readRun(name))?.nodes[where.node];
          if (current?.status === "waiting" && current.resumeNote?.startsWith("[Graphview")) return text(accepted.error);
          return fail(accepted.error);
        }
        await api.commit(async (tx) => {
          const d = await runDoc(tx, name);
          markDone(d, where.node, [args.summary, accepted.pr?.mergeWarning].filter(Boolean).join("\n"), files);
          if (route !== undefined) d.nodes[where.node].route = route;
          if (accepted.pr) d.nodes[where.node].pr = plain(accepted.pr);
        }, context);
        // The conversation can settle before the scheduler finishes registering its wait signal.
        // An explicit poke makes downstream nodes start even in that race.
        await wakeRun(name);
        // Test-only: die right after the durable completion commit, before the tool result is returned.
        if (testMode() && process.env.GV_TEST_CRASH_AT === "after-done" && process.env.GV_TEST_CRASH_NODE === where.node) {
          process.kill(process.pid, "SIGKILL");
        }
        return text(`Accepted. ${files.join(", ")}. The node is done.`);
      } finally {
        await activeChecks.get(Number(api.conversationId))?.catch(() => {});
        if (isolation !== "container") await lockFor(name).release(Number(api.taskId), withoutAbortSignal(context)).catch(() => {});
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
      const where = await lookupNode(api.conversationId);
      const rec = where ? (await readRun(where.graph))?.nodes[where.node] : undefined;
      const isolation = rec?.isolation ?? (rec ? "host" : "container");
      const cls = isolation === "container" ? {} : classify(command);
      if (cls.block) return text(`blocked: ${cls.block}`, true);
      if (cls.hold) {
        const key = `held.${api.taskId}`;
        const state = await api.readSignal(GateDecision, key, context);
        if (state?.kind === "value" && !state.value.allow) return text("The user denied this command. Do not retry it as-is.", true);
        if (state === undefined) {
          const where = await lookupNode(api.conversationId);
          if (where) {
            await api.commit(async (tx) => {
              const doc = await runDoc(tx, where.graph);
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
      const timeoutSec = args.timeout !== undefined && Number(args.timeout) > 0 ? Number(args.timeout) : undefined;
      const failed = (output: string, reason: string) => text([output, reason].filter(Boolean).join("\n"), true);
      const exited = (output: string, code: number) => {
        const message = `Command exited with code ${code}`;
        return { ...failed(output, message), diagnostics: [{ severity: "error" as const, code: "exit_code", message }] };
      };
      if (isolation === "container" && where) {
        const result = await execForNode(where.graph, where.node, command,
          (timeoutSec ?? 600) * 1000, context.abortSignal, (chunk) => { void api.output(chunk); });
        if (result.killed) return failed(result.out, `command timed out or was aborted after ${timeoutSec ?? 600} seconds`);
        if (!result.ok && [125, 126, 127].includes(result.code))
          return failed(result.out, `command failed to run (exit ${result.code})`);
        if (result.code === 0) return text(result.out || "(no output)");
        return exited(result.out, result.code);
      }
      const env = api.env;
      if (!env) return text("no shell environment", true);
      const result = await env.exec(command, {
        cwd: env.cwd, env: {}, inheritEnv: true,
        ...(timeoutSec === undefined ? {} : { timeout: timeoutSec }),
        onOutput: (chunk: string, _c: Context, _info: { stream: string }) => api.output(chunk),
      }, context);
      const retained = api.retainedOutput();
      if (!result.ok) {
        const error = result.error.code === "timeout"
          ? `command timed out after ${timeoutSec} seconds: ${result.error.message}`
          : `command failed to run: ${result.error.message}`;
        return failed(retained.text, error);
      }
      const exit = result.value.exitCode;
      if (exit === 0) return text(retained.text || "(no output)");
      return exited(retained.text, exit);
    },
  });

  /** pick-one joins only: merge exactly one branch, once, then let the agent resolve conflicts and submit. */
  const pickBranchTool = defineTool({
    name: "pick_branch",
    description: "Pick-one joins only: merge the chosen branch into the parent workspace once. Returns changed files and conflicts.",
    parameters: obj({ branch: str(), reason: str() }),
    replay: "safe",
    execute: async (args, api, context) => {
      const where = await lookupNode(api.conversationId);
      if (!where) return text("this conversation is not a graph node", true);
      const name = where.graph;
      const graph = await readGraph(name);
      const node = graph && nodeOf(graph, where.node);
      if (!graph || !node || nodeKind(node) !== "join" || node.join?.mode !== "pick-one")
        return text("pick_branch is only available on pick-one join nodes", true);
      const spaces = spacesFor(graph, name);
      const legacy = legacyHostTests();
      const analysis = analyzeLanesCache(graph);
      const branchGroup = legacy ? null : branchGroupForJoin(graph, node.id, analysis, (base) => normalizeTarget(name, base));
      const group = legacy ? groupForJoin(spaces, node.id) : null;
      const rec = (await readRun(name))?.nodes[node.id];
      const state = (await readRun(name))?.joins[node.id];
      if ((!group && !branchGroup) || !rec || !state) return text("this join has no fork group state", true);
      const branch = String(args.branch);
      const roots = branchGroup?.branches ?? (group ? branchRoots(group) : []);
      if (!roots.includes(branch)) return text(`unknown branch "${branch}"; choose ${roots.join(", ")}`, true);
      if (!legacy && branchGroup) {
        const prior = await api.readSignal(PickDone, `pick.${api.taskId}`, context);
        if (prior?.kind === "value") return text(`Already picked ${prior.value.branch}.`);
        if (state.picked !== null) return text(`already picked ${state.picked}; the pick cannot be changed`, true);
        const before = await gitRunner(["rev-parse", branchGroup.parentTarget], projectDir);
        const merged = await mergeIntoTarget({ hostRepo: projectDir, head: branchGroup.branchNames[branch]!, target: branchGroup.parentTarget, runner: gitRunner });
        const after = await gitRunner(["rev-parse", branchGroup.parentTarget], projectDir);
        const files = await gitRunner(["diff", "--name-only", `${before.stdout.trim()}..${after.stdout.trim()}`], projectDir);
        const changed = merged.ok && files.ok ? files.stdout.split("\n").filter(Boolean) : [];
        const conflicts = merged.ok ? [] : merged.conflicted;
        await api.commit(async (tx) => {
          const d = await runDoc(tx, name);
          const j = d.joins[node.id] ?? state;
          j.picked = branch; j.merged = [branch]; j.branchFiles = { [branch]: plain(changed) };
          j.conflicts = plain(conflicts); j.resolverStarted = true;
          d.joins[node.id] = plain(j);
          await tx.signal(api.taskId as never, PickDone, `pick.${api.taskId}`, { branch, changed: plain(changed), conflicts: plain(conflicts) });
        }, context);
        return text(`Picked ${branch} (${String(args.reason || "")}). Changed files: ${changed.join(", ") || "(none)"}. Conflicts: ${conflicts.join(", ") || "(none)"}${conflicts.length ? ". Repair them, then call submit_output." : ". Call submit_output when ready."}`);
      }
      if (!group) return text("this join has no fork group state", true);
      const key = `pick.${api.taskId}`;
      const prior = await api.readSignal(PickDone, key, context);
      if (prior?.kind === "value") {
        const p = prior.value;
        if (p.branch !== branch) return text(`already picked branch ${p.branch}; the pick cannot be changed`, true);
        return text(`Already picked ${branch}. Changed: ${p.changed.join(", ") || "(none)"}. Conflicts: ${p.conflicts.join(", ") || "(none)"}`);
      }
      if (state.picked !== null) return text(`already picked branch ${state.picked}; the pick cannot be changed`, true);
      const fork = (await readRun(name))?.forks[state.source];
      const branchDir = fork?.branches[branch];
      if (!fork?.snapshot || !branchDir) return text(`branch ${branch} has no worktree`, true);
      let result: { changed: string[]; conflicts: string[] };
      try { result = await mergeBranch(rec.workspaceDir ?? projectDir, fork.snapshot, branchDir); }
      catch (e) { return text(`merge failed: ${(e as Error).message}`, true); }
      await api.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const j = d.joins[node.id] ?? state;
        j.picked = branch;
        j.merged = [branch];
        j.branchFiles = { [branch]: result.changed };
        j.conflicts = result.conflicts;
        j.resolverStarted = true;
        d.joins[node.id] = j;
        await tx.signal(api.taskId as never, PickDone, key, { branch, changed: plain(result.changed), conflicts: plain(result.conflicts) });
      }, context);
      return text(`Picked ${branch} (${String(args.reason || "")}). Changed files: ${result.changed.join(", ") || "(none)"}. Conflicts: ${result.conflicts.join(", ") || "(none)"}${result.conflicts.length ? ". Repair the conflicted files, then call submit_output." : ". Call submit_output when ready."}`);
    },
  });

  /** Milestone only: stage and pathspec-commit graph-produced files, with optional user approval. */
  const commitTool = defineTool({
    name: "commit",
    description: "Milestone only: commit graph-produced candidate files with the user's git identity. Approval may hold the proposal for Allow/Deny.",
    parameters: obj({ message: str(), files: arr(str()) }),
    replay: "safe",
    execute: async (args, api, context) => {
      const where = await lookupNode(api.conversationId);
      if (!where) return text("this conversation is not a graph node", true);
      const name = where.graph;
      const graph = await readGraph(name);
      const node = graph && nodeOf(graph, where.node);
      if (!graph || !node || nodeKind(node) !== "milestone") return text("commit is only available on milestone nodes", true);
      const message = String(args.message ?? "").trim();
      if (!message) return text("commit needs a non-empty message", true);
      const requested = (args.files as string[]).map((f) => String(f));
      if (!requested.length) return text("commit needs at least one file", true);
      const snap0 = await readRun(name);
      const candidates = await candidateFiles(graph, snap0?.nodes ?? {}, projectDir, joinedFiles(snap0), node.milestone?.scope ?? "graph");
      const outside = requested.filter((f) => !candidates.includes(f));
      if (outside.length) return text(`commit rejected: files outside the graph's candidates: ${outside.join(", ")}`, true);

      const before = (await readRun(name))?.nodes[node.id];
      const key = `commit.${api.taskId}.${before?.commits?.length ?? 0}`;
      const fingerprint = JSON.stringify([message, [...new Set(requested)].sort()]);
      const existing = before?.commitRecords?.find((r) => JSON.stringify([r.message, [...r.files].sort()]) === fingerprint);
      if (existing) {
        await harness.commit(async (tx) => {
          const r = (await runDoc(tx, name)).nodes[node.id];
          if (!r.commits.includes(existing.sha)) {
            r.commits = [...r.commits, existing.sha];
            r.commitRecords = [...(r.commitRecords ?? []), { sha: existing.sha, message: existing.message, files: plain(existing.files) }];
          }
          r.pendingCommit = null;
        }, context);
        return text(`Already committed as ${existing.sha.slice(0, 8)}.`);
      }
      const prior = await api.readSignal(CommitDone, key, context);
      if (prior?.kind === "value") {
        await harness.commit(async (tx) => {
          const d = await runDoc(tx, name);
          const r = d.nodes[node.id];
          if (r && !r.commits.includes(prior.value.sha)) { r.commits = [...r.commits, prior.value.sha]; r.pendingCommit = null; }
        }, context);
        return text(`Already committed as ${prior.value.sha.slice(0, 8)}.`);
      }

      if (before?.pendingCommit && before.pendingCommit.message === message) {
        // A crash between git and the durable record: accept HEAD only when it is the commit we proposed.
        const info = await gitInfo(projectDir);
        if (info.ok) {
          const head = (await import("node:child_process")).execFileSync("git", ["log", "-1", "--format=%H%n%s"], { cwd: projectDir, encoding: "utf8" }).trim().split("\n");
          const files = (await import("node:child_process")).execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: projectDir, encoding: "utf8" }).split("\n").filter(Boolean).sort();
          const wanted = [...new Set(before.pendingCommit.files)].sort();
          if (head[1] === message && JSON.stringify(files) === JSON.stringify(wanted)) {
            await harness.commit(async (tx) => {
              const d = await runDoc(tx, name);
              const r = d.nodes[node.id];
              if (r && !r.commits.includes(head[0]!)) {
                r.commits = [...r.commits, head[0]!];
                r.commitRecords = [...(r.commitRecords ?? []), { sha: head[0]!, message, files: plain(wanted) }];
              }
              r.pendingCommit = null;
              await tx.signal(api.taskId as never, CommitDone, key, { sha: head[0]! });
            }, context);
            return text(`Committed as ${head[0]!.slice(0, 8)} (recovered after restart).`);
          }
        }
      }

      if (node.milestone?.approve) {
        const heldKey = `held.${api.taskId}`;
        const decision = await api.readSignal(GateDecision, heldKey, context);
        if (decision === undefined) {
          await api.commit(async (tx) => {
            const d = await runDoc(tx, name);
            pushHeld(d, {
              id: `held-${api.taskId}`, node: node.id, conversationId: Number(api.conversationId),
              taskId: Number(api.taskId), text: approvalText(message, requested), reason: "milestone commit",
            });
          }, context);
          return { kind: "sleep", signals: [GateDecision.key(heldKey)] } as any;
        }
        if (decision.kind !== "value" || !decision.value.allow)
          return text("The user denied this commit proposal. Choose another message or file set, or finish without committing.", true);
      }

      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const r = d.nodes[node.id];
        r.pendingCommit = { key, message, files: plain(requested) };
      }, context);
      let sha: string;
      try { sha = await commitFiles(projectDir, requested, message); }
      catch (e) {
        await harness.commit(async (tx) => {
          const d = await runDoc(tx, name);
          d.nodes[node.id].pendingCommit = null;
        }, context);
        const err = (e as Error).message;
        return text(/git identity/.test(err)
          ? `commit failed: ${err}. Set user.name and user.email in git config, then try again.`
          : `commit failed: ${err}`, true);
      }
      // Test-only: fail the tool after git created the commit but before the durable record; a restart recovers it.
      if (testMode() && process.env.GV_TEST_CRASH_AT === "after-commit" && process.env.GV_TEST_CRASH_NODE === node.id)
        throw new Error("test crash after commit");
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const r = d.nodes[node.id];
        if (!r.commits.includes(sha)) {
          r.commits = [...r.commits, sha];
          r.commitRecords = [...(r.commitRecords ?? []), { sha, message, files: plain([...new Set(requested)].sort()) }];
        }
        r.pendingCommit = null;
        await tx.signal(api.taskId as never, CommitDone, key, { sha });
      }, context);
      return text(`Committed ${requested.join(", ")} as ${sha.slice(0, 8)}. You may commit more files or call submit_output.`);
    },
  });

  const nodeReadTool = createReadTool();
  const nodeWriteTool = createWriteTool();
  const nodeEditTool = createEditTool();

  /** True when this conversation is a container node; file tools then use the confined root map. */
  async function isContainerConversation(conversationId: number): Promise<boolean> {
    const where = await lookupNode(conversationId);
    if (!where) return false;
    return (await readRun(where.graph))?.nodes[where.node]?.isolation === "container";
  }

  /** File tools for container nodes: realpath-confined to the lane clone plus declared mounts. */
  const confinedReadTool = defineTool({
    name: "read",
    description: nodeReadTool.description,
    parameters: nodeReadTool.parameters,
    replay: "safe",
    execute: async (a: any, api, context) => {
      if (!(await isContainerConversation(Number(api.conversationId))))
        return (nodeReadTool as any).execute(a, api, context);
      try {
        const w = await lookupNode(Number(api.conversationId));
        const cwd = w ? (await readRun(w.graph))?.nodes[w.node]?.workspaceDir ?? undefined : undefined;
        return text(await nodeReadFile(Number(api.conversationId), String(a.path), a.offset, a.limit, cwd));
      } catch (e) { return text(`error: ${(e as Error).message}`, true); }
    },
  });
  const confinedWriteTool = defineTool({
    name: "write",
    description: nodeWriteTool.description,
    parameters: nodeWriteTool.parameters,
    replay: "safe",
    execute: async (a: any, api, context) => {
      if (!(await isContainerConversation(Number(api.conversationId))))
        return (nodeWriteTool as any).execute(a, api, context);
      try {
        const w = await lookupNode(Number(api.conversationId));
        const cwd = w ? (await readRun(w.graph))?.nodes[w.node]?.workspaceDir ?? undefined : undefined;
        return text(await nodeWriteFile(Number(api.conversationId), String(a.path), String(a.content), cwd));
      } catch (e) { return text(`error: ${(e as Error).message}`, true); }
    },
  });
  const confinedEditTool = defineTool({
    name: "edit",
    description: nodeEditTool.description,
    parameters: nodeEditTool.parameters,
    replay: "safe",
    execute: async (a: any, api, context) => {
      if (!(await isContainerConversation(Number(api.conversationId))))
        return (nodeEditTool as any).execute(a, api, context);
      try {
        let out = "";
        const w = await lookupNode(Number(api.conversationId));
        const cwd = w ? (await readRun(w.graph))?.nodes[w.node]?.workspaceDir ?? undefined : undefined;
        for (const e of (a.edits ?? []) as Array<{ oldText: string; newText: string }>)
          out += `${await nodeEditFile(Number(api.conversationId), String(a.path), e.oldText, e.newText, cwd)}\n`;
        return text(out);
      } catch (e) { return text(`error: ${(e as Error).message}`, true); }
    },
  });
  const nodeLoadSkill = defineTool({
    name: "load_skill",
    description: "Read-only: list the project's effective skills (name, scope, description, default), or pass a name to read one skill's full instructions.",
    parameters: obj({ name: opt(str()) }),
    replay: "safe",
    execute: async (a: any) => {
      try {
        const store = opts.skills;
        if (!store) return text("error: no skill store is configured", true);
        if (a.name === undefined) {
          const list = await store.list(projectDir);
          return text(list.length
            ? list.map((s) => `- ${s.name} (${s.scope}${s.default ? ", default" : ""}): ${s.description}`).join("\n")
            : "No skills are configured for this project.");
        }
        const skill = await store.get(String(a.name), projectDir);
        if (!skill) {
          const names = (await store.list(projectDir)).map((s) => s.name);
          return text(`error: no skill named "${a.name}". Available skills: ${names.length ? names.join(", ") : "(none)"}`, true);
        }
        return text(`# ${skill.name} (${skill.scope}${skill.default ? ", default" : ""})\n${skill.description}\n\n${skill.content}`);
      } catch (e) {
        return text(`error: ${(e as Error).message}`, true);
      }
    },
  });
  const nodeExtension = defineExtension({
    name: "graphview-node",
    tools: [confinedReadTool, confinedWriteTool, confinedEditTool, bashTool, askUser, pickBranchTool, commitTool, submitOutput, submitReviewTool, ...(opts.skills ? [nodeLoadSkill] : [])] as any,
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, _api, _context) => {
          if (call.name !== "bash" || await isContainerConversation(Number(_api.conversationId))) return undefined;
          const block = classify(String((call.arguments as { command?: string }).command ?? "")).block;
          return block ? { block } : undefined;
        },
        afterTool: async (call, _result, api, context) => {
          if (call.name !== "bash" && call.name !== "submit_output") return undefined;
          if (await isContainerConversation(Number(api.conversationId))) return undefined;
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

  /**
   * Milestone conversations select the node extension but enable only read, commit and submit_output. The agent's
   * tools filter is durable per conversation, so a replay after a restart has exactly the same read-only surface.
   */
  const milestoneTools = (legacyHostTests() ? [nodeReadTool, commitTool, submitOutput] : [nodeReadTool, submitOutput]) as any;

  async function lookupNode(conversationId: number): Promise<{ graph: string; node: string } | null> {
    const idx = await harness.snapshot(NodeIndex, String(conversationId), ctx);
    return idx && idx.graph ? { graph: idx.graph, node: idx.node } : null;
  }

  // ---- starting one node -------------------------------------------------------------

  /** node.model, else graph.defaultModel, else the settings' default node model. A string result is the failure message. */
  async function resolveModelFor(node: GraphNode, graph: Graph): Promise<ModelRef | string> {
    let ref: ModelRef;
    let source = "";
    try {
      if (node.model) { ref = parseModel(node.model); source = `node "${node.id}" asks for`; }
      else if (graph.defaultModel) { ref = parseModel(graph.defaultModel); source = "the graph's default model is"; }
      else {
        if (!opts.resolveNodeModel) return `Node "${node.id}" has no model: set a default node model in Settings.`;
        ref = await opts.resolveNodeModel();
        source = "the default node model is";
      }
    } catch (e) {
      return `Node "${node.id}" cannot start: ${(e as Error).message}. Choose a model in Settings or on the node.`;
    }
    if (opts.models && !opts.models.getModel(ref.provider, ref.modelId)) {
      return `Node "${node.id}" cannot start: ${source} ${formatModel(ref)}, which is not available. Choose another model on the node or in Settings, then retry.`;
    }
    return ref;
  }

  /** Handoff text of every DONE upstream node. Skipped parents are named separately in the first message. */
  async function upstreamHandoffs(graph: Graph, nodeId: string): Promise<{ handoffs: string[]; skipped: string[] }> {
    const upstream = [...new Set(graph.edges.filter((e) => e.to === nodeId).map((e) => e.from))]
      .map((id) => nodeOf(graph, id)!).filter(Boolean);
    const docNow = await readRun(graph.name);
    const handoffs: string[] = [];
    const skipped: string[] = [];
    for (const u of upstream) {
      const status = docNow?.nodes[u.id]?.status ?? "waiting";
      if (status === "done") {
        const r = docNow?.nodes[u.id];
        handoffs.push(`- Node "${u.id}" (${u.title})\n  summary: ${r?.summary ?? "(none)"}\n  files: ${u.output.files.join(", ")}`);
      } else if (status === "skipped") skipped.push(`${u.id} (${u.title})`);
    }
    return { handoffs, skipped };
  }

  /**
   * Create the node's conversation (when missing) and submit its first message with a durable notify key.
   * Join and milestone conversations are created the same way as agent conversations, with their own instructions,
   * extension and first message. No maxTurns is ever set for any kind.
   */
  /** Skills are resolved once, when a node conversation is created, so a restart does not change its prompt. */
  async function withSkills(node: GraphNode, instructions: string): Promise<string> {
    const store = opts.skills;
    if (!store || nodeKind(node) === "milestone" || nodeKind(node) === "command") return instructions;
    const defaults = await store.defaults(projectDir);
    const { skills, unknown } = node.skills?.length
      ? await store.resolveWithUnknown(node.skills, projectDir)
      : { skills: [], unknown: [] as string[] };
    const seen = new Set<string>();
    // Architect skills are for the Architect only: never include their bodies in a node's instructions.
    const all = [...defaults, ...skills].filter((s) => !s.architect && !seen.has(s.name) && !!seen.add(s.name));
    const blocked = skills.filter((s) => s.architect).map((s) => s.name);
    const section = nodeSkillsSection(all, unknown, blocked);
    return `${instructions}\n\n${section}\n- Use the load_skill tool to list skills or read one in full.`;
  }

  async function startConversation(name: string, nodeId: string, runTaskId: number, opts: {
    instructions?: string;
    extension?: Extension;
    tools?: any[];
    firstMessage?: string;
    /** Continuation message for an existing conversation (e.g. milestone candidates that can change between runs). */
    resumeMessage?: string;
  }): Promise<void> {
    const doc = (await readRun(name))!;
    const rec = doc.nodes[nodeId];
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    if (!rec || !graph || !node || rec.submitted) return;

    let convId = rec.conversationId;
    let created = false;
    const model = await resolveModelFor(node, graph);
    if (typeof model === "string") {
      // A model problem on a resumed node is fatal: make the next attempt start fresh.
      if (convId !== null) await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.nodes[nodeId].conversationId = null;
        d.nodes[nodeId].freshNext = true;
      }, ctx);
    }
    if (convId !== null && rec.freshNext) {
      const idx = await harness.snapshot(NodeIndex, String(convId), ctx);
      if (!idx || idx.graph !== name || idx.node !== nodeId || (await harness.conversation(convId as never, ctx).catch(() => undefined)) === undefined) {
        convId = null;
        await harness.commit(async (tx) => { (await runDoc(tx, name)).nodes[nodeId].conversationId = null; }, ctx);
      }
    }
    if (convId !== null && typeof model !== "string" && rec.conversationModel !== null && rec.conversationModel !== formatModel(model)) {
      // The node's resolved model changed: a new conversation is required (old records say "unknown model" -> resume).
      convId = null;
      await harness.commit(async (tx) => { (await runDoc(tx, name)).nodes[nodeId].conversationId = null; }, ctx);
    }
    if (convId === null) {
      if (typeof model === "string") {
        // The node cannot start: fail it with a readable message instead of leaving it stuck "running".
        await harness.commit(async (tx) => {
          const d = await runDoc(tx, name);
          failNode(d, nodeId, d.nodes[nodeId]?.seq ?? 0, model);
        }, ctx);
        return;
      }
      const workspaceDir = rec.workspaceDir && rec.workspaceDir !== projectDir ? rec.workspaceDir : undefined;
      const conv = await harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: {
          model,
          instructions: await withSkills(node, opts.instructions ?? nodePrompt(node, workspaceDir, graph)),
          cwd: rec.workspaceDir ?? projectDir,
          extensions: [opts.extension ?? nodeExtension] as any,
          ...(opts.tools ? { tools: opts.tools } : {}),
          // pi-durable: an unset maxTurns means no limit (generation.js only ends a run when it is defined).
        },
      }, ctx);
      convId = Number(conv.id);
      created = true;
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.nodes[nodeId].conversationId = convId;
        d.nodes[nodeId].conversationModel = typeof model === "string" ? null : formatModel(model);
        d.nodes[nodeId].freshNext = false;
        const idx = await tx.doc(NodeIndex, String(convId), String(convId));
        idx.graph = name;
        idx.node = nodeId;
      }, ctx);
      // File-tool roots need the final conversation id; set them for both container and host lanes.
      if (!legacyHostTests()) {
        const graphNow = await readGraph(name);
        const nodeNow = graphNow && nodeOf(graphNow, nodeId);
        setNodeFileRoots(convId, {
          readRoots: [(await readRun(name))?.nodes[nodeId]?.workspaceDir ?? projectDir,
            ...(nodeNow?.mounts ?? []).map((m) => m.path.startsWith("~") ? join(process.env.HOME ?? "", m.path.slice(2)) : m.path)],
          writeRoots: [(await readRun(name))?.nodes[nodeId]?.workspaceDir ?? projectDir,
            ...(nodeNow?.mounts ?? []).filter((m) => m.mode === "rw").map((m) => m.path.startsWith("~") ? join(process.env.HOME ?? "", m.path.slice(2)) : m.path)],
        });
      }
    }

    // A reused conversation already has its first message and any merge/commit work in the transcript: continue it,
    // never replay the full first message. Join and milestone resume rule is identical to the agent's.
    const continuation = rec.resumeNote ?? (rec.nextNotes ? `[Graphview] ${rec.nextNotes}` : null)
      ?? opts.resumeMessage ?? `[Graphview] Continue where you left off and finish with submit_output.`;
    // Milestones also re-list the current candidates when resuming (the set can change between runs).
    const resumedMessage = opts.resumeMessage && continuation !== opts.resumeMessage
      ? `${continuation}\n\n${opts.resumeMessage}` : continuation;
    const handoffs = await upstreamHandoffs(graph, nodeId);
    const firstMessage = !created && convId !== null && !rec.freshNext
      ? resumedMessage
      : (opts.firstMessage ?? nodeFirstMessage(graph, node, handoffs.handoffs, rec.seq, rec.nextNotes ?? undefined, handoffs.skipped));
    const conv = await harness.conversation(convId as never, ctx);
    if (!conv) return;
    await conv.submit({
      type: "input",
      content: firstMessage,
      requestId: `node.${nodeId}.${rec.seq}`,
      notify: { taskId: runTaskId as never, key: rec.notifyKey ?? `node.${nodeId}.${rec.seq}` },
    }, ctx);
    await harness.commit(async (tx) => {
      const r = (await runDoc(tx, name)).nodes[nodeId];
      r.submitted = true;
      r.nextNotes = null;
      r.resumeNote = null;
      r.freshNext = false;
    }, ctx);
  }

  async function startNodeSubmission(name: string, nodeId: string, runTaskId: number): Promise<void> {
    await startConversation(name, nodeId, runTaskId, {});
  }

  // ---- command nodes: one durable task each, no LLM and no conversation --------------

  interface CommandTaskInput { name: string; node: string; seq: number }
  type CommandCheckpoint = { phase: "run"; name: string; node: string; seq: number };
  type CommandTaskDef = Task<CommandTaskInput, CommandCheckpoint, { node: string; ok: boolean }, object>;

  /** The gate's held-item text for a command node: the command and/or its check, whichever needs Allow. */
  const heldText = (node: GraphNode): { text: string; reason: string } | null => {
    const cmdHeld = Boolean(node.command && classify(node.command).hold);
    const checkHeld = Boolean(node.output.check && classify(node.output.check).hold);
    if (cmdHeld && checkHeld) return { text: `${node.command}\ncheck: ${node.output.check}`, reason: "risky command" };
    if (cmdHeld) return { text: node.command!, reason: "risky command" };
    if (checkHeld) return { text: node.output.check!, reason: "risky check command" };
    return null;
  };

  /** Stop the process groups a command task started (Pause, forgetGraph, close). */
  const stopCommandGroups = async (taskId: number): Promise<void> => {
    const groups = [...(activeCommandGroups.get(taskId) ?? [])];
    for (const group of groups) group.stop();
    await Promise.race([Promise.all(groups.map((g) => g.exited)), nap(6000)]);
  };

  const tailOf = (out: string, lines = 30, chars = 4000): string => {
    const t = out.trimEnd().split("\n").slice(-lines).join("\n");
    return t.length > chars ? t.slice(-chars) : t;
  };

  /**
   * One durable task per command-node attempt. It is replay-safe by construction: everything before the final commit
   * (gate, lock, the process) is re-done on resume, and the outcome, the run-task notification (CommandDone) and the
   * terminal state land in ONE commit. A SIGKILL mid-command re-runs the command after restart.
   */
  const commandTask: CommandTaskDef = defineTask({
    name: "gv.command",
    version: 1,
    initial: (input): CommandCheckpoint => ({ phase: "run", ...input }),
    phases: {
      run: async (task, runtime, context) => {
        const { name, node: nodeId, seq } = task.input;
        const taskId = Number(task.id);
        const graph = await readGraph(name);
        const node = graph && nodeOf(graph, nodeId);
        const rec = (await readRun(name, context))?.nodes[nodeId];
        const current = (r: NodeRunRec | undefined): r is NodeRunRec =>
          Boolean(r && r.status === "running" && r.seq === seq && r.commandTaskId === taskId);
        const end = (ok: boolean) => ({ status: "terminal" as const, outcome: { status: "completed" as const, result: { node: nodeId, ok } } });
        const sleep = (signals: any[]) =>
          runtime.commit(() => ({ status: "sleeping" as const, checkpoint: { phase: "run" as const, name, node: nodeId, seq }, signals }), context);
        const finish = (why: string | null, exitCode: number | null, summary = "", files: string[] = [], output: string | null = null) =>
          runtime.commit(async (tx) => {
            const d = await runDoc(tx, name);
            const r = d.nodes[nodeId];
            if (current(r)) {
              r.exitCode = exitCode;
              // Keep the command output durably when it feeds a condition: route matching happens later, possibly
              // after a restart, and the condition itself never runs a shell. runShell already caps the tail.
              if (output !== null) r.commandOutput = output.slice(-64 * 1024);
              if (why) recordFailure(d, nodeId, why);
              else markDone(d, nodeId, summary, files);
              if (d.runTaskId !== null) await tx.signal(d.runTaskId as never, CommandDone, `cmd.${nodeId}.${seq}`, { ok: !why });
            }
            // Test-only: die right after the durable completion commit, before the outcome reaches the scheduler.
            if (!why && testMode() && process.env.GV_TEST_CRASH_AT === "after-done" && process.env.GV_TEST_CRASH_NODE === nodeId)
              process.kill(process.pid, "SIGKILL");
            return end(!why);
          }, context);

        if (!graph || !node || !node.command || !current(rec)) {
          await runtime.commit(() => end(false), context);
          return;
        }
        const command = node.command;
        const check = node.output.check ?? null;
        // A non-zero exit does not fail a command that feeds a condition: the condition routes on its result.
        const conditionParent = conditionOf(graph, nodeId);

        const containerNode = rec?.isolation === "container";
        // Container nodes skip the gate entirely; host nodes keep today's classify/lock behavior.
        const blocked = containerNode ? undefined : classify(command).block;
        if (blocked) { await finish(`Command blocked: ${blocked} (${command})`, null); return; }
        const checkBlocked = check && !containerNode ? classify(check).block : undefined;
        if (checkBlocked) { await finish(`Check command blocked: ${checkBlocked} (${check})`, null); return; }
        const held = containerNode ? null : heldText(node);
        if (held) {
          const key = `held.${taskId}`;
          const state = await runtime.readSignal(GateDecision, key, context);
          if (state === undefined) {
            await runtime.commit(async (tx) => {
              pushHeld(await runDoc(tx, name), {
                id: `held-${taskId}`, node: nodeId, conversationId: 0, taskId, text: held.text, reason: held.reason,
              });
              return { status: "sleeping" as const, checkpoint: { phase: "run" as const, name, node: nodeId, seq }, signals: [GateDecision.key(key)] };
            }, context);
            return;
          }
          if (state.kind !== "value" || !state.value.allow) { await finish(`The user denied the command: ${held.text}`, null); return; }
        }

        // Command nodes always take the graph's command lock (and keep it through validation and the check).
        const lock = containerNode ? { granted: true as const }
          : await lockFor(name).acquire(taskId, `lock.command.${nodeId}.${seq}`, context);
        if (!lock.granted) { await sleep([Grant.key(lock.key)]); return; }
        try {
          const timeoutSec = node.timeoutSec && node.timeoutSec > 0 ? node.timeoutSec : 600;
          const started = Date.now();
          // activeChecks keys are conversation ids; command tasks use the negated task id so they cannot collide.
          const result = await trackCheck(-taskId, execForNode(name, nodeId, command, timeoutSec * 1000, context.abortSignal));
          if (context.abortSignal?.aborted) return; // Pause: the abort handler records the interruption
          if (result.groupAlive) { await finish(`command process could not be stopped (pid ${result.pid}); kill it manually`, null); return; }
          const tail = tailOf(result.out);
          // A normal non-zero exit is a command failure with its real exit code; only a signal/timeout is "killed".
          const exitCode = result.code;
          if (result.killed || result.groupAlive) {
            const why = Date.now() - started >= timeoutSec * 1000
              ? `Command timed out after ${timeoutSec} seconds (${command})`
              : `Command was killed (${command})`;
            await finish(`${why}${tail ? `:\n${tail}` : ""}`, result.killed ? null : exitCode);
            return;
          }
          if (exitCode !== 0 && !conditionParent) { await finish(`Command failed (exit ${exitCode}): ${command}${tail ? `\n${tail}` : ""}`, exitCode, "", [], result.out); return; }

          if (exitCode !== 0 && conditionParent) {
            // Done, not failed: no output validation and no check on a non-zero exit.
            await finish(null, exitCode, `exit ${exitCode}${tail ? `\n${tail}` : ""}`, [], result.out);
            return;
          }

          const validated = await validateOutputs(rec.workspaceDir ?? projectDir, node);
          if (!validated.ok) { await finish(validated.why, exitCode, "", [], conditionParent ? result.out : null); return; }
          if (check) {
            const c = await trackCheck(-taskId, execForNode(name, nodeId, check, 10 * 60_000, context.abortSignal));
            if (context.abortSignal?.aborted) return;
            if (c.groupAlive) { await finish(checkFailure(check, c), exitCode); return; }
            const failure = checkFailure(check, c);
            if (failure) {
              await finish(failure, exitCode, "", [], conditionParent ? result.out : null);
              return;
            }
          }
          // Host command nodes with a lane also go through the auto-commit/PR pipeline; legacy host nodes (no lane)
          // are skipped because afterNodeAccepted returns early when there is no lane.
          if (exitCode === 0 && rec.lane && rec.branch && rec.laneTarget) {
            const accepted = await afterNodeAccepted(name, nodeId, `exit ${exitCode}`);
            if (!accepted.ok) { await finish(accepted.error, exitCode, "", [], conditionParent ? result.out : null); return; }
          }
          await finish(null, exitCode, `exit ${exitCode}${tail ? `\n${tail}` : ""}`, validated.files, conditionParent ? result.out : null);
        } finally {
          activeCommandGroups.delete(taskId);
          await activeChecks.get(-taskId)?.catch(() => {});
          if (!containerNode) await lockFor(name).release(taskId, withoutAbortSignal(context)).catch(() => {});
        }
      },
    },
    abort: async (task, runtime, context) => {
      const { name, node: nodeId, seq } = task.input;
      const taskId = Number(task.id);
      // Pause/forget/close abort this task (directly and through its owner, the run task): kill the process group.
      await stopCommandGroups(taskId);
      await runtime.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const r = d.nodes[nodeId];
        // Pause already set the node back to waiting; any other abort is an interruption the run must hear about.
        if (r && r.status === "running" && r.seq === seq && r.commandTaskId === taskId) {
          r.exitCode = null;
          recordFailure(d, nodeId, "The command was interrupted.");
          if (d.runTaskId !== null) await tx.signal(d.runTaskId as never, CommandDone, `cmd.${nodeId}.${seq}`, { ok: false });
        }
        return { status: "terminal" as const, outcome: { status: "aborted" as const, reason: "paused" } };
      }, context).catch(() => {});
      await lockFor(name).release(taskId, withoutAbortSignal(context)).catch(() => {});
    },
  });

  // ---- join and milestone: dispatch hooks ----------------------------------------------

  /**
   * A clean join (no conflicts, check passed) completes with NO conversation. Validation and the check run under the
   * graph lock exactly as in submit_output. Returns false when the check is blocked/held or failed: the resolver
   * conversation then receives the failure text.
   */
  async function cleanJoinFinish(name: string, node: GraphNode, rec: NodeRunRec, state: JoinState, runTaskId: number): Promise<string | null> {
    const target = rec.workspaceDir ?? projectDir;
    const validated = await validateOutputs(target, node);
    if (!validated.ok) return validated.why;
    if (node.output.check) {
      const containerJoin = rec.isolation === "container";
      const cls = containerJoin ? {} : classify(node.output.check);
      if (cls.block) return `Check command blocked: ${cls.block} (${node.output.check})`;
      if (cls.hold) return `Check command needs Allow (${node.output.check}); the resolver conversation can run it with bash`;
      const lock = containerJoin ? { granted: true as const }
        : await lockFor(name).acquire(runTaskId, `lock.join-check.${node.id}.${rec.seq}`, ctx);
      if (!lock.granted) return `Check command waited for the graph lock (${node.output.check}); retry after the lock is free`;
      try {
        const result = await execForNode(name, node.id, node.output.check, 10 * 60_000, ctx.abortSignal);
        const failure = checkFailure(node.output.check, result);
        if (failure) return failure;
      } finally {
        await activeChecks.get(runTaskId)?.catch(() => {});
        if (!containerJoin) await lockFor(name).release(runTaskId, withoutAbortSignal(ctx)).catch(() => {});
      }
    }
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      d.joins[node.id] = plain(state);
      markDone(d, node.id, joinSummary(state), validated.files);
    }, ctx);
    await wakeRun(name); // no conversation settles, so the scheduler needs an explicit poke
    return null;
  }

  /** Branch-model joins: merge fork branches on the host, then let the join's own lane agent finish the PR. */
  async function startBranchJoin(name: string, nodeId: string, runTaskId: number): Promise<void> {
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    const snap = await readRun(name);
    const rec = snap?.nodes[nodeId];
    if (!graph || !node || !snap || !rec) return;
    const analysis = analyzeLanesCache(graph);
    const group = branchGroupForJoin(graph, nodeId, analysis, (base) => normalizeTarget(name, base));
    if (!group) { await failUnimplemented(name, nodeId, `join "${nodeId}" has no fork group`); return; }
    let state = snap.joins[nodeId] ?? emptyJoinState(group.source);
    state = { ...plain(state), source: group.source };
    if (!snap.pendingJoins.includes(nodeId)) {
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        if (!d.pendingJoins.includes(nodeId)) d.pendingJoins = [...d.pendingJoins, nodeId];
        d.joins[nodeId] = plain(state);
      }, ctx);
    }
    const handoffs = await upstreamHandoffs(graph, nodeId);
    const workspaceDir = rec.workspaceDir && rec.workspaceDir !== projectDir ? rec.workspaceDir : undefined;
    const baseInstr = joinInstructions(node, baseNodePrompt(node, workspaceDir));
    const asGroup = { ...group, parentWorkspace: group.parentTarget, branches: group.branches.map((root) => ({ root })), join: nodeId } as any;
    const branchDirs = group.branchNames;
    if (node.join?.mode === "pick-one") {
      const changes: Record<string, { changed: string[]; stat: string }> = {};
      const summaries: Record<string, string> = {};
      for (const root of group.branches) {
        const diff = await gitRunner(["diff", "--stat", `${group.parentTarget}..${branchDirs[root]}`], projectDir);
        const files = await gitRunner(["diff", "--name-only", `${group.parentTarget}..${branchDirs[root]}`], projectDir);
        changes[root] = { changed: files.ok ? files.stdout.split("\n").filter(Boolean) : [], stat: diff.ok ? diff.stdout.trim() : "" };
        const upstream = graph.edges.find((e) => e.to === nodeId && analysis.laneOf[e.from] === analysis.lanes.find((l) => l.forkRoot === root)?.id);
        summaries[root] = upstream ? (snap.nodes[upstream.from]?.summary ?? "(none)") : "(none)";
      }
      await startConversation(name, nodeId, runTaskId, {
        instructions: baseInstr,
        firstMessage: pickerFirstMessage({ graph, node, state, group: asGroup, branchDirs, changes, summaries, upstreamSummaries: handoffs.handoffs, attempt: rec.attempt }),
      });
      return;
    }
    for (const root of group.branches) {
      if (state.merged.includes(root)) continue;
      const before = await gitRunner(["rev-parse", group.parentTarget], projectDir);
      const merged = await mergeIntoTarget({ hostRepo: projectDir, head: branchDirs[root]!, target: group.parentTarget, runner: gitRunner });
      if (!merged.ok) {
        state = { ...state, conflicts: [...new Set([...state.conflicts, ...merged.conflicted])] };
        await harness.commit(async (tx) => { (await runDoc(tx, name)).joins[nodeId] = plain(state); }, ctx);
        break;
      }
      const after = await gitRunner(["rev-parse", group.parentTarget], projectDir);
      const files = await gitRunner(["diff", "--name-only", `${before.stdout.trim()}..${after.stdout.trim()}`], projectDir);
      state = {
        ...state,
        merged: [...state.merged, root],
        branchFiles: { ...state.branchFiles, [root]: files.ok ? files.stdout.split("\n").filter(Boolean) : [] },
      };
      await harness.commit(async (tx) => { (await runDoc(tx, name)).joins[nodeId] = plain(state); }, ctx);
    }
    // The join lane clone must see the freshly merged parent target before its agent starts.
    // Host joins also have a lane branch in the non-legacy path, so check for a lane rather than container isolation.
    // A PR whose lane fetch is still pending lives only in the lane clone: do not reset it from the host.
    if (rec.lane && rec.workspaceDir && !(rec.pr as PrRecord | undefined)?.fetchPending) {
      const refreshed = await startNodeBranch({ hostRepo: projectDir, laneDir: rec.workspaceDir, graph: name, node: nodeId, target: group.parentTarget, runner: gitRunner });
      if (!refreshed.ok) { await failUnimplemented(name, nodeId, refreshed.error); return; }
    }
    const firstMessage = state.conflicts.length
      ? resolverFirstMessage({ graph, node, state, group: asGroup, branchDirs, upstreamSummaries: handoffs.handoffs, checkFailure: null, attempt: rec.attempt })
      : `Node "${node.id}" — ${node.title} — of graph "${graph.name}" — Join. This is run ${rec.attempt}.\n\nBranches ${state.merged.join(", ") || "(none)"} were merged into ${group.parentTarget}. Changed files: ${[...new Set(Object.values(state.branchFiles).flat())].join(", ") || "(none)"}.\n\n# Upstream handoffs\n${handoffs.handoffs.join("\n\n") || "- (none)"}\n\n# Your output contract\n${node.output.files.map((f) => `- ${f}`).join("\n")}\nPlus a written summary (pass it to submit_output).\n\n${node.prompt ? `\n# Join instructions\n${node.prompt}\n` : ""}Call submit_output(files, summary) to finish. Do the work now.`;
    await startConversation(name, nodeId, runTaskId, { instructions: baseInstr, firstMessage });
  }

  /** The Join's group lives in RunDoc.forks[group.source]: snapshot (merge base), parentDir and branches[root] dirs. */
  async function startJoin(name: string, nodeId: string, runTaskId: number): Promise<void> {
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    const snap = await readRun(name);
    const rec = snap?.nodes[nodeId];
    if (!graph || !node || !node.join || !rec || rec.status !== "running" || !snap) return;
    if (!legacyHostTests()) { await startBranchJoin(name, nodeId, runTaskId); return; }
    const spaces = spacesFor(graph, name);
    const group = groupForJoin(spaces, nodeId);
    const fork = group && snap.forks[group.source];
    if (!group || !fork) { await failUnimplemented(name, nodeId, `join "${nodeId}" has no fork group state`); return; }

    // Quiet rule: no other node may be working in the parent workspace while the merge is pending.
    const busy = graph.nodes.some((n) => n.id !== nodeId && snap.nodes[n.id]?.status === "running" &&
      (spaces.workspaceOf[n.id] ?? "main") === (spaces.workspaceOf[nodeId] ?? "main"));
    if (busy) {
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        if (d.nodes[nodeId]?.status === "running") {
          d.nodes[nodeId].status = "waiting";
          d.nodes[nodeId].submitted = false;
          d.nodes[nodeId].resumeAt = null;
          // A deferred join keeps an existing conversation: no transcript is thrown away.
        }
      }, ctx);
      await wakeRun(name);
      return;
    }

    let state = snap.joins[nodeId] ?? emptyJoinState(group.source);
    state = { ...plain(state), source: group.source };
    if (!snap.pendingJoins.includes(nodeId)) {
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        if (!d.pendingJoins.includes(nodeId)) d.pendingJoins = [...d.pendingJoins, nodeId];
        d.joins[nodeId] = plain(state);
      }, ctx);
    }
    const info = await gitInfo(rec.workspaceDir ?? projectDir);
    if (!info.ok) { await failUnimplemented(name, nodeId, info.error); return; }
    const handoffs = await upstreamHandoffs(graph, nodeId);
    const workspaceDir = rec.workspaceDir && rec.workspaceDir !== projectDir ? rec.workspaceDir : undefined;

    if (node.join.mode === "pick-one") {
      const changes: Record<string, { changed: string[]; stat: string }> = {};
      const summaries: Record<string, string> = {};
      for (const root of branchRoots(group)) {
        const dir = fork.branches[root];
        if (dir) {
          try { changes[root] = await branchChanges(info.topLevel, fork.snapshot, dir); }
          catch (e) { changes[root] = { changed: [], stat: `unreadable: ${(e as Error).message}` }; }
        }
        const upstream = graph.edges.find((e) => e.to === nodeId && spaces.workspaceOf[e.from] === group.branches.find((b) => b.root === root)?.workspace);
        summaries[root] = upstream ? (snap.nodes[upstream.from]?.summary ?? "(none)") : "(none)";
      }
      await startConversation(name, nodeId, runTaskId, {
        instructions: joinInstructions(node, baseNodePrompt(node, workspaceDir)),
        firstMessage: pickerFirstMessage({ graph, node, state, group, branchDirs: fork.branches, changes, summaries, upstreamSummaries: handoffs.handoffs, attempt: rec.attempt }),
      });
      return;
    }

    let checkFailure: string | null = null;
    for (const root of branchRoots(group)) {
      if (state.merged.includes(root)) continue;
      const dir = fork.branches[root];
      if (!dir) { await failUnimplemented(name, nodeId, `branch "${root}" has no worktree`); return; }
      let result: { changed: string[]; conflicts: string[] };
      try { result = await mergeBranch(rec.workspaceDir ?? projectDir, fork.snapshot, dir); }
      catch (e) { await failUnimplemented(name, nodeId, `merge of branch "${root}" failed: ${(e as Error).message}`); return; }
      state = {
        ...state,
        merged: [...state.merged, root],
        branchFiles: { ...state.branchFiles, [root]: result.changed },
        conflicts: [...new Set([...state.conflicts, ...result.conflicts])],
      };
      // Record each merge before starting the next: a restart must not merge the same branch twice.
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.joins[nodeId] = plain(state);
      }, ctx);
    }

    if (state.conflicts.length === 0) {
      checkFailure = await cleanJoinFinish(name, node, rec, state, runTaskId);
      if (checkFailure === null) return;
    }
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      d.joins[nodeId] = plain({ ...state, resolverStarted: true });
    }, ctx);
    await startConversation(name, nodeId, runTaskId, {
      instructions: joinInstructions(node, baseNodePrompt(node, workspaceDir)),
      firstMessage: resolverFirstMessage({ graph, node, state, group, branchDirs: fork.branches, upstreamSummaries: handoffs.handoffs, checkFailure, attempt: rec.attempt }),
    });
  }

  /** Changed files of finished joins, even when the join declared no outputs itself. */
  function joinedFiles(doc: RunDocState | undefined): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [id, j] of Object.entries(doc?.joins ?? {}))
      out[id] = [...new Set(Object.values(j.branchFiles ?? {}).flat())];
    return out;
  }

  async function startMilestone(name: string, nodeId: string, runTaskId: number): Promise<void> {
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    const doc = await readRun(name);
    const rec = doc && node && doc.nodes[nodeId];
    if (!graph || !node || !rec || rec.status !== "running") return;
    // A milestone inspects and commits the main tree: wait until no other node is running there.
    const spaces = spacesFor(graph, name);
    const busy = graph.nodes.some((n) => n.id !== nodeId && doc!.nodes[n.id]?.status === "running" &&
      (spaces.workspaceOf[n.id] ?? "main") === "main");
    if (busy) {
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        if (d.nodes[nodeId]?.status === "running") {
          d.nodes[nodeId].status = "waiting";
          d.nodes[nodeId].submitted = false;
          d.nodes[nodeId].resumeAt = null;
          // A deferred milestone keeps an existing conversation and its read-only tool filter.
        }
      }, ctx);
      await wakeRun(name);
      return;
    }
    const approve = node.milestone?.approve === true;
    if (!legacyHostTests()) {
      const base = doc!.baseBranch ?? "HEAD";
      const head = `gv/${name}/main`;
      const diff = await gitRunner(["diff", "--stat", `${base}..${head}`], projectDir);
      const produced = graph.nodes.filter((n) => doc!.nodes[n.id]?.status === "done").flatMap((n) => doc!.nodes[n.id]?.outputFiles ?? []);
      await startConversation(name, nodeId, runTaskId, {
        instructions: graphPrInstructions(node, baseNodePrompt(node, undefined)),
        tools: milestoneTools,
        firstMessage: graphPrFirstMessage({
          graph, node, candidates: [...new Set(produced)], approve, baseBranch: base, graphBranch: head,
          diffStat: diff.ok ? diff.stdout.trim() : "",
          summaries: (await upstreamHandoffs(graph, nodeId)).handoffs,
        }),
        resumeMessage: graphPrResumeMessage({ candidates: [...new Set(produced)], approve, baseBranch: base, diffStat: diff.ok ? diff.stdout.trim() : "" }),
      });
      return;
    }
    const candidates = await candidateFiles(graph, doc!.nodes, projectDir, joinedFiles(doc), node.milestone?.scope ?? "graph");
    await startConversation(name, nodeId, runTaskId, {
      instructions: milestoneInstructions(node, baseNodePrompt(node, undefined)),
      tools: milestoneTools,
      firstMessage: milestoneFirstMessage({
        graph, node, candidates, approve,
        summaries: (await upstreamHandoffs(graph, nodeId)).handoffs,
      }),
      resumeMessage: milestoneResumeMessage({ candidates, approve }),
    });
  }

  async function failUnimplemented(name: string, nodeId: string, why: string): Promise<void> {
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      if (d.nodes[nodeId]?.status === "running") failNode(d, nodeId, d.nodes[nodeId]!.seq, why);
    }, ctx);
  }

  // ---- fork preparation ----------------------------------------------------------------

  /** Branch-model forks: create `gv/<graph>/f/<root>` from each fork source's target at run start. */
  async function prepareBranchForks(name: string, graph: Graph): Promise<void> {
    if (legacyHostTests()) return;
    const analysis = analyzeLanesCache(graph);
    for (const edge of graph.edges.filter((e) => e.fork)) {
      const sourceLane = analysis.lanes.find((l) => l.nodes.includes(edge.from) && l.forkRoot === undefined);
      const sourceLaneAny = sourceLane ?? analysis.lanes.find((l) => l.nodes.includes(edge.from));
      const from = normalizeTarget(name, sourceLaneAny?.target ?? graphBranchOf(name));
      const created = await createForkBranch({ hostRepo: projectDir, graph: name, root: edge.to, from, runner: gitRunner });
      if (!created.ok) throw new Error(created.error);
    }
  }

  /** Fork branches are created at run start; only the legacy test path still uses worktrees. */
  async function prepareForks(name: string, graph: Graph, spaces: any, doc: RunDocState, context: Context): Promise<Set<string>> {
    if (!legacyHostTests() || !graph.edges.some((e) => e.fork)) return new Set();
    return prepareLegacyForkGroups({
      graph, spaces, nodes: doc.nodes, forks: doc.forks,
      persist: (source, rec) => harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.forks = { ...plain(d.forks ?? {}), [source]: plain(rec) };
      }, context),
    });
  }

  // ---- the durable run task (the scheduler) ------------------------------------------

  /** Create the durable task of a running command node (idempotent: a node with a task keeps it). */
  async function startCommand(name: string, nodeId: string, runTaskId: number): Promise<void> {
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      const r = d.nodes[nodeId];
      if (!r || r.status !== "running" || r.commandTaskId !== null) return;
      r.commandTaskId = Number(await tx.createTask(commandTask, { name, node: nodeId, seq: r.seq }, {
        ownership: { kind: "task", taskId: runTaskId as never },
        conversationId: ROOT_CONVERSATION_ID,
      }));
    }, ctx);
    harness.resume();
  }

  /**
   * A condition is pure: it reads its parent's durable result and commits a route (or a readable failure) in one
   * step. There is no conversation, task or shell, so it occupies a parallelCap slot for at most this pass.
   * A crash before the commit leaves the node running; the scheduler re-evaluates it on restart.
   */
  async function startCondition(name: string, nodeId: string): Promise<void> {
    const graph = await readGraph(name);
    const doc = await readRun(name);
    const node = graph && nodeOf(graph, nodeId);
    const rec = doc?.nodes[nodeId];
    if (!graph || !node || !node.condition || !rec || rec.status !== "running") return;
    const edge = graph.edges.find((e) => e.to === nodeId);
    const parent = edge && doc?.nodes[edge.from];
    const result = evaluateCondition({
      graph, condition: node, status: parent?.status, exitCode: parent?.exitCode ?? null,
      commandOutput: parent?.commandOutput ?? null, parentRoute: parent?.route ?? undefined,
    });
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      const r = d.nodes[nodeId];
      if (!r || r.status !== "running") return;
      if ("error" in result) failNode(d, nodeId, r.seq, result.error);
      else {
        r.route = result.route;
        markDone(d, nodeId, result.summary, []);
      }
    }, ctx);
    await wakeRun(name);
  }

  /** The one dispatch point for every node kind. Agent/command/join nodes get their lane lazily here. */
  const startByKind = async (name: string, nodeId: string, kind: NodeKind, runTaskId: number): Promise<void> => {
    if (kind !== "condition" && kind !== "milestone") {
      const graph = await readGraph(name);
      const node = graph && nodeOf(graph, nodeId);
      if (graph && node) {
        const prepared = await prepareNodeLane(name, nodeId, graph, node);
        if (!prepared.ok) {
          await failUnimplemented(name, nodeId, prepared.error);
          await wakeRun(name);
          return;
        }
      }
    }
    if (kind === "command") await startCommand(name, nodeId, runTaskId);
    else if (kind === "condition") await startCondition(name, nodeId);
    else if (kind === "join") await startJoin(name, nodeId, runTaskId);
    else if (kind === "milestone") await startMilestone(name, nodeId, runTaskId);
    else await startNodeSubmission(name, nodeId, runTaskId);
  };

  const commandKey = (id: string, r: NodeRunRec) => `cmd.${id}.${r.seq}`;

  /**
   * Inspect a settled conversation for a fatal/transient model error. Pi Durable records `LiveDoc.runFailure`;
   * older runs only have the last assistant entry's `stopReason: "error"` and `errorMessage`.
   */
  const settledModelError = async (rec: NodeRunRec): Promise<{ reason: string; detail: string } | null> => {
    if (rec.conversationId === null) return null;
    const live = await harness.snapshot(LiveDoc, rec.conversationId as never, ctx).catch(() => undefined);
    const failure = (live as { runFailure?: { reason?: string; detail?: string } } | undefined)?.runFailure;
    if (failure) return { reason: String(failure.reason ?? "model_error"), detail: String(failure.detail ?? "") };
    const conversation = await harness.conversation(rec.conversationId as never, ctx).catch(() => undefined);
    if (!conversation) return null;
    try {
      const page = await conversation.entries({} as any, 30, undefined, ctx);
      const items = (page as any).items ?? [];
      for (const e of items) {
        const msg = (e as any)?.message ?? (e as any)?.entry?.message;
        if (msg?.role === "assistant" && msg.stopReason === "error")
          return { reason: "model_error", detail: String(msg.errorMessage ?? "model error") };
      }
    } catch { /* old conversations or shapes: no extra information */ }
    return null;
  };

  /**
   * Handle a settled node submission. A transient model error parks a resume on the node record and keeps its slot;
   * everything else takes the normal failure path. Returns true when the scheduler should not do anything else to
   * this node in this pass.
   */
  const handleSettledSubmission = async (name: string, id: string, rec: NodeRunRec, runTaskId: number): Promise<boolean> => {
    const err = await settledModelError(rec);
    const transient = err ? classifyModelFailure(err.reason, err.detail) : null;
    if (rec.resumeAt && !err) {
      // A pending resume survived a restart; its timer is re-armed by the pass below.
      return true;
    }
    if (!transient) return false;
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      const r = d.nodes[id];
      if (!r || r.status !== "running" || r.notifyKey !== rec.notifyKey) return;
      if (r.resumes < maxResumes()) {
        const delay = resumeDelay(r.resumes);
        r.resumes = r.resumes + 1;
        r.resumeAt = new Date(Date.now() + delay).toISOString();
        r.lastModelError = transient;
        r.submitted = false;
        r.resumeNote = `[Graphview] The previous model call failed (${transient}). Your work so far is intact: continue exactly where you left off and finish with submit_output.`;
      } else {
        r.resumeAt = null;
        r.resumes = 0;
        recordFailure(d, id, `Model error: ${transient}`);
      }
    }, ctx);
    await armResumes(name);
    await wakeRun(name);
    return true;
  };

  /**
   * Submit a due resume into the SAME conversation with a fresh requestId/notify key, so the run task waits on its
   * new SubmissionSettled signal. Everything else about the node (attempt, conversationId) stays put.
   */
  const submitResumes = async (name: string, runTaskId: number): Promise<void> => {
    const doc = await readRun(name);
    if (!doc) return;
    const now = Date.now();
    for (const [id, r] of Object.entries(doc.nodes)) {
      if (r.status !== "running" || !r.resumeAt || Date.parse(r.resumeAt) > now || !LLM_KINDS.has(r.kind)) continue;
      const graph = await readGraph(name);
      const node = graph && nodeOf(graph, id);
      const conv = r.conversationId !== null
        ? await harness.conversation(r.conversationId as never, ctx).catch(() => undefined)
        : undefined;
      if (!graph || !node || !conv) {
        await harness.commit(async (tx) => {
          const d = await runDoc(tx, name);
          d.nodes[id].resumeAt = null;
          recordFailure(d, id, `Model error: ${d.nodes[id].lastModelError ?? "conversation is gone"}`);
        }, ctx);
        continue;
      }
      const current = (await readRun(name))?.nodes[id];
      if (!current || current.status !== "running" || current.resumeAt !== r.resumeAt) continue;
      const seq = current.seq + 1;
      const notifyKey = `node.${id}.${seq}`;
      const extraResume = nodeKind(node) === "milestone"
        ? milestoneResumeMessage({
            candidates: await candidateFiles(graph, doc.nodes, projectDir, joinedFiles(doc), node.milestone?.scope ?? "graph"),
            approve: node.milestone?.approve === true,
          })
        : null;
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const rec = d.nodes[id];
        rec.seq = seq;
        rec.notifyKey = notifyKey;
        rec.resumeAt = null;
        rec.submitted = false;
      }, ctx);
      await conv.submit({
        type: "input",
        content: [current.resumeNote ?? `[Graphview] The previous model call failed (${current.lastModelError ?? "model error"}). Continue exactly where you left off and finish with submit_output.`, extraResume].filter(Boolean).join("\n\n"),
        requestId: notifyKey,
        notify: { taskId: runTaskId as never, key: notifyKey },
      }, ctx);
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.nodes[id].submitted = true;
        d.nodes[id].resumeNote = null;
      }, ctx);
    }
  };

  /** In-process timer: poke the run when a durable resume becomes due. reconcile() re-arms across restarts. */
  const resumeTimers = new Map<string, NodeJS.Timeout>();
  async function armResumes(name: string): Promise<void> {
    const doc = await readRun(name);
    const pending = Object.entries(doc?.nodes ?? {}).filter(([, r]) => r.status === "running" && r.resumeAt);
    const due = pending.filter(([, r]) => Date.parse(r.resumeAt!) <= Date.now());
    if (due.length) { await wakeRun(name); return; }
    for (const key of [...resumeTimers.keys()]) if (key.startsWith(`${name}/`) && !pending.some(([id]) => `${name}/${id}` === key)) {
      clearTimeout(resumeTimers.get(key));
      resumeTimers.delete(key);
    }
    for (const [id, r] of pending) {
      const key = `${name}/${id}`;
      if (resumeTimers.has(key)) continue;
      const ms = Math.max(1, Date.parse(r.resumeAt!) - Date.now());
      const timer = setTimeout(() => {
        resumeTimers.delete(key);
        void wakeRun(name).catch(() => {});
      }, Math.min(ms, 2_147_483_647));
      timer.unref();
      resumeTimers.set(key, timer);
    }
  }

  /** Lane clones stay until Finish; only legacy test worktrees are cleaned after a done join. */
  async function cleanupDoneJoins(name: string, graph: Graph, context: Context): Promise<void> {
    if (!legacyHostTests()) return;
    const spaces = spacesFor(graph, name);
    const doc = await readRun(name, context);
    if (!doc) return;
    for (const group of spaces.analysis.groups) {
      if (doc.nodes[group.join]?.status !== "done" || doc.cleanedJoins.includes(group.join)) continue;
      const dirs = Object.values(doc.forks[group.source]?.branches ?? {}) as string[];
      for (const g of legacyNestedGroups(group, spaces)) dirs.push(...Object.values(doc.forks[g.source]?.branches ?? {}) as string[]);
      const info = await gitInfo(projectDir);
      if (info.ok) for (const dir of new Set(dirs)) await removeWorktree(info.topLevel, dir).catch(() => {});
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        if (!d.cleanedJoins.includes(group.join)) d.cleanedJoins = [...d.cleanedJoins, group.join];
      }, context);
    }
  }

  const runTask: RunTaskDef = defineTask({
    name: "gv.run",
    version: 1,
    initial: (input: RunTaskInput): RunTaskCheckpoint => ({ phase: "schedule", name: input.name }),
    phases: {
      schedule: async (task, runtime, context) => {
        const name = task.input.name;
        const graph = await readGraph(name);
        const doc = await readRun(name, context);
        if (!graph || !doc) {
          await runtime.commit(() => ({ status: "terminal" as const, outcome: { status: "failed" as const, error: { message: "graph.json or the run state is gone" } } }), context);
          return;
        }

        // An agent conversation that settled while its status stayed "running" ended without a valid submit_output:
        // that is a failure, retried automatically while attempts remain.
        for (const [id, rec] of Object.entries(doc.nodes)) {
          if (rec.status !== "running" || !rec.notifyKey || !LLM_KINDS.has(rec.kind) || rec.resumeAt) continue;
          const settled = await runtime.readSignal(SubmissionSettled, rec.notifyKey, context);
          if (settled?.kind !== "value") continue;
          if (await handleSettledSubmission(name, id, rec, Number(task.id))) continue;
          await runtime.commit(async (tx) => {
            const d = await runDoc(tx, name);
            if (d.nodes[id]?.status === "running" && d.nodes[id]?.notifyKey === rec.notifyKey)
              recordFailure(d, id, "The node session ended without completing its contract (no valid submit_output).");
          }, context);
        }

        // Re-arm durable resumes overdue after a restart, and submit those that are due now.
        await armResumes(name);
        await submitResumes(name, Number(task.id));

        // Heal a crash between "running" and the kind's start step (agents are healed by reconcile()).
        for (const [id, rec] of Object.entries((await readRun(name, context))?.nodes ?? {})) {
          if (rec.status !== "running" || rec.resumeAt) continue;
          if (rec.kind === "command" && rec.commandTaskId === null) await startCommand(name, id, Number(task.id));
          else if (rec.kind === "condition") await startCondition(name, id);
          else if (rec.kind === "join" || rec.kind === "milestone") await startByKind(name, id, rec.kind, Number(task.id));
        }

        await cleanupDoneJoins(name, graph, context);
        const spaces = spacesFor(graph, name);
        const pendingForks = await prepareForks(name, graph, spaces, (await readRun(name, context)) ?? doc, context);
        const afterFails = (await readRun(name, context)) ?? doc;
        const statusOf = (id: string): NodeStatus => afterFails.nodes[id]?.status ?? "waiting";
        // Route edges and skipped nodes: settle dead paths in this same pass, including whole skip chains.
        const statuses: Statuses = Object.fromEntries(graph.nodes.map((n) => [n.id, statusOf(n.id)]));
        const routes: Record<string, string | undefined> = Object.fromEntries(graph.nodes.map((n) => [n.id, afterFails.nodes[n.id]?.route ?? undefined]));
        // A condition that failed to choose a route has no live outgoing edges; its paths settle as skipped.
        const deadSources = new Set(graph.nodes.filter((n) => nodeKind(n) === "condition" && statusOf(n.id) === "failed").map((n) => n.id));
        const routing = routingPass(graph, statuses, routes, deadSources);
        if (routing.skip.length) {
          await runtime.commit(async (tx) => {
            const d = await runDoc(tx, name);
            for (const id of routing.skip) {
              const r = d.nodes[id];
              if (r && r.status === "waiting") {
                r.status = "skipped";
                r.finishedAt = new Date().toISOString();
                r.summary = "skipped: upstream route was not taken";
              }
            }
          }, context);
        }
        // The quiet rule: while a group's snapshot waits for its source workspace, start nothing new there.
        const frozen = new Set([
          ...[...pendingForks].map((source) => spaces.workspaceOf[source] ?? "main"),
          ...afterFails.pendingJoins.map((id) => spaces.workspaceOf[id] ?? "main"),
        ]);
        if (process.env.GV_DEBUG_SCHEDULE) console.error("SCHED", JSON.stringify({ statuses: Object.fromEntries(Object.entries(afterFails.nodes).map(([k, v]) => [k, v.status])), pendingJoins: afterFails.pendingJoins, frozen: [...frozen] }));
        const cap = graph.parallelCap > 0 ? graph.parallelCap : 2;
        let slots = cap - graph.nodes.filter((n) => statusOf(n.id) === "running").length;
        for (const node of graph.nodes) {
          if (slots <= 0) break;
          if (statusOf(node.id) !== "waiting") continue;
          const workspace = spaces.workspaceOf[node.id] ?? "main";
          if (frozen.has(workspace)) continue;
          // A join waits until nothing else is running in its parent workspace; no new node starts there meanwhile.
          if (nodeKind(node) === "join" && graph.nodes.some((n) => n.id !== node.id && statusOf(n.id) === "running" &&
            (spaces.workspaceOf[n.id] ?? "main") === workspace)) continue;
          // Read live status here: an earlier node in this same pass may have just finished (clean join,
          // condition evaluation) or been skipped. A node starts when every parent is settled and at least
          // one incoming edge is live. Roots (no incoming edges) start unconditionally.
          const liveDoc = (await readRun(name, context)) ?? doc;
          const liveStatus = (id: string): NodeStatus => liveDoc.nodes[id]?.status ?? "waiting";
          const incoming = graph.edges.filter((x) => x.to === node.id);
          if (incoming.length) {
            const allSettled = incoming.every((e) => ["done", "skipped"].includes(liveStatus(e.from)) || deadSources.has(e.from));
            const anyLive = incoming.some((e) =>
              liveStatus(e.from) === "done" && (e.route === undefined || (liveDoc.nodes[e.from]?.route ?? null) === e.route));
            if (!allSettled || !anyLive) continue;
          }
          // Legacy worktrees are prepared lazily by the scheduler; branch-model forks are created at run start.
          if (legacyHostTests()) {
            const forkEdge = graph.edges.find((e) => e.to === node.id && e.fork);
            if (forkEdge && !afterFails.forks[forkEdge.from]?.branches[node.id]) continue;
          }
          // Pause/Retry/transient resumes already advanced the seq and notify key for their continuation.
          const seq = afterFails.nodes[node.id]?.resumeNote ? (afterFails.nodes[node.id]?.seq ?? 1) : (afterFails.nodes[node.id]?.seq ?? 0) + 1;
          const kind = nodeKind(node);
          const workspaceDir = spaces.dirOf[node.id] ?? projectDir;
          await runtime.commit(async (tx) => {
            const d = await runDoc(tx, name);
            const prev = d.nodes[node.id];
            d.nodes[node.id] = {
              ...(prev ?? {}),
              conversationId: prev?.conversationId ?? null,
              finishedAt: prev?.finishedAt ?? null, summary: prev?.summary ?? null, outputFiles: prev?.outputFiles ?? null,
              // Do not carry a previous attempt's failure into a new submission: a settled conversation would
              // otherwise be misread as "ended without submit_output" and overwrite the real failure text.
              failure: null, nextNotes: prev?.nextNotes ?? null,
              status: "running", submitted: false, seq,
              notifyKey: `node.${node.id}.${seq}`,
              kind, workspace, workspaceDir,
              // attempt is advanced by recordFailure (auto-retry) and retryNode (manual); 0 means never started.
              attempt: Math.max(1, prev?.attempt ?? 0),
              maxAttempts: effectiveMaxAttempts(node),
              exitCode: null, commandTaskId: null, commandOutput: prev?.commandOutput ?? null, route: prev?.route ?? null,
              commits: prev?.commits ?? [], pendingCommit: prev?.pendingCommit ?? null,
              commitRecords: prev?.commitRecords ?? [],
              resumes: prev?.resumes ?? 0, resumeAt: prev?.resumeAt ?? null,
              lastModelError: prev?.lastModelError ?? null, conversationModel: prev?.conversationModel ?? null,
              resumeNote: prev?.resumeNote ?? null, freshNext: prev?.freshNext ?? false,
              isolation: prev?.isolation ?? "host", lane: prev?.lane ?? null, branch: prev?.branch ?? null,
              laneTarget: prev?.laneTarget ?? null, pr: prev?.pr ?? null,
              reviewRounds: prev?.reviewRounds ?? 0, autoCommitSha: prev?.autoCommitSha ?? null,
            };
          }, context);
          await startByKind(name, node.id, kind, Number(task.id));
          // A condition completes synchronously inside this pass; it does not hold a slot afterwards.
          if (kind !== "condition") slots -= 1;
        }

        // A node may have finished inside this same scheduler invocation: clean up before it terminates.
        await cleanupDoneJoins(name, graph, context);
        const now = await readRun(name, context);
        if (process.env.GV_DEBUG_SCHEDULE) console.error("SCHED-END", JSON.stringify({ statuses: Object.fromEntries(Object.entries(now?.nodes ?? {}).map(([k, v]) => [k, v.status])), pendingJoins: now?.pendingJoins }));
        const allRunning = Object.entries(now?.nodes ?? {}).filter(([, r]) => r.status === "running" && r.notifyKey);
        const running = allRunning.filter(([, r]) => !r.resumeAt);
        const waiting = graph.nodes.filter((n) => (now?.nodes[n.id]?.status ?? "waiting") === "waiting");
        if (allRunning.length && running.length === 0 && waiting.length === 0) {
          // Nodes parked on a resume keep their slots and the scheduler task alive; the timer will poke it.
          await runtime.commit(async (tx) => {
            const d = await runDoc(tx, name);
            d.pokeSeq = (d.pokeSeq ?? 0) + 1;
            return { status: "sleeping" as const, checkpoint: { phase: "schedule" as const, name } as RunTaskCheckpoint, signals: [RunPoke.key(`poke.${d.pokeSeq}`)] };
          }, context);
          return;
        }
        if (running.length === 0 && waiting.length === 0) {
          const allDone = graph.nodes.every((n) => ["done", "skipped"].includes(now?.nodes[n.id]?.status ?? "waiting"));
          await runtime.commit(async (tx) => {
            const d = await runDoc(tx, name);
            d.status = allDone ? "done" : "attention";
            return { status: "terminal" as const, outcome: { status: "completed" as const, result: { graph: name, done: allDone } } };
          }, context);
          return;
        }
        const signals: any[] = [
          ...running.map(([id, r]) => r.kind === "command" ? CommandDone.key(commandKey(id, r)) : SubmissionSettled.key(r.notifyKey!)),
          RunPoke.key(`poke.${(now?.pokeSeq ?? 0) + 1}`),
        ];
        await runtime.commit(async (tx) => {
          const d = await runDoc(tx, name);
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
      const doc = await runDoc(tx, name);
      const graph = await readGraph(name);
      doc.status = "running";
      for (const node of graph?.nodes ?? []) {
        if (!doc.nodes[node.id]) {
          doc.nodes[node.id] = {
            status: "waiting", conversationId: null, submitted: false, seq: 0,
            finishedAt: null, summary: null, outputFiles: null, failure: null,
            notifyKey: null, nextNotes: null,
            kind: nodeKind(node), workspace: "main", workspaceDir: projectDir,
            attempt: 0, maxAttempts: effectiveMaxAttempts(node), exitCode: null, commandTaskId: null,
            commandOutput: null, route: null,
            commits: [], pendingCommit: null, commitRecords: [],
            resumes: 0, resumeAt: null, lastModelError: null, conversationModel: null, resumeNote: null, freshNext: false,
            isolation: nodeKind(node) === "condition" || nodeKind(node) === "milestone" ? "host" : legacyHostTests() ? "host" : effectiveIsolation(node),
            lane: null, branch: null, laneTarget: null, pr: null, reviewRounds: 0, autoCommitSha: null,
          };
        }
      }
      doc.runTaskId = Number(await tx.createTask(runTask, { name }, { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID }));
    }, ctx);
    harness.resume();
  }

  const toView = (raw: RunDocState | undefined): LiveRunState | null => {
    const doc = normalizeRunDoc(raw, projectDir);
    if (!doc || !(doc.runTaskId !== null || Object.keys(doc.nodes).length > 0 || doc.status !== "paused")) return null;
    return {
      status: doc.status,
      nodes: Object.fromEntries(Object.entries(doc.nodes).map(([id, r]) => {
        const j = doc.joins[id];
        return [id, {
          status: r.status,
          conversationId: r.conversationId,
          finishedAt: r.finishedAt ?? undefined,
          summary: r.summary ?? undefined,
          outputFiles: r.outputFiles ?? undefined,
          failure: r.failure ?? undefined,
          ...(r.kind ? { kind: r.kind } : {}),
          ...(r.attempt ? { attempt: r.attempt } : {}),
          ...(r.maxAttempts ? { maxAttempts: r.maxAttempts } : {}),
          ...(r.workspace ? { workspace: r.workspace } : {}),
          ...(r.workspaceDir ? { workspaceDir: r.workspaceDir } : {}),
          ...(r.exitCode !== null && r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
          ...(r.route ? { route: r.route } : {}),
          ...(r.commits?.length ? { commits: r.commits } : {}),
          ...(j?.picked ? { picked: j.picked } : {}),
          ...(j?.merged.length ? { mergedBranches: j.merged } : {}),
          ...(j?.conflicts.length ? { conflicts: j.conflicts } : {}),
          ...(r.resumes ? { resumes: r.resumes } : {}),
          ...(r.resumes || r.lastModelError ? { maxResumes: maxResumes() } : {}),
          ...(r.resumeAt ? { resumeAt: r.resumeAt } : {}),
          ...(r.lastModelError ? { lastModelError: r.lastModelError } : {}),
          ...(r.status !== "running" && r.conversationId !== null ? { resumable: true } : {}),
          ...(r.isolation ? { isolation: r.isolation } : {}),
          ...(r.lane ? { lane: r.lane } : {}),
          ...(r.pr ? { pr: r.pr } : {}),
          ...(r.reviewRounds ? { reviewRounds: r.reviewRounds } : {}),
          ...(r.pr?.rounds?.length && r.pr.rounds.at(-1)?.verdict === "changes" ? { reviewRequested: true } : {}),
        }];
      })),
      inbox: doc.inbox,
      ...(Object.keys(doc.lanes ?? {}).length ? { lanes: doc.lanes } : {}),
      ...(doc.notes?.length ? { notes: doc.notes } : {}),
      ...(doc.finishedAt ? { finishedAt: doc.finishedAt } : {}),
      ...(doc.previousStatus ? { previousStatus: doc.previousStatus } : {}),
    };
  };

  const resolveInboxItem = async (name: string, id: string): Promise<boolean> => {
    const doc = await readRun(name);
    if (!doc?.inbox.some((i) => i.id === id && !i.resolved)) return false;
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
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
      const graphForGit = await readGraph(name);
      if (graphForGit) {
        if (legacyHostTests()) {
          // Historical test mode: plain folders without git, no containers, no setup.
          const git = await legacyRequireGit(graphForGit, projectDir);
          if (!git.ok) return git;
        } else {
          const setup = await setupGraph({ graph: graphForGit, projectDir, dataDir, gitRunner, podmanRunner });
          if (!setup.ok) return { ok: false, error: setup.error };
          const baseRef = await gitRunner(["symbolic-ref", "--quiet", "--short", "HEAD"], projectDir);
          const baseHead = await gitRunner(["rev-parse", "HEAD"], projectDir);
          await harness.commit(async (tx) => {
            const d = await runDoc(tx, name);
            d.graphBranch = setup.branch;
            d.baseCommit = baseHead.ok ? baseHead.stdout.trim() : setup.head;
            d.baseBranch = d.baseBranch ?? (baseRef.ok ? baseRef.stdout.trim() || "HEAD" : "HEAD");
            d.notes = [...new Set([...(d.notes ?? []), ...setup.notes])];
          }, ctx);
          await prepareBranchForks(name, graphForGit).catch((e) => {
            harness.commit(async (tx) => {
              const d = await runDoc(tx, name);
              d.notes = [...new Set([...(d.notes ?? []), (e as Error).message])];
            }, ctx).catch(() => {});
          });
          // Reattach surviving containers by label at every run start.
          for (const c of await listGraphviewContainers(podmanRunner).catch(() => [])) {
            if (c.labels["graphview.graph"] !== name || c.labels["graphview.server"] !== (opts.serverId ?? "graphview")) continue;
            const lane = c.labels["graphview.lane"];
            if (lane && !laneHandles.has(laneKey(name, lane))) {
              const handle = await attachLaneContainer(c.name, podmanRunner).catch(() => null);
              if (handle) laneHandles.set(laneKey(name, lane), handle);
            }
          }
        }
      }
      const doc = await readRun(name);
      if (doc?.runTaskId && (await taskState(doc.runTaskId)) === "live") return { ok: true };
      const graph = await readGraph(name);
      const stale = graph ? Object.keys(doc?.nodes ?? {}).filter((id) => !graph.nodes.some((n) => n.id === id)) : [];
      if (stale.length) await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        for (const id of stale) delete d.nodes[id];
      }, ctx);
      await createRunTask(name);
      return { ok: true };
    },

    async pauseRun(name) {
      const doc = await readRun(name);
      if (!doc || doc.status !== "running") return { ok: false, error: doc ? "the graph is not running" : "no such run" };
      const running = Object.entries(doc.nodes).filter(([, r]) => r.status === "running");
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.status = "paused";
        for (const [id, r] of running) {
          d.nodes[id].status = "waiting"; // resume re-runs them in the same conversation
          d.nodes[id].submitted = false;
          d.nodes[id].resumeAt = null;
          markSuperseded(name, id, r.seq);
          // A fresh requestId/notify key: pi-durable keys a submission once, and the old key already settled on abort.
          d.nodes[id].seq = r.seq + 1;
          d.nodes[id].notifyKey = `node.${id}.${r.seq + 1}`;
          if (r.kind === "command") d.nodes[id].conversationId = null;
          else d.nodes[id].resumeNote = "[Graphview] The run was paused and has resumed. Continue where you left off, keep your existing work intact and finish with submit_output.";
        }
        d.inbox = d.inbox.map((i) => (running.some(([id]) => id === i.node) && !i.resolved ? { ...i, resolved: true } : i));
      }, ctx);
      for (const [, r] of running) await abortConversation(r);
      if (doc.runTaskId) await harness.abortTask(doc.runTaskId as never, ctx).catch(() => {});
      // Command tasks are owned by the run task; abort them explicitly too and wait for their process groups.
      for (const [, r] of running) await abortCommand(r);
      // Aborted tool tasks may have died holding the graph's command lock; hand it to the live tasks.
      await lockFor(name).reconcile(ctx);
      return { ok: true };
    },

    async runView(name) { return toView(await readRun(name)); },

    async watchRun(name, listener) {
      const w = await harness.watchDoc(RunDoc, name, ctx);
      if (!w) { listener(null); return () => Promise.resolve(); }
      listener(toView(normalizeRunDoc(w.value as RunDocState, projectDir)));
      w.start(async (call: { kind: string; value?: RunDocState }) => {
        if (call.kind === "value" && call.value) listener(toView(normalizeRunDoc(call.value, projectDir)));
      });
      return () => w.stop().then(() => {});
    },

    async answerQuestion(name, node, taskId, answer) {
      const doc = await readRun(name);
      const item = doc?.inbox.find((i) => i.id === `ask-${taskId}` && i.node === node && !i.resolved);
      if (!item) return false;
      // A constrained question must be answered with one of its options: an arbitrary
      // string must never be silently treated as a valid branch choice.
      if (item.options && !item.options.includes(answer)) return false;
      await resolveInboxItem(name, item.id);
      await harness.signal(taskId as never, AskAnswer, `ask.${taskId}`, { text: answer }, ctx);
      return true;
    },

    async decideHeld(name, node, taskId, allow) {
      const doc = await readRun(name);
      const item = doc?.inbox.find((i) => i.id === `held-${taskId}` && i.node === node && !i.resolved);
      if (!item) return false;
      await resolveInboxItem(name, item.id);
      await harness.signal(taskId as never, GateDecision, `held.${taskId}`, { allow }, ctx);
      return true;
    },

    async retryNode(name, node, opts) {
      const doc = await readRun(name);
      const rec = doc?.nodes[node];
      if (!doc || !rec || rec.status === "running") return { ok: false, error: `node "${node}" cannot be retried now` };
      // Stop the old attempt (including its parked tools) before the scheduler can start a new one.
      await abortConversation(rec);
      await abortCommand(rec);
      markSuperseded(name, node, rec.seq);
      const notes = rec.kind === "command" ? null : repairNotes(rec.failure ?? "");
      const graph = await readGraph(name);
      // Re-evaluate routing when a condition's parent is retried after finishing: reset the condition and
      // undecided downstream work (skipped/waiting only); never touch done or running nodes.
      if (graph && (rec.status === "done" || rec.status === "failed") && conditionOf(graph, node)) {
        const snap = await readRun(name);
        const statuses: Statuses = Object.fromEntries(graph.nodes.map((n) => [n.id, snap?.nodes[n.id]?.status ?? "waiting"]));
        const routes: Record<string, string | undefined> = Object.fromEntries(graph.nodes.map((n) => [n.id, snap?.nodes[n.id]?.route ?? undefined]));
        const reset = resetRoutingDownstream({ graph, statuses, routes, parentId: node });
        if (reset.length) await harness.commit(async (tx) => {
          const d = await runDoc(tx, name);
          for (const id of reset) {
            const r = d.nodes[id];
            r.status = "waiting";
            r.route = null;
            r.submitted = false;
            r.finishedAt = null;
            r.summary = null;
            r.failure = null;
            if (id !== node) { r.conversationId = null; r.commandTaskId = null; r.exitCode = null; r.commandOutput = null; }
          }
        }, ctx);
      }
      const graphNode = graph && nodeOf(graph, node);
      const model = graphNode && graph ? await resolveModelFor(graphNode, graph) : null;
      let conv = rec.conversationId;
      if (conv !== null) {
        const idx = await harness.snapshot(NodeIndex, String(conv), ctx);
        const exists = Boolean(await harness.conversation(conv as never, ctx).catch(() => undefined));
        if (!idx || idx.graph !== name || idx.node !== node || !exists) conv = null;
      }
      if (typeof model === "string") conv = null;
      else if (conv !== null && model && rec.conversationModel !== null && rec.conversationModel !== formatModel(model)) conv = null;
      const fresh = opts?.fresh === true || !LLM_KINDS.has(rec.kind);
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const r = d.nodes[node];
        r.status = "waiting";
        r.submitted = false;
        // A retry is a new submission even in the same conversation.
        r.seq = rec.seq + 1;
        r.notifyKey = `node.${node}.${rec.seq + 1}`;
        r.conversationId = fresh ? null : conv;
        r.freshNext = fresh;
        r.resumeAt = null;
        r.resumes = 0;
        r.lastModelError = null;
        // A manual Retry grants one more attempt beyond the automatic budget.
        r.attempt = (r.attempt ?? 0) + 1;
        r.commandTaskId = null;
        r.failure = null;
        r.finishedAt = null;
        r.nextNotes = notes;
        r.resumeNote = fresh || r.kind === "command" ? null : notes;
        resolveFailItems(d, node);
        if (d.status === "attention" || d.status === "done") d.status = "running";
      }, ctx);
      await wakeRun(name);
      return { ok: true };
    },

    async nodeConversation(name, node) {
      return (await readRun(name))?.nodes[node]?.conversationId ?? null;
    },

    async sendNodeMessage(name, node, text) {
      const refuse = (reason: "unknown" | "not_running" | "question", error: string) => ({ ok: false as const, reason, error });
      const graph = await readGraph(name);
      if (!graph || !nodeOf(graph, node)) return refuse("unknown", `no such node "${node}"`);
      const doc = await readRun(name);
      const rec = doc?.nodes[node];
      if (!doc || !rec || rec.status !== "running") return refuse("not_running", "node is not running");
      if (rec.conversationId === null || !rec.submitted) return refuse("not_running", "node is not running");
      if (doc.inbox.some((i) => i.node === node && i.kind === "question" && !i.resolved)) {
        return refuse("question", "the node has an open question: answer it instead");
      }
      const conv = await harness.conversation(rec.conversationId as never, ctx).catch(() => undefined);
      if (!conv) return refuse("not_running", "node is not running");
      let submission;
      try {
        // A steer, and never a run of its own: no requestId/notify, so the first message's `node.<id>.<seq>` keys stay
        // the only way the run task hears about this node. An idle conversation (the node just finished) rejects.
        submission = await conv.submit({
          type: "input",
          content: `${STEER_PREFIX}${text}`,
          whenBusy: "steer",
          whenIdle: "reject",
          entry: { kind: USER_WITH_IMAGES, data: { q: randomUUID() } },
        }, ctx);
      } catch (e) {
        if (e instanceof ConversationIdle) return refuse("not_running", "node is not running");
        throw e;
      }
      // The node may have completed, been paused or been retried while the message was admitted: take it back if it is still queued.
      const after = (await readRun(name))?.nodes[node];
      if (!after || after.status !== "running" || after.conversationId !== rec.conversationId) {
        await harness.abortSubmission(submission.id, ctx, conv.id).catch(() => {});
        return refuse("not_running", "node is not running");
      }
      return { ok: true };
    },

    async forgetGraph(name) {
      const doc = await readRun(name);
      if (doc) {
        // Scheduler first, so it cannot start another node while the sessions are stopped.
        if (doc.runTaskId) await harness.abortTask(doc.runTaskId as never, ctx).catch(() => {});
        for (const rec of Object.values(doc.nodes)) { await abortConversation(rec); await abortCommand(rec); }
        const hasLock = (await harness.snapshot(LockDoc, name, ctx)) !== undefined;
        await harness.commit(async (tx) => {
          for (const rec of Object.values(doc.nodes)) {
            if (rec.conversationId !== null) await tx.retireDoc(NodeIndex, String(rec.conversationId));
          }
          await tx.retireDoc(RunDoc, name);
          if (hasLock) await tx.retireDoc(LockDoc, name);
        }, ctx);
      }
      if (legacyHostTests()) await removeLegacyWorktrees(name, doc?.forks ?? {}, projectDir, worktreeRoot);
      else await removeGraphLanes(dataDir, projectDir, name);
      await removeGraphWorktrees(name, doc?.forks ?? {}, projectDir, worktreeRoot);
      for (const [key, handle] of [...laneHandles]) {
        if (laneKeyGraph(key) === name) { await handle.remove().catch(() => {}); laneHandles.delete(key); }
      }
      locks.delete(name);
    },

    async finishGraph(name, force) {
      const doc = await readRun(name);
      if (!doc) return { ok: false, error: `no such run "${name}"` };
      if (doc.status === "finished") return { ok: false, error: "the graph is already finished" };
      if (!force) {
        const guard = await detectUnsavedWork({
          dataDir, projectDir, graph: name,
          baseBranch: doc.baseBranch ?? "main",
          graphBranch: `gv/${name}/main`,
          runner: gitRunner,
        });
        if (!guard.ok) return { ok: false, error: "cannot finish: there is unsaved work", unsaved: guard.unsaved };
      }
      if (doc.status === "running") await this.pauseRun(name);
      const current = await readRun(name);
      const previous: GraphStatus = current?.status ?? doc.status;
      await removeGraphContainers(name);
      await removeGraphLanes(dataDir, projectDir, name);
      await deleteGraphBranches({ hostRepo: projectDir, graph: name, runner: gitRunner }).catch(() => {});
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.status = "finished";
        d.finishedAt = new Date().toISOString();
        d.previousStatus = previous;
        d.lanes = {};
      }, ctx);
      return { ok: true, previousStatus: previous };
    },

    async resetRun(name, force) {
      const doc = await readRun(name);
      if (!doc) return { ok: false, error: `no such run "${name}"` };
      if (doc.status === "running") return { ok: false, error: "cannot reset while the run is still running; pause it first" };
      if (!force) {
        const guard = await detectUnsavedWork({
          dataDir, projectDir, graph: name,
          baseBranch: doc.baseBranch ?? "main",
          graphBranch: `gv/${name}/main`,
          runner: gitRunner,
        });
        if (!guard.ok) return { ok: false, error: "cannot reset: there is unsaved work", unsaved: guard.unsaved };
      }
      const previous: GraphStatus = doc.status;
      await removeGraphContainers(name);
      await removeGraphLanes(dataDir, projectDir, name);
      await deleteGraphBranches({ hostRepo: projectDir, graph: name, runner: gitRunner }).catch(() => {});
      // Retire RunDoc/NodeIndex/LockDoc but KEEP graph.json and Architect conversation (like forgetGraph).
      const docForRetire = await readRun(name);
      if (docForRetire) {
        for (const rec of Object.values(docForRetire.nodes)) { await abortConversation(rec); await abortCommand(rec); }
        const hasLock = (await harness.snapshot(LockDoc, name, ctx)) !== undefined;
        await harness.commit(async (tx) => {
          for (const rec of Object.values(docForRetire.nodes)) {
            if (rec.conversationId !== null) await tx.retireDoc(NodeIndex, String(rec.conversationId));
          }
          await tx.retireDoc(RunDoc, name);
          if (hasLock) await tx.retireDoc(LockDoc, name);
        }, ctx);
      }
      return { ok: true, previousStatus: previous };
    },

    async reopenGraph(name) {
      const doc = await readRun(name);
      if (!doc || doc.status !== "finished") return { ok: false, error: doc ? "the graph is not finished" : `no such run "${name}"` };
      const status: GraphStatus = doc.previousStatus ?? "paused";
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.status = status === "running" ? "paused" : status;
        d.finishedAt = null;
        d.previousStatus = null;
      }, ctx);
      return { ok: true, status: status === "running" ? "paused" : status };
    },

    async containers(name) {
      const doc = await readRun(name);
      if (!doc) return null;
      const out: LaneInspection[] = [];
      for (const [lane, info] of Object.entries(doc.lanes ?? {})) {
        if (!info?.container) continue;
        const handle = laneHandles.get(laneKey(name, lane)) ?? await attachLaneContainer(info.container, podmanRunner).catch(() => null);
        if (!handle) continue;
        const inspection = await handle.inspect().catch(() => null);
        if (inspection) out.push({ ...inspection, node: info.node ?? undefined });
      }
      return out;
    },

    async container(name, lane) {
      return (await this.containers(name))?.find((c) => c.labels["graphview.lane"] === lane) ?? null;
    },

    async reapContainers() {
      const graphs: string[] = [];
      try {
        for (const d of await readdir(join(projectDir, ".graph"), { withFileTypes: true }))
          if (d.isDirectory()) graphs.push(d.name);
      } catch { /* no graphs yet */ }
      const removed = await reapStaleContainers({ liveGraphs: graphs, serverId: opts.serverId ?? "graphview", runner: podmanRunner });
      for (const [key, handle] of [...laneHandles]) if (removed.includes(handle.name)) laneHandles.delete(key);
      return removed;
    },

    async close() {
      for (const timer of resumeTimers.values()) clearTimeout(timer);
      resumeTimers.clear();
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
      // Startup: reap this server's orphaned containers, then reattach the live ones by label.
      if (!legacyHostTests()) {
        await this.reapContainers();
        for (const c of await listGraphviewContainers(podmanRunner).catch(() => [])) {
          if (c.labels["graphview.server"] !== (opts.serverId ?? "graphview")) continue;
          const lane = c.labels["graphview.lane"];
          const graphLabel = c.labels["graphview.graph"];
          if (lane && graphLabel && !laneHandles.has(laneKey(graphLabel, lane))) {
            const handle = await attachLaneContainer(c.name, podmanRunner).catch(() => null);
            if (handle) laneHandles.set(laneKey(graphLabel, lane), handle);
          }
        }
      }
      for (const d of dirs.filter((x) => x.isDirectory())) {
        const name = d.name;
        const doc = await readRun(name);
        const graph = await readGraph(name);
        if (doc) {
          // Durable migration (startup, before resume): write the normalized defaults into every stored run doc,
          // including docs whose nodes are all done. Commits that mutate docs also guard the fields they touch.
          await harness.commit(async (tx) => { await runDoc(tx, name); }, ctx);
        }
        if (doc && graph) {
          const stale = Object.keys(doc.nodes).filter((id) => !graph.nodes.some((n) => n.id === id));
          if (stale.length) await harness.commit(async (tx) => {
            const x = await runDoc(tx, name);
            for (const id of stale) delete x.nodes[id];
          }, ctx);
        }
        if (!doc || doc.status !== "running") {
          if (doc) await lockFor(name).reconcile(ctx);
          continue;
        }
        await armResumes(name);
        for (const [id, rec] of Object.entries(doc.nodes)) {
          if (rec.status === "running" && !rec.submitted && !rec.resumeAt && rec.kind !== "command") await startNodeSubmission(name, id, doc.runTaskId ?? 0);
        }
        await lockFor(name).reconcile(ctx);
      }
    },
  };

  return {
    nodeExtension, runTask, commandTask, api,
    runArchitectShell: (command, timeoutMs, signal, onOutput) => runShell(command, timeoutMs, signal, projectDir, undefined, onOutput),
  };
}
