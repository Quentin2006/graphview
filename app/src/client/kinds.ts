/** Pure helpers shared by the canvas and the node panel for node kinds / fork edges. */
import type { Graph, GraphNode } from "../shared/types.ts";
import { nodeKind, analyzeWorkspaces, effectiveMaxAttempts, conditionOf, matchCommandRoute, routeEdges, type NodeKind, type WorkspaceAnalysis } from "../shared/validate.ts";
import type { LiveNode, NodeStatus } from "../shared/runstate.ts";

export type { NodeKind };

const KIND_LABELS: Record<NodeKind, string> = {
  agent: "Agent",
  command: "Command",
  join: "Join",
  milestone: "Milestone",
  condition: "Condition",
};

/** Human label for a node's effective kind. */
export function kindLabel(n: GraphNode): string {
  return KIND_LABELS[nodeKind(n)];
}

/** Small glyph for the node card; an agent has none (the status dot is enough). */
export function kindGlyph(n: GraphNode): string {
  switch (nodeKind(n)) {
    case "command": return "$";
    case "join": return "⑃";
    case "milestone": return "⚑";
    case "condition": return "◇";
    default: return "";
  }
}

/** Short secondary line under the card title. */
export function kindCardDetail(n: GraphNode): string {
  const kind = nodeKind(n);
  if (kind === "command") return n.command ?? "";
  if (kind === "join") return n.join?.mode === "pick-one" ? "pick one" : "merge all";
  if (kind === "milestone") return "commit";
  if (kind === "condition") return conditionRoutesLabel(n);
  return "";
}

/** Route names of a condition, in declaration order, joined by " · ". */
export function conditionRoutesLabel(n: GraphNode): string {
  return nodeKind(n) === "condition" ? (n.condition?.routes ?? []).map((r) => r.name).join(" · ") : "";
}

/** Optional second detail line; command nodes show the command below the title. */
export function hasExtraCardLine(n: GraphNode): boolean {
  const kind = nodeKind(n);
  if (kind === "command") return !!n.command;
  if (kind === "condition") return !!conditionRoutesLabel(n);
  return false;
}

/** Label for a join's mode, as shown in the panel. */
export function joinModeLabel(n: GraphNode): string {
  if (nodeKind(n) !== "join") return "";
  const j = n.join;
  if (!j) return "merge all";
  return j.mode === "pick-one" ? (j.pickBy === "user" ? "pick one · by user" : "pick one · by agent") : "merge all";
}

/** Who makes a pick-one choice; empty for merges and non-joins. */
export function pickByLabel(n: GraphNode): string {
  const k = nodeKind(n);
  if (k !== "join") return "";
  const j = n.join;
  if (!j || j.mode !== "pick-one") return "";
  return j.pickBy === "user" ? "you pick" : "agent picks";
}

/** Short summary of a milestone's approval and commit scope, or "" for other kinds. */
export function milestoneSpecLabel(n: GraphNode): string {
  if (nodeKind(n) !== "milestone") return "";
  const m = n.milestone;
  const approve = m?.approve === true ? "approval" : "no approval";
  const scope = m?.scope === "working-tree" ? "working tree" : "graph outputs";
  return `${approve} · ${scope}`;
}

/** "attempt 2 of 3" only when more than one attempt is configured. */
export function attemptLabel(n: GraphNode, live: LiveNode | null): string | null {
  const max = live?.maxAttempts ?? effectiveMaxAttempts(n);
  if (max <= 1) return null;
  return `attempt ${live?.attempt ?? 1} of ${max}`;
}

/** Style of an edge: fork edges are tinted with the accent; dashed still means "source not done". */
export function edgeStroke(fork: boolean, hot: boolean): { stroke: string; width: number; dash?: string } {
  return {
    stroke: hot ? "var(--accent)" : fork ? "color-mix(in srgb, var(--accent) 62%, var(--edge))" : "var(--edge)",
    width: hot ? 1.5 : fork ? 1.4 : 1,
    dash: undefined,
  };
}

/** How a route edge looks for a given condition choice: chosen, not-chosen, or not yet decided. */
export type RouteEdgeState = "chosen" | "not-chosen" | "pending";

/**
 * Route edges are accent-tinted while they are live (chosen, or before the
 * condition has run) and dimmed when their route was not taken. Selection
 * still wins; fork tint is preserved for non-route edges.
 */
export function routeEdgeStyle(state: RouteEdgeState, hot: boolean, fork: boolean): { stroke: string; width: number; opacity: number } {
  if (hot) return { stroke: "var(--accent)", width: 1.8, opacity: 1 };
  if (state === "chosen") return { stroke: "var(--accent)", width: 1.6, opacity: 1 };
  if (state === "not-chosen") return { stroke: "var(--edge)", width: 1, opacity: 0.28 };
  const base = edgeStroke(fork, false);
  return { stroke: base.stroke, width: base.width, opacity: 1 };
}

/**
 * State of a route edge given the source status and the condition's chosen
 * route. An undecided condition leaves every route pending; once it is done,
 * only edges whose route matches are chosen. Dead source edges are dimmed too.
 */
export function routeEdgeState(route: string | undefined, sourceStatus: NodeStatus, chosenRoute: string | undefined): RouteEdgeState {
  if (route === undefined) return "pending";
  if (sourceStatus !== "done") return "pending";
  if (chosenRoute === undefined) return "pending";
  return route === chosenRoute ? "chosen" : "not-chosen";
}

/**
 * The route an agent or command node handed to its condition child, if known.
 * Agents record it as `live.route`; for commands, the condition child's chosen
 * route is preferred, falling back to the shared pure matching rule on the
 * command's exit code and captured output.
 */
export function routesToLabel(node: GraphNode, graph: Graph, live: LiveNode | null, conditionLive?: LiveNode | null): string {
  if (nodeKind(node) !== "agent" && nodeKind(node) !== "command") return "";
  const cond = conditionOf(graph, node.id);
  if (!cond) return "";
  let route = live?.route ?? conditionLive?.route;
  if (!route && nodeKind(node) === "command" && cond.condition && live?.exitCode !== undefined) {
    route = matchCommandRoute(cond.condition, live.exitCode, live.summary ?? "") ?? undefined;
  }
  return route ? `routes to: ${route}` : "";
}

/** Edges grouped by route (target ids) for a condition in a graph. */
export function conditionRouteEdges(graph: Graph, conditionId: string): Record<string, string[]> {
  const grouped = routeEdges(graph, conditionId);
  return Object.fromEntries(Object.entries(grouped).map(([name, edges]) => [name, edges.map((e) => e.to)]));
}

/** Merge glyph branch colors: a stable, subtle workspace index (0 = main / no tint). */
export function branchIndex(workspace: string | undefined, analysis: WorkspaceAnalysis | null): number {
  if (!analysis || !workspace || workspace === "main") return 0;
  const ids = analysis.groups.flatMap((g) => g.branches.map((b) => b.workspace));
  const i = ids.indexOf(workspace);
  return i < 0 ? 0 : i + 1;
}

/** Branch tint as a CSS value, or "" when the node is not in a branch. */
export function branchTint(workspace: string | undefined, analysis: WorkspaceAnalysis | null): string {
  const i = branchIndex(workspace, analysis);
  if (!i) return "";
  const colors = ["var(--accent)", "var(--done)", "var(--arch)", "var(--running)", "var(--you)", "var(--check)"];
  return colors[(i - 1) % colors.length]!;
}

/** Workspace analysis for a graph that has passed validation (safe: returns null on failures). */
export function safeWorkspaces(graph: Graph): WorkspaceAnalysis | null {
  try { return analyzeWorkspaces(graph); }
  catch { return null; }
}

/** Commit message and file list from a held milestone-commit item's text. */
export function parseCommitRequest(text: string): { message: string; files: string[] } {
  const lines = text.split("\n").map((l) => l.trim());
  const first = lines.findIndex((l) => l.length > 0);
  if (first < 0) return { message: "Commit", files: [] };
  // Some formats put a "Commit" / "Files:" heading before the message.
  const heading = /^(proposed\s+)?commit\s*(message)?\s*:/i.test(lines[first]!);
  const message = heading ? lines.slice(first + 1).find((l) => l.length > 0 && !/^files?\s*:/i.test(l)) ?? "Commit" : lines[first]!;
  const afterHeading = heading ? lines.slice(first + 1) : lines.slice(first + 1);
  const files = afterHeading
    .map((l) => l.replace(/^[-\s*]+/, "").trim())
    .filter((l) => l.length > 0 && !/^files?\s*:/i.test(l) && l !== message && l !== "(none)");
  return { message, files };
}

/**
 * Options for a pick-one user question. The preferred source is the optional
 * `options` field on a LiveInboxItem; older run states only carry text, so also
 * accept a simple "Options:" / numbered / bulleted list in the text.
 */
export function questionOptions(text: string, options?: string[]): string[] {
  if (options?.length) return options;
  const lines = text.split("\n").map((l) => l.trim());
  const start = lines.findIndex((l) => /^(options?|choices?)\s*:/i.test(l));
  if (start < 0) return []; // a free-form question has no options to offer
  const body = lines.slice(start + 1);
  const opts = body
    .map((l) => l.replace(/^(?:[-*•]|\d+[.)]|[A-Za-z][.)])\s*/, "").trim())
    .filter((l) => l.length > 0);
  return opts;
}

/**
 * Options offered for a pending user pick. Prefers the inbox `options`, then an
 * explicit options list in the question. Older run states only carry the
 * question text, so for a pick-one join fall back to its branch root ids.
 */
export function pickQuestionOptions(node: GraphNode, graph: Graph, text: string, inboxOptions?: string[]): string[] {
  const explicit = questionOptions(text, inboxOptions);
  if (explicit.length) return explicit;
  if (nodeKind(node) !== "join" || node.join?.mode !== "pick-one") return [];
  const parents = new Set(graph.edges.filter((e) => e.to === node.id).map((e) => e.from));
  return graph.edges.filter((e) => e.fork === true && parents.has(e.to)).map((e) => e.to);
}

/** Short command output tail: keep its last lines, never invent text when empty. */
export function outputTail(text: string | undefined, maxLines = 20): string {
  if (!text || !text.trim()) return "";
  const lines = text.replace(/\s+$/, "").split("\n");
  return lines.length > maxLines ? lines.slice(-maxLines).join("\n") : lines.join("\n");
}

/** Short commit hash for display. */
export function shortHash(hash: string): string {
  return hash.length > 10 ? hash.slice(0, 8) : hash;
}
