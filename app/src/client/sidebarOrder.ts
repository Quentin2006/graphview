/** Pure ordering helpers for the project sidebar's graph list. */
import type { GraphSummary } from "./api.ts";

/** A finished graph always sorts after every non-finished graph. */
export function isFinishedGraph(g: Pick<GraphSummary, "status">): boolean {
  return g.status === "finished";
}

/** Urgency order: failed, needs you, running, the rest; finished is last. */
export function graphRank(g: GraphSummary): number {
  if (isFinishedGraph(g)) return 4;
  if (g.invalid || (g.counts.failed ?? 0) > 0) return 0;
  if (g.needYou > 0) return 1;
  if (g.status === "running") return 2;
  return 3;
}

/**
 * Sort a project's graphs by urgency, name, and original position.
 * Finished graphs form a separate group at the very bottom, ordered by name.
 */
export function sortGraphs(list: GraphSummary[]): GraphSummary[] {
  return list.map((g, i) => ({ g, i }))
    .sort((a, b) => graphRank(a.g) - graphRank(b.g) || a.g.name.localeCompare(b.g.name) || a.i - b.i)
    .map((x) => x.g);
}
