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
  /** Skipped because its upstream route was not taken (not a user skip). */
  routeSkipped?: boolean;
  /** Recorded completion evidence verified; undefined when no evidence exists (legacy runs). */
  evidenceVerified?: boolean;
  /** Exit code of the last run of the node's declared check; null when it never ran. */
  lastCheckExitCode?: number | null;
  /** Current attempt (engine/live `attempt`); changes when the node is retried, so a stale override cannot cover a new attempt. */
  attempt?: number;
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

/** Exit code of the last recorded run of `command`, else null. */
export function lastCheckExitCode(checks: { command: string; exitCode: number }[] | undefined, command: string | null | undefined): number | null {
  if (!command) return null;
  for (let i = (checks?.length ?? 0) - 1; i >= 0; i--) if (checks![i]!.command === command) return checks![i]!.exitCode;
  return null;
}

function itemOf(n: ReadinessNode): ReadinessItem {
  // Only a done node, or one skipped because its route was not taken, counts as accepted.
  // A user skip is unverified work, exactly like an unfinished node.
  const routeSkipped = n.status === "skipped" && n.routeSkipped === true;
  const accepted = n.status === "done" || routeSkipped;
  const failures = n.checkFailures ?? 0;
  // The check verdict comes from recorded evidence, never from the node status: a done
  // node whose check failed (or never ran) has not passed its check.
  let check: ReadinessCheck;
  if (!n.hasCheck || routeSkipped) check = "none";
  else if (n.lastCheckExitCode != null) check = n.lastCheckExitCode === 0 ? "passed" : "failed";
  else if (failures > 0) check = "failed";
  else check = "not-run";
  const reasons: string[] = [];
  if (n.status === "skipped" && !routeSkipped) reasons.push("skipped by the user, not by an untaken route");
  else if (!accepted) reasons.push(`not finished (${n.status})`);
  if (!routeSkipped) {
    if (n.hasCheck && check === "not-run") reasons.push("check has not run");
    if (n.hasCheck && check === "failed")
      reasons.push(failures > 0 ? `${failures} failed check${failures === 1 ? "" : "s"}` : `check failed (exit ${n.lastCheckExitCode})`);
    if (n.evidenceVerified === false) reasons.push("evidence not verified");
    if (n.failure) reasons.push(`last failure: ${oneLine(n.failure)}`);
    if (n.conflicts?.length) reasons.push(`merge conflict: ${n.conflicts.join(", ")}`);
  }
  if (n.findings) reasons.push(`${n.findings} unresolved finding${n.findings === 1 ? "" : "s"}`);
  return { ...n, check, reviewed: accepted, verified: reasons.length === 0, reasons };
}

export function mergeReadiness(graph: Graph, milestone: string, nodes: Record<string, ReadinessNode>, overrides: ReadinessOverride[] = []): MergeReadiness {
  const items = upstreamNodes(graph, milestone).map((id) =>
    itemOf(nodes[id] ?? { id, title: id, status: "waiting", hasCheck: false }));
  const blocked = items.some((i) => !i.verified);
  // Fingerprint every item (identity, status, check, attempt, reasons), not just the
  // blocked ones: swapping which node blocks, or retrying the same node to the same
  // truncated failure, must never collide with an earlier override.
  const fingerprint = [...items].sort((a, b) => a.id.localeCompare(b.id))
    .map((i) => `${i.id}=${i.status}:${i.check}:${i.attempt ?? ""}:${i.reasons.join(";")}`).join("|");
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
      attempt: live?.attempt,
      // A done join's recorded conflicts are historical (cleared on completion; legacy
      // docs may still carry them) and must not block its downstream milestone.
      conflicts: live?.status === "done" ? [] : live?.conflicts ?? [],
      findings: run?.inbox.filter((i) => i.node === n.id && !i.resolved).length ?? 0,
      routeSkipped: live?.status === "skipped" && live?.summary === "skipped: upstream route was not taken",
      evidenceVerified: live?.evidence ? live.evidence.verified : undefined,
      lastCheckExitCode: lastCheckExitCode(live?.evidence?.checks, n.output.check),
    };
  }
  return mergeReadiness(graph, milestone, nodes, run?.readinessOverrides ?? []);
}
