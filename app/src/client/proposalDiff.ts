/** Pure view-model helpers for showing a graph proposal as a visual diff. */
import type { Graph, GraphEdge, GraphNode } from "../shared/types.ts";
import type { EdgeDiff, FieldChange, GraphDiff, NodeDiff } from "../shared/graphdiff.ts";
import { backEdges } from "../shared/validate.ts";
import { diffGraphAccess, type AccessChange, type MountChange } from "../shared/graphdiff.ts";

export type DiffStatus = "added" | "removed" | "changed" | "unchanged";

/** One rendered line in a collapsed prompt diff. */
export type CollapsedLine = { op: "same" | "add" | "del" | "fold"; text: string; count?: number };

/** Access facts worth showing prominently: a host-isolation node or a mount. */
export interface AccessFlag {
  id: string;
  kind: "isolation" | "mount";
  severity: "warning" | "quiet";
  text: string;
  detail: string;
}

/**
 * The canvas renders this merged graph: proposed nodes/edges plus removed ones,
 * laid out together so the removed pieces keep their position relative to the rest.
 */
export function mergeForDiff(current: Graph, proposed: Graph, diff: GraphDiff): Graph {
  const currentById = new Map(current.nodes.map((n) => [n.id, n]));
  const removedIds = new Set(diff.nodes.filter((n) => n.status === "removed").map((n) => n.id));
  const nodes: GraphNode[] = [
    ...proposed.nodes,
    ...current.nodes.filter((n) => removedIds.has(n.id) && !proposed.nodes.some((p) => p.id === n.id)),
  ];
  // Removals can reference nodes that were deleted entirely; keep them in the
  // layout so their edges have endpoints (with a tiny placeholder card).
  for (const n of diff.nodes) {
    if (!nodes.some((x) => x.id === n.id) && n.before) nodes.push(n.before);
  }
  void currentById;
  const removedEdgeKeys = new Set(diff.edges.filter((e) => e.status === "removed").map((e) => e.key));
  const edges = [...proposed.edges, ...current.edges.filter((e) => removedEdgeKeys.has(`${e.from}→${e.to}`))];
  for (const e of diff.edges) {
    if (e.status === "removed" && e.before && !edges.some((x) => x.from === e.before!.from && x.to === e.before!.to)) {
      edges.push(e.before);
    }
  }
  // Dangling edges (e.g. a removed node's other removed neighbour) are fine for
  // dagre, but React Flow needs real endpoints; filter those out defensively.
  const ids = new Set(nodes.map((n) => n.id));
  return {
    ...proposed,
    nodes,
    edges: edges.filter((e) => ids.has(e.from) && ids.has(e.to)),
  };
}

/** Classify loops in their original snapshot, not the possibly cyclic union on screen. */
export function diffBackEdges(current: Graph, proposed: Graph, shown: Graph): GraphEdge[] {
  const key = (e: GraphEdge) => `${e.from}→${e.to}`;
  const proposedKeys = new Set(proposed.edges.map(key));
  const keys = new Set([
    ...backEdges(proposed).map(key),
    ...backEdges(current).map(key).filter((k) => !proposedKeys.has(k)),
  ]);
  return shown.edges.filter((e) => keys.has(key(e)));
}

/** Status decoration for a node on the diff canvas. */
export function nodeDecoration(d: NodeDiff): { status: DiffStatus; tag: string; detail: string } {
  if (d.status === "added") return { status: "added", tag: "+ new", detail: "" };
  if (d.status === "removed") return { status: "removed", tag: "removed", detail: "" };
  if (d.status === "changed") {
    return { status: "changed", tag: "changed", detail: d.changes.map((c) => c.field).join(", ") };
  }
  return { status: "unchanged", tag: "", detail: "" };
}

/** Status of an edge on the diff canvas, from its key. */
export function edgeDiffStatus(key: string, edges: EdgeDiff[]): DiffStatus {
  return edges.find((e) => e.key === key)?.status ?? "unchanged";
}

/** Short counts legend: "+2 · ~1 · −1" (zeros omitted; empty means no changes). */
export function diffLegend(d: GraphDiff): string {
  const parts: string[] = [];
  const edgeChanges = d.edges.reduce((acc, e) => {
    if (e.status !== "unchanged") acc[e.status] = (acc[e.status] ?? 0) + 1;
    return acc;
  }, {} as Record<string, number>);
  const added = d.counts.added + (edgeChanges.added ?? 0);
  const removed = d.counts.removed + (edgeChanges.removed ?? 0);
  const changed = d.counts.changed + (edgeChanges.changed ?? 0);
  if (added) parts.push(`+${added}`);
  if (changed) parts.push(`~${changed}`);
  if (removed) parts.push(`−${removed}`);
  return parts.join(" · ");
}

/** Human count summary for the proposal card. */
export function diffCountsText(d: GraphDiff): string {
  if (d.isNew) return `new graph · ${d.counts.added} nodes`;
  const parts: string[] = [];
  if (d.counts.added) parts.push(`${d.counts.added} added`);
  if (d.counts.changed) parts.push(`${d.counts.changed} changed`);
  if (d.counts.removed) parts.push(`${d.counts.removed} removed`);
  if (parts.length) return parts.join(" · ");
  // Edge-only changes (e.g. a route-only edit) are structural too; node counts above stay node-only.
  const edgeParts: string[] = [];
  for (const status of ["added", "changed", "removed"] as const) {
    const n = d.edges.filter((e) => e.status === status).length;
    if (n) edgeParts.push(`${n} edge ${status}`);
  }
  return edgeParts.length ? edgeParts.join(" · ") : "no structural changes";
}

/** Collapse runs of unchanged lines to a single fold row (click to expand in the UI). */
export function collapseUnchanged(lines: Array<{ op: "same" | "add" | "del"; text: string }>, context = 2): CollapsedLine[] {
  const out: CollapsedLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.op !== "same") { out.push(lines[i]! as CollapsedLine); i++; continue; }
    let j = i;
    while (j < lines.length && lines[j]!.op === "same") j++;
    const run = j - i;
    if (run <= context * 2) {
      for (let k = i; k < j; k++) out.push(lines[k]! as CollapsedLine);
    } else {
      for (let k = i; k < i + context; k++) out.push(lines[k]! as CollapsedLine);
      out.push({ op: "fold", text: `… ${run - context * 2} unchanged lines`, count: run - context * 2 });
      for (let k = j - context; k < j; k++) out.push(lines[k]! as CollapsedLine);
    }
    i = j;
  }
  return out;
}

/** Compact display of a changed field value (used for non-prompt fields). */
export function compactValue(v: unknown): string {
  if (v === undefined) return "—";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.length ? v.map((x) => compactValue(x)).join(", ") : "(none)";
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 1 && "files" in obj) return compactValue(obj.files);
    return keys.map((k) => `${k}: ${compactValue(obj[k])}`).join(", ") || "(none)";
  }
  return String(v);
}

/** Values of an array field (input/output files, skills) as added/removed items. */
export function listItems(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(compactValue);
  if (v && typeof v === "object" && "files" in v) return listItems((v as { files: unknown }).files);
  return v === undefined || v === "" ? [] : [compactValue(v)];
}

/** Field labels for the detail panel. */
export function fieldLabel(field: string): string {
  const labels: Record<string, string> = {
    prompt: "Prompt", title: "Title", input: "Input files", output: "Output files", check: "Check",
    model: "Model", kind: "Kind", skills: "Skills", join: "Join", condition: "Condition routes",
    summary: "Summary",
    goal: "Goal", fork: "Fork", label: "Label", route: "Route",
    isolation: "Isolation", mounts: "Host mounts",
  };
  return labels[field] ?? field;
}

/** Whether a field should render as a line diff rather than compact before/after values. */
export function isPromptField(c: FieldChange): boolean {
  return c.field === "prompt" || (typeof c.before === "string" && typeof c.after === "string" && (c.before.includes("\n") || c.after.includes("\n")));
}

/** Human text for one mount change, including its reason when present. */
export function mountText(m: MountChange): string {
  const side = m.status === "removed" ? m.before : m.after;
  const mode = side?.mode ?? "ro";
  const why = side?.why ?? "";
  return `${m.status === "added" ? "+" : m.status === "removed" ? "−" : "~"} ${m.path} (${mode})${why ? ` — ${why}` : ""}`;
}

/** Severity of a mount entry: rw host access is a warning, ro is quiet. */
export function mountSeverity(m: MountChange): "warning" | "quiet" {
  const mode = (m.after ?? m.before)?.mode ?? "ro";
  return mode === "rw" ? "warning" : "quiet";
}

/**
 * Flatten an access change into prominent UI flags. Host isolation and rw mounts
 * are warnings; returning to container isolation and ro/removed mounts are quiet.
 */
export function accessFlags(c: AccessChange): AccessFlag[] {
  const out: AccessFlag[] = [];
  if (c.isolation) {
    const after = c.isolation.after ?? "container";
    const before = c.isolation.before ?? "container";
    out.push({
      id: `${c.id}:isolation`, kind: "isolation",
      severity: after === "host" ? "warning" : "quiet",
      text: `Isolation: ${before} → ${after}`,
      detail: after === "host"
        ? "Runs on the real machine with the host command gate instead of a container."
        : "Runs in a rootless container by default.",
    });
  }
  for (const [i, m] of c.mounts.entries()) {
    out.push({
      id: `${c.id}:mount:${i}`, kind: "mount", severity: mountSeverity(m),
      text: mountText(m),
      detail: m.status === "added" ? "New host path mounted into this node's container."
        : m.status === "changed" ? "Changed mount path mode or reason."
          : "Host mount removed from this node.",
    });
  }
  return out;
}

/** All access flags of a proposed graph, in proposed-node order then removed nodes. */
export function graphAccessFlags(diff: GraphDiff): AccessFlag[] {
  return diffGraphAccess(diff).flatMap(accessFlags);
}
