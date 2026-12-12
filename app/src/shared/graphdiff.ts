// Pure, browser-safe structured diff of two Architect graphs.
// Imports only types: no node: modules, no dependencies. The UI can render the
// structured result, and diffSummaryLines reproduces the server's flat lines so
// the server can switch over without changing its wire format.

import type { Graph, GraphEdge, GraphNode, GraphService, NodeMount, ServiceKind } from "./types.ts";

/** JSON with object keys sorted recursively, so equal objects stringify identically regardless of key insertion order. */
export function stableStringify(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
  }
  // undefined (and functions/symbols) have no JSON representation; keep a stable token
  // for them so a field missing on one side differs from one present with a value.
  return JSON.stringify(v) ?? "undefined";
}

export type FieldChange = { field: string; before: unknown; after: unknown };

export interface NodeDiff {
  id: string;
  status: "added" | "removed" | "changed" | "unchanged";
  before?: GraphNode;
  after?: GraphNode;
  changes: FieldChange[];
}

export interface EdgeDiff {
  key: string; // `${from}→${to}`
  status: "added" | "removed" | "changed" | "unchanged";
  before?: GraphEdge;
  after?: GraphEdge;
}

export interface GraphDiff {
  nodes: NodeDiff[];
  edges: EdgeDiff[];
  graph: FieldChange[]; // name, version, defaultModel, nodes, edges
  counts: { added: number; removed: number; changed: number; unchanged: number };
  isNew: boolean; // no previous graph
}

const edgeKey = (e: GraphEdge): string => `${e.from}→${e.to}`;

/** A single host mount added, removed or changed by a proposal. */
export interface MountChange {
  status: "added" | "removed" | "changed";
  path: string;
  before?: { mode: NodeMount["mode"]; why: string };
  after?: { mode: NodeMount["mode"]; why: string };
}

/** A graph-level service added, removed or changed by a proposal. */
export interface ServiceChange {
  status: "added" | "removed" | "changed";
  kind: ServiceKind;
  before?: GraphService;
  after?: GraphService;
}

/** Compare the services field; proposed order first, then removed kinds. */
export function diffServices(before: Graph["services"], after: Graph["services"]): ServiceChange[] {
  const b = new Map((before ?? []).map((s) => [s.kind, s]));
  const a = new Map((after ?? []).map((s) => [s.kind, s]));
  const out: ServiceChange[] = [];
  for (const [kind, s] of a) {
    const old = b.get(kind);
    if (!old) out.push({ status: "added", kind, after: s });
    else if (old.seed !== s.seed) out.push({ status: "changed", kind, before: old, after: s });
  }
  for (const [kind, s] of b) if (!a.has(kind)) out.push({ status: "removed", kind, before: s });
  return out;
}

/** Per-node changes to the new isolation/review/mount fields, for approval highlights. */
export interface AccessChange {
  id: string;
  isolation?: { before?: GraphNode["isolation"]; after?: GraphNode["isolation"] };
  mounts: MountChange[];
}

const mountDetails = (m: NodeMount): { mode: NodeMount["mode"]; why: string } => ({ mode: m.mode, why: m.why });

/**
 * Structured summary of isolation, review and mount changes for a node.
 * New mounts include path, mode and why so the proposal review can highlight new host access.
 */
export function diffAccess(before: GraphNode | undefined, after: GraphNode | undefined): AccessChange {
  const out: AccessChange = { id: (after ?? before)!.id, mounts: [] };
  const b = before?.isolation;
  const a = after?.isolation;
  if (b !== a) out.isolation = { ...(b !== undefined ? { before: b } : {}), ...(a !== undefined ? { after: a } : {}) };
  const bm = new Map((before?.mounts ?? []).map((m) => [m.path, m]));
  const am = new Map((after?.mounts ?? []).map((m) => [m.path, m]));
  for (const [path, m] of am) {
    const old = bm.get(path);
    if (!old) out.mounts.push({ status: "added", path, after: mountDetails(m) });
    else if (old.mode !== m.mode || old.why !== m.why)
      out.mounts.push({ status: "changed", path, before: mountDetails(old), after: mountDetails(m) });
  }
  for (const [path, old] of bm) if (!am.has(path)) out.mounts.push({ status: "removed", path, before: mountDetails(old) });
  return out;
}

/** All isolation/review/mount changes in a graph proposal, in proposed-node order then removed nodes. */
export function diffGraphAccess(diff: GraphDiff): AccessChange[] {
  return diff.nodes
    .filter((n) => n.status !== "unchanged")
    .map((n) => diffAccess(n.before, n.after))
    .filter((c) => c.isolation !== undefined || c.mounts.length > 0);
}

/** Compare one field of two objects by canonical JSON; a missing field counts as undefined. */
function fieldChanges(before: Record<string, unknown>, after: Record<string, unknown>, skip: string[] = []): FieldChange[] {
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  const out: FieldChange[] = [];
  for (const field of [...fields].sort()) {
    if (skip.includes(field)) continue;
    const b = before[field];
    const a = after[field];
    if (stableStringify(b) !== stableStringify(a)) out.push({ field, before: b, after: a });
  }
  return out;
}

const asRecord = (n: GraphNode): Record<string, unknown> => n as unknown as Record<string, unknown>;

/** Compare two nodes on every top-level field except id. */
export function diffNodes(before: GraphNode, after: GraphNode): FieldChange[] {
  // maxAttempts and review are removed fields an old graph.json may still carry: never shown as a change.
  return fieldChanges(asRecord(before), asRecord(after), ["id", "maxAttempts", "review"]);
}

/**
 * Structured diff of a proposed graph against its predecessor.
 * A null or empty previous graph means everything is added.
 */
export function diffGraph(before: Graph | null, after: Graph): GraphDiff {
  // A null graph, or one with neither nodes nor edges, is an empty starting point.
  const hasBefore = before !== null && (before.nodes.length > 0 || before.edges.length > 0);
  const oldNodes = new Map<string, GraphNode>((hasBefore ? before!.nodes : []).map((n) => [n.id, n]));
  const nextNodes = new Map<string, GraphNode>(after.nodes.map((n) => [n.id, n]));
  const counts = { added: 0, removed: 0, changed: 0, unchanged: 0 };
  const nodes: NodeDiff[] = [];

  // Proposed graph's order first, then removed nodes in previous order.
  for (const n of after.nodes) {
    const prev = oldNodes.get(n.id);
    if (!prev) {
      nodes.push({ id: n.id, status: "added", after: n, changes: [] });
      counts.added++;
      continue;
    }
    const changes = diffNodes(prev, n);
    if (changes.length) {
      nodes.push({ id: n.id, status: "changed", before: prev, after: n, changes });
      counts.changed++;
    } else {
      nodes.push({ id: n.id, status: "unchanged", before: prev, after: n, changes: [] });
      counts.unchanged++;
    }
  }
  if (hasBefore) {
    for (const n of before!.nodes) {
      if (!nextNodes.has(n.id)) {
        nodes.push({ id: n.id, status: "removed", before: n, changes: [] });
        counts.removed++;
      }
    }
  }

  const oldEdges = new Map<string, GraphEdge>();
  for (const e of (hasBefore ? before!.edges : [])) oldEdges.set(edgeKey(e), e);
  const nextEdges = new Map<string, GraphEdge>();
  for (const e of after.edges) nextEdges.set(edgeKey(e), e);
  const edges: EdgeDiff[] = [];

  for (const e of after.edges) {
    const key = edgeKey(e);
    const prev = oldEdges.get(key);
    if (!prev) edges.push({ key, status: "added", after: e });
    else if (prev.label !== e.label || Boolean(prev.fork) !== Boolean(e.fork) || prev.route !== e.route || prev.on !== e.on) edges.push({ key, status: "changed", before: prev, after: e });
    else edges.push({ key, status: "unchanged", before: prev, after: e });
  }
  if (hasBefore) {
    for (const e of before!.edges) if (!nextEdges.has(edgeKey(e))) edges.push({ key: edgeKey(e), status: "removed", before: e });
  }

  const graph: FieldChange[] = [];
  if (hasBefore) {
    graph.push(...fieldChanges(asGraphRecord(before!), asGraphRecord(after), ["name", "version", "defaultModel", "nodes", "edges", "parallelCap"]));
  } else {
    // With no previous graph every field is a new value.
    graph.push(...fieldChanges({}, asGraphRecord(after), ["name", "version", "defaultModel", "nodes", "edges", "parallelCap"]));
  }

  return { nodes, edges, graph, counts, isNew: !hasBefore };
}

function asGraphRecord(g: Graph): Record<string, unknown> {
  return g as unknown as Record<string, unknown>;
}

export type LineOp = { op: "same" | "add" | "del"; text: string };

/** Split on line boundaries, keeping content lines (a trailing newline produces no extra empty line). */
function splitLines(s: string): string[] {
  if (s === "") return [];
  const parts = s.split(/\r?\n/);
  if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/**
 * Line-based LCS diff. For very large inputs (>~2000 lines each) fall back to a
 * whole-block del/add so the algorithm cannot blow up quadratically.
 */
export function lineDiff(a: string, b: string): Array<{ op: "same" | "add" | "del"; text: string }> {
  const A = splitLines(a);
  const B = splitLines(b);
  const LIMIT = 2000;
  if (A.length > LIMIT && B.length > LIMIT) {
    return [
      ...A.map((text): LineOp => ({ op: "del", text })),
      ...B.map((text): LineOp => ({ op: "add", text })),
    ];
  }
  const n = A.length;
  const m = B.length;
  // dp[i][j] = LCS length of A[i..] and B[j..]; flat array for speed.
  const dp = new Uint32Array((n + 1) * (m + 1));
  const row = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * row + j] = A[i] === B[j]
        ? dp[(i + 1) * row + (j + 1)] + 1
        : Math.max(dp[(i + 1) * row + j], dp[i * row + (j + 1)]);
    }
  }
  const out: LineOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ op: "same", text: A[i] }); i++; j++; }
    else if (dp[(i + 1) * row + j] >= dp[i * row + (j + 1)]) { out.push({ op: "del", text: A[i] }); i++; }
    else { out.push({ op: "add", text: B[j] }); j++; }
  }
  while (i < n) { out.push({ op: "del", text: A[i] }); i++; }
  while (j < m) { out.push({ op: "add", text: B[j] }); j++; }
  return out;
}

/** The exact flat summary lines the server's diffGraphs produced, so callers can switch over safely. */
export function diffSummaryLines(d: GraphDiff): string[] {
  const lines: string[] = [];
  for (const n of d.nodes) {
    if (n.status === "added") lines.push(`+ node "${n.id}" — ${n.after?.title ?? ""}`);
    else if (n.status === "removed") lines.push(`- node "${n.id}" — ${n.before?.title ?? ""}`);
    else if (n.status === "changed") lines.push(`~ node "${n.id}" (${n.changes.map((c) => c.field).join(", ")})`);
  }
  // Old behavior emits edges as sets keyed by `${from}→${to}: ${label}`: changed
  // edges are a removal plus an addition, listed all additions before all removals.
  const readable = (e: EdgeDiff, side: "before" | "after"): string => {
    const edge = e[side]!;
    return `${e.key}: ${edge.label}${edge.on === "failure" ? " (on failure)" : ""}${edge.route ? ` (route: ${edge.route})` : ""}`;
  };
  for (const e of d.edges) if (e.status === "added" || e.status === "changed") lines.push(`+ edge ${readable(e, "after")}`);
  for (const e of d.edges) if (e.status === "removed" || e.status === "changed") lines.push(`- edge ${readable(e, "before")}`);
  if (!lines.length) lines.push("(no changes)");
  return lines;
}
