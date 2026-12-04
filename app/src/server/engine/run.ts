// Running a graph: one durable Pi Durable task per graph ("gv.run"). Node statuses, the command-lock queue and
// the inbox are session document families of the same SQLite file, so a restart resumes the schedule.
// Agents share durable lane clones along sequential paths. Only milestones deliver the graph to its base.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  CompactionTask, ConversationIdle, defineDocFamily, defineExtension, defineSignal, defineTask, defineTool, hook,
  type Extension, type Harness, type Task, ROOT_CONVERSATION_ID, LiveDoc, SubmissionSettled, ToolTask,
} from "@earendil-works/pi-durable";
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import picomatch from "picomatch";
import { runSettings } from "./settings.ts";
import { backEdges, effectiveIsolation, loadGraph, loopBody, nodeKind, normalizePath, pathProblem, withoutBackEdges } from "../../shared/validate.ts";
import type { Graph, GraphEdge, GraphNode, NodeKind, NodeMount } from "../../shared/types.ts";
import type { ArchitectAction, GraphPrInfo, GraphStatus, LaneInfo, LiveRunState, NodeStatus } from "../../shared/runstate.ts";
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
import { branchRoots, branchChanges, emptyJoinState, groupForJoin, joinInstructions, joinSummary, mergeBranch, pickerFirstMessage, resolverFirstMessage, type JoinState } from "./join.ts";
import { graphPrInstructions, graphPrMessage, reviewSnapshot, type ReviewSnapshot } from "./milestone.ts";
import { addWorktree, gitInfo, removeWorktree, snapshot } from "./worktree.ts";
import { reopenSkipped, routeNames, routeInstructions, routingPass } from "./condition.ts";
import {
  attachLaneClone, commitAll, deleteGraphBranches, fetchToHost,
  mergeInLane, mergeIntoTarget, stashLane, syncRemoteBranch, systemGitRunner, type GitRunner,
} from "./gitflow.ts";
import { detectUnsavedWork, type UnsavedItem } from "./finish-guard.ts";
import {
  createPr, detectGitHub, findGraphPr, mergePr, pushBranch, systemGhRunner, waitForMergeability, type GraphPullRequest, type GhRunner,
} from "./github.ts";
import {
  attachLaneContainer, cachedPodman, detectPodman, ensureImage, laneContainerName, laneContainerStatus, listGraphviewContainers,
  reapStaleContainers, startLaneContainer, systemPodmanRunner, type CliRunner, type LaneHandle, type LaneInspection,
} from "./podman.ts";
import {
  getNodeFileRoots, nodeEditFile, nodeReadFile, nodeWriteFile, setNodeFileRoots,
} from "./confined.ts";
import { projectId } from "./paths.ts";
import { raise, type RaiseKind } from "./raise.ts";
import { analyzeLanes } from "../../shared/lanes.ts";
import { fakeGh as fakeGhFactory, fakePodman as fakePodmanFactory } from "../testing/fakeruntime.ts";

const LLM_KINDS = new Set<NodeKind>(["agent", "join", "milestone", "condition"]);

/** Backoff for transient model errors, in ms (global run setting `resumeDelaysMs`, read when used); its length is the number of resumes. Tests shrink these via GV_RESUME_DELAYS_MS. */
const resumeDelays = (): readonly number[] => {
  if (testMode() && process.env.GV_RESUME_DELAYS_MS) {
    try {
      const v = JSON.parse(process.env.GV_RESUME_DELAYS_MS);
      if (Array.isArray(v) && v.length && v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return v;
    } catch { /* fall back to production delays */ }
  }
  return runSettings().resumeDelaysMs;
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
export const PickDone = defineSignal({ name: "gv.pick-done", version: 1, schema: obj({ branch: str(), changed: arr(str()), conflicts: arr(str()) }) });
/** Runtime isolation settings. Tests set a provider directly; the server sets it from SettingsService. */
export interface IsolationRuntimeSettings { prBackend: "auto" | "github" | "local" }
let settingsProvider: () => IsolationRuntimeSettings = () => ({ prBackend: "auto" });
export function setIsolationSettingsProvider(fn: () => IsolationRuntimeSettings): void { settingsProvider = fn; }
const isolationSettings = (): IsolationRuntimeSettings => ({ prBackend: settingsProvider().prBackend });

/** Doc values use null, not undefined: Pi Durable stores strict JSON. */
export type NodeRunRec = {
  status: NodeStatus;
  conversationId: number | null;
  /** First input admitted for this conversation; independent of the current attempt. */
  conversationStarted: boolean;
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
  /** Transient model-error resumes used by the current attempt; reset by recordFailure/retry. */
  resumes: number;
  /** ISO due time of a pending automatic resume; null while none is pending. */
  resumeAt: string | null;
  /** Text of the last transient model error. */
  lastModelError: string | null;
  /** Model ref the conversation was created with; null on old records (treated as unknown, so resume). */
  conversationModel: string | null;
  /** A condition's choice, recorded by its tool before the scheduler consumes it. */
  route: string | null;
  routeReason: string | null;
  loopPasses: Record<string, number>;
  /** A raised back edge is counted but its reset waits for Retry. */
  loopPending: boolean;
  /** Last pass handoff and durable compaction task for a node awaiting a loop re-prompt. */
  loopNote: string | null;
  loopCompactionId: number | null;
  checkFailures: number;
  /** Continuation message queued for the next submission into the same conversation. */
  resumeNote: string | null;
  /** Start the next submission in a brand-new conversation (context overflow, missing/changed model, fresh Retry). */
  freshNext: boolean;
  // --- lane/container isolation (all additive, null on legacy records) ---
  /** Effective isolation chosen for the current node start. */
  isolation: "container" | "host";
  /** Lane id from analyzeLanes; null for old test-mode host nodes. */
  lane: string | null;
  /** Checked-out lane branch (old runs may still use the old node branch name). */
  branch: string | null;
  /** Whether incoming tips were integrated before work began. Old active lanes already passed this step. */
  inputsMerged: boolean;
  /** The exact patch shown to the visible milestone conversation. */
  reviewSnapshot: ReviewSnapshot | null;
  /** Feedback from a raise, keyed by patch; not a pending verdict or signal. */
  rejectedReview: { diffKey: string; details: string } | null;
};


export type InboxRec = {
  id: string;
  kind: "question" | "held" | "failed" | "raise";
  node: string;
  conversationId: number;
  taskId: number | null;
  text: string;
  reason?: string;
  /** ask_user options, when the caller supplied them. Exposed on the inbox item for the picker UI. */
  options?: string[];
  resolved: boolean;
  /** Raise items: "architect" while its background turn handles it, "user" once the user must act. Absent: not routed. */
  to?: "architect" | "user";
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
  graphStart: string | null;
  graphPr: GraphPrInfo | null;
  /** Finish/Reopen bookkeeping. */
  finishedAt: string | null;
  previousStatus: GraphStatus | null;
  /** Action log of the Architect's run-control tools, oldest first (capped). */
  actions: ArchitectAction[];
};

export const RunDoc = defineDocFamily<RunDocState, string>({
  kind: "gv.run", version: 1, scope: "session", family: true,
  initial: () => ({ runTaskId: null, status: "paused" as const, pokeSeq: 0, nodes: {}, inbox: [], forks: {}, joins: {}, pendingJoins: [], cleanedJoins: [], lanes: {}, notes: [], graphBranch: null, baseBranch: null, baseCommit: null, graphStart: null, graphPr: null, finishedAt: null, previousStatus: null, actions: [] }),
  checkpointWhen: () => false,
});

const NODE_KINDS = new Set<NodeKind>(["agent", "join", "milestone", "condition"]);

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
    conversationStarted: r.conversationStarted ?? (r.conversationId != null),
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
    maxAttempts: r.maxAttempts ?? runSettings().maxAttempts,
    exitCode: r.exitCode ?? null,
    commandTaskId: r.commandTaskId ?? null,
    resumes: r.resumes ?? 0,
    resumeAt: r.resumeAt ?? null,
    lastModelError: r.lastModelError ?? null,
    conversationModel: r.conversationModel ?? null,
    resumeNote: r.resumeNote ?? null,
    freshNext: r.freshNext ?? false,
    routeReason: r.routeReason ?? null,
    loopPasses: r.loopPasses ?? {},
    loopPending: r.loopPending ?? false,
    loopNote: r.loopNote ?? null,
    loopCompactionId: r.loopCompactionId ?? null,
    checkFailures: r.checkFailures ?? 0,
    isolation: r.isolation ?? "host",
    lane: r.lane ?? null,
    branch: r.branch ?? null,
    inputsMerged: r.inputsMerged ?? Boolean(r.branch),
    reviewSnapshot: r.reviewSnapshot ?? null,
    rejectedReview: r.rejectedReview ?? null,
    route: kind === "condition" ? r.route ?? null : null,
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
    graphStart: doc.graphStart ?? null,
    graphPr: doc.graphPr ?? null,
    finishedAt: doc.finishedAt ?? null,
    previousStatus: doc.previousStatus ?? null,
    actions: doc.actions ?? [],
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

export function nodePrompt(node: GraphNode, workspaceDir?: string): string {
  const kind = nodeKind(node);
  const container = nodeIsolation(node) === "container";
  const base = baseNodePrompt(node, workspaceDir, container);
  if (kind === "join") return joinInstructions(node, base);
  if (kind === "milestone") return graphPrInstructions(base);
  if (kind === "condition") return [node.prompt, routeInstructions(node)].filter(Boolean).join("\n\n");
  return base;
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
  /**
   * A node was raised (held). The owner of the graph's Architect queues a hidden system turn to it and returns a handle
   * whose `done` resolves when that turn has ended; `false` when the graph has no Architect (the user handles the raise).
   */
  onRaise?: (event: RaiseEvent) => Promise<false | { done: Promise<unknown> }>;
}

/** What the Architect is told about a raise. */
export interface RaiseEvent {
  graph: string;
  node: string;
  nodeTitle: string;
  kind: RaiseKind;
  details: string;
  /** The inbox item of the raise. */
  itemId: string;
}

/** An action of the Architect to record and announce. */
export type ActionInput = Omit<ArchitectAction, "id" | "time">;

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
  /** Architect: a complete graph.json was just written by edit_graph. Cancels running nodes that were deleted and schedules new ones. */
  syncGraph(name: string): Promise<{ removed: string[]; added: string[] }>;
  /** Architect: let a held (or needs-user) node continue in its own conversation. Refused for any other status. */
  releaseNode(name: string, node: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Architect: tell the user. Hands the node's raise items to the user and adds a needs-you notice. */
  notifyUser(name: string, node: string | null, message: string): Promise<{ ok: true; node: string } | { ok: false; error: string }>;
  /** Append an entry to the action log and emit it to action listeners. */
  recordAction(name: string, action: ActionInput): Promise<ArchitectAction>;
  /** Live action events of one graph (in-memory; the log itself is durable in the run state). */
  watchActions(name: string, listener: (action: ArchitectAction) => void): () => void;
  /** Queue hidden Architect turns for raises that have not been routed yet. Normally automatic. */
  dispatchRaises(name: string): Promise<void>;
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
    ok: true; previousStatus: GraphStatus; warning?: string;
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
    ok: true; previousStatus: GraphStatus; warning?: string;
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
  api: RunApi;
} {
  const { projectDir } = opts;
  const worktreeRoot = opts.worktreeRoot;
  const dataDir = opts.dataDir ?? worktreeRoot.replace(/[\\/]worktrees$/, "");
  const gitRunner = opts.gitRunner ?? systemGitRunner;
  const ghRunner = opts.ghRunner ?? (testMode() && process.env.GV_TEST_FAKE_GH === "1" ? testFakeGh().runner : systemGhRunner);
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
  /** graph.json with the removed fields (parallelCap, maxAttempts, review, milestone.approve/scope) silently dropped. */
  const readGraph = async (name: string): Promise<Graph | null> => {
    const raw = await readJson<unknown>(graphJsonPath(name));
    return raw ? loadGraph(raw).graph : null;
  };
  /** Why a graph must not be started or resumed (legacy features), or undefined. */
  const unrunnableReason = async (name: string): Promise<string | undefined> => {
    const raw = await readJson<unknown>(graphJsonPath(name));
    if (!raw) return undefined;
    const loaded = loadGraph(raw);
    if (loaded.legacy) return loaded.legacy;
    return undefined;
  };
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
      for (const key of ["pr", "reviewRounds", "autoCommitSha", "laneTarget", "pendingCommit", "commitRecords", "commits", "commandOutput"])
        if (key in doc.nodes[id]) delete (doc.nodes[id] as any)[key];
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

  /** Terminal failures still go to the shared inbox. A failed condition has no live route. */
  function failNode(state: RunDocState, nodeId: string, why: string): void {
    raise(state, nodeId, "node-failed", why);
    const rec = state.nodes[nodeId];
    rec.status = "failed";
    rec.finishedAt = new Date().toISOString();
  }

  const retryableKinds = new Set<NodeKind>(["agent", "join", "condition"]);
  const finishTool = (kind: NodeKind) => kind === "condition" ? "submit_route" : "submit_output";
  const repairNotes = (why: string, kind: NodeKind) =>
    `Your previous attempt failed${why ? `: ${why}` : ""}. ` + (kind === "condition"
      ? "Review your inputs and call submit_route again."
      : "Inspect the files you already wrote in the project folder, repair them, then call submit_output again.");

  function recordFailure(d: RunDocState, nodeId: string, why: string): void {
    const r = d.nodes[nodeId];
    if (!r || r.status !== "running") return;
    r.maxAttempts = runSettings().maxAttempts;
    r.resumeAt = null;
    if (r.attempt >= r.maxAttempts) {
      raise(d, nodeId, "max-attempts", `Attempt ${r.attempt} reached the limit (${r.maxAttempts}). ${why}`);
      r.status = "needs-user";
      r.finishedAt = new Date().toISOString();
    } else if (retryableKinds.has(r.kind)) {
      r.attempt += 1;
      r.status = "waiting";
      r.failure = why;
      r.nextNotes = repairNotes(why, r.kind);
      r.submitted = false;
      r.freshNext = r.conversationId === null || /context (?:window|length)|maximum context length|prompt is too long/i.test(why);
      r.resumes = 0;
      r.resumeNote = null;
      resolveFailItems(d, nodeId);
    } else failNode(d, nodeId, why);
  }

  /** Count check failures independently. The next submission is a continuation of the same attempt. */
  async function recordCheckFailure(name: string, nodeId: string, seq: number, why: string, forceHold = false): Promise<void> {
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      const r = d.nodes[nodeId];
      if (r?.status !== "running" || r.seq !== seq || isSuperseded(name, nodeId, seq)) return;
      r.checkFailures += 1;
      r.nextNotes = `The output check failed. Repair the problem and call submit_output again.\n${why}`;
      if (forceHold || r.checkFailures % runSettings().raiseAfter === 0) raise(d, nodeId, "check-failed", why);
      else if (r.conversationId !== null) {
        r.status = "waiting";
        r.submitted = false;
        r.failure = why;
      }
    }, ctx);
    await wakeRun(name);
  }

  /** A finished or re-run node must not leave its old failure card in the user's inbox. */
  const resolveFailItems = (doc: RunDocState, nodeId: string): void => {
    for (const i of doc.inbox) if (i.node === nodeId && (i.kind === "failed" || i.kind === "raise") && !i.resolved) i.resolved = true;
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
    await dispatchRaises(name).catch(() => {}); // a raise goes to the Architect before anything else happens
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

  /** Run bash in its own process group; abort/timeout kills the whole group, TERM then KILL. */
  const runShell = (command: string, timeoutMs: number, signal?: AbortSignal, cwd = projectDir,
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

  const graphBranchOf = (name: string) => `gv/${name}/main`;
  const headRef = (branch: string) => `refs/heads/${branch}`;
  const tip = async (ref: string, cwd = projectDir) => {
    const out = await gitRunner(["rev-parse", "--verify", `${ref}^{commit}`], cwd);
    return out.ok ? out.stdout.trim() : null;
  };
  const contains = async (ancestor: string, head: string, cwd = projectDir) =>
    (await gitRunner(["merge-base", "--is-ancestor", ancestor, head], cwd)).ok;

  // ---- Architect hand-off: raises, action log ---------------------------------------------

  const actionListeners = new Map<string, Set<(a: ArchitectAction) => void>>();
  const MAX_ACTIONS = 200;

  async function recordAction(name: string, input: ActionInput): Promise<ArchitectAction> {
    const action: ArchitectAction = { id: randomUUID(), time: new Date().toISOString(), ...input };
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      d.actions = [...d.actions, action].slice(-MAX_ACTIONS);
    }, ctx);
    for (const listener of [...(actionListeners.get(name) ?? [])]) {
      try { listener(action); } catch { /* a broken listener must not stop the action */ }
    }
    return action;
  }

  /** The Architect's turn ended (or it was lost): a raise it did not resolve goes to the user. */
  async function handBack(name: string, itemId: string, why: string): Promise<void> {
    const handed = await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      const item = d.inbox.find((i) => i.id === itemId);
      if (!item || item.resolved || item.to !== "architect") return null;
      item.to = "user";
      return { node: item.node, reason: item.reason ?? "raise", text: item.text };
    }, ctx);
    if (handed) await recordAction(name, {
      tool: "notify_user", title: `Needs you: ${handed.node} (${handed.reason})`, reasoning: why, details: handed.text,
    });
  }

  /** Route every raise that nobody handles yet to the Architect's background turn (once per inbox item). */
  async function dispatchRaises(name: string): Promise<void> {
    if (!opts.onRaise) return;
    const doc = await readRun(name);
    if (!doc || doc.status === "finished") return;
    const pending = doc.inbox.filter((i) => i.kind === "raise" && !i.resolved && i.to === undefined && i.reason !== "architect-notice");
    for (const item of pending) {
      const claimed = await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const live = d.inbox.find((i) => i.id === item.id);
        if (!live || live.resolved || live.to !== undefined) return false;
        live.to = "architect";
        return true;
      }, ctx);
      if (!claimed) continue;
      const graph = await readGraph(name);
      const handle = await opts.onRaise({
        graph: name, node: item.node, nodeTitle: (graph && nodeOf(graph, item.node)?.title) || item.node,
        kind: (item.reason ?? "node-failed") as RaiseKind, details: item.text, itemId: item.id,
      }).catch(() => false as const);
      if (handle === false) {
        await harness.commit(async (tx) => {
          const live = (await runDoc(tx, name)).inbox.find((i) => i.id === item.id);
          if (live && live.to === "architect") live.to = "user";
        }, ctx);
        continue;
      }
      void handle.done.catch(() => {}).then(() => handBack(name, item.id, "The Architect's turn ended without resolving this.")).catch(() => {});
    }
  }

  async function raiseNode(name: string, nodeId: string, kind: RaiseKind, details: string, seq: number, rejectedReview?: NodeRunRec["rejectedReview"]) {
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      const rec = d.nodes[nodeId];
      if (rec?.status !== "running" || rec.seq !== seq || isSuperseded(name, nodeId, seq)) return;
      if (rejectedReview) rec.rejectedReview = rejectedReview;
      raise(d, nodeId, kind, details);
    }, ctx);
    await wakeRun(name);
  }

  /** Serialize mutations to a shared host ref, without serializing the nodes' work or checks. */
  const gitUpdates = new Map<string, Promise<unknown>>();
  async function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (gitUpdates.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    gitUpdates.set(key, next);
    try { return await next; }
    finally { if (gitUpdates.get(key) === next) gitUpdates.delete(key); }
  }

  function incomingHeads(graph: Graph, id: string, doc: RunDocState): string[] {
    return [...new Set(withoutBackEdges(graph).edges.filter((e) => e.to === id).flatMap((e) => {
      const parent = doc.nodes[e.from];
      return parent?.status === "done" && (e.route === undefined || e.route === parent.route) && parent.branch
        ? [headRef(parent.branch)] : [];
    }))];
  }

  /** Container recovery is independent of Git; never prepare/reset a clone to recover a container. */
  async function ensureLaneRunning(name: string, graph: Graph, lane: string, dir: string): Promise<LaneHandle> {
    return serialize(`container:${laneKey(name, lane)}`, async () => {
      const containerName = laneContainerName(shortHash, name, lane);
      const status = await laneContainerStatus(containerName, podmanRunner);
      let restartError: string | undefined;
      let handle = status === null ? null : laneHandles.get(laneKey(name, lane)) ?? await attachLaneContainer(containerName, podmanRunner);
      if (handle && status !== "running") {
        try { await handle.start(); }
        catch (err) { restartError = (err as Error).message; await handle.remove(); handle = null; }
      }
      if (!handle) {
        const image = await ensureImage({ projectDir, bundledDockerfile, dataDir, runner: podmanRunner });
        if (!image.ok) throw new Error(image.error);
        const envFile = join(projectDir, ".graph", "container.env");
        await ensureEnvFileIgnored();
        const started = await startLaneContainer({
          name: containerName, image: image.tag, laneDir: dir, workdir: dir, mounts: laneMounts(graph, lane),
          ...(existsSync(envFile) ? { envFile } : {}),
          labels: { "graphview.project": shortHash, "graphview.graph": name, "graphview.lane": lane, "graphview.server": opts.serverId ?? "graphview" },
          runner: podmanRunner,
        });
        if (!started.ok) throw new Error(started.error);
        handle = started.handle;
        await harness.commit(async (tx) => {
          const d = await runDoc(tx, name);
          if (started.note) d.notes = [...d.notes, started.note];
          if (restartError) d.notes = [...d.notes, `Recreated ${containerName} after restart failed: ${restartError}`];
          if (d.lanes[lane]) d.lanes[lane].imageHash = image.hash;
        }, ctx);
      }
      laneHandles.set(laneKey(name, lane), handle);
      return handle;
    });
  }

  const priorLaneOwner = (doc: RunDocState, lane: string): NodeRunRec | undefined => doc.nodes[doc.lanes[lane]?.node ?? ""];

  async function prepareNodeLane(name: string, nodeId: string, graph: Graph, node: GraphNode): Promise<{ ok: true } | { ok: false; error: string; conflict?: boolean }> {
    if (legacyHostTests()) return { ok: true };
    const doc = (await readRun(name))!;
    const rec = doc.nodes[nodeId]!;
    const isolation = nodeIsolation(node);
    // Saved lane identity takes precedence even if the graph layout has changed since the old engine.
    const lane = rec.lane ?? analyzeLanesCache(graph).laneOf[nodeId] ?? nodeId;
    const dir = doc.lanes[lane]?.dir ?? laneDir(dataDir, projectDir, name, lane);
    const group = nodeKind(node) === "join" ? groupForJoin(spacesFor(graph, name), nodeId) : undefined;
    const parentHeads = group ? (doc.nodes[group.source]?.branch ? [headRef(doc.nodes[group.source]!.branch!)] : []) : incomingHeads(graph, nodeId, doc);
    const base = (parentHeads[0] ? await tip(parentHeads[0]) : null) ?? doc.graphStart ?? headRef(graphBranchOf(name));
    const previousOwner = priorLaneOwner(doc, lane);
    const branch = rec.branch ?? previousOwner?.branch ?? (graph.edges.some((e) => e.fork && e.to === nodeId) ? `gv/${name}/f/${nodeId}` : `gv/${name}/l/${lane}`);
    const attached = await attachLaneClone({ hostRepo: projectDir, laneDir: dir, branch, from: base, runner: gitRunner, reattach: Boolean(rec.branch || previousOwner?.branch) });
    if (!attached.ok) return attached;

    const prior = doc.lanes[lane];
    let imageHash: string | undefined;
    try {
      if (isolation === "container") {
        const image = await ensureImage({ projectDir, bundledDockerfile, dataDir, runner: podmanRunner });
        if (!image.ok) return { ok: false, error: image.error };
        imageHash = prior?.imageHash ?? image.hash;
        if (prior?.node !== nodeId && prior?.imageHash && prior.imageHash !== image.hash) {
          const handle = await attachLaneContainer(laneContainerName(shortHash, name, lane), podmanRunner);
          await handle?.remove();
          laneHandles.delete(laneKey(name, lane));
          imageHash = image.hash;
        }
      }
      const info: LaneInfo = { id: lane, dir, isolation, node: nodeId,
        ...(isolation === "container" ? { container: laneContainerName(shortHash, name, lane), imageHash } : {}) };
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.lanes = { ...d.lanes, [lane]: plain(info) };
        const r = d.nodes[nodeId]!;
        r.isolation = isolation; r.lane = lane; r.branch = branch; r.workspaceDir = dir;
      }, ctx);
      if (isolation === "container") await ensureLaneRunning(name, graph, lane, dir);
    } catch (err) { return { ok: false, error: (err as Error).message }; }

    if (!group && !rec.inputsMerged) {
      // Check ancestry before merging: an ordinary retry or resume must not touch its workspace.
      for (const ref of parentHeads) {
        const sha = await tip(ref);
        if (!sha || await contains(sha, "HEAD", dir)) continue;
        const merged = await mergeInLane(dir, ref, gitRunner);
        if (!merged.ok) return { ...merged, conflict: merged.conflicted.length > 0,
          error: [merged.error, ...merged.conflicted, "Resolve and commit the merge in this lane before retrying."].join("\n") };
      }
    }
    if (!rec.inputsMerged) await harness.commit(async (tx) => {
      (await runDoc(tx, name)).nodes[nodeId]!.inputsMerged = true;
    }, ctx);
    return { ok: true };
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

  /** Every shell execution for a container node goes through `podman exec`; host nodes keep runShell. */
  async function execForNode(name: string, nodeId: string, command: string, timeoutMs: number, signal?: AbortSignal,
    onOutput?: (chunk: string) => void): Promise<{ ok: boolean; out: string; code: number; killed: boolean; groupAlive: boolean; pid?: number }> {
    const rec = (await readRun(name))?.nodes[nodeId];
    if (rec?.isolation !== "container" || !rec.lane) {
      const r = await runShell(command, timeoutMs, signal, rec?.workspaceDir ?? projectDir);
      return { ...r, killed: r.killed };
    }
    let handle: LaneHandle;
    try {
      const graph = await readGraph(name);
      if (!graph) throw new Error("The graph is unreadable.");
      handle = await ensureLaneRunning(name, graph, rec.lane, rec.workspaceDir);
    } catch (err) {
      return { ok: false, out: (err as Error).message, code: 125, killed: false, groupAlive: false };
    }
    signal?.throwIfAborted();
    const argv = ["bash", "-lc", command];
    const execute = (container: LaneHandle) => container.exec(argv, { cmd: argv, timeoutMs, signal, onOutput, cwd: rec.workspaceDir });
    let result = await execute(handle);
    if (result.code === 125 && !result.killed && /container state improper|no (?:such )?container|container .*not running/i.test(result.out)) {
      // Podman never started this command: the container stopped between the probe and exec.
      // Do not retry command failures or aborts, which may already have changed the working tree.
      const graph = await readGraph(name);
      if (graph && !signal?.aborted) {
        try { result = await execute(await ensureLaneRunning(name, graph, rec.lane, rec.workspaceDir)); }
        catch { /* return the original exec failure */ }
      }
    }
    return { ok: result.ok, out: result.out, code: result.code, killed: result.killed, groupAlive: false };
  }

  /** A milestone checks the immutable candidate, not the user's checkout. */
  async function runMilestoneCheck(command: string, head: string, signal?: AbortSignal) {
    const parent = await mkdtemp(join(dataDir, "milestone-check-"));
    const dir = join(parent, "tree");
    try {
      await addWorktree(projectDir, dir, head);
      return await runShell(command, 10 * 60_000, signal, dir);
    } catch (err) {
      signal?.throwIfAborted();
      return { ok: false, out: (err as Error).message, code: 125, killed: false, groupAlive: false };
    } finally {
      await removeWorktree(projectDir, dir).catch(() => {});
      await rm(parent, { recursive: true, force: true });
    }
  }

  function checkFailure(command: string, result: Awaited<ReturnType<typeof execForNode>>): string | null {
    if (result.groupAlive) {
      return [`check process could not be stopped (pid ${result.pid}); kill it manually`, result.out].filter(Boolean).join("\n");
    }
    return result.ok && result.code === 0 ? null : `Check command failed (${command}, exit ${result.code}):\n${result.out}`;
  }

  async function afterNodeAccepted(name: string, nodeId: string, summary: string) {
    const rec = (await readRun(name))?.nodes[nodeId];
    if (!rec?.lane || !rec.branch) return { ok: true as const };
    const current = await gitRunner(["symbolic-ref", "--quiet", "HEAD"], rec.workspaceDir);
    if (!current.ok || current.stdout.trim() !== headRef(rec.branch))
      return { ok: false as const, error: `Return to your lane branch ${rec.branch} before submitting.` };
    const committed = await commitAll({ laneDir: rec.workspaceDir, message: `Graphview: ${name}/${nodeId}\n\n${summary}`, runner: gitRunner });
    if (!committed.ok) return committed;
    return publishLaneHead(name, nodeId, rec);
  }

  /** Always publish HEAD, including commits the agent made before submitting a clean tree. */
  async function publishLaneHead(name: string, nodeId: string, rec: NodeRunRec) {
    if (!rec.lane || !rec.branch) return { ok: true as const };
    const fetched = await fetchToHost({ hostRepo: projectDir, laneDir: rec.workspaceDir, branch: rec.branch, runner: gitRunner });
    if (!fetched.ok) return fetched;
    const graph = await readGraph(name);
    if (graph && !graph.edges.some((e) => e.from === nodeId)) {
      const merged = await mergeGraphHead(name, fetched.sha);
      if (!merged.ok) return { ...merged, error: [merged.error, ...merged.conflicted].join("\n"), conflict: true };
    }
    return { ok: true as const };
  }

  const mergeGraphHead = (name: string, head: string) => serialize(`graph:${name}`, () =>
    mergeIntoTarget({ hostRepo: projectDir, target: graphBranchOf(name), head, runner: gitRunner }));

  async function fetchRemoteBase(base: string) {
    const remoteRef = `refs/remotes/origin/${base}`;
    const fetched = await gitRunner(["fetch", "origin", `+${headRef(base)}:${remoteRef}`], projectDir);
    if (!fetched.ok) return { ok: false as const, error: `Cannot fetch remote base origin/${base}: ${fetched.stderr}` };
    return { ok: true as const, sha: await tip(remoteRef) };
  }

  async function milestoneRefs(name: string, doc: RunDocState, signal?: AbortSignal) {
    const base = doc.baseBranch ?? "HEAD";
    const head = graphBranchOf(name);
    const sha = await tip(headRef(head));
    if (!sha || base === "HEAD") return { ok: false as const, error: "The graph needs a named base branch and a graph branch." };
    const backend = await detectGitHub({ hostRepo: projectDir, prBackend: isolationSettings().prBackend, runner: ghRunner, gitRunner });
    if (!backend.ok) return { ok: false as const, error: backend.reason ?? "PR backend is unavailable" };
    let baseSha: string | null;
    let pr: GraphPullRequest | undefined;
    if (backend.use) {
      signal?.throwIfAborted();
      const found = await findGraphPr({ hostRepo: projectDir, base, head, sha, runner: ghRunner });
      if (!found.ok) return found;
      pr = found.pr;
      const fetched = await fetchRemoteBase(base);
      if (!fetched.ok) return fetched;
      baseSha = fetched.sha;
    } else baseSha = await tip(headRef(base));
    if (!baseSha) return { ok: false as const, error: `Cannot resolve base branch ${base}.` };
    return { ok: true as const, base, head, sha, baseSha, github: backend.use, pr };
  }

  type MilestoneRefs = Extract<Awaited<ReturnType<typeof milestoneRefs>>, { ok: true }>;
  function movedBase(refs: MilestoneRefs) {
    return `Base ${refs.github ? "origin/" : ""}${refs.base} moved ahead of ${refs.head}. Integrate the base into the graph branch before retrying.`;
  }

  function graphPrInfo(refs: MilestoneRefs, state: GraphPrInfo["state"], pr = refs.pr): GraphPrInfo {
    return { backend: refs.github ? "github" : "local", base: refs.base, head: refs.head, headSha: refs.sha, state,
      ...(pr ? { number: pr.number, url: pr.url } : {}) };
  }

  async function completeMilestone(name: string, nodeId: string, rec: NodeRunRec, refs: MilestoneRefs, summary: string, mergedSha?: string) {
    const warnings: string[] = [];
    if (mergedSha && refs.github) {
      const synced = await syncRemoteBranch({ hostRepo: projectDir, target: refs.base, mergeCommit: mergedSha, runner: gitRunner });
      if (!synced.ok) warnings.push(`PR merged, but the local base could not be updated: ${synced.error}`);
      else if (synced.warning) warnings.push(synced.warning);
    }
    if (mergedSha) {
      // GitHub creates a merge commit (or the user may squash externally). Keep it in the graph history for the next milestone.
      const integrated = await mergeGraphHead(name, mergedSha);
      if (!integrated.ok) warnings.push(`PR merged, but the graph branch could not be advanced: ${integrated.error}`);
    }
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      if (d.nodes[nodeId]?.seq !== rec.seq || d.nodes[nodeId]?.status !== "running") return;
      if (refs.pr?.state === "MERGED") d.graphPr = graphPrInfo(refs, "merged");
      else if (d.graphPr?.headSha === refs.sha) d.graphPr.state = "merged";
      d.nodes[nodeId].branch = refs.head;
      d.notes = [...new Set([...d.notes, ...warnings])];
      markDone(d, nodeId, [summary, ...warnings].join("\n"), []);
    }, ctx);
    await wakeRun(name);
    return text([summary, ...warnings].join("\n"));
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

  const submitRoute = defineTool({
    name: "submit_route",
    description: "Finish this condition with its chosen route and explain why.",
    parameters: obj({ route: opt(str()), reason: str() }),
    replay: "safe",
    execute: async (args, api, context) => {
      const where = await lookupNode(api.conversationId);
      const graph = where && await readGraph(where.graph);
      const node = graph && where && nodeOf(graph, where.node);
      if (!where || !node?.condition) return text("This is not a condition conversation.", true);
      const route = args.route ?? node.condition.default;
      if (route === undefined || !routeNames(node).includes(route))
        return text(`Invalid route ${JSON.stringify(route ?? "(missing)")}. Choose one of: ${routeNames(node).join(", ")}.`, true);
      if (!args.reason.trim()) return text("Explain why you chose this route.", true);
      return api.commit(async (tx) => {
        const d = await runDoc(tx, where.graph);
        const r = d.nodes[where.node];
        if (r?.conversationId !== Number(api.conversationId) || r.status !== "running" || isSuperseded(where.graph, where.node, r.seq))
          return text("This submission is no longer active.", true);
        if (r.route !== null) return text(`Already recorded route ${r.route}. Stop here.`);
        r.route = route;
        r.routeReason = args.reason;
        return text(`Accepted route ${route}. Stop here.`);
      }, context);
    },
  });

  const submitOutput = defineTool({
    name: "submit_output",
    description: "Finish your node with files and a summary. The engine validates outputs and runs the check before accepting. A milestone must pass files: [] and verdict: approve or changes.",
    parameters: obj({ files: arr(str()), summary: str(), verdict: opt(str()) }),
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

      if (rec.conversationId !== Number(api.conversationId) || rec.status !== "running" || isSuperseded(name, where.node, rec.seq))
        return text("This submission is no longer active.", true);

      const graph = await readGraph(name);
      const node = graph && nodeOf(graph, where.node);
      if (!graph || !node || rec.kind === "condition") return text("This node cannot submit outputs.", true);
      const holdCheck = async (why: string) => {
        await raiseNode(name, where.node, "check-failed", why, rec.seq);
        return text(why, true);
      };
      const failCheck = async (why: string, forceHold = false) => {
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
          await recordCheckFailure(name, where.node, rec.seq, why, forceHold);
        }
        const held = (await readRun(name))?.nodes[where.node]?.status === "held";
        return text(`${why}\n${held ? "This node is held." : "Graphview restarts the node automatically."} Stop here.`, true);
      };

      const isolation = rec.isolation ?? nodeIsolation(node);
      // Container nodes have no command gate and no graph lock; checks run inside the lane container.
      if (node.output.check && isolation !== "container") {
        const cls = classify(node.output.check);
        if (cls.block) return holdCheck(`Check command blocked: ${cls.block} (${node.output.check})`);
        if (cls.hold) {
          const key = `held.${api.taskId}`;
          const state = await api.readSignal(GateDecision, key, context);
          if (state?.kind === "value" && !state.value.allow) return holdCheck(`The user denied the check command: ${node.output.check}`);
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

      if (rec.kind === "milestone") {
        const verdict = args.verdict;
        const reviewed = rec.reviewSnapshot;
        if (args.files.length) {
          await raiseNode(name, where.node, "contract", "A milestone must submit files: [].", rec.seq);
          return text("A milestone must submit files: [].", true);
        }
        if ((verdict !== "approve" && verdict !== "changes") || !reviewed)
          return text("Submit files: [], a summary and a verdict of approve or changes.", true);
        if (node.output.check) {
          const held = await lockFor(name).acquire(Number(api.taskId), "lock.submit", context);
          if (!held.granted) return { kind: "sleep", signals: [Grant.key(held.key)] } as any;
          try {
            const result = await trackCheck(Number(api.conversationId), runMilestoneCheck(node.output.check, reviewed.head, context.abortSignal));
            const failure = checkFailure(node.output.check, result);
            if (failure) return failCheck(failure, result.groupAlive);
          } finally {
            await lockFor(name).release(Number(api.taskId), withoutAbortSignal(context)).catch(() => {});
          }
        }
        const summary = String(args.summary);
        const hold = async (kind: RaiseKind, error: string) => {
          await raiseNode(name, where.node, kind, error, rec.seq,
            kind === "changes-requested" ? { diffKey: reviewed.diffKey, details: error } : undefined);
          return text(error);
        };
        const doc = (await readRun(name))!;
        const refs = await milestoneRefs(name, doc, context.abortSignal);
        if (!refs.ok) return hold("base-moved", refs.error);
        if (refs.pr?.state === "MERGED" && refs.pr.mergeCommit?.oid)
          return completeMilestone(name, where.node, rec, refs, `Graph PR #${refs.pr.number} was already merged.`, refs.pr.mergeCommit.oid);
        if (await contains(refs.sha, refs.baseSha))
          return completeMilestone(name, where.node, rec, refs, "The base already contains the graph branch.");
        if (!await contains(refs.baseSha, refs.sha)) return hold("base-moved", movedBase(refs));
        if (reviewed.head !== refs.sha || reviewed.base !== refs.baseSha)
          return hold("base-moved", "The graph or base changed during review. Retry the milestone to review the new diff.");
        if (verdict === "changes") return hold("changes-requested", summary || "The milestone requested changes.");

        // The approval wait belongs to THIS durable tool task. A paused or aborted conversation
        // cannot leave a stored key that a later submission accidentally waits on.
        const taskId = Number(api.taskId);
        const key = `held.${taskId}`;
        const decision = await api.readSignal(GateDecision, key, context);
        let prNumber = refs.pr?.number;
        let prUrl = refs.pr?.url;
        if (refs.github && (!prNumber || refs.pr?.headRefOid !== refs.sha)) {
          const pushed = await pushBranch({ hostRepo: projectDir, branch: refs.head, sha: refs.sha, runner: gitRunner });
          if (!pushed.ok) return hold("base-moved", pushed.error);
        }
        if (refs.github && !prNumber) {
          const pr = await createPr({ hostRepo: projectDir, base: refs.base, head: refs.head,
            title: `${name}: graph PR`, body: summary, runner: ghRunner });
          if (!pr.ok) return hold("base-moved", pr.error);
          prNumber = pr.number;
          prUrl = pr.url;
        }
        await api.commit(async (tx) => {
          const state = await runDoc(tx, name);
          state.graphPr = { ...graphPrInfo(refs, "open"), ...(prNumber && prUrl ? { number: prNumber, url: prUrl } : {}) };
        }, context);
        if (prNumber) {
          const state = await waitForMergeability({ hostRepo: projectDir, sha: refs.sha, number: prNumber,
            runner: ghRunner, signal: context.abortSignal, ...(testMode() ? { pollMs: 5 } : {}) });
          if (!state.ok) return hold("base-moved", state.error);
          if (state.merged) return completeMilestone(name, where.node, rec, refs, "The graph PR was already merged.", state.merged);
        }
        if (runSettings().mergeNeedsApproval && decision === undefined) {
          await api.commit(async (tx) => {
            const doc = await runDoc(tx, name);
            pushHeld(doc, { id: `held-${taskId}`, node: where.node, conversationId: Number(api.conversationId), taskId,
              text: `Merge graph PR ${prUrl ?? ""} from ${refs.head} into ${refs.base}?`, reason: "graph PR merge" });
          }, context);
          return { kind: "sleep", signals: [GateDecision.key(key)] } as any;
        }
        if (decision !== undefined && (decision.kind !== "value" || !decision.value.allow))
          return hold("merge-denied", "The user denied the merge. The graph branch was not merged.");
        context.abortSignal?.throwIfAborted();
        if (prNumber) {
          const base = await fetchRemoteBase(refs.base);
          if (!base.ok) return hold("base-moved", base.error);
          if (base.sha !== refs.baseSha) {
            const current = await findGraphPr({ hostRepo: projectDir, ...refs, runner: ghRunner });
            if (current.ok && current.pr?.state === "MERGED" && current.pr.mergeCommit?.oid)
              return completeMilestone(name, where.node, rec, refs, "The graph PR was already merged.", current.pr.mergeCommit.oid);
            return hold("base-moved", movedBase(refs));
          }
          const merged = await mergePr({ hostRepo: projectDir, number: prNumber, expectedHead: refs.sha, signal: context.abortSignal, runner: ghRunner });
          if (!merged.ok) return hold("base-moved", merged.error);
          return completeMilestone(name, where.node, rec, refs, `Graph PR #${prNumber} merged. ${summary}`, merged.sha);
        }
        const merged = await serialize(`base:${refs.base}`, async () => {
          if (await tip(headRef(refs.base)) !== refs.baseSha) return { ok: false as const, error: movedBase(refs) };
          return mergeIntoTarget({ hostRepo: projectDir, head: refs.sha, target: refs.base, runner: gitRunner });
        });
        if (!merged.ok) return hold("base-moved", merged.error);
        return completeMilestone(name, where.node, rec, refs, `Graph branch merged into ${refs.base}. ${summary}`);
      }

      // The whole tail (validation + check + commit) holds the graph's lock: parallel checks never overlap.
      const held = isolation === "container" ? { granted: true as const }
        : await lockFor(name).acquire(Number(api.taskId), "lock.submit", context);
      if (!held.granted) return { kind: "sleep", signals: [Grant.key(held.key)] } as any;

      try {
        let recordResolvedJoin: (() => Promise<unknown>) | undefined;
        if (!legacyHostTests() && rec.kind === "join") {
          const doc = (await readRun(name))!;
          const state = doc.joins[where.node];
          const group = groupForJoin(spacesFor(graph, name), where.node);
          if (!state || !group || (node.join?.mode === "pick-one" && !state.picked))
            return text("Select a branch with pick_branch before submitting.", true);
          const heads = joinHeads(graph, where.node, doc, group);
          const roots = state.picked ? [state.picked] : branchRoots(group);
          const apply = () => applyJoinBranches(name, where.node, rec, state, heads, roots);
          const pending = await tip("MERGE_HEAD", rec.workspaceDir);
          if (pending) {
            const remaining = roots.filter((root) => !state.merged.includes(root)).flatMap((root) => heads[root] ?? []);
            const needsAnotherMerge = (await Promise.all(remaining.map(async (ref) => {
              const sha = await tip(ref);
              return sha && !await contains(sha, pending, rec.workspaceDir) && !await contains(sha, "HEAD", rec.workspaceDir);
            }))).some(Boolean);
            if (needsAnotherMerge) {
              // Git needs this merge commit before it can apply the next fork branch. The final
              // submission is still checked only after all branches have been integrated.
              const result = await commitAll({ laneDir: rec.workspaceDir, message: `Resolve fork merge for ${name}/${where.node}`, runner: gitRunner });
              if (!result.ok) return text(result.error, true);
            } else {
              // This is the final resolved merge: do not commit it before the output/check boundary.
              recordResolvedJoin = apply;
            }
          }
          if (!recordResolvedJoin) {
            const applied = await apply();
            if (applied.error) return text(`${applied.error}\nResolve the merge and submit again.`, true);
          }
        }
        const validated = await validateOutputs(rec.workspaceDir ?? projectDir, node);
        if (!validated.ok) {
          await raiseNode(name, where.node, "contract", validated.why, rec.seq);
          return text(validated.why, true);
        }
        const files = validated.files;

        if (node.output.check) {
          // An aborted conversation kills the check child; the await below keeps the lock until it exits.
          const check = await execForNode(name, where.node, node.output.check, 10 * 60_000, context.abortSignal);
          const failure = checkFailure(node.output.check, check);
          if (failure) return failCheck(failure, check.groupAlive);
        }

        // Test-only: die after the check but before the durable completion commit.
        if (testMode() && process.env.GV_TEST_CRASH_AT === "before-done" && process.env.GV_TEST_CRASH_NODE === where.node) {
          process.kill(process.pid, "SIGKILL");
        }
        context.abortSignal?.throwIfAborted();
        if (isSuperseded(name, where.node, rec.seq)) return text("This submission is no longer active.", true);
        const accepted = await afterNodeAccepted(name, where.node, String(args.summary));
        if (!accepted.ok) {
          if ("conflict" in accepted && accepted.conflict) {
            await raiseNode(name, where.node, "conflict", accepted.error, rec.seq);
            return text(accepted.error);
          }
          await harness.commit(async (tx) => {
            const d = await runDoc(tx, name);
            if (d.nodes[where.node]?.seq === rec.seq && !isSuperseded(name, where.node, rec.seq))
              recordFailure(d, where.node, accepted.error);
          }, ctx);
          await wakeRun(name);
          const retrying = (await readRun(name))?.nodes[where.node]?.status === "waiting";
          return text(`${accepted.error}\n${retrying ? "Graphview restarts the node automatically. " : ""}Stop here.`, true);
        }
        await recordResolvedJoin?.();
        await api.commit(async (tx) => {
          const d = await runDoc(tx, name);
          if (d.nodes[where.node]?.status !== "running" || d.nodes[where.node]?.seq !== rec.seq) return;
          markDone(d, where.node, args.summary, files);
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
      const group = groupForJoin(spaces, node.id);
      const doc = await readRun(name);
      const rec = doc?.nodes[node.id];
      const state = doc?.joins[node.id];
      if (!group || !doc || !rec || !state) return text("this join has no fork group state", true);
      const branch = String(args.branch);
      const roots = branchRoots(group);
      if (!roots.includes(branch)) return text(`unknown branch "${branch}"; choose ${roots.join(", ")}`, true);
      if (!legacy) {
        if (state.picked && state.picked !== branch) return text(`already picked ${state.picked}; the pick cannot be changed`, true);
        const heads = joinHeads(graph, node.id, doc, group);
        await harness.commit(async (tx) => { (await runDoc(tx, name)).joins[node.id]!.picked = branch; }, context);
        const result = await applyJoinBranches(name, node.id, rec, { ...state, picked: branch }, heads, [branch]);
        return text(result.error ?? `Picked ${branch}. Call submit_output when ready.`, Boolean(result.error && !result.state.conflicts.length));
      }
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
      const id = Number(api.conversationId);
      const where = await lookupNode(id);
      const rec = where && (await readRun(where.graph))?.nodes[where.node];
      if (rec?.kind === "condition") setNodeFileRoots(id, { readRoots: [rec.workspaceDir], writeRoots: [] });
      else if (rec?.isolation !== "container") return (nodeReadTool as any).execute(a, api, context);
      try {
        return text(await nodeReadFile(id, String(a.path), a.offset, a.limit, rec?.workspaceDir));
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
  const milestoneRead = defineTool({
    name: "read_graph_file",
    description: "Read a file from the immutable graph commit under review.",
    parameters: obj({ path: str() }),
    replay: "safe",
    execute: async (args, api) => {
      const where = await lookupNode(api.conversationId);
      const rec = where && (await readRun(where.graph))?.nodes[where.node];
      if (!rec?.reviewSnapshot || rec.conversationId !== Number(api.conversationId) || pathProblem(args.path))
        return text("No milestone snapshot or invalid path.", true);
      const git = await gitRunner(["show", `${rec.reviewSnapshot.head}:${args.path}`], projectDir);
      return git.ok ? text(git.stdout.slice(0, runSettings().readMaxBytes)) : text(git.stderr, true);
    },
  });
  const nodeExtension = defineExtension({
    name: "graphview-node",
    tools: [confinedReadTool, confinedWriteTool, confinedEditTool, bashTool, askUser, pickBranchTool, submitOutput, submitRoute, milestoneRead, ...(opts.skills ? [nodeLoadSkill] : [])] as any,
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api) => {
          const id = Number(api.conversationId);
          const where = await lookupNode(id);
          const rec = where && (await readRun(where.graph))?.nodes[where.node];
          if (where && call.name !== "submit_output" && call.name !== "submit_route" &&
            (rec?.conversationId !== id || rec.status !== "running" || isSuperseded(where.graph, where.node, rec.seq))) {
            return { block: "This node is not running. Stop here and wait for Retry." };
          }
          if (call.name !== "bash" || rec?.isolation === "container") return undefined;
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

  const milestoneTools = [milestoneRead, submitOutput] as any;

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
    const docNow = await readRun(graph.name);
    const upstream = withoutBackEdges(graph).edges.filter((e) => e.to === nodeId)
      .filter((e) => e.route === undefined || docNow?.nodes[e.from]?.route === e.route || docNow?.nodes[e.from]?.status === "skipped")
      .map((e) => nodeOf(graph, e.from)!).filter(Boolean);
    const handoffs: string[] = [];
    const skipped: string[] = [];
    for (const u of upstream) {
      const status = docNow?.nodes[u.id]?.status ?? "waiting";
      if (status === "done") {
        const r = docNow?.nodes[u.id];
        handoffs.push(`- Node "${u.id}" (${u.title})\n  summary: ${r?.summary ?? "(none)"}\n  files: ${(r?.outputFiles ?? u.output.files).join(", ")}`);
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
    if (!store || nodeKind(node) === "milestone" || nodeKind(node) === "condition") return instructions;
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
    if (!rec || !graph || !node || rec.status !== "running" || rec.submitted || isSuperseded(name, nodeId, rec.seq)) return;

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
      convId = null;
      await harness.commit(async (tx) => { (await runDoc(tx, name)).nodes[nodeId].conversationId = null; }, ctx);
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
          if (d.nodes[nodeId]?.status === "running" && d.nodes[nodeId]?.seq === rec.seq) failNode(d, nodeId, model);
        }, ctx);
        await wakeRun(name);
        return;
      }
      const workspaceDir = rec.workspaceDir && rec.workspaceDir !== projectDir ? rec.workspaceDir : undefined;
      const conv = await harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: {
          model,
          instructions: await withSkills(node, opts.instructions ?? nodePrompt(node, workspaceDir)),
          cwd: rec.workspaceDir ?? projectDir,
          extensions: [opts.extension ?? nodeExtension] as any,
          tools: opts.tools ?? { remove: [submitRoute, milestoneRead] as any },
          // pi-durable: an unset maxTurns means no limit (generation.js only ends a run when it is defined).
        },
      }, ctx);
      convId = Number(conv.id);
      created = true;
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.nodes[nodeId].conversationId = convId;
        d.nodes[nodeId].conversationStarted = false;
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
      ?? opts.resumeMessage ?? `[Graphview] Continue where you left off and finish with ${finishTool(rec.kind)}.`;
    // Milestones also re-list the current candidates when resuming (the set can change between runs).
    const resumedMessage = opts.resumeMessage && continuation !== opts.resumeMessage
      ? `${continuation}\n\n${opts.resumeMessage}` : continuation;
    const handoffs = await upstreamHandoffs(graph, nodeId);
    let firstMessage = !created && rec.conversationStarted && convId !== null && !rec.freshNext
      ? resumedMessage
      : (opts.firstMessage ?? nodeFirstMessage(graph, node, handoffs.handoffs, rec.seq, rec.nextNotes ?? undefined, handoffs.skipped));
    if ((created || !rec.conversationStarted) && opts.firstMessage && rec.nextNotes && !firstMessage.includes(rec.nextNotes)) firstMessage += `\n\n${rec.nextNotes}`;
    if (rec.loopNote) firstMessage += `\n\n${rec.loopNote}\n\n# Fresh upstream handoffs\n${handoffs.handoffs.join("\n") || "(none)"}`;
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
      if (r.seq !== rec.seq || r.conversationId !== convId) return;
      r.loopNote = null;
      r.loopCompactionId = null;
      r.submitted = true;
      r.conversationStarted = true;
      r.nextNotes = null;
      r.resumeNote = null;
      r.freshNext = false;
    }, ctx);
  }

  async function startNodeSubmission(name: string, nodeId: string, runTaskId: number): Promise<void> {
    await startConversation(name, nodeId, runTaskId, {});
  }

  // ---- join and milestone: dispatch hooks ----------------------------------------------

  /**
   * A clean join (no conflicts, check passed) completes with NO conversation. Validation and the check run under the
   * graph lock exactly as in submit_output. Returns false when the check is blocked/held or failed: the resolver
   * conversation then receives the failure text.
   */
  async function cleanJoinFinish(name: string, node: GraphNode, rec: NodeRunRec, state: JoinState, runTaskId: number): Promise<string | null> {
    const target = rec.workspaceDir ?? projectDir;
    const validated = await validateOutputs(target, node);
    if (!validated.ok) {
      await raiseNode(name, node.id, "contract", validated.why, rec.seq);
      return null;
    }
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
        if (failure) {
          await recordCheckFailure(name, node.id, rec.seq, failure, result.groupAlive);
          return (await readRun(name))?.nodes[node.id]?.status === "running" ? failure : null;
        }
      } finally {
        await activeChecks.get(runTaskId)?.catch(() => {});
        if (!containerJoin) await lockFor(name).release(runTaskId, withoutAbortSignal(ctx)).catch(() => {});
      }
    }
    const delivered = await afterNodeAccepted(name, node.id, joinSummary(state));
    if (!delivered.ok) {
      if ("conflict" in delivered && delivered.conflict) {
        await raiseNode(name, node.id, "conflict", delivered.error, rec.seq);
        return null;
      }
      return delivered.error;
    }
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      d.joins[node.id] = plain(state);
      markDone(d, node.id, joinSummary(state), validated.files);
    }, ctx);
    await wakeRun(name); // no conversation settles, so the scheduler needs an explicit poke
    return null;
  }

  function joinHeads(graph: Graph, id: string, doc: RunDocState, group: NonNullable<ReturnType<typeof groupForJoin>>) {
    return Object.fromEntries(group.branches.map((b) => [b.root,
      graph.edges.filter((e) => e.to === id && b.nodes.includes(e.from)).flatMap((e) => {
        const parent = doc.nodes[e.from];
        return parent?.status === "done" && parent.branch && (e.route === undefined || parent.route === e.route)
          ? [headRef(parent.branch)] : [];
      })]));
  }

  async function applyJoinBranches(name: string, nodeId: string, rec: NodeRunRec, original: JoinState, heads: Record<string, string[]>, roots: string[]) {
    let state = { ...original };
    for (const root of roots) {
      if (state.merged.includes(root)) continue;
      const before = await tip("HEAD", rec.workspaceDir);
      for (const head of heads[root] ?? []) {
        const sha = await tip(head);
        if (sha && await contains(sha, "HEAD", rec.workspaceDir)) continue;
        const result = await mergeInLane(rec.workspaceDir, head, gitRunner);
        if (!result.ok) {
          state = { ...state, conflicts: [...new Set([...state.conflicts, ...result.conflicted])] };
          await harness.commit(async (tx) => { (await runDoc(tx, name)).joins[nodeId] = plain(state); }, ctx);
          return { state, error: [result.error, ...result.conflicted].join("\n") };
        }
      }
      const files = await gitRunner(["diff", "--name-only", before ?? "HEAD", "HEAD"], rec.workspaceDir);
      state = { ...state, merged: [...state.merged, root], branchFiles: { ...state.branchFiles, [root]: files.stdout.split("\n").filter(Boolean) } };
      await harness.commit(async (tx) => { (await runDoc(tx, name)).joins[nodeId] = plain(state); }, ctx);
    }
    return { state };
  }

  /** Fork joins merge in their own lane, never in the user's checkout or a sibling's lane. */
  async function startBranchJoin(name: string, nodeId: string, runTaskId: number): Promise<void> {
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    const doc = await readRun(name);
    const rec = doc?.nodes[nodeId];
    if (!graph || !node || !doc || !rec || rec.submitted) return;
    const group = groupForJoin(spacesFor(graph, name), nodeId);
    if (!group) { await failUnimplemented(name, nodeId, `join "${nodeId}" has no fork group`); return; }
    let state = doc.joins[nodeId] ?? emptyJoinState(group.source);
    if (!doc.joins[nodeId]) await harness.commit(async (tx) => { (await runDoc(tx, name)).joins[nodeId] = plain(state); }, ctx);
    const handoffs = (await upstreamHandoffs(graph, nodeId)).handoffs;
    const instructions = joinInstructions(node, baseNodePrompt(node, rec.workspaceDir));
    const heads = joinHeads(graph, nodeId, doc, group);
    const branchDirs = Object.fromEntries(group.branches.map((b) => [b.root,
      graph.edges.filter((e) => e.to === nodeId && b.nodes.includes(e.from)).map((e) => doc.nodes[e.from]?.workspaceDir).filter(Boolean).join(", ")]));
    if (node.join?.mode === "pick-one" && !state.picked) {
      const base = doc.nodes[group.source]?.branch;
      const changes: Record<string, { changed: string[]; stat: string }> = {};
      const summaries: Record<string, string> = {};
      for (const { root, nodes } of group.branches) {
        const diffs = await Promise.all((heads[root] ?? []).map(async (head) => ({
          stat: (await gitRunner(["diff", "--stat", base ? headRef(base) : "HEAD", head], projectDir)).stdout,
          names: (await gitRunner(["diff", "--name-only", base ? headRef(base) : "HEAD", head], projectDir)).stdout,
        })));
        changes[root] = { changed: diffs.flatMap((d) => d.names.split("\n").filter(Boolean)), stat: diffs.map((d) => d.stat).join("\n") };
        summaries[root] = graph.edges.filter((e) => e.to === nodeId && nodes.includes(e.from)).map((e) => doc.nodes[e.from]?.summary).filter(Boolean).join("\n");
      }
      await startConversation(name, nodeId, runTaskId, { instructions,
        firstMessage: pickerFirstMessage({ graph, node, state, group, branchDirs, changes, summaries, upstreamSummaries: handoffs, attempt: rec.attempt }) });
      return;
    }
    const applied = state.conflicts.length ? { state, error: `Resolve: ${state.conflicts.join(", ")}` }
      : await applyJoinBranches(name, nodeId, rec, state, heads, state.picked ? [state.picked] : branchRoots(group));
    state = applied.state;
    let error = applied.error ?? null;
    if (!error && !rec.conversationId && !state.picked && !state.conflicts.length && !rec.nextNotes) {
      error = await cleanJoinFinish(name, node, rec, state, runTaskId);
      if (error === null) return;
    }
    await startConversation(name, nodeId, runTaskId, { instructions,
      firstMessage: resolverFirstMessage({ graph, node, state, group, branchDirs, upstreamSummaries: handoffs, checkFailure: error ?? rec.nextNotes, attempt: rec.attempt }) });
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

    let checkFailure = rec.nextNotes;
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

    if (state.conflicts.length === 0 && !rec.conversationId && !state.resolverStarted && !rec.nextNotes) {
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

  async function startMilestone(name: string, nodeId: string, runTaskId: number): Promise<void> {
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    const doc = await readRun(name);
    const rec = doc?.nodes[nodeId];
    if (!graph || !node || !doc || rec?.status !== "running" || rec.submitted) return;
    for (const head of incomingHeads(graph, nodeId, doc)) {
      const merged = await mergeGraphHead(name, head);
      if (!merged.ok) { await raiseNode(name, nodeId, "conflict", merged.error, rec.seq); return; }
    }
    const refs = await milestoneRefs(name, doc);
    if (!refs.ok) { await raiseNode(name, nodeId, "base-moved", refs.error, rec.seq); return; }
    if (refs.pr?.state === "MERGED" && refs.pr.mergeCommit?.oid) {
      await completeMilestone(name, nodeId, rec, refs, `Graph PR #${refs.pr.number} was already merged.`, refs.pr.mergeCommit.oid);
      return;
    }
    if (await contains(refs.sha, refs.baseSha)) {
      await completeMilestone(name, nodeId, rec, refs, "The base already contains the graph branch.");
      return;
    }
    if (!await contains(refs.baseSha, refs.sha)) { await raiseNode(name, nodeId, "base-moved", movedBase(refs), rec.seq); return; }
    const review = await reviewSnapshot(projectDir, refs.baseSha, refs.sha, gitRunner);
    if (!review.ok) { await raiseNode(name, nodeId, "base-moved", review.error, rec.seq); return; }
    if (rec.rejectedReview?.diffKey === review.snapshot.diffKey) {
      await raiseNode(name, nodeId, "changes-requested", rec.rejectedReview.details, rec.seq);
      return;
    }
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      d.nodes[nodeId]!.reviewSnapshot = review.snapshot;
      resolveFailItems(d, nodeId);
    }, ctx);
    const message = graphPrMessage({ graph, node, patch: review.patch, base: refs.base, head: refs.head,
      approval: runSettings().mergeNeedsApproval, summaries: (await upstreamHandoffs(graph, nodeId)).handoffs });
    await startConversation(name, nodeId, runTaskId, {
      instructions: graphPrInstructions(baseNodePrompt(node, undefined)), tools: milestoneTools,
      firstMessage: message, resumeMessage: message,
    });
  }

  async function failUnimplemented(name: string, nodeId: string, why: string): Promise<void> {
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      if (d.nodes[nodeId]?.status === "running") failNode(d, nodeId, why);
    }, ctx);
  }

  // ---- fork preparation ----------------------------------------------------------------

  /** Only the legacy test path creates detached worktrees. */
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

  async function startCondition(name: string, nodeId: string, runTaskId: number): Promise<void> {
    const graph = await readGraph(name);
    const node = graph && nodeOf(graph, nodeId);
    const rec = (await readRun(name))?.nodes[nodeId];
    if (!graph || !node?.condition || !rec) return;
    const { handoffs, skipped } = await upstreamHandoffs(graph, nodeId);
    const message = `Condition "${nodeId}" — ${node.title} — of graph "${name}".\n` +
      `# Input files\n${node.input.files.join("\n") || "(none declared)"}\n\n` +
      `# Upstream handoffs\n${handoffs.join("\n") || "(none)"}\n` +
      (skipped.length ? `Skipped: ${skipped.join(", ")}\n` : "") +
      "Inspect the current evidence and finish with submit_route(route, reason).";
    await startConversation(name, nodeId, runTaskId, {
      tools: [confinedReadTool, submitRoute], firstMessage: message, resumeMessage: message,
    });
  }

  function resetLoop(d: RunDocState, graph: Graph, condition: string, backs: GraphEdge[]): void {
    const source = d.nodes[condition];
    const reason = source.routeReason;
    const body = new Set(backs.flatMap((edge) => [...loopBody(graph, edge)]));
    const statuses = Object.fromEntries(Object.entries(d.nodes).map(([id, r]) => [id, r.status]));
    for (const id of [...body, ...reopenSkipped(graph, body, statuses)]) {
      const r = d.nodes[id];
      if (!r) continue;
      if (body.has(id)) r.loopNote = `# Loop feedback from ${condition}\n${reason}\n\n` +
        `Your previous summary: ${r.summary ?? "(none)"}\nYour previous outputs: ${r.outputFiles?.join(", ") || "(none)"}`;
      r.seq += 1;
      r.notifyKey = `node.${id}.${r.seq}`;
      r.status = "waiting";
      r.submitted = false;
      r.finishedAt = null;
      r.failure = null;
      r.summary = null;
      r.outputFiles = null;
      r.route = null;
      r.routeReason = null;
      r.loopPending = false;
      r.loopCompactionId = null;
      r.inputsMerged = false;
      r.resumes = 0;
      r.resumeAt = null;
      r.lastModelError = null;
      r.nextNotes = null;
      r.resumeNote = null;
      resolveFailItems(d, id);
    }
  }

  async function finalizeRoute(name: string, graph: Graph, id: string, rec: NodeRunRec): Promise<void> {
    const matching = graph.edges.filter((e) => e.from === id && e.route === rec.route);
    const backs = backEdges(graph).filter((e) => matching.includes(e));
    // Publish any engine-merged incoming tips before a forward route can start its child.
    const accepted = matching.length && !backs.length ? await publishLaneHead(name, id, rec) : null;
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      const r = d.nodes[id];
      if (r.status !== "running" || r.seq !== rec.seq || isSuperseded(name, id, rec.seq)) return;
      if (!matching.length) {
        failNode(d, id, `Chosen route "${r.route}" has no outgoing edge.`);
      } else if (accepted && !accepted.ok) {
        raise(d, id, "conflict" in accepted && accepted.conflict ? "conflict" : "node-failed", accepted.error);
      } else if (!backs.length) {
        markDone(d, id, r.routeReason ?? "", []);
      } else {
        const limit = runSettings().raiseAfter;
        const raised: string[] = [];
        for (const edge of backs) {
          const count = (r.loopPasses[edge.to] ?? 0) + 1;
          r.loopPasses[edge.to] = count;
          if (count % limit === 0) raised.push(`${edge.to}: pass ${count}`);
        }
        if (raised.length) {
          r.loopPending = true;
          raise(d, id, "loop-exhausted", `Loop back to ${raised.join(", ")}. ${r.routeReason ?? ""}`);
        } else resetLoop(d, graph, id, backs);
      }
    }, ctx);
  }

  /** Compact the old conversation once, before admitting the new input. A short transcript may need no cut. */
  async function compactLoopNode(name: string, nodeId: string, rec: NodeRunRec, context: Context): Promise<void> {
    if (!rec.loopNote || rec.conversationId === null || rec.freshNext) return;
    const conv = await harness.conversation(rec.conversationId as never, context);
    if (!conv) return;
    let id = rec.loopCompactionId;
    if (id === null) {
      await conv.waitForIdle(context);
      id = await conv.commit(async (tx) => {
        const r = (await runDoc(tx, name)).nodes[nodeId];
        if (r.seq !== rec.seq || r.status !== "running" || isSuperseded(name, nodeId, rec.seq)) return null;
        r.loopCompactionId ??= Number(await tx.createTask(CompactionTask, {
          reason: "manual", instructions: "Preserve work completed, output files and unresolved issues for the next graph loop pass.",
        }, { ownership: { kind: "conversation" } }));
        return r.loopCompactionId;
      }, context);
    }
    if (id === null) return;
    const task = await harness.waitForTask(id as never, context);
    if (task.state.outcome.status !== "completed") {
      const why = task.state.outcome.status === "failed" ? task.state.outcome.error.message : task.state.outcome.status;
      // The old transcript is intact; the handoff still carries all loop feedback.
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const note = `Could not compact ${nodeId} before loop submission ${rec.seq}: ${why}`;
        if (!d.notes.includes(note)) d.notes.push(note);
      }, context);
    }
  }

  const startByKind = async (name: string, nodeId: string, kind: NodeKind, runTaskId: number, context = ctx): Promise<void> => {
    const rec = (await readRun(name, context))?.nodes[nodeId];
    if (!rec || rec.status !== "running" || rec.submitted || isSuperseded(name, nodeId, rec.seq)) return;
    await compactLoopNode(name, nodeId, rec, context);
    if (isSuperseded(name, nodeId, rec.seq)) return;
    if (kind !== "milestone") {
      const graph = await readGraph(name);
      const node = graph && nodeOf(graph, nodeId);
      if (graph && node) {
        const prepared = await prepareNodeLane(name, nodeId, graph, node);
        if (!prepared.ok) {
          if (prepared.conflict) await raiseNode(name, nodeId, "conflict", prepared.error, rec.seq);
          else await failUnimplemented(name, nodeId, prepared.error);
          await wakeRun(name);
          return;
        }
      }
    }
    if (kind === "condition") await startCondition(name, nodeId, runTaskId);
    else if (kind === "join") await startJoin(name, nodeId, runTaskId);
    else if (kind === "milestone") await startMilestone(name, nodeId, runTaskId);
    else await startNodeSubmission(name, nodeId, runTaskId);
  };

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
  const handleSettledSubmission = async (name: string, id: string, rec: NodeRunRec): Promise<boolean> => {
    const err = await settledModelError(rec);
    const transient = err ? classifyModelFailure(err.reason, err.detail) : null;
    if (rec.resumeAt && !err) {
      // A pending resume survived a restart; its timer is re-armed by the pass below.
      return true;
    }
    if (!err) return false;
    await harness.commit(async (tx) => {
      const d = await runDoc(tx, name);
      const r = d.nodes[id];
      if (!r || r.status !== "running" || r.notifyKey !== rec.notifyKey) return;
      if (transient && r.resumes < maxResumes()) {
        const delay = resumeDelay(r.resumes);
        r.resumes = r.resumes + 1;
        r.resumeAt = new Date(Date.now() + delay).toISOString();
        r.lastModelError = transient;
        r.submitted = false;
        r.resumeNote = `[Graphview] The previous model call failed (${transient}). Your work so far is intact: continue exactly where you left off and finish with ${finishTool(r.kind)}.`;
      } else {
        r.resumeAt = null;
        recordFailure(d, id, `Model error: ${transient ?? (err.detail || err.reason)}`);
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
        content: current.resumeNote ?? `[Graphview] The previous model call failed (${current.lastModelError ?? "model error"}). Continue exactly where you left off and finish with ${finishTool(current.kind)}.`,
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

  function milestoneReady(graph: Graph, id: string, doc: RunDocState): boolean {
    const settled = (id: string) => ["done", "skipped"].includes(doc.nodes[id]?.status ?? "waiting");
    const barriers = graph.nodes.filter((n) => nodeKind(n) === "milestone" && !settled(n.id));
    if (barriers.some((n) => n.id !== id && ["running", "held"].includes(doc.nodes[n.id]?.status ?? "waiting"))) return false;
    const later = new Set(barriers.map((n) => n.id));
    const queue = [...later];
    const forward = withoutBackEdges(graph);
    for (const from of queue) {
      for (const edge of forward.edges) if (edge.from === from && !later.has(edge.to)) {
        later.add(edge.to);
        queue.push(edge.to);
      }
    }
    return graph.nodes.every((n) => settled(n.id) || later.has(n.id));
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
        const unrunnable = graph && doc ? await unrunnableReason(name) : undefined;
        if (unrunnable) {
          await runtime.commit(() => ({ status: "terminal" as const, outcome: { status: "failed" as const, error: { message: unrunnable } } }), context);
          return;
        }
        if (!graph || !doc) {
          await runtime.commit(() => ({ status: "terminal" as const, outcome: { status: "failed" as const, error: { message: "graph.json or the run state is gone" } } }), context);
          return;
        }

        const forward = withoutBackEdges(graph);

        // A node conversation that settled while its status stayed "running" ended without a valid submit_output:
        // that is a failure, retried automatically while attempts remain.
        for (const [id, rec] of Object.entries(doc.nodes)) {
          if (rec.status !== "running" || !rec.notifyKey || !LLM_KINDS.has(rec.kind) || rec.resumeAt || isSuperseded(name, id, rec.seq)) continue;
          const settled = await runtime.readSignal(SubmissionSettled, rec.notifyKey, context);
          if (settled?.kind !== "value") continue;
          if (rec.kind === "condition" && rec.route !== null) {
            await finalizeRoute(name, graph, id, rec);
            continue;
          }
          if (await handleSettledSubmission(name, id, rec)) continue;
          await runtime.commit(async (tx) => {
            const d = await runDoc(tx, name);
            if (d.nodes[id]?.status === "running" && d.nodes[id]?.notifyKey === rec.notifyKey)
              recordFailure(d, id, `The node session ended without completing its contract (no valid ${finishTool(rec.kind)}).`);
          }, context);
        }

        // Re-arm durable resumes overdue after a restart, and submit those that are due now.
        await armResumes(name);
        await submitResumes(name, Number(task.id));

        // Heal a crash between "running" and the kind's start step (agents are healed by reconcile()).
        for (const [id, rec] of Object.entries((await readRun(name, context))?.nodes ?? {})) {
          if (rec.status !== "running" || rec.resumeAt || rec.submitted || isSuperseded(name, id, rec.seq)) continue;
          await startByKind(name, id, rec.kind, Number(task.id), context);
        }

        await cleanupDoneJoins(name, graph, context);
        const spaces = spacesFor(graph, name);
        const pendingForks = await prepareForks(name, graph, spaces, (await readRun(name, context)) ?? doc, context);
        const afterFails = (await readRun(name, context)) ?? doc;
        const statusOf = (id: string): NodeStatus => afterFails.nodes[id]?.status ?? "waiting";
        // Route edges and skipped nodes: settle dead paths in this same pass, including whole skip chains.
        const statuses = Object.fromEntries(graph.nodes.map((n) => [n.id, statusOf(n.id)]));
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
        const frozen = new Set([...pendingForks].map((source) => spaces.workspaceOf[source] ?? "main"));
        const workspaceLockedByJoin = (id: string, workspace: string) => afterFails.pendingJoins.some((joinId) =>
          joinId !== id && (spaces.workspaceOf[joinId] ?? "main") === workspace && ["running", "waiting"].includes(statusOf(joinId)));
        if (process.env.GV_DEBUG_SCHEDULE) console.error("SCHED", JSON.stringify({ statuses: Object.fromEntries(Object.entries(afterFails.nodes).map(([k, v]) => [k, v.status])), pendingJoins: afterFails.pendingJoins, frozen: [...frozen] }));
        const cap = runSettings().parallelCap;
        let slots = cap - graph.nodes.filter((n) => statusOf(n.id) === "running").length;
        for (const node of graph.nodes) {
          if (slots <= 0) break;
          if (statusOf(node.id) !== "waiting") continue;
          const workspace = spaces.workspaceOf[node.id] ?? "main";
          if (frozen.has(workspace) || workspaceLockedByJoin(node.id, workspace)) continue;
          // A join waits until nothing else is running in its parent workspace; no new node starts there meanwhile.
          if (nodeKind(node) === "join" && graph.nodes.some((n) => n.id !== node.id && statusOf(n.id) === "running" &&
            (spaces.workspaceOf[n.id] ?? "main") === workspace)) continue;
          // Read live status here: an earlier node in this pass may have finished or been skipped.
          // A node starts when every forward parent is settled and at least
          // one incoming edge is live. Roots (no incoming edges) start unconditionally.
          const liveDoc = (await readRun(name, context)) ?? doc;
          const liveStatus = (id: string): NodeStatus => liveDoc.nodes[id]?.status ?? "waiting";
          if (nodeKind(node) === "milestone" && !milestoneReady(graph, node.id, liveDoc)) continue;
          const previous = liveDoc.nodes[node.id];
          if (liveDoc.status !== "running" || previous?.status !== "waiting") continue;
          if (previous?.failure && previous.notifyKey && previous.conversationId !== null && !previous.resumeNote) {
            const settled = await runtime.readSignal(SubmissionSettled, previous.notifyKey, context);
            if (settled?.kind !== "value") continue;
          }
          const incoming = forward.edges.filter((x) => x.to === node.id);
          if (incoming.length) {
            const allSettled = incoming.every((e) => ["done", "skipped"].includes(liveStatus(e.from)) || deadSources.has(e.from));
            const anyLive = incoming.some((e) =>
              liveStatus(e.from) === "done" && (e.route === undefined || (liveDoc.nodes[e.from]?.route ?? null) === e.route));
            if (!allSettled || !anyLive) continue;
          }
          // Legacy test worktrees are prepared lazily by the scheduler.
          if (legacyHostTests()) {
            const forkEdge = graph.edges.find((e) => e.to === node.id && e.fork);
            if (forkEdge && !afterFails.forks[forkEdge.from]?.branches[node.id]) continue;
          }
          // Pause/Retry/transient resumes already advanced the seq and notify key for their continuation.
          const seq = previous.resumeNote || previous.loopNote ? previous.seq : previous.seq + 1;
          const kind = nodeKind(node);
          const workspaceDir = liveDoc.nodes[node.id]?.lane ? liveDoc.nodes[node.id]!.workspaceDir
            : kind === "milestone" ? projectDir : spaces.dirOf[node.id] ?? projectDir;
          await runtime.commit(async (tx) => {
            const d = await runDoc(tx, name);
            const prev = d.nodes[node.id];
            if (d.status !== "running" || prev?.status !== "waiting" || prev.seq !== previous.seq) return;
            d.nodes[node.id] = {
              ...prev,
              failure: null, status: "running", submitted: false, seq,
              notifyKey: `node.${node.id}.${seq}`,
              kind, workspace, workspaceDir,
              attempt: Math.max(1, prev.attempt), maxAttempts: runSettings().maxAttempts,
              exitCode: null, commandTaskId: null, route: null, routeReason: null,
            };
          }, context);
          await startByKind(name, node.id, kind, Number(task.id), context);
          if ((await readRun(name, context))?.nodes[node.id]?.status === "running") slots -= 1;
        }

        // A node may have finished inside this same scheduler invocation: clean up before it terminates.
        await cleanupDoneJoins(name, graph, context);
        await dispatchRaises(name).catch(() => {});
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
        const hasRunnable = waiting.some((n) => (nodeKind(n) !== "milestone" || !now || milestoneReady(graph, n.id, now)) &&
          forward.edges.filter((e) => e.to === n.id).every((e) => ["done", "skipped"].includes(now?.nodes[e.from]?.status ?? "waiting") || deadSources.has(e.from)));
        if (allRunning.length === 0 && !hasRunnable) {
          const allDone = graph.nodes.every((n) => ["done", "skipped"].includes(now?.nodes[n.id]?.status ?? "waiting"));
          await runtime.commit(async (tx) => {
            const d = await runDoc(tx, name);
            d.status = allDone ? "done" : "attention";
            return { status: "terminal" as const, outcome: { status: "completed" as const, result: { graph: name, done: allDone } } };
          }, context);
          return;
        }
        const signals: any[] = [
          ...running.map(([, r]) => SubmissionSettled.key(r.notifyKey!)),
          ...waiting.flatMap(({ id }) => {
            const rec = now?.nodes[id];
            return rec?.failure && rec.notifyKey && rec.conversationId !== null && !rec.resumeNote
              ? [SubmissionSettled.key(rec.notifyKey)] : [];
          }),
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

  /** The initial run record of a node that has never started. */
  function newNodeRec(node: GraphNode): NodeRunRec {
    return {
      status: "waiting", conversationId: null, conversationStarted: false, submitted: false, seq: 0,
      finishedAt: null, summary: null, outputFiles: null, failure: null,
      notifyKey: null, nextNotes: null,
      kind: nodeKind(node), workspace: "main", workspaceDir: projectDir,
      attempt: 0, maxAttempts: runSettings().maxAttempts, exitCode: null, commandTaskId: null,
      route: null, routeReason: null, loopPasses: {}, loopPending: false, loopNote: null, loopCompactionId: null, checkFailures: 0,

      resumes: 0, resumeAt: null, lastModelError: null, conversationModel: null, resumeNote: null, freshNext: false,
      isolation: nodeKind(node) === "condition" || nodeKind(node) === "milestone" ? "host" : legacyHostTests() ? "host" : effectiveIsolation(node),
      lane: null, branch: null, inputsMerged: false, reviewSnapshot: null, rejectedReview: null,
    };
  }

  async function createRunTask(name: string): Promise<void> {
    await harness.commit(async (tx) => {
      const doc = await runDoc(tx, name);
      const graph = await readGraph(name);
      doc.status = "running";
      for (const node of graph?.nodes ?? []) {
        if (!doc.nodes[node.id]) doc.nodes[node.id] = newNodeRec(node);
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
          ...(r.attempt ? { maxAttempts: runSettings().maxAttempts } : {}),
          ...(r.workspace ? { workspace: r.workspace } : {}),
          ...(r.workspaceDir ? { workspaceDir: r.workspaceDir } : {}),
          ...(r.exitCode !== null && r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
          ...(r.route ? { route: r.route } : {}),
          ...(r.routeReason ? { routeReason: r.routeReason } : {}),
          ...(Object.keys(r.loopPasses).length ? { loopPasses: r.loopPasses } : {}),
          ...(r.checkFailures ? { checkFailures: r.checkFailures } : {}),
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
        }];
      })),
      inbox: doc.inbox,
      ...(doc.graphPr ? { graphPr: doc.graphPr } : {}),
      ...(Object.keys(doc.lanes ?? {}).length ? { lanes: doc.lanes } : {}),
      ...(doc.notes?.length ? { notes: doc.notes } : {}),
      ...(doc.finishedAt ? { finishedAt: doc.finishedAt } : {}),
      ...(doc.previousStatus ? { previousStatus: doc.previousStatus } : {}),
      ...(doc.actions.length ? { actions: doc.actions } : {}),
    };
  };

  const api: RunApi = {
    setHarness(h: Harness): void {
      harness = h;
      for (const l of locks.values()) l.harness = h;
    },

    async startRun(name) {
      const unrunnable = await unrunnableReason(name);
      if (unrunnable) return { ok: false, error: unrunnable };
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
            d.baseCommit ??= baseHead.ok ? baseHead.stdout.trim() : setup.head;
            if (setup.created || !d.graphStart) d.graphStart = setup.head;
            d.baseBranch = d.baseBranch ?? (baseRef.ok ? baseRef.stdout.trim() || "HEAD" : "HEAD");
            d.notes = [...new Set([...(d.notes ?? []), ...setup.notes])];
          }, ctx);
          // Cache handles for other lanes; the active lane is probed and started by dispatch.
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
          d.nodes[id].status = "waiting";
          if (r.kind === "milestone") {
            // The parked approval belonged to the aborted submit tool. Review again in a fresh conversation.
            d.nodes[id].conversationId = null;
            d.nodes[id].freshNext = true;
          }
          d.nodes[id].submitted = false;
          d.nodes[id].resumeAt = null;
          markSuperseded(name, id, r.seq);
          // A fresh requestId/notify key: pi-durable keys a submission once, and the old key already settled on abort.
          d.nodes[id].seq = r.seq + 1;
          d.nodes[id].notifyKey = `node.${id}.${r.seq + 1}`;
          d.nodes[id].resumeNote = `[Graphview] The run was paused and has resumed. Continue where you left off, keep your existing work intact and finish with ${finishTool(r.kind)}.`;
        }
        d.inbox = d.inbox.map((i) => (running.some(([id]) => id === i.node) && !i.resolved && i.kind !== "raise" ? { ...i, resolved: true } : i));
      }, ctx);
      for (const [, r] of running) await abortConversation(r);
      if (doc.runTaskId) await harness.abortTask(doc.runTaskId as never, ctx).catch(() => {});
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
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const pending = d.inbox.find((i) => i.id === item.id && !i.resolved);
        if (!pending) return;
        pending.resolved = true;
        await tx.signal(taskId as never, AskAnswer, `ask.${taskId}`, { text: answer });
      }, ctx);
      return true;
    },

    async decideHeld(name, node, taskId, allow) {
      const doc = await readRun(name);
      const item = doc?.inbox.find((i) => i.id === `held-${taskId}` && i.node === node && !i.resolved);
      if (!item) return false;
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const pending = d.inbox.find((i) => i.id === item.id && !i.resolved);
        if (!pending) return;
        pending.resolved = true;
        await tx.signal(taskId as never, GateDecision, `held.${taskId}`, { allow });
      }, ctx);
      return true;
    },

    async retryNode(name, node, opts) {
      const unrunnable = await unrunnableReason(name);
      if (unrunnable) return { ok: false, error: unrunnable };
      const doc = await readRun(name);
      const rec = doc?.nodes[node];
      if (!doc || !rec || (rec.status === "running" && !opts?.fresh) || doc.status === "finished")
        return { ok: false, error: `node "${node}" cannot be retried now` };
      if (rec.lane && Object.entries(doc.nodes).some(([id, r]) => id !== node && r.lane === rec.lane && r.status === "running"))
        return { ok: false, error: "Another running node is using this lane." };
      const graph = await readGraph(name);
      if (rec.rejectedReview) {
        const refs = await milestoneRefs(name, doc);
        const tips = graph ? incomingHeads(graph, node, doc) : [];
        const unchangedInput = refs.ok && (await Promise.all(tips.map((ref) => contains(ref, refs.sha)))).every(Boolean);
        if (refs.ok && unchangedInput && !refs.pr?.mergeCommit) {
          const diff = await reviewSnapshot(projectDir, refs.baseSha, refs.sha, gitRunner);
          if (diff.ok && diff.snapshot.diffKey === rec.rejectedReview.diffKey)
            return { ok: false, error: "The milestone already requested changes on this diff. Change the graph branch before retrying." };
        }
      }
      // Stop the old attempt (including parked tools) before changing the workspace.
      markSuperseded(name, node, rec.seq);
      await abortConversation(rec);
      let freshNote: string | null = null;
      if (opts?.fresh && rec.lane && rec.branch && existsSync(join(rec.workspaceDir, ".git"))) {
        const saved = await stashLane(rec.workspaceDir, `graphview Start fresh ${name}/${node} ${randomUUID()}`, gitRunner);
        if (!saved.ok) freshNote = saved.error;
        else if (saved.sha) freshNote = `Start fresh saved uncommitted work in a recoverable stash ${saved.sha} in ${rec.workspaceDir}.`;
      }
      if (graph && rec.loopPending && !opts?.fresh) {
        const backs = backEdges(graph).filter((e) => e.from === node && e.route === rec.route);
        if (backs.length) {
          await harness.commit(async (tx) => {
            const d = await runDoc(tx, name);
            if (!d.nodes[node].loopPending || d.nodes[node].seq !== rec.seq) return;
            resetLoop(d, graph, node, backs);
            if (d.status !== "paused") d.status = "running";
          }, ctx);
          if (doc.status !== "paused") await wakeRun(name);
          return { ok: true };
        }
      }
      const notes = rec.nextNotes ?? repairNotes(rec.failure ?? "", rec.kind);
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
      const fresh = opts?.fresh === true || rec.kind === "milestone";
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const r = d.nodes[node];
        if (graph && ["done", "failed", "needs-user"].includes(rec.status)) {
          const roots = [node];
          for (const e of withoutBackEdges(graph).edges) {
            const child = d.nodes[e.to];
            if (e.from !== node || child?.kind !== "condition" || child.status === "running" || child.loopPending) continue;
            child.status = "waiting";
            child.route = null;
            child.routeReason = null;
            child.summary = null;
            child.finishedAt = null;
            child.failure = null;
            child.conversationId = null;
            child.submitted = false;
            child.inputsMerged = false;
            resolveFailItems(d, e.to);
            roots.push(e.to);
          }
          const statuses = Object.fromEntries(Object.entries(d.nodes).map(([id, entry]) => [id, entry.status]));
          for (const id of reopenSkipped(graph, roots, statuses)) d.nodes[id].status = "waiting";
        }
        r.status = "waiting";
        r.route = null;
        r.routeReason = null;
        r.loopPending = false;
        r.submitted = false;
        // A retry is a new submission even in the same conversation.
        r.seq = rec.seq + 1;
        r.notifyKey = `node.${node}.${rec.seq + 1}`;
        r.conversationId = fresh && r.kind !== "milestone" ? null : conv;
        r.freshNext = fresh;
        r.resumeAt = null;
        r.resumes = 0;
        r.lastModelError = null;
        // A manual Retry grants one more attempt beyond the automatic budget.
        if (!(rec.status === "held" && rec.nextNotes && !opts?.fresh)) r.attempt = (r.attempt ?? 0) + 1;
        r.commandTaskId = null;
        r.failure = null;
        r.finishedAt = null;
        r.nextNotes = [notes, freshNote].filter(Boolean).join("\n");
        r.resumeNote = fresh ? null : notes;
        if (freshNote) d.notes = [...d.notes, freshNote];
        for (const item of d.inbox) if (item.node === node && !item.resolved &&
          !(rec.rejectedReview && item.kind === "raise" && item.reason === "changes-requested")) item.resolved = true;
        if (d.status === "attention" || d.status === "done") d.status = "running";
      }, ctx);
      if (doc.status !== "paused") await wakeRun(name);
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

    async syncGraph(name) {
      const graph = await readGraph(name);
      const doc = await readRun(name);
      if (!graph || !doc) return { removed: [], added: [] };
      const inGraph = new Set(graph.nodes.map((n) => n.id));
      const removed = Object.keys(doc.nodes).filter((id) => !inGraph.has(id));
      const added = graph.nodes.filter((n) => !doc.nodes[n.id]).map((n) => n.id);
      // Stop deleted nodes first so none finishes into a node that no longer exists.
      for (const id of removed) {
        markSuperseded(name, id, doc.nodes[id]!.seq);
        await abortConversation(doc.nodes[id]!);
      }
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        for (const id of removed) {
          const rec = d.nodes[id];
          if (rec?.conversationId != null) await tx.retireDoc(NodeIndex, String(rec.conversationId));
          delete d.nodes[id];
          delete d.joins[id];
          delete d.forks[id];
          d.pendingJoins = d.pendingJoins.filter((j) => j !== id);
          for (const item of d.inbox) if (item.node === id) item.resolved = true;
        }
        for (const node of graph.nodes) {
          const rec = d.nodes[node.id];
          if (!rec) { d.nodes[node.id] = newNodeRec(node); continue; }
          if (rec.status === "waiting" && rec.conversationId === null) rec.kind = nodeKind(node); // an edit may change the kind of a node that has not started
        }
        if ((removed.length || added.length) && (d.status === "done" || d.status === "attention")) d.status = "running";
      }, ctx);
      if (removed.length) await lockFor(name).reconcile(ctx);
      const after = await readRun(name);
      if ((removed.length || added.length) && after && ["running"].includes(after.status)) await wakeRun(name);
      return { removed, added };
    },

    async releaseNode(name, node) {
      const rec = (await readRun(name))?.nodes[node];
      if (!rec) return { ok: false, error: `no such node "${node}" in the run` };
      if (rec.status !== "held" && rec.status !== "needs-user") {
        return { ok: false, error: `node "${node}" is ${rec.status}, not held: only a held node can be released` };
      }
      return api.retryNode(name, node);
    },

    async notifyUser(name, node, message) {
      const doc = await readRun(name);
      if (!doc) return { ok: false, error: "this graph has no run state yet" };
      const target = node ?? doc.inbox.find((i) => i.kind === "raise" && !i.resolved && i.to === "architect")?.node
        ?? Object.entries(doc.nodes).find(([, r]) => ["held", "needs-user", "failed"].includes(r.status))?.[0]
        ?? Object.keys(doc.nodes)[0];
      if (!target || !doc.nodes[target]) return { ok: false, error: `no such node "${target ?? node}" in the run` };
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        for (const item of d.inbox) if (item.kind === "raise" && !item.resolved && item.node === target && item.to === "architect") item.to = "user";
        d.inbox = [...d.inbox, {
          id: `notice-${randomUUID()}`, kind: "raise", node: target, conversationId: d.nodes[target]?.conversationId ?? 0,
          taskId: null, reason: "architect-notice", text: message, resolved: false, to: "user",
        }];
      }, ctx);
      return { ok: true, node: target };
    },

    recordAction,
    dispatchRaises,

    watchActions(name, listener) {
      let set = actionListeners.get(name);
      if (!set) actionListeners.set(name, (set = new Set()));
      set.add(listener);
      return () => { set!.delete(listener); if (set!.size === 0 && actionListeners.get(name) === set) actionListeners.delete(name); };
    },

    async forgetGraph(name) {
      const doc = await readRun(name);
      if (doc) {
        // Scheduler first, so it cannot start another node while the sessions are stopped.
        if (doc.runTaskId) await harness.abortTask(doc.runTaskId as never, ctx).catch(() => {});
        for (const rec of Object.values(doc.nodes)) { await abortConversation(rec); }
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
      const cleanup = await deleteGraphBranches({ hostRepo: projectDir, graph: name, runner: gitRunner });
      await harness.commit(async (tx) => {
        const d = await runDoc(tx, name);
        d.status = "finished";
        d.finishedAt = new Date().toISOString();
        d.previousStatus = previous;
        d.lanes = {};
        if (!cleanup.ok) d.notes = [...d.notes, cleanup.error];
      }, ctx);
      return { ok: true, previousStatus: previous, ...(!cleanup.ok ? { warning: cleanup.error } : {}) };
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
      const cleanup = await deleteGraphBranches({ hostRepo: projectDir, graph: name, runner: gitRunner });
      // Retire RunDoc/NodeIndex/LockDoc but KEEP graph.json and Architect conversation (like forgetGraph).
      const docForRetire = await readRun(name);
      if (docForRetire) {
        for (const rec of Object.values(docForRetire.nodes)) { await abortConversation(rec); }
        const hasLock = (await harness.snapshot(LockDoc, name, ctx)) !== undefined;
        await harness.commit(async (tx) => {
          for (const rec of Object.values(docForRetire.nodes)) {
            if (rec.conversationId !== null) await tx.retireDoc(NodeIndex, String(rec.conversationId));
          }
          await tx.retireDoc(RunDoc, name);
          if (hasLock) await tx.retireDoc(LockDoc, name);
        }, ctx);
      }
      return { ok: true, previousStatus: previous, ...(!cleanup.ok ? { warning: cleanup.error } : {}) };
    },

    async reopenGraph(name) {
      const unrunnable = await unrunnableReason(name);
      if (unrunnable) return { ok: false, error: unrunnable };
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
        // The Architect's background turn did not survive the restart: those raises are the user's now.
        for (const item of doc?.inbox ?? []) if (item.kind === "raise" && !item.resolved && item.to === "architect") {
          await handBack(name, item.id, "The server restarted before the Architect resolved this.").catch(() => {});
        }
        if (doc) {
          const raw = await harness.snapshot(RunDoc, name, ctx);
          const obsolete = Object.entries(doc.nodes).filter(([id, rec]) => {
            const old = (raw?.nodes[id] as { pr?: { reviewKey?: string; approvalKey?: string } } | undefined)?.pr;
            return rec.conversationId !== null && ["running", "waiting"].includes(rec.status) &&
              ((rec.kind === "milestone" && !rec.reviewSnapshot) || old?.reviewKey || old?.approvalKey);
          });
          await harness.commit(async (tx) => {
            const d = await runDoc(tx, name);
            for (const [id, rec] of obsolete) {
              const r = d.nodes[id]!;
              r.conversationId = null; r.freshNext = true; r.submitted = false; r.resumeAt = null;
              r.seq = rec.seq + 1; r.notifyKey = `node.${id}.${r.seq}`;
              r.resumeNote = "Graphview upgraded the review flow. Your lane work is intact.";
              for (const item of d.inbox) if (item.node === id && !item.resolved) item.resolved = true;
            }
          }, ctx);
          for (const [id, rec] of obsolete) {
            // Abort both sides of the obsolete reviewer handshake before replay starts.
            const hidden = (raw?.nodes[id] as { pr?: { reviewer?: number } } | undefined)?.pr?.reviewer;
            for (const cid of [rec.conversationId, hidden]) if (typeof cid === "number") {
              const conv = await harness.conversation(cid as never, ctx).catch(() => undefined);
              await conv?.abort(ctx).catch(() => {});
            }
          }
        }
        if (doc && graph) {
          const stale = Object.keys(doc.nodes).filter((id) => !graph.nodes.some((n) => n.id === id));
          if (stale.length) await harness.commit(async (tx) => {
            const x = await runDoc(tx, name);
            for (const id of stale) delete x.nodes[id];
          }, ctx);
        }
        if (!doc || doc.status !== "running" || !graph || await unrunnableReason(name)) {
          if (doc?.status === "paused") {
            for (const rec of Object.values(doc.nodes)) if (rec.status === "waiting" && !rec.submitted && rec.conversationId !== null) {
              const conv = await harness.conversation(rec.conversationId as never, ctx).catch(() => undefined);
              await conv?.abort(ctx).catch(() => {});
            }
          }
          if (doc) await lockFor(name).reconcile(ctx);
          continue;
        }
        await armResumes(name);
        let recovered = false;
        for (const [id, rec] of Object.entries((await readRun(name))?.nodes ?? {})) {
          if (rec.status !== "running") continue;
          if (graph && rec.isolation === "container" && rec.lane) {
            // Don't touch the clone even if starting the container fails; the next exec retries recovery.
            await ensureLaneRunning(name, graph, rec.lane, rec.workspaceDir).catch(() => {});
            if (rec.conversationId !== null) {
              const mounts = nodeOf(graph, id)?.mounts ?? [];
              const expand = (path: string) => path.startsWith("~") ? join(process.env.HOME ?? "", path.slice(2)) : path;
              setNodeFileRoots(rec.conversationId, {
                readRoots: [rec.workspaceDir, ...mounts.map((m) => expand(m.path))],
                writeRoots: [rec.workspaceDir, ...mounts.filter((m) => m.mode === "rw").map((m) => expand(m.path))],
              });
            }
          }
          if (!rec.submitted && !rec.resumeAt) {
            await startByKind(name, id, rec.kind, doc.runTaskId ?? 0);
            recovered = true;
          }
        }
        await lockFor(name).reconcile(ctx);
        if (recovered) await wakeRun(name);
      }
    },
  };

  return {
    nodeExtension, runTask, api,
    runArchitectShell: (command, timeoutMs, signal, onOutput) => runShell(command, timeoutMs, signal, projectDir, onOutput),
  };
}
