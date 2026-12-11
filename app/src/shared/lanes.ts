// Pure graph-to-lanes analysis. No I/O, no git: lanes are maximal chains of nodes
// between divergences, and each lane maps to one clone/container and one target branch.

import { effectiveEgress, effectiveIsolation, normalizeEgressHost, withoutBackEdges } from "./validate.ts";
import type { Graph } from "./types.ts";

export interface Lane {
  /** Stable id: see analyzeLanes. */
  id: string;
  /** Node ids in lane order (graph order restricted to this lane). */
  nodes: string[];
  /** Target branch for all nodes in this lane (gv/<graph> or gv/<graph>/f/<root>). */
  base: string;
  /** Identical to base; kept for readability at call sites. */
  target: string;
  /** Lane ids whose nodes feed into this lane (parents), in stable graph order. */
  parentLanes: string[];
  /** Fork membership: undefined outside a fork, else the branch root id. */
  forkRoot?: string;
  /** The fork group's source node id, when in a fork. */
  forkSource?: string;
  /** The lane containing the fork source (undefined at top level). */
  parentForkLane?: string;
}

export interface LaneAnalysis {
  lanes: Lane[];
  laneOf: Record<string, string>;
}

/** The effective egress of a lane: the most restrictive policy of its nodes. */
export type LaneEgress =
  | { mode: "open" }
  | { mode: "offline" }
  | { mode: "allowlist"; hosts: string[] };

/**
 * The egress policy a lane's single container runs under: offline if any node is offline, else
 * the union of allowlist hosts, else open. Throws on malformed data or a non-open policy on a
 * host-isolation node, so a hand-edited graph.json can never silently widen access.
 */
export function laneEgress(graph: Graph, laneId: string): LaneEgress {
  const { laneOf } = analyzeLanes(graph);
  let offline = false;
  const hosts = new Set<string>();
  for (const n of graph.nodes) {
    if (laneOf[n.id] !== laneId) continue;
    const e = effectiveEgress(n);
    if (e.mode === "open") continue;
    if (e.mode !== "offline" && e.mode !== "allowlist") throw new Error(`node "${n.id}": malformed egress`);
    if (effectiveIsolation(n) === "host")
      throw new Error(`node "${n.id}": egress is only enforceable in containers; remove it or use container isolation`);
    if (e.mode === "offline") {
      offline = true;
      continue;
    }
    if (!Array.isArray(e.hosts) || e.hosts.length === 0) throw new Error(`node "${n.id}": malformed egress`);
    for (const h of e.hosts) {
      const norm = normalizeEgressHost(h);
      if (norm === null) throw new Error(`node "${n.id}": malformed egress host "${String(h)}"`);
      hosts.add(norm);
    }
  }
  if (offline) return { mode: "offline" };
  return hosts.size ? { mode: "allowlist", hosts: [...hosts].sort() } : { mode: "open" };
}

const slug = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "lane";

/** In what fork branch each node lives. Joins return to their fork source's branch. */
function forkMembership(graph: Graph, parents: Map<string, string[]>, forkInto: Map<string, string>): Map<string, string> {
  const children = new Map<string, string[]>(graph.nodes.map((n) => [n.id, []]));
  for (const [to, from] of forkInto) children.get(from)!.push(to);
  for (const e of graph.edges) if (e.fork !== true && children.has(e.from) && parents.has(e.to)) children.get(e.from)!.push(e.to);
  // Topological order (graph is valid and acyclic).
  const pending = new Map(graph.nodes.map((n) => [n.id, parents.get(n.id)!.length]));
  const ready = graph.nodes.filter((n) => pending.get(n.id) === 0).map((n) => n.id);
  const topo: string[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    topo.push(id);
    for (const c of children.get(id)!) {
      pending.set(c, pending.get(c)! - 1);
      if (pending.get(c) === 0) ready.push(c);
    }
  }
  const result = new Map<string, string>();
  for (const id of topo) {
    if (forkInto.has(id)) { result.set(id, id); continue; }
    const ps = parents.get(id)!;
    if (!ps.length) continue;
    const p0 = ps[0]!;
    const isJoin = graph.nodes.some((n) => n.id === id && (n.kind === "join" || n.join !== undefined));
    if (isJoin) {
      // Join returns to the parent target: the branch of the fork source.
      const root = result.get(p0);
      const source = root ? forkInto.get(root) : undefined;
      const m = result.get(source ?? p0);
      if (m) result.set(id, m);
      continue;
    }
    const m = result.get(p0);
    if (m) result.set(id, m);
  }
  return result;
}

/** Split at every divergence, convergence and milestone boundary. */
export function analyzeLanes(graph: Graph): LaneAnalysis {
  graph = withoutBackEdges(graph);
  const parents = new Map(graph.nodes.map((n) => [n.id, [] as string[]]));
  const children = new Map(graph.nodes.map((n) => [n.id, [] as string[]]));
  const forkInto = new Map<string, string>();
  const milestones = new Set(graph.nodes.filter((n) => n.kind === "milestone").map((n) => n.id));
  for (const e of graph.edges) {
    if (!parents.has(e.to) || !children.has(e.from) || parents.get(e.to)!.includes(e.from)) continue;
    parents.get(e.to)!.push(e.from);
    children.get(e.from)!.push(e.to);
    if (e.fork) forkInto.set(e.to, e.from);
  }
  const joinsPrevious = (id: string) => {
    const ps = parents.get(id)!;
    return ps.length === 1 && children.get(ps[0]!)!.length === 1 && !forkInto.has(id) &&
      !milestones.has(id) && !milestones.has(ps[0]!);
  };
  const membership = forkMembership(graph, parents, forkInto);
  const laneOf: Record<string, string> = {};
  const lanes: Lane[] = [];
  const used = new Set<string>();
  for (const { id: start } of graph.nodes) {
    if (joinsPrevious(start)) continue;
    const baseId = slug(start);
    let id = baseId;
    for (let n = 2; used.has(id); n++) id = `${baseId}-${n}`;
    used.add(id);
    const nodes = [start];
    for (let next = children.get(nodes.at(-1)!)![0]; next && joinsPrevious(next); next = children.get(next)![0]) nodes.push(next);
    for (const node of nodes) laneOf[node] = id;
    const forkRoot = membership.get(start);
    const forkSource = forkRoot ? forkInto.get(forkRoot) : undefined;
    const base = forkRoot ? `gv/${graph.name}/f/${forkRoot}` : `gv/${graph.name}`;
    lanes.push({ id, nodes, base, target: base, parentLanes: [], ...(forkRoot ? { forkRoot, forkSource } : {}) });
  }
  for (const lane of lanes) {
    lane.parentLanes = [...new Set(parents.get(lane.nodes[0]!)!.map((id) => laneOf[id]).filter(Boolean))] as string[];
    if (lane.forkSource) lane.parentForkLane = laneOf[lane.forkSource];
  }
  return { lanes, laneOf };
}
