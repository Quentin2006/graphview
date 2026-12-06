/** Pure ordering helpers for the project sidebar's graph list. */
import { graphTitle } from "../shared/graphTitle.ts";
import type { GraphSummary, ProjectSummary } from "./api.ts";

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
 * Sort a project's graphs by urgency, displayed title, and original position.
 * Finished graphs form a separate group at the very bottom, ordered by title.
 */
export function sortGraphs(list: GraphSummary[]): GraphSummary[] {
  return list.map((g, i) => ({ g, i, title: graphTitle(g.name, g.title) }))
    .sort((a, b) => graphRank(a.g) - graphRank(b.g) || a.title.localeCompare(b.title) || a.i - b.i)
    .map((x) => x.g);
}

export function splitGraphs(list: GraphSummary[]) {
  const unfinished: GraphSummary[] = [];
  const finished: GraphSummary[] = [];
  for (const g of sortGraphs(list)) (isFinishedGraph(g) ? finished : unfinished).push(g);
  return { unfinished, finished };
}

/** The T3-style right-side status icon a graph row shows; highest urgency wins. */
export type GraphStatusKind = "failed" | "attention" | "running" | "done" | "draft" | "waiting";

export function graphStatusKind(g: Pick<GraphSummary, "status" | "counts" | "needYou" | "invalid" | "draft">): GraphStatusKind {
  if (g.invalid || (g.counts.failed ?? 0) > 0) return "failed";
  if (g.needYou > 0 || g.status === "attention") return "attention";
  if (g.status === "running") return "running";
  if (g.status === "done" || g.status === "finished") return "done";
  if (g.draft || g.status === "draft") return "draft";
  return "waiting";
}

/** A graph plus the project it belongs to: the flat sidebar list has no folder rows. */
export interface FlatGraphEntry {
  project: ProjectSummary;
  graph: GraphSummary;
}

/**
 * One flat list of all graphs across all projects (missing projects skipped):
 * unfinished graphs first (urgency-sorted), settled (finished) graphs last.
 */
export function splitFlatGraphs(projects: ProjectSummary[], lists: Record<string, GraphSummary[] | undefined>) {
  const unfinished: FlatGraphEntry[] = [];
  const finished: FlatGraphEntry[] = [];
  for (const project of projects) {
    if (project.missing) continue;
    const { unfinished: u, finished: f } = splitGraphs(lists[project.id] ?? []);
    for (const graph of u) unfinished.push({ project, graph });
    for (const graph of f) finished.push({ project, graph });
  }
  const byUrgency = (a: FlatGraphEntry, b: FlatGraphEntry) =>
    graphRank(a.graph) - graphRank(b.graph)
    || graphTitle(a.graph.name, a.graph.title).localeCompare(graphTitle(b.graph.name, b.graph.title))
    || a.project.id.localeCompare(b.project.id);
  unfinished.sort(byUrgency);
  finished.sort(byUrgency);
  return { unfinished, finished };
}

export function searchGraphs(projects: ProjectSummary[], lists: Record<string, GraphSummary[] | undefined>, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return projects.flatMap((project) => {
    if (project.missing) return [];
    const matches = (lists[project.id] ?? []).filter((g) =>
      g.name.toLowerCase().includes(needle) || graphTitle(g.name, g.title).toLowerCase().includes(needle));
    return sortGraphs(matches).map((graph) => ({ project, graph }));
  });
}
