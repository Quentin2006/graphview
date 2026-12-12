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

/**
 * Whether a graph wakes a snooze early: it needs the user, has failed nodes, is running,
 * or is invalid. Shared by the sidebar shelf and the notification hold rule.
 */
export function snoozeWakes(g: { status?: string; needYou?: number; failed?: number; invalid?: boolean }): boolean {
  return !!g.invalid || (g.needYou ?? 0) > 0 || (g.failed ?? 0) > 0 || g.status === "running";
}

/**
 * Whether a snooze is currently in effect: wake time still in the future and nothing
 * needs the user right now. A graph that needs you, failed, or is running wakes early.
 */
export function isSnoozedActive(g: GraphSummary, now: number = Date.now()): boolean {
  const until = g.snoozeUntil ? Date.parse(g.snoozeUntil) : NaN;
  return Number.isFinite(until) && until > now && !snoozeWakes({ ...g, failed: g.counts.failed ?? 0 });
}

/** Which sidebar shelf a graph belongs to. Settled wins over snooze and pin. */
export function shelfOf(g: GraphSummary, now: number = Date.now()): "settled" | "snoozed" | "pinned" | "main" {
  if (isFinishedGraph(g)) return "settled";
  if (isSnoozedActive(g, now)) return "snoozed";
  if (g.pin) return "pinned";
  return "main";
}

/**
 * Partition one project's graphs into sidebar shelves, preserving the urgency order
 * within each shelf. A pinned graph that is snoozed sits in Snoozed until it wakes.
 */
export function partitionGraphs(list: GraphSummary[], now: number = Date.now()) {
  const pinned: GraphSummary[] = [];
  const snoozed: GraphSummary[] = [];
  const main: GraphSummary[] = [];
  const settled: GraphSummary[] = [];
  for (const g of sortGraphs(list)) {
    const shelf = shelfOf(g, now);
    if (shelf === "settled") settled.push(g);
    else if (shelf === "snoozed") snoozed.push(g);
    else if (shelf === "pinned") pinned.push(g);
    else main.push(g);
  }
  return { pinned, snoozed, main, settled };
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
 * `pinned` / `snoozed` / `main` partition the unfinished graphs into shelves
 * (same order within each shelf); `unfinished` keeps its legacy meaning
 * (every non-settled graph) and `settled` mirrors `finished`.
 */
export function splitFlatGraphs(projects: ProjectSummary[], lists: Record<string, GraphSummary[] | undefined>, now: number = Date.now()) {
  const unfinished: FlatGraphEntry[] = [];
  const finished: FlatGraphEntry[] = [];
  const pinned: FlatGraphEntry[] = [];
  const snoozed: FlatGraphEntry[] = [];
  const main: FlatGraphEntry[] = [];
  for (const project of projects) {
    if (project.missing) continue;
    for (const graph of lists[project.id] ?? []) {
      const entry = { project, graph };
      const shelf = shelfOf(graph, now);
      if (shelf === "settled") finished.push(entry);
      else unfinished.push(entry);
      if (shelf === "pinned") pinned.push(entry);
      else if (shelf === "snoozed") snoozed.push(entry);
      else if (shelf === "main") main.push(entry);
    }
  }
  const byUrgency = (a: FlatGraphEntry, b: FlatGraphEntry) =>
    graphRank(a.graph) - graphRank(b.graph)
    || graphTitle(a.graph.name, a.graph.title).localeCompare(graphTitle(b.graph.name, b.graph.title))
    || a.project.id.localeCompare(b.project.id);
  unfinished.sort(byUrgency);
  finished.sort(byUrgency);
  pinned.sort(byUrgency);
  snoozed.sort(byUrgency);
  main.sort(byUrgency);
  return { unfinished, finished, settled: finished, pinned, snoozed, main };
}

/**
 * Drop graph lists of projects that no longer exist (missing folder or removed
 * elsewhere). Nothing polls them again, so their last summary would keep stale
 * "needs you"/failed counts lit in the tab title and rail alert.
 * Returns the same object when every list is kept.
 */
export function pruneProjectLists(
  lists: Record<string, GraphSummary[] | undefined>,
  keep: Iterable<string>,
): Record<string, GraphSummary[] | undefined> {
  const ids = new Set(keep);
  const entries = Object.entries(lists).filter(([id]) => ids.has(id));
  return entries.length === Object.keys(lists).length ? lists : Object.fromEntries(entries);
}

/**
 * Tiny relative time for a graph row's right slot ("now", "5m", "2h", "3d").
 * `iso` is GraphSummary.lastActivity (graph.json mtime-ish); format only.
 * Empty/invalid input gives ""; future times clamp to "now".
 */
export function relativeTime(iso: string | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return "now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/** Accent-folded lowercase for search: NFD-normalize and strip combining marks, so "cafe" matches "café" (and vice versa). */
export function foldSearchText(s: string): string {
  return s.normalize("NFD").replace(/\p{Mn}/gu, "").toLowerCase();
}

/**
 * Whether a summary shows no run exists yet: server lists never-run graphs as
 * status "draft" (meta-only drafts are also version 0), while any started run
 * reports running/paused/done/attention/finished. Finish 409s without a run doc.
 */
export function isNeverRunGraph(g: Pick<GraphSummary, "status" | "draft" | "version">): boolean {
  return g.status === "draft" || g.draft === true || g.version === 0;
}

export function searchGraphs(projects: ProjectSummary[], lists: Record<string, GraphSummary[] | undefined>, query: string) {
  const needle = foldSearchText(query.trim());
  if (!needle) return [];
  return projects.flatMap((project) => {
    if (project.missing) return [];
    const inProject = foldSearchText(project.name).includes(needle);
    const matches = (lists[project.id] ?? []).filter((g) =>
      inProject
      || foldSearchText(g.name).includes(needle)
      || foldSearchText(graphTitle(g.name, g.title)).includes(needle)
      || foldSearchText(g.goal ?? "").includes(needle));
    return sortGraphs(matches).map((graph) => ({ project, graph }));
  });
}

/** The entry Enter opens in sidebar search: the first result, or null when there are none. */
export function firstSearchResult<T>(results: readonly T[]): T | null {
  return results[0] ?? null;
}
