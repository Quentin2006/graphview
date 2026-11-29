/** Pure helpers shared by the canvas and the node panel for node kinds / fork edges. */
import type { Graph, GraphNode } from "../shared/types.ts";
import { nodeKind, analyzeWorkspaces, effectiveMaxAttempts, type NodeKind, type WorkspaceAnalysis } from "../shared/validate.ts";
import type { LiveNode } from "../shared/runstate.ts";

export type { NodeKind };

const KIND_LABELS: Record<NodeKind, string> = {
  agent: "Agent",
  command: "Command",
  join: "Join",
  milestone: "Milestone",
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
    default: return "";
  }
}

/** Short secondary line under the card title. */
export function kindCardDetail(n: GraphNode): string {
  const kind = nodeKind(n);
  if (kind === "command") return n.command ?? "";
  if (kind === "join") return n.join?.mode === "pick-one" ? "pick one" : "merge all";
  if (kind === "milestone") return "commit";
  return "";
}

/** Optional second detail line; command nodes show the command below the title. */
export function hasExtraCardLine(n: GraphNode): boolean {
  return nodeKind(n) === "command" && !!n.command;
}

/** Label for a join's mode, as shown in the panel. */
export function joinModeLabel(n: GraphNode): string {
  if (nodeKind(n) !== "join") return "";
  const j = n.join;
  if (!j) return "merge all";
  return j.mode === "pick-one" ? (j.pickBy === "user" ? "pick one · by user" : "pick one · by agent") : "merge all";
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
  const message = lines.find((l) => l.length > 0) ?? "Commit";
  const files = lines.slice(lines.indexOf(message) + 1)
    .map((l) => l.replace(/^[-\s*]+/, "").trim())
    .filter((l) => l.length > 0 && !/^files?\s*:/i.test(l));
  return { message, files };
}

/** Short commit hash for display. */
export function shortHash(hash: string): string {
  return hash.length > 10 ? hash.slice(0, 8) : hash;
}
