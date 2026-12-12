// Merge readiness of one milestone: which upstream nodes are verified, and what still blocks it.
// Pure so the engine's gate and the UI panel agree on the answer.

import type { Graph } from "./types.ts";
import type { LiveRunState, NodeStatus } from "./runstate.ts";

export type ReadinessCheck = "none" | "passed" | "failed" | "not-run";

/** The per-node facts readiness looks at (engine records and live run state both map to this). */
export type ReadinessNode = {
  id: string;
  title: string;
  status: NodeStatus;
  /** The node declares an output check. */
  hasCheck: boolean;
  failure?: string | null;
  checkFailures?: number;
  /** Merge conflicts recorded for the node. */
  conflicts?: string[];
  /** Unresolved inbox findings for the node. */
  findings?: number;
};

export type ReadinessItem = ReadinessNode & {
  check: ReadinessCheck;
  /** The node's work was accepted (done) or it was skipped. */
  reviewed: boolean;
  verified: boolean;
  reasons: string[];
};

/** A user override of a blocked merge. It only applies while the blocked set is unchanged. */
export type ReadinessOverride = { node: string; fingerprint: string; at: string; reason: string };

export type MergeReadiness = {
  node: string;
  /** At least one upstream item is not verified (the override does not change this). */
  blocked: boolean;
  /** A matching override is on record, so the merge may proceed. */
  overridden: boolean;
  override?: ReadinessOverride;
  items: ReadinessItem[];
  /** Graph-level verify commands run before the milestone merge. */
  verify: string[];
  /** Stable identity of the blocked set; an override is only valid for the same fingerprint. */
  fingerprint: string;
};

/** Ancestors of `nodeId` in the graph (the nodes whose results feed it), milestone excluded. Cycles are fine. */
export function upstreamNodes(graph: Graph, nodeId: string): string[] {
  const incoming = new Map<string, string[]>();
  for (const e of graph.edges) incoming.set(e.to, [...(incoming.get(e.to) ?? []), e.from]);
  const seen = new Set<string>();
  const queue = [nodeId];
  while (queue.length) {
    for (const from of incoming.get(queue.pop()!) ?? []) {
      if (from === nodeId || seen.has(from)) continue;
      seen.add(from);
      queue.push(from);
    }
  }
  return [...seen];
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 160);

function itemOf(n: ReadinessNode): ReadinessItem {
  const finished = n.status === "done" || n.status === "skipped";
  const failures = n.checkFailures ?? 0;
  const check: ReadinessCheck = !n.hasCheck ? "none" : finished ? "passed" : failures > 0 ? "failed" : "not-run";
  const reasons: string[] = [];
  if (!finished) {
    reasons.push(`not finished (${n.status})`);
    if (n.hasCheck && check === "not-run") reasons.push("check has not run");
    if (n.hasCheck && check === "failed") reasons.push(`${failures} failed check${failures === 1 ? "" : "s"}`);
    if (n.failure) reasons.push(`last failure: ${oneLine(n.failure)}`);
    if (n.conflicts?.length) reasons.push(`merge conflict: ${n.conflicts.join(", ")}`);
  }
  if (n.findings) reasons.push(`${n.findings} unresolved finding${n.findings === 1 ? "" : "s"}`);
  return { ...n, check, reviewed: finished, verified: reasons.length === 0, reasons };
}

export function mergeReadiness(graph: Graph, milestone: string, nodes: Record<string, ReadinessNode>, overrides: ReadinessOverride[] = []): MergeReadiness {
  const items = upstreamNodes(graph, milestone).map((id) =>
    itemOf(nodes[id] ?? { id, title: id, status: "waiting", hasCheck: false }));
  const blocked = items.some((i) => !i.verified);
  const fingerprint = items.filter((i) => !i.verified).map((i) => `${i.id}:${i.reasons.join(";")}`).join("|");
  const override = blocked ? overrides.find((o) => o.node === milestone && o.fingerprint === fingerprint) : undefined;
  return { node: milestone, blocked, overridden: !!override, ...(override ? { override } : {}), items,
    verify: graph.verify ?? [], fingerprint };
}

/** One-paragraph explanation of what blocks a merge, for the held gate and the panel. */
export function readinessSummary(r: MergeReadiness): string {
  const blocked = r.items.filter((i) => !i.verified);
  const lines = blocked.map((i) => `- ${i.title || i.id}: ${i.reasons.join("; ")}`);
  return `Merge blocked: ${blocked.length} upstream node${blocked.length === 1 ? "" : "s"} unverified.\n${lines.join("\n")}\nApprove to override (logged in the run record) or deny to keep reviewing.`;
}

/** Readiness of `milestone` from a live run, for the UI panel. */
export function readinessFromRun(graph: Graph, run: LiveRunState | null, milestone: string): MergeReadiness {
  const nodes: Record<string, ReadinessNode> = {};
  for (const n of graph.nodes) {
    const live = run?.nodes[n.id];
    nodes[n.id] = {
      id: n.id, title: n.title, status: live?.status ?? "waiting",
      hasCheck: !!n.output.check,
      failure: live?.failure ?? null,
      checkFailures: live?.checkFailures ?? 0,
      conflicts: live?.conflicts ?? [],
      findings: run?.inbox.filter((i) => i.node === n.id && !i.resolved).length ?? 0,
    };
  }
  return mergeReadiness(graph, milestone, nodes, run?.readinessOverrides ?? []);
}
