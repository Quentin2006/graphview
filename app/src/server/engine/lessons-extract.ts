// Pure lesson extraction from durable run state. No I/O here (like inspect.ts): the store hands over
// the graph, a run view, the Architect action log and the clock, and persists the drafts it gets back.
import type { Graph, NodeKind } from "../../shared/types.ts";
import type { ArchitectAction, GraphStatus, NodeStatus } from "../../shared/runstate.ts";
import {
  LESSON_BODY_MAX, LESSON_SNIPPET_MAX, LESSON_TITLE_MAX, clipText, isLessonKind, oneLine,
  type LessonEvidence, type LessonKind,
} from "../../shared/lessons.ts";
import { redactSecrets } from "../export.ts";
import { SECRET_PATTERNS } from "../library.ts";
import { classifyModelFailure, isAuthModelFailure } from "./run.ts";

/** The run fields extraction needs. Both LiveRunState/LiveNode and RunDocState/NodeRunRec satisfy it. */
export interface LessonNodeInput {
  status: NodeStatus;
  kind?: NodeKind;
  attempt?: number;
  checkFailures?: number;
  finishedAt?: string | null;
  failure?: string | null;
  route?: string | null;
  lastModelError?: string | null;
}

export interface LessonInboxInput {
  kind: string;
  node: string;
  reason?: string;
  resolved?: boolean;
}

export interface LessonRunInput {
  status: GraphStatus;
  nodes: Record<string, LessonNodeInput>;
  inbox?: readonly LessonInboxInput[];
  finishedAt?: string | null;
  budget?: "warn" | "stop";
  tokenStopLatched?: boolean;
}

/** One lesson before the store assigns id/support/sourceKeys/timestamps. */
export interface LessonDraft {
  kind: LessonKind;
  /** Stable content signature: the same cause in a later run maps to the same lesson. */
  signature: string;
  title: string;
  body: string;
  evidence: LessonEvidence;
}

const terminalGraph = (s: GraphStatus): boolean => s === "done" || s === "attention" || s === "finished";

/** Strip home-directory prefixes (Linux, macOS, Windows): only project-relative paths are stored. */
const stripHome = (s: string): string =>
  s
    .replace(/\/home\/[^/\s"']+/g, "~")
    .replace(/\/Users\/[^/\s"']+/g, "~")
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+/g, "~")
    .replace(/\$\{?HOME\}?/g, "~")
    .replace(/~[A-Za-z0-9_.-]+\//g, "~/");

/**
 * The only free text a lesson stores. Redacted and path-stripped first; if a secret pattern still
 * fires afterwards the snippet is dropped and the templated fact is kept.
 */
function safeSnippet(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const redacted = String(redactSecrets(stripHome(oneLine(text))));
  const clipped = clipText(redacted, LESSON_SNIPPET_MAX);
  if (!clipped || SECRET_PATTERNS.some(([, re]) => re.test(clipped))) return undefined;
  return clipped;
}

/**
 * Auth, transient and other model failures are infrastructure, not lessons: a bad key or a timeout
 * says nothing about how to run the graph. A recorded model error that is neither auth nor transient
 * is fatal (context overflow, bad request, ...), so it is skipped too.
 */
function isInfraFailure(failure: string | null | undefined, lastModelError: string | null | undefined): boolean {
  const detail = failure ?? "";
  const reason = lastModelError ?? "";
  if (!detail && !reason) return false;
  return isAuthModelFailure(reason, detail) || classifyModelFailure(reason, detail) !== null || reason.trim() !== "";
}

function failureAdvice(kind: LessonKind): string {
  switch (kind) {
    case "check-failed": return "A check rejected this node's output. Read the check output, fix the files it names, and resubmit.";
    case "max-attempts": return "This node used every attempt. Split the work into smaller steps or make its output contract more specific.";
    case "loop-exhausted": return "A loop hit its pass budget. Check the loop condition, or raise loopBudget for this graph.";
    case "conflict": return "A merge conflicted. Keep branches smaller, or resolve the conflict before the next run.";
    case "contract": return "A hand-over did not match the contract. Make the input/output file names explicit on the edge.";
    case "changes-requested": return "Review asked for changes. Address the review notes before resubmitting.";
    case "base-moved": return "The base branch moved during the run. Rebase on the new base and re-run.";
    case "merge-denied": return "The merge was denied. Check branch permissions and the pull request state.";
    default: return "This node failed. Read its failure text and fix the cause before retrying.";
  }
}

const title = (s: string): string => clipText(oneLine(s), LESSON_TITLE_MAX);
const body = (s: string): string => clipText(oneLine(s), LESSON_BODY_MAX);

/** The lesson kind of a terminal node: its unresolved raise reason, else node-failed. */
function failureKind(reason: string | undefined): LessonKind {
  return isLessonKind(reason) ? reason : "node-failed";
}

/**
 * Rules (design #9): terminal failed/needs-user node, recovered node, graph pattern at terminal,
 * Architect interventions, token-budget stop. Skipped, running and waiting nodes produce nothing.
 */
export function extractLessons(
  graph: Graph, run: LessonRunInput, actions: readonly ArchitectAction[] = [], now: string = new Date().toISOString(),
): LessonDraft[] {
  const drafts: LessonDraft[] = [];
  const fallbackAt = run.finishedAt ?? now;
  const graphNode = (id: string) => graph.nodes.find((n) => n.id === id);
  const kindOf = (id: string, n: LessonNodeInput): string => n.kind ?? graphNode(id)?.kind ?? "agent";
  const unresolvedRaise = (id: string) => run.inbox?.find((i) => i.node === id && i.kind === "raise" && !i.resolved);

  /** Failure kind per node id, for the graph-pattern rule. */
  const failures = new Map<string, LessonKind>();

  for (const [id, n] of Object.entries(run.nodes)) {
    const nodeKind = kindOf(id, n);
    const at = n.finishedAt ?? fallbackAt;

    // 1. Terminal failed / needs-user node.
    const failed = n.status === "failed" || n.status === "needs-user" || n.status === "held";
    if (failed && !isInfraFailure(n.failure, n.lastModelError)) {
      const kind = failureKind(unresolvedRaise(id)?.reason);
      failures.set(id, kind);
      const snippet = safeSnippet(n.failure);
      drafts.push({
        kind, signature: `${kind}|${nodeKind}|${id}`,
        title: title(kind === "node-failed" ? `Node "${id}" failed` : `Node "${id}" raised ${kind}`),
        body: body(failureAdvice(kind)),
        evidence: {
          graph: graph.name, node: id, nodeKind, at,
          ...(n.attempt !== undefined ? { attempts: n.attempt } : {}),
          ...(n.route ? { route: n.route } : {}),
          ...(snippet ? { snippet } : {}),
        },
      });
    }

    // 2. Recovered node: positive lessons are the most reliable.
    if (n.status === "done" && ((n.checkFailures ?? 0) > 0 || (n.attempt ?? 0) > 1)) {
      drafts.push({
        kind: "retry-succeeded", signature: `retry-succeeded|${nodeKind}|${id}`,
        title: title(`Node "${id}" recovered after retries`),
        body: body("This node recovered after a retry or a failed check. When a node fails, read the failure and fix the named files instead of resubmitting unchanged output."),
        evidence: {
          graph: graph.name, node: id, nodeKind, at,
          ...(n.attempt !== undefined ? { attempts: n.attempt } : {}),
          ...(n.route ? { route: n.route } : {}),
        },
      });
    }
  }

  // 3. Graph pattern, only once the graph is terminal: ≥3 nodes sharing one failure class in one run.
  if (terminalGraph(run.status)) {
    const counts = new Map<LessonKind, number>();
    for (const kind of failures.values()) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    for (const [kind, count] of counts) {
      if (count < 3) continue;
      drafts.push({
        kind, signature: `graph-pattern|${kind}`,
        title: title(`This graph had ${count} ${kind} nodes in one run`),
        body: body(`${failureAdvice(kind)} Several nodes hit the same problem, so fix the shared cause rather than each node.`),
        evidence: { graph: graph.name, at: fallbackAt },
      });
    }
  }

  // 4. Architect interventions: one lesson per tool; delivery waits for support ≥2 (see lessonDeliverable).
  const seenTools = new Set<string>();
  for (const a of actions) {
    if (seenTools.has(a.tool)) continue;
    seenTools.add(a.tool);
    drafts.push({
      kind: "architect-intervention", signature: `architect-intervention|${a.tool}`,
      title: title(`The Architect used ${a.tool}`),
      body: body(`An Architect intervention (${a.tool}) was needed. Consider encoding the fix in the graph so the next run does not need it.`),
      evidence: { graph: graph.name, nodeKind: "graph", at: a.time },
    });
  }

  // 5. Token budget stop.
  if (run.budget === "stop" || run.tokenStopLatched) {
    drafts.push({
      kind: "token-budget", signature: "token-budget",
      title: title("This run hit its token budget"),
      body: body("The run stopped at the token budget. Trim prompts, split large nodes, or raise tokenStopAt for graphs that need more."),
      evidence: { graph: graph.name, at: fallbackAt },
    });
  }

  return drafts;
}
