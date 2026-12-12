// Node tool cores, shared by every agent runtime.
//
// The durable node tools (submit_output, submit_route, ask_user, pick_branch, load_skill,
// read_graph_file) live here as runtime-agnostic methods of NodeToolService. A runtime adapter
// supplies a NodeToolHost (the engine facilities the core needs) and a per-call ToolCall (the
// durable task api and its abort context); the Pi adapter in run.ts is a thin wrapper. The bridge
// for external CLIs reuses the same methods, so validation, checks and the completion commit are
// never re-implemented per runtime.
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { rm } from "node:fs/promises";
import type { Graph, GraphNode, NodeKind, NodeMount } from "../../shared/types.ts";
import type { AskOption, GraphPrInfo, NodeUsage, RunSegment } from "../../shared/runstate.ts";
import type { SkillStore } from "../skills.ts";
import { commitAll, mergeIntoTarget, type GitRunner } from "./gitflow.ts";
import { createPr, findGraphPr, mergePr, pushBranch, waitForMergeability, type GhRunner, type GraphPullRequest } from "./github.ts";
import { branchRoots, groupForJoin, mergeBranch, type JoinState } from "./join.ts";
import { routeNames } from "./condition.ts";
import { nodeKind, pathProblem } from "../../shared/validate.ts";
import { citedClauses, graphPrBody } from "./milestone.ts";
import type { RaiseKind } from "./raise.ts";
import { removeWorktree, unlinkDeps } from "./worktree.ts";
import type {
  Classified, HostReviewRequest, HostReviewVerdict, InboxRec, IsolationRuntimeSettings, LockManager,
  NodeRunRec, RunDocState,
} from "./run.ts";
import { runSettings } from "./settings.ts";
import { lastCheckExitCode, mergeReadiness, readinessSummary, type ReadinessNode } from "../../shared/readiness.ts";
import type { Materialization } from "./fingerprint.ts";
import { MAX_CHECKS, outputEvidence, outputTail } from "./evidence.ts";
import { redactSecrets } from "../export.ts";

/** What a core returns: the text to hand back to the model, or the signal keys to park on. */
export type ToolResult = { text: string; isError?: boolean } | { park: unknown[] };

const text = (t: string, isError = false): ToolResult => ({ text: t, ...(isError ? { isError: true } : {}) });
const park = (signals: unknown[]): ToolResult => ({ park: signals });

/** The slice of the durable task api the cores use; the Pi tool api satisfies it structurally. */
export interface ToolApi {
  readonly taskId: number | string;
  readonly conversationId: number | string;
  readSignal(signal: any, key: string, context: Context): Promise<any>;
  commit<T>(fn: (tx: any) => Promise<T>, context: Context): Promise<T>;
}

/** Per-invocation adapter: the durable api and the abort/tx context of the tool task. */
export interface ToolCall { api: ToolApi; context: Context }

/** Identity of the node a call acts for, as the bridge knows it from its spool envelope. */
export interface NodeToolContext {
  graph: string;
  node: string;
  seq: number;
  workspaceDir: string;
  kind: NodeKind;
}

export interface CheckResult { ok: boolean; out: string; code: number; killed: boolean; groupAlive: boolean; pid?: number }
export interface MilestoneCheckResult extends CheckResult { timedOut?: boolean; containerUnavailable?: string }
export interface MilestoneRefs {
  ok: true; base: string; head: string; sha: string; baseSha: string; github: boolean; pr: GraphPullRequest | undefined;
}
export type AcceptedResult = { ok: true; conflict?: boolean } | { ok: false; error: string; conflict?: boolean };
interface SignalKey { key(key: string): unknown }

/** Engine facilities a core needs. Pi supplies them from the run closure; the bridge supplies the same. */
export interface NodeToolHost {
  projectDir: string;
  ctx: Context;
  skills?: Pick<SkillStore, "list" | "get">;
  gitRunner: GitRunner;
  ghRunner: GhRunner;
  harness: {
    abortTask(taskId: never, context: Context): Promise<unknown>;
    commit<T>(fn: (tx: any) => Promise<T>, context: Context): Promise<T>;
  };
  signals: { AskAnswer: SignalKey; GateDecision: SignalKey; Grant: SignalKey; PickDone: SignalKey };

  readGraph(name: string): Promise<Graph | null>;
  readRun(name: string, context?: Context): Promise<RunDocState | undefined>;
  runDoc(tx: any, name: string): Promise<RunDocState>;
  nodeOf(graph: Graph, id: string): GraphNode | undefined;
  isSuperseded(name: string, nodeId: string, seq: number): boolean;
  spacesFor(graph: Graph, name: string): any;
  graphBranchOf(name: string): string;
  headRef(branch: string): string;
  tip(ref: string, cwd?: string): Promise<string | null>;
  contains(ancestor: string, head: string, cwd?: string): Promise<boolean>;
  serialize<T>(key: string, work: () => Promise<T>): Promise<T>;
  checkTimeoutMs(): number;
  classify(command: string): Classified;
  nodeIsolation(node: GraphNode): "container" | "host";
  legacyHostTests(): boolean;
  testMode(): boolean;
  nap(ms: number): Promise<unknown>;
  plain<T>(v: T): T;
  normalizeNodeUsage(raw: unknown): NodeUsage;
  recUsageView(rec: Pick<NodeRunRec, "usage" | "usageArchived">): NodeUsage | undefined;
  isolationSettings(): IsolationRuntimeSettings & { hostReview: "ask" | "auto" };

  recordFailure(doc: RunDocState, nodeId: string, why: string): void;
  /** Point a node record at another conversation, releasing the roots of the one it leaves. */
  reuseConversation(r: { conversationId: number | null }, next: number | null): void;
  recordCheckFailure(name: string, nodeId: string, seq: number, why: string, forceHold?: boolean): Promise<void>;
  markDone(doc: RunDocState, nodeId: string, summary: string, files: string[], materialization?: Materialization | null): void;
  /** Provenance record for an accepted result; optional so hosts without fingerprints still work. */
  materializationFor?(name: string, nodeId: string, part: {
    summary: string; files: string[]; route?: string | null; routeReason?: string | null; picked?: string | null;
  }): Promise<Materialization | null>;
  pushInbox(doc: RunDocState, item: InboxRec): void;
  pushHeld(doc: RunDocState, item: Omit<InboxRec, "kind" | "resolved">): void;
  /** Canonical push for a held approval item (design _11 PR2): claimed and dispatched, never throws. */
  fireHeld(graph: string, node: string, itemId: string, text: string, taskId: number): void;
  /** Canonical push for an ask_user question (design _11 PR2): claimed and dispatched, never throws. */
  fireQuestion(graph: string, node: string, taskId: number, question: string, options?: Array<string | AskOption>): void;
  /** Close a node's open timing segment (observability), e.g. when a resolver restarts to waiting. */
  closeSegment(rec: NodeRunRec, endReason: NonNullable<RunSegment["endReason"]>): void;
  raiseNode(name: string, nodeId: string, kind: RaiseKind, details: string, seq: number, rejectedReview?: NodeRunRec["rejectedReview"]): Promise<void>;
  wakeRun(name: string): Promise<void>;
  fireLifecycleHook(event: "node_done" | "node_failed", name: string, nodeId: string): Promise<void>;
  lockFor(graph: string): LockManager;
  activeChecks: Map<number | string, Promise<void>>;
  trackCheck<T>(conversationId: number, check: Promise<T>): Promise<T>;
  requestedNodeAborts: Set<number>;

  execForNode(name: string, nodeId: string, command: string, timeoutMs: number, signal?: AbortSignal, onOutput?: (chunk: string) => void): Promise<CheckResult>;
  runShell(command: string, timeoutMs: number, signal?: AbortSignal, cwd?: string, loginOutput?: (chunk: string) => void): Promise<CheckResult & { timedOut: boolean }>;
  runCheckInContainer(command: string, dir: string, signal?: AbortSignal, meta?: { graph?: string; node?: string; dockerfileRefs?: string[] }, mounts?: NodeMount[]): Promise<MilestoneCheckResult>;
  seedCheckDeps(dir: string): Promise<{ mounts: NodeMount[]; linked: string[] }>;
  checkGateSuffix(command: string): string;
  runMilestoneCheck(command: string, head: string, signal?: AbortSignal, meta?: { graph?: string; node?: string; dockerfileRefs?: string[] }): Promise<MilestoneCheckResult>;
  runMilestoneCheckOnHost(command: string, head: string, signal?: AbortSignal): Promise<MilestoneCheckResult>;
  checkFailure(command: string, result: CheckResult): string | null;
  afterNodeAccepted(name: string, nodeId: string, summary: string): Promise<AcceptedResult>;
  validateOutputs(root: string, node: GraphNode): Promise<{ ok: true; files: string[] } | { ok: false; why: string }>;
  mergeGraphHead(name: string, head: string): Promise<{ ok: true } | { ok: false; error: string; conflicted?: string[] }>;
  milestoneRefs(name: string, doc: RunDocState, signal?: AbortSignal): Promise<MilestoneRefs | { ok: false; error: string }>;
  movedBase(refs: MilestoneRefs): string;
  graphPrInfo(refs: MilestoneRefs, state: GraphPrInfo["state"], pr?: GraphPullRequest): GraphPrInfo;
  completeMilestone(name: string, nodeId: string, rec: NodeRunRec, refs: MilestoneRefs, summary: string, mergedSha?: string): Promise<ToolResult>;
  fetchRemoteBase(base: string): Promise<{ ok: true; sha: string | null } | { ok: false; error: string }>;
  commitResolverTree(dir: string, message: string): Promise<{ ok: true; sha: string } | { ok: false; error: string }>;
  resolverStatus(dir: string): Promise<Map<string, string>>;
  joinHeads(graph: Graph, id: string, doc: RunDocState, group: any): Record<string, string[]>;
  applyJoinBranches(name: string, nodeId: string, rec: NodeRunRec, state: JoinState, heads: Record<string, string[]>, roots: string[]): Promise<{ state: JoinState; error?: string }>;
  autoReviewHost(req: HostReviewRequest): Promise<HostReviewVerdict | null>;
  recordHostReviewAllow(graph: string, node: string, command: string, reason: string): Promise<void>;
  signalGateAllow(api: any, key: string, context: any): Promise<void>;
  transcriptTail(conversationId: number): Promise<string[]>;
}

const ASK_OPTION_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ASK_OPTION_MAX = 8;
const ASK_OPTION_LABEL_MAX = 120;

/**
 * Validate ask_user `args.options`. Legacy string ids pass through unvalidated beyond non-empty/unique
 * (branch root ids and old callers may not match the typed id rule); typed {id,label} options must use
 * `^[a-z0-9][a-z0-9-]{0,63}$` ids with non-empty labels of at most 120 chars. At most 8 options in any form.
 * An empty/absent list means "no constraint" (free-text answer), matching the pre-options behaviour.
 */
export function normalizeAskOptions(raw: unknown): { options?: Array<string | AskOption>; error?: string } {
  if (!Array.isArray(raw) || raw.length === 0) return {};
  if (raw.length > ASK_OPTION_MAX) return { error: `ask_user options: at most ${ASK_OPTION_MAX} options are allowed (got ${raw.length}). Retry with fewer options, or none for a free-text question.` };
  const seen = new Set<string>();
  const options: Array<string | AskOption> = [];
  for (const o of raw) {
    if (typeof o === "string") {
      if (!o) return { error: "ask_user options: option ids must be non-empty strings or {id, label} objects." };
      if (seen.has(o)) return { error: `ask_user options: duplicate option id ${JSON.stringify(o)}.` };
      seen.add(o);
      options.push(o);
      continue;
    }
    if (!o || typeof o !== "object") return { error: "ask_user options: each option must be a string id or an {id, label} object." };
    const { id, label } = o as { id?: unknown; label?: unknown };
    if (typeof id !== "string" || !ASK_OPTION_ID_RE.test(id))
      return { error: `ask_user options: option id ${JSON.stringify(id ?? "")} is invalid; ids must match ^[a-z0-9][a-z0-9-]{0,63}$ (lowercase letters, digits, hyphens). Retry with a valid id.` };
    if (typeof label !== "string" || !label.trim())
      return { error: `ask_user options: option ${JSON.stringify(id)} needs a non-empty label.` };
    if (label.length > ASK_OPTION_LABEL_MAX)
      return { error: `ask_user options: option ${JSON.stringify(id)} label is ${label.length} characters; the limit is ${ASK_OPTION_LABEL_MAX}. Shorten the label and retry.` };
    if (seen.has(id)) return { error: `ask_user options: duplicate option id ${JSON.stringify(id)}.` };
    seen.add(id);
    options.push({ id, label });
  }
  return { options };
}

/** The answerable ids of a stored question item, from either stored shape (legacy strings are their own id). */
export const askOptionIds = (options?: Array<string | AskOption>): string[] =>
  (options ?? []).map((o) => (typeof o === "string" ? o : o.id));

export class NodeToolService {
  private readonly host: NodeToolHost;
  constructor(host: NodeToolHost) { this.host = host; }

  async askUser(nodeCtx: NodeToolContext | null, args: any, call: ToolCall): Promise<ToolResult> {
    const { runDoc, pushInbox } = this.host;
    const { AskAnswer } = this.host.signals;
    const { api, context } = call;
    // Invalid options error back to the model instead of parking: the node must not wait on a question it can never accept an answer to.
    const checked = normalizeAskOptions(args.options);
    if (checked.error) return text(checked.error, true);
    const key = `ask.${api.taskId}`;
    const state = await api.readSignal(AskAnswer, key, context);
    if (state?.kind === "value") return text(`The user answered: ${state.value.text}`);
    if (state !== undefined) return text("no answer came", true);
    const where = nodeCtx && { graph: nodeCtx.graph, node: nodeCtx.node };
    if (where) {
      await api.commit(async (tx) => {
        const doc = await runDoc(tx, where.graph);
        pushInbox(doc, {
          id: `ask-${api.taskId}`, kind: "question", node: where.node,
          conversationId: Number(api.conversationId), taskId: Number(api.taskId),
          text: String(args.question), reason: "awaiting answer",
          ...(checked.options ? { options: checked.options } : {}),
          resolved: false,
        });
      }, context);
      this.host.fireQuestion(where.graph, where.node, Number(api.taskId), String(args.question), checked.options);
    }
    return park([AskAnswer.key(key)]);
  }

  async submitRoute(nodeCtx: NodeToolContext | null, args: any, call: ToolCall): Promise<ToolResult> {
    const { readGraph, runDoc, nodeOf, isSuperseded } = this.host;
    const { api, context } = call;
    const where = nodeCtx && { graph: nodeCtx.graph, node: nodeCtx.node };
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
  }

  async submitOutput(nodeCtx: NodeToolContext | null, args: any, call: ToolCall): Promise<ToolResult> {
    const {
      readGraph, readRun, runDoc, nodeOf, isSuperseded, harness,
      ctx, projectDir, gitRunner, ghRunner, activeChecks, afterNodeAccepted,
      applyJoinBranches, autoReviewHost, checkFailure, checkGateSuffix, checkTimeoutMs, classify,
      commitResolverTree, completeMilestone, contains, execForNode, fetchRemoteBase, fireLifecycleHook,
      graphBranchOf, graphPrInfo, headRef, isolationSettings, joinHeads, legacyHostTests,
      lockFor, markDone, mergeGraphHead, milestoneRefs, movedBase, nap, materializationFor,
      nodeIsolation, normalizeNodeUsage, plain, pushHeld, pushInbox, raiseNode,
      recUsageView, recordCheckFailure, recordFailure, recordHostReviewAllow, requestedNodeAborts, resolverStatus,
      reuseConversation,
      runCheckInContainer, runMilestoneCheck, runMilestoneCheckOnHost, runShell, seedCheckDeps, serialize,
      signalGateAllow, spacesFor, testMode, tip, trackCheck, transcriptTail,
      validateOutputs, wakeRun,
    } = this.host;
    const { GateDecision, Grant } = this.host.signals;
    const { api, context } = call;
    const where = nodeCtx && { graph: nodeCtx.graph, node: nodeCtx.node };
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
    const saveCheck = async (command: string, result: CheckResult, started: number) => {
      await api.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const r = d.nodes[where.node];
        if (!r || r.seq !== rec.seq) return;
        r.evidence ??= { checks: [], outputs: [], reports: [], verified: false };
        r.evidence.checks.push({ command, exitCode: result.code, durationMs: Math.max(0, Date.now() - started), outputTail: outputTail(String(redactSecrets(result.out))) });
        if (r.evidence.checks.length > MAX_CHECKS) r.evidence.checks.splice(0, r.evidence.checks.length - MAX_CHECKS);
      }, context);
    };

    const isolation = rec.isolation ?? nodeIsolation(node);
    // Container nodes have no command gate and no graph lock; checks run inside the lane container.
    // Milestone checks run in an ephemeral container, but fall back to the host only through this
    // same gate (below), so they always take it.
    // A milestone also gates the graph-level verify suite here, before either runs below.
    // Deduped by command text (a verify entry equal to output.check runs once, as the
    // milestone check) and labelled by position, never by value.
    const gatedChecks: { command: string; isVerify: boolean }[] = [];
    {
      const seen = new Set<string>();
      const push = (c: string | null | undefined, isVerify: boolean) => {
        if (c?.trim() && !seen.has(c)) { seen.add(c); gatedChecks.push({ command: c, isVerify }); }
      };
      push(node.output.check, false);
      if (rec.kind === "milestone") for (const c of graph.verify ?? []) push(c, true);
    }
    if (gatedChecks.length && (isolation !== "container" || rec.kind === "milestone")) {
      for (const { command } of gatedChecks) {
        const cls = classify(command);
        if (cls.block) return holdCheck(`Check command blocked: ${cls.block} (${command})`);
        if (cls.hold) {
          const suffix = checkGateSuffix(command);
          const key = `held-check.${api.taskId}.${suffix}`;
          const state = await api.readSignal(GateDecision, key, context);
          if (state?.kind === "value" && !state.value.allow) return holdCheck(`The user denied the check command: ${command}`);
          if (state === undefined) {
            let reviewerAllowed = false;
            if (isolationSettings().hostReview === "auto") {
              const verdict = await autoReviewHost({
                graph: name, node: where.node, command,
                cwd: rec.workspaceDir ?? projectDir,
                verdict: "hold", reason: "risky check command",
                transcriptTail: await transcriptTail(Number(api.conversationId)),
                signal: context.abortSignal, parentConversationId: Number(api.conversationId),
              });
              if (verdict?.decision === "allow") {
                await recordHostReviewAllow(name, where.node, command, verdict.reason);
                await signalGateAllow(api, key, context);
                reviewerAllowed = true;
              } else if (verdict?.decision === "deny") {
                return holdCheck(`Auto-review denied the check command: ${verdict.reason} (${command})`);
              }
              // No verdict (timeout/error): fall through to the user held gate below, never auto-allow.
            }
            if (!reviewerAllowed) {
              await api.commit(async (tx) => {
                const doc = await runDoc(tx, name);
                pushInbox(doc, {
                  id: `held-check-${api.taskId}-${suffix}`, kind: "held", node: where.node,
                  conversationId: Number(api.conversationId), taskId: Number(api.taskId),
                  text: command, reason: "risky check command", resolved: false,
                });
              }, context);
              this.host.fireHeld(name, where.node, `held-check-${api.taskId}-${suffix}`, command, Number(api.taskId));
              return park([GateDecision.key(key)]);
            }
          }
        }
      }
    }

    // A parked milestone merge resolver submits from its worktree, not as a verdict: commit the
    // pending merge there, publish it to the graph branch, then restart this node into review
    // in a fresh conversation (waiting + failure marker, like a check-failure continuation).
    if (rec.kind === "milestone" && rec.milestoneResolver) {
      const state = rec.milestoneResolver;
      const dir = state.dir;
      const heldLock = await lockFor(name).acquire(Number(api.taskId), "lock.submit", context);
      if (!heldLock.granted) return park([Grant.key(heldLock.key)]);
      try {
        const validated = await validateOutputs(dir, node);
        if (!validated.ok) {
          await raiseNode(name, where.node, "contract", validated.why, rec.seq);
          return text(validated.why, true);
        }
        if (node.output.check) {
          // Snapshot before the check: commitResolverTree's `add -A` must never publish files the
          // check itself wrote outside the conflicted set.
          const seeded = await seedCheckDeps(dir);
          try {
            const preCheckStatus = await resolverStatus(dir);
            const checkStarted = Date.now();
            let result = await trackCheck(Number(api.conversationId), runCheckInContainer(node.output.check, dir, context.abortSignal,
              { graph: name, node: where.node, dockerfileRefs: [state.head, state.target] }, seeded.mounts));
            if (result.containerUnavailable !== undefined) {
              // Same fail-closed fallback as the milestone check, but its OWN gate: an Allow of the
              // risky-check gate above (user or auto-reviewer) never counts as consent to run
              // candidate code on the host — this fallback is always presented separately.
              const suffix = checkGateSuffix(node.output.check);
              const key = `held-check-host.${api.taskId}.${suffix}`;
              const gate = await api.readSignal(GateDecision, key, context);
              if (gate?.kind === "value" && !gate.value.allow)
                return failCheck(`Milestone check container unavailable (${result.containerUnavailable}) and the user denied running it on the host: ${node.output.check}`);
              if (gate === undefined) {
                await api.commit(async (tx) => {
                  const doc = await runDoc(tx, name);
                  pushInbox(doc, {
                    id: `held-check-host-${api.taskId}-${suffix}`, kind: "held", node: where.node,
                    conversationId: Number(api.conversationId), taskId: Number(api.taskId),
                    text: node.output.check!, reason: "run milestone check on host (container unavailable)", resolved: false,
                  });
                }, context);
                this.host.fireHeld(name, where.node, `held-check-host-${api.taskId}-${suffix}`, node.output.check!, Number(api.taskId));
                return park([GateDecision.key(key)]);
              }
              result = await trackCheck(Number(api.conversationId), runShell(node.output.check, checkTimeoutMs(), context.abortSignal, dir));
            }
            await saveCheck(node.output.check, result, checkStarted);
            const failure = checkFailure(node.output.check, result);
            if (failure) return failCheck(failure, result.groupAlive);
            const postCheckStatus = await resolverStatus(dir);
            const offending = [...postCheckStatus.entries()]
              .filter(([path, xy]) => preCheckStatus.get(path) !== xy).map(([path]) => path);
            if (offending.length)
              return failCheck(`The milestone check changed files outside the conflicted set (${state.files.join(", ")}): ${offending.join(", ")}. The resolved merge was not committed; remove those changes and submit again.`, false);
          } finally {
            // Drop the dep symlinks on every path (denied fallback, held-host sleep, failure):
            // commitResolverTree's `git add -A` must never publish them into the graph branch.
            await unlinkDeps(dir);
          }
        }
        context.abortSignal?.throwIfAborted();
        if (isSuperseded(name, where.node, rec.seq)) return text("This submission is no longer active.", true);
        // Stale-tip guard (still under the graph lock): the graph tip or incoming head must not
        // have moved since this resolver was parked (its HEAD / MERGE_HEAD). A moved tip means the
        // resolution was made against a stale base — discard the worktree and re-park fresh.
        const parkedTarget = await tip("HEAD", dir);
        const parkedHead = await tip("MERGE_HEAD", dir);
        const currentTarget = await tip(headRef(state.target));
        const currentHead = await tip(state.head);
        if (!parkedTarget || !currentTarget || currentTarget !== parkedTarget || (parkedHead && currentHead !== parkedHead)) {
          const staleNote = `Milestone merge resolver was parked against a stale tip of ${state.target} (or its incoming head moved); restarting it against the current ${graphBranchOf(name)}.`;
          const cleared = await harness.commit(async (tx) => {
            const d = await runDoc(tx, name);
            const r = d.nodes[where.node];
            if (!r || r.seq !== rec.seq || r.status !== "running") return false;
            const folded = recUsageView(r) ?? normalizeNodeUsage(r.usageArchived);
            r.usageArchived = folded;
            r.usage = folded;
            reuseConversation(r, null);
            r.freshNext = true;
            r.milestoneResolver = null;
            r.workspaceDir = projectDir;
            r.reviewSnapshot = null;
            this.host.closeSegment(r, "superseded");
            r.status = "waiting";
            r.submitted = false;
            r.failure = staleNote;
            if (!d.notes.includes(staleNote)) d.notes.push(staleNote);
            return true;
          }, ctx).catch(() => false);
          if (!cleared) return text("This submission is no longer active.", true);
          await removeWorktree(projectDir, dir).catch(() => {});
          await rm(state.parentDir, { recursive: true, force: true }).catch(() => {});
          await wakeRun(name);
          return text(`${staleNote} Graphview restarts this milestone against the current tips. Stop here.`);
        }
        const committed = await commitResolverTree(dir, `Resolve milestone merge ${state.head} into ${state.target}\n\n${String(args.summary)}`);
        if (!committed.ok) return text(`${committed.error}\nResolve the merge in ${dir} and submit again.`, true);
        const published = await mergeGraphHead(name, committed.sha);
        if (!published.ok) {
          await raiseNode(name, where.node, "conflict", published.error, rec.seq);
          return text(published.error);
        }
        await harness.commit(async (tx) => {
          const d = await runDoc(tx, name);
          const r = d.nodes[where.node];
          if (!r || r.seq !== rec.seq || r.status !== "running") return;
          // Discard the resolver conversation (its tools/cwd point at the worktree being
          // removed): fold its usage like a paused milestone, review in a fresh one.
          const folded = recUsageView(r) ?? normalizeNodeUsage(r.usageArchived);
          r.usageArchived = folded;
          r.usage = folded;
          reuseConversation(r, null);
          r.freshNext = true;
          r.milestoneResolver = null;
          r.workspaceDir = projectDir;
          r.reviewSnapshot = null;
          this.host.closeSegment(r, "superseded");
          r.status = "waiting";
          r.submitted = false;
          r.failure = `Milestone merge resolved; restarting to review ${graphBranchOf(name)}.`;
        }, ctx);
        await removeWorktree(projectDir, dir).catch(() => {});
        await rm(state.parentDir, { recursive: true, force: true }).catch(() => {});
        await wakeRun(name);
        return text(`Resolved the merge of ${state.head} into ${state.target} and published it to ${graphBranchOf(name)}. Graphview restarts this milestone to review the updated graph diff. Stop here.`);
      } finally {
        await activeChecks.get(Number(api.conversationId))?.catch(() => {});
        await lockFor(name).release(Number(api.taskId), withoutAbortSignal(context)).catch(() => {});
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
      if (verdict === "changes" && !citedClauses(String(args.summary)).length)
        return text("A changes verdict must cite a review contract clause in its summary, e.g. \"C3: the retry path has no test\".", true);
      if (gatedChecks.length) {
        const held = await lockFor(name).acquire(Number(api.taskId), "lock.submit", context);
        if (!held.granted) return park([Grant.key(held.key)]);
        try {
          // The verify suite gets one check-timeout budget counted from its first command
          // (the milestone's own check keeps its full timeout and does not count). The
          // budget only refuses to *start* a new verify command; a command already running
          // stays bounded by its own timeout, so the suite can hold the lock for up to
          // ~two check timeouts (one budget + the last command's own timeout).
          let verifyStarted: number | undefined;
          for (const { command, isVerify } of gatedChecks) {
            if (isVerify) {
              verifyStarted ??= Date.now();
              if (Date.now() - verifyStarted > checkTimeoutMs())
                return failCheck("Graph verify failed: the verify suite exceeded its total time budget before starting this command (one check timeout from the first verify command; a running command keeps its own timeout).", false);
            }
            const checkStarted = Date.now();
            let result = await trackCheck(Number(api.conversationId), runMilestoneCheck(command, reviewed.head, context.abortSignal,
              { graph: name, node: where.node, dockerfileRefs: [reviewed.head, reviewed.base] }));
            if (result.containerUnavailable !== undefined) {
              // Fail closed: candidate code must not run on the host because Podman/a container
              // happened to be unavailable. The host fallback has its OWN gate: a risky-check
              // Allow above (user or auto-reviewer) never counts as consent for the host run.
              const suffix = checkGateSuffix(command);
              const key = `held-check-host.${api.taskId}.${suffix}`;
              const state = await api.readSignal(GateDecision, key, context);
              if (state?.kind === "value" && !state.value.allow)
                return failCheck(`Milestone check container unavailable (${result.containerUnavailable}) and the user denied running it on the host: ${command}`);
              if (state === undefined) {
                await api.commit(async (tx) => {
                  const doc = await runDoc(tx, name);
                  pushInbox(doc, {
                    id: `held-check-host-${api.taskId}-${suffix}`, kind: "held", node: where.node,
                    conversationId: Number(api.conversationId), taskId: Number(api.taskId),
                    text: command, reason: "run milestone check on host (container unavailable)", resolved: false,
                  });
                }, context);
                this.host.fireHeld(name, where.node, `held-check-host-${api.taskId}-${suffix}`, command, Number(api.taskId));
                return park([GateDecision.key(key)]);
              }
              result = await trackCheck(Number(api.conversationId), runMilestoneCheckOnHost(command, reviewed.head, context.abortSignal));
            }
            await saveCheck(command, result, checkStarted);
            const failure = checkFailure(command, result);
            if (failure) return failCheck(isVerify ? `Graph verify failed: ${failure}` : failure, result.groupAlive);
          }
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

      const readinessNodes: Record<string, ReadinessNode> = Object.fromEntries(graph.nodes.map((n): [string, ReadinessNode] => {
        const r = doc.nodes[n.id];
        return [n.id, {
          id: n.id, title: n.title, status: r?.status ?? "waiting", hasCheck: !!n.output.check,
          failure: r?.failure ?? null, checkFailures: r?.checkFailures ?? 0, attempt: r?.attempt,
          // Join conflicts are remaining-conflict state, cleared when the join completes;
          // ignore any historical list a legacy done join still carries. mergeConflict
          // (cleared on success) stays the remaining-conflict signal for done nodes.
          conflicts: [...(r?.status === "done" ? [] : doc.joins[n.id]?.conflicts ?? []), ...(r?.mergeConflict?.files ?? [])],
          findings: doc.inbox.filter((i) => i.node === n.id && !i.resolved).length,
          routeSkipped: r?.status === "skipped" && r?.summary === "skipped: upstream route was not taken",
          evidenceVerified: r?.evidence ? r.evidence.verified : undefined,
          lastCheckExitCode: lastCheckExitCode(r?.evidence?.checks, n.output.check),
        }];
      }));
      const readiness = mergeReadiness(graph, where.node, readinessNodes, doc.readinessOverrides);
      if (readiness.blocked && !readiness.overridden) {
        // Fail closed: a milestone may not merge while an upstream node is unverified. The user can
        // override once, and the override is logged with the exact blocked set it covered.
        const readinessTaskId = Number(api.taskId);
        const readinessKey = `held-readiness.${readinessTaskId}`;
        const readinessDecision = await api.readSignal(GateDecision, readinessKey, context);
        if (readinessDecision === undefined) {
          const blockedText = readinessSummary(readiness);
          await api.commit(async (tx) => {
            const d = await runDoc(tx, name);
            pushHeld(d, { id: `held-readiness-${readinessTaskId}`, node: where.node, conversationId: Number(api.conversationId),
              taskId: readinessTaskId, text: blockedText, reason: "merge readiness" });
          }, context);
          this.host.fireHeld(name, where.node, `held-readiness-${readinessTaskId}`, blockedText, readinessTaskId);
          return park([GateDecision.key(readinessKey)]);
        }
        if (readinessDecision.kind !== "value" || !readinessDecision.value.allow)
          return hold("merge-denied", "The user denied the merge: upstream nodes are unverified.");
        await api.commit(async (tx) => {
          const d = await runDoc(tx, name);
          // Keep only the latest override per milestone: stale ones can never apply to a
          // changed blocked set, and an unbounded log would re-apply an old identical set.
          d.readinessOverrides = [...d.readinessOverrides.filter((o) => o.node !== where.node),
            { node: where.node, fingerprint: readiness.fingerprint,
              at: new Date().toISOString(), reason: "user override at the merge gate" }];
        }, context);
      }

      // The approval wait belongs to THIS durable tool task. A paused or aborted conversation
      // cannot leave a stored key that a later submission accidentally waits on.
      const taskId = Number(api.taskId);
      const key = `held-merge.${taskId}`;
      const decision = await api.readSignal(GateDecision, key, context);
      let prNumber = refs.pr?.number;
      let prUrl = refs.pr?.url;
      if (refs.github && (!prNumber || refs.pr?.headRefOid !== refs.sha)) {
        const pushed = await pushBranch({ hostRepo: projectDir, branch: refs.head, sha: refs.sha, runner: gitRunner });
        if (!pushed.ok) return hold("base-moved", pushed.error);
      }
      if (refs.github && !prNumber) {
        const pr = await createPr({ hostRepo: projectDir, base: refs.base, head: refs.head,
          title: `${name}: graph PR`, body: graphPrBody(summary, graph), runner: ghRunner });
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
          pushHeld(doc, { id: `held-merge-${taskId}`, node: where.node, conversationId: Number(api.conversationId), taskId,
            text: `Merge graph PR ${prUrl ?? ""} from ${refs.head} into ${refs.base}?`, reason: "graph PR merge" });
        }, context);
        this.host.fireHeld(name, where.node, `held-merge-${taskId}`, `Merge graph PR ${prUrl ?? ""} from ${refs.head} into ${refs.base}?`, taskId);
        return park([GateDecision.key(key)]);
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
    if (!held.granted) return park([Grant.key(held.key)]);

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
        const checkStarted = Date.now();
        const check = await execForNode(name, where.node, node.output.check, checkTimeoutMs(), context.abortSignal);
        await saveCheck(node.output.check, check, checkStarted);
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
        await fireLifecycleHook("node_failed", name, where.node);
        await wakeRun(name);
        const retrying = (await readRun(name))?.nodes[where.node]?.status === "waiting";
        return text(`${accepted.error}\n${retrying ? "Graphview restarts the node automatically. " : ""}Stop here.`, true);
      }
      await recordResolvedJoin?.();
      const materialization = await materializationFor?.(name, where.node, { summary: String(args.summary), files });
      const captured = await outputEvidence(rec.workspaceDir ?? projectDir, files);
      await api.commit(async (tx) => {
        const d = await runDoc(tx, name);
        const current = d.nodes[where.node];
        if (current?.status !== "running" || current.seq !== rec.seq) return;
        const checks = current.evidence?.checks ?? [];
        current.evidence = { checks, ...captured, verified: captured.verified && (!node.output.check || (checks.length > 0 && checks.at(-1)?.command === node.output.check && checks.at(-1)?.exitCode === 0)) };
        // A resolved join's conflicts are history, not remaining state: clear them in the
        // same commit that marks it done so readiness never blocks on a resolved join.
        if (d.joins[where.node]) d.joins[where.node]!.conflicts = [];
        markDone(d, where.node, args.summary, files, materialization ?? null);
      }, context);
      await fireLifecycleHook("node_done", name, where.node);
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
  }
  async pickBranch(nodeCtx: NodeToolContext | null, args: any, call: ToolCall): Promise<ToolResult> {
    const { readGraph, readRun, runDoc, nodeOf, harness, plain, projectDir, spacesFor, legacyHostTests, joinHeads, applyJoinBranches } = this.host;
    const { PickDone } = this.host.signals;
    const { api, context } = call;
    const where = nodeCtx && { graph: nodeCtx.graph, node: nodeCtx.node };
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
  }

  async loadSkill(_nodeCtx: NodeToolContext | null, args: any, _call: ToolCall): Promise<ToolResult> {
    const { skills, projectDir } = this.host;
    const a = args;
    try {
      const store = skills;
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
  }

  async readGraphFile(nodeCtx: NodeToolContext | null, args: any, call: ToolCall): Promise<ToolResult> {
    const { readRun, gitRunner, projectDir } = this.host;
    const { api, context } = call;
    const where = nodeCtx && { graph: nodeCtx.graph, node: nodeCtx.node };
    const rec = where && (await readRun(where.graph))?.nodes[where.node];
    if (!rec?.reviewSnapshot || rec.conversationId !== Number(api.conversationId) || pathProblem(args.path))
      return text("No milestone snapshot or invalid path.", true);
    const git = await gitRunner(["show", `${rec.reviewSnapshot.head}:${args.path}`], projectDir);
    return git.ok ? text(git.stdout.slice(0, runSettings().readMaxBytes)) : text(git.stderr, true);
  }
}
