/** Pure view-model helpers for showing a graph proposal as a visual diff. */
import type { Graph, GraphEdge, GraphNode } from "../shared/types.ts";
import type { EdgeDiff, FieldChange, GraphDiff, NodeDiff, ServiceChange } from "../shared/graphdiff.ts";
import { backEdges } from "../shared/validate.ts";
import { diffGraphAccess, diffServices, type AccessChange, type MountChange } from "../shared/graphdiff.ts";

export type DiffStatus = "added" | "removed" | "changed" | "unchanged";

/** One rendered line in a collapsed prompt diff. */
export type CollapsedLine = { op: "same" | "add" | "del" | "fold"; text: string; count?: number };

/** Access facts worth showing prominently: a host-isolation node, a mount or a service. */
export interface AccessFlag {
  id: string;
  kind: "isolation" | "mount" | "service";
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

/** Compact counts legend with the same numbers as diffCountsText: node counts as symbols, edge total appended. */
export function diffLegend(d: GraphDiff): string {
  if (d.isNew) return d.counts.added ? `+${d.counts.added}` : "";
  const parts: string[] = [];
  if (d.counts.added) parts.push(`+${d.counts.added}`);
  if (d.counts.changed) parts.push(`~${d.counts.changed}`);
  if (d.counts.removed) parts.push(`−${d.counts.removed}`);
  const edgeChanges = d.edges.filter((e) => e.status !== "unchanged").length;
  if (parts.length) {
    if (edgeChanges) parts.push(`${edgeChanges} edge${edgeChanges === 1 ? "" : "s"} changed`);
    return parts.join(" · ");
  }
  const edgeParts: string[] = [];
  for (const status of ["added", "changed", "removed"] as const) {
    const n = d.edges.filter((e) => e.status === status).length;
    if (n) edgeParts.push(`${n} edge ${status}`);
  }
  return edgeParts.join(" · ");
}

/** Human count summary for the proposal card: node changes, plus the edge-change total when both exist. */
export function diffCountsText(d: GraphDiff): string {
  if (d.isNew) return `new graph · ${d.counts.added} nodes`;
  const parts: string[] = [];
  if (d.counts.added) parts.push(`${d.counts.added} added`);
  if (d.counts.changed) parts.push(`${d.counts.changed} changed`);
  if (d.counts.removed) parts.push(`${d.counts.removed} removed`);
  if (parts.length) {
    const edgeChanges = d.edges.filter((e) => e.status !== "unchanged").length;
    if (edgeChanges) parts.push(`${edgeChanges} edge${edgeChanges === 1 ? "" : "s"} changed`);
    return parts.join(" · ");
  }
  // Edge-only changes (e.g. a route-only edit) are structural too; node counts above stay node-only.
  const edgeParts: string[] = [];
  for (const status of ["added", "changed", "removed"] as const) {
    const n = d.edges.filter((e) => e.status === status).length;
    if (n) edgeParts.push(`${n} edge ${status}`);
  }
  return edgeParts.length ? edgeParts.join(" · ") : "No structural changes.";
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
    prompt: "Prompt", title: "Title", input: "Input files", output: "Output files", check: "Output check",
    model: "Model", kind: "Kind", skills: "Skills", join: "Join", condition: "Condition routes",
    summary: "Summary",
    goal: "Goal", fork: "Fork", label: "Label", route: "Route",
    isolation: "Isolation", mounts: "Host mounts",
    services: "Services",
  };
  return labels[field] ?? field;
}

/**
 * Expand input/output object changes into subfield changes (files/check/summary) so a
 * check-only output change renders before → after instead of a files-only list.
 * shortcut: mirrors GraphNodeEditor's previewFieldChanges (not exported; editor untouched) — dedupe when next touching it.
 */
export function expandFieldChanges(changes: FieldChange[]): FieldChange[] {
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  return changes.flatMap((c) => {
    if (c.field !== "output" && c.field !== "input") return [c];
    const b = (c.before ?? {}) as { files?: string[]; check?: string | null; summary?: unknown };
    const a = (c.after ?? {}) as { files?: string[]; check?: string | null; summary?: unknown };
    // Already-expanded files-only changes carry arrays, not objects: no subfields to extract.
    if (Array.isArray(c.before) || Array.isArray(c.after)) return [c];
    const out: FieldChange[] = [];
    if (!same(b.files, a.files)) out.push({ field: c.field, before: b.files, after: a.files });
    if (c.field === "output" && !same(b.check ?? undefined, a.check ?? undefined))
      out.push({ field: "check", before: b.check ?? undefined, after: a.check ?? undefined });
    if (c.field === "output" && !same(b.summary, a.summary)) out.push({ field: "summary", before: b.summary, after: a.summary });
    return out.length ? out : [c];
  });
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
export function accessFlags(c: AccessChange & { afterIsolation?: GraphNode["isolation"] }): AccessFlag[] {
  // Mounts land differently on host nodes (no container); callers enrich with the node's after isolation when it did not itself change.
  const host = (c.isolation?.after ?? c.afterIsolation) === "host";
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
      detail: m.status === "added" ? (host ? "New host path mounted on this machine for this node." : "New host path mounted into this node's container.")
        : m.status === "changed" ? "Changed mount path mode or reason."
          : "Host mount removed from this node.",
    });
  }
  return out;
}

/** Human text for one service change, including its seed file when present. */
export function serviceText(c: ServiceChange): string {
  const side = c.status === "removed" ? c.before : c.after;
  const seed = side?.seed ? ` (seed: ${side.seed})` : "";
  return `${c.status === "added" ? "+" : c.status === "removed" ? "−" : "~"} ${c.kind} service${seed}`;
}

/** Service changes as warning flags: a sidecar runs in every lane with generated credentials. */
export function serviceFlags(before: Graph["services"], after: Graph["services"]): AccessFlag[] {
  return diffServices(before, after).map((c) => ({
    id: `service:${c.kind}`, kind: "service", severity: "warning",
    text: serviceText(c),
    detail: c.status === "added" ? "A database/cache sidecar starts in every lane with generated credentials."
      : c.status === "removed" ? "The sidecar is no longer started for this graph."
        : "The seed file changed; an already-seeded lane keeps its data until Finish/Reopen or Reset.",
  }));
}

/** All access flags of a proposed graph: service changes, then node access in proposed-node order. */
export function graphAccessFlags(diff: GraphDiff): AccessFlag[] {
  const byId = new Map(diff.nodes.map((n) => [n.id, n.after?.isolation ?? n.before?.isolation]));
  const services = diff.graph.find((c) => c.field === "services");
  return [
    ...serviceFlags(services?.before as Graph["services"], services?.after as Graph["services"]),
    ...diffGraphAccess(diff).flatMap((c) => accessFlags({ ...c, afterIsolation: byId.get(c.id) })),
  ];
}
