/** Pure helpers shared by the canvas and the node panel for node kinds / fork edges. */
import type { Graph, GraphEdge, GraphNode } from "../shared/types.ts";
import { flattenGraph, nodeKind, analyzeWorkspaces, routeEdges, type NodeKind, type WorkspaceAnalysis } from "../shared/validate.ts";
import type { AskOption, LiveInboxItem, LiveNode, NodeUsage } from "../shared/runstate.ts";
import type { RunNodeStatus } from "./status.ts";

export type { NodeKind };

const KIND_LABELS: Record<NodeKind, string> = {
  agent: "Agent",
  join: "Join",
  milestone: "Milestone",
  condition: "Condition",
  subgraph: "Subgraph",
};

/** Human label for a node's effective kind. */
export function kindLabel(n: GraphNode): string {
  // A legacy graph can still hold a removed kind (e.g. "command"): show it as-is.
  return KIND_LABELS[nodeKind(n)] ?? String(nodeKind(n));
}

/** Small glyph for the node card; an agent has none (the status dot is enough). */
export function kindGlyph(n: GraphNode): string {
  switch (nodeKind(n)) {
    case "join": return "⑃";
    case "milestone": return "⚑";
    case "condition": return "◇";
    default: return "";
  }
}

/** Short secondary line under the card title. */
export function kindCardDetail(n: GraphNode): string {
  const kind = nodeKind(n);
  if (kind === "join") return n.join?.mode === "pick-one" ? "pick one" : "merge all";
  if (kind === "milestone") return "graph PR";
  if (kind === "condition") return conditionRoutesLabel(n);
  return "";
}

/** Route names of a condition (first two, then +N; full=true lists all), in declaration order. */
export function conditionRoutesLabel(n: GraphNode, full = false): string {
  if (nodeKind(n) !== "condition") return "";
  const routes = (n.condition?.routes ?? []).map((r) => r.name);
  if (full || routes.length <= 2) return routes.join(", ");
  return `${routes.slice(0, 2).join(", ")} +${routes.length - 2}`;
}

/** Optional second detail line (a condition shows its route names). */
export function hasExtraCardLine(n: GraphNode): boolean {
  const kind = nodeKind(n);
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

/** Short summary of a milestone (it reviews the whole graph branch and opens the graph PR), or "" for other kinds. */
export function milestoneSpecLabel(n: GraphNode): string {
  return nodeKind(n) === "milestone" ? "graph PR" : "";
}

/** Show only the attempt that actually ran, not a graph or node limit. */
export function attemptLabel(live: LiveNode | null): string | null {
  return live?.attempt ? `attempt ${live.attempt}` : null;
}

/** Compact token count: 999 tok, 12.4k tok, 1.5M tok. */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 tok";
  const scaled = (v: number) => v.toFixed(1).replace(/\.0$/, "");
  if (n < 1_000) return `${Math.round(n)} tok`;
  if (n < 1_000_000) return `${scaled(n / 1_000)}k tok`;
  if (n < 1_000_000_000) return `${scaled(n / 1_000_000)}M tok`;
  return `${scaled(n / 1_000_000_000)}B tok`;
}

/** Formatted usage amount, or "" when there is nothing worth showing (absent, unknown, or a known 0). */
export function usageAmountLabel(usage: NodeUsage | null | undefined): string {
  if (!usage?.known || usage.totalTokens <= 0) return "";
  return formatTokenCount(usage.totalTokens);
}

/** A node's usage label: the amount, "usage unknown" when no snapshot was ever captured, "" before a node starts. */
export function usageLabel(live: LiveNode | null | undefined): string {
  if (!live?.usage) return "";
  if (!live.usage.known) return "usage unknown";
  return usageAmountLabel(live.usage);
}

/** Providers whose catalog cost must never be shown (subscription-billed; their cost.total is not a bill). */
const COST_SUPPRESSED_PROVIDERS = new Set(["openai-codex", "github-copilot"]);

/** Title-attribute detail for a usage figure. The $ figure is title-only, catalog cost, and suppressed
 *  for openai-codex/github-copilot models (computed per-model so their cost never leaks into a total). */
export function usageTitle(usage: NodeUsage | null | undefined): string {
  if (!usage) return "";
  if (!usage.known) return "Token usage unknown (no usage snapshot for this conversation)";
  const entries = Object.entries(usage.byModel ?? {});
  const shownCost = entries.length
    ? entries.filter(([key]) => !COST_SUPPRESSED_PROVIDERS.has(key.split("/")[0]))
        .reduce((sum, [, m]) => sum + (Number.isFinite(m.costTotal) ? m.costTotal : 0), 0)
    : 0;
  const cost = shownCost > 0 ? ` · ~$${shownCost.toFixed(2)} catalog cost` : "";
  return `${usage.totalTokens.toLocaleString()} tokens · in ${usage.input.toLocaleString()} · out ${usage.output.toLocaleString()} · cache read ${usage.cacheRead.toLocaleString()} · cache write ${usage.cacheWrite.toLocaleString()}${cost}`;
}

/** The condition's per-edge counters are keyed by target ID. Older runs used summary for the reason. */
export type LiveConditionFields = { routeReason?: string; loopPasses?: Record<string, number> };

export function conditionChoice(live?: (LiveNode & LiveConditionFields) | null): { route: string; reason: string } | null {
  return live?.route ? { route: live.route, reason: live.routeReason ?? live.summary ?? "" } : null;
}

export function loopPassLabel(edge: GraphEdge, live?: LiveConditionFields | null): string {
  const passes = live?.loopPasses?.[edge.to] ?? 0;
  return `↶ ${edge.route} · ${passes} ${passes === 1 ? "pass" : "passes"}`;
}

/**
 * Display text for a plain/fork edge's file label: strip a trailing "/**" glob
 * suffix and middle-truncate paths over 28 chars (head + tail kept, so the
 * filename stays visible). The full label belongs in the title attribute.
 */
export function shortFileLabel(label: string): string {
  const stripped = label.endsWith("/**") ? label.slice(0, -3) : label;
  if (stripped.length <= 28) return stripped;
  return `${stripped.slice(0, 13)}…${stripped.slice(-14)}`;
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
export function routeEdgeState(route: string | undefined, sourceStatus: RunNodeStatus, chosenRoute: string | undefined): RouteEdgeState {
  if (route === undefined) return "pending";
  if (sourceStatus !== "done") return "pending";
  if (chosenRoute === undefined) return "pending";
  return route === chosenRoute ? "chosen" : "not-chosen";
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
 * Normalize ask options to {id,label}: legacy strings are their own id and
 * label (e.g. join branch ids); typed options pass through. Absent/empty => [].
 * The answer submitted must be the id; the label is only for display.
 */
export function askOptionsFor(options?: Array<string | AskOption> | null): AskOption[] {
  return (options ?? []).map((o) => (typeof o === "string" ? { id: o, label: o } : o));
}

/**
 * Options for a pick-one user question. The preferred source is the optional
 * `options` field on a LiveInboxItem; older run states only carry text, so also
 * accept a simple "Options:" / numbered / bulleted list in the text.
 */
export function questionOptions(text: string, options?: Array<string | AskOption>): AskOption[] {
  if (options?.length) return askOptionsFor(options);
  const lines = text.split("\n").map((l) => l.trim());
  const start = lines.findIndex((l) => /^(options?|choices?)\s*:/i.test(l));
  if (start < 0) return []; // a free-form question has no options to offer
  const body = lines.slice(start + 1);
  const opts = body
    .map((l) => l.replace(/^(?:[-*•]|\d+[.)]|[A-Za-z][.)])\s*/, "").trim())
    .filter((l) => l.length > 0);
  return askOptionsFor(opts);
}

/**
 * Options offered for a pending user pick. Prefers the inbox `options`, then an
 * explicit options list in the question. Older run states only carry the
 * question text, so for a pick-one join fall back to its branch root ids.
 */
export function pickQuestionOptions(node: GraphNode, graph: Graph, text: string, inboxOptions?: Array<string | AskOption>): AskOption[] {
  const explicit = questionOptions(text, inboxOptions);
  if (explicit.length) return explicit;
  if (nodeKind(node) !== "join" || node.join?.mode !== "pick-one") return [];
  const parents = new Set(graph.edges.filter((e) => e.to === node.id).map((e) => e.from));
  return askOptionsFor(graph.edges.filter((e) => e.fork === true && parents.has(e.to)).map((e) => e.to));
}

/**
 * The design node a run/inbox id belongs to: itself when real, else the shallowest subgraph
 * or race panel that owns it. Used by activity rows and deep links, which only know design ids.
 */
export function ownerNodeId(graph: Graph, id: string): string | undefined {
  if (graph.nodes.some((n) => n.id === id)) return id;
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  let owner: { id: string; depth: number } | undefined;
  for (const [design, info] of Object.entries(flattenGraph(graph).subgraphs)) {
    if (!info.nodes.includes(id)) continue;
    const n = byId.get(design);
    // Only a real group panel owns members; a plain node that happens to share a nested design id does not.
    if (!n || (nodeKind(n) !== "subgraph" && n.race === undefined)) continue;
    if (!owner || info.depth < owner.depth) owner = { id: design, depth: info.depth };
  }
  return owner?.id;
}

/** Inbox items shown on a node's panel: its own, plus every child's for a subgraph or race (children run under synthetic ids). */
export function panelInbox(node: GraphNode, graph: Graph, inbox: LiveInboxItem[]): LiveInboxItem[] {
  const info = flattenGraph(graph).subgraphs[node.id];
  const isSubgraph = nodeKind(node) === "subgraph" && !!node.subgraph;
  const isRace = node.race !== undefined && !!info?.race;
  if (!isSubgraph && !isRace) return inbox.filter((i) => i.node === node.id);
  const members = new Set(info?.nodes ?? []);
  return inbox.filter((i) => i.node === node.id || members.has(i.node));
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
