// Pure graph-to-lanes analysis. No I/O, no git: lanes are maximal chains of nodes
// between divergences, and each lane maps to one clone/container and one target branch.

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

const slug = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "lane";

/** In what fork branch each node lives. Joins return to their fork source's branch. */
function forkMembership(graph: Graph, parents: Map<string, string[]>, forkInto: Map<string, string>): Map<string, string> {
  const children = new Map<string, string[]>(graph.nodes.map((n) => [n.id, []]));
  for (const [to, from] of forkInto) children.get(from)!.push(to);
  for (const e of graph.edges) if (e.fork !== true && children.has(e.from) && parents.has(e.to)) children.get(e.from)!.push(e.to);
  const order = new Map(graph.nodes.map((n) => [n.id, 0]));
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
      const source = forkInto.get(p0);
      const m = result.get(source ?? p0);
      if (m) result.set(id, m);
      continue;
    }
    const m = result.get(p0);
    if (m) result.set(id, m);
  }
  order.clear();
  return result;
}

/**
 * Split a graph into lanes. Shared divergence nodes (multiple children or
 * multiple parents) appear as the last node of their incoming lane and the first
 * node of each outgoing lane; fork-edge targets start a fresh lane and are not
 * duplicated in the source lane.
 */
export function analyzeLanes(graph: Graph): LaneAnalysis {
  const parents = new Map<string, string[]>(graph.nodes.map((n) => [n.id, []]));
  const children = new Map<string, string[]>(graph.nodes.map((n) => [n.id, []]));
  const forkInto = new Map<string, string>();
  for (const e of graph.edges) {
    if (!parents.has(e.to) || !children.has(e.from) || parents.get(e.to)!.includes(e.from)) continue;
    parents.get(e.to)!.push(e.from);
    children.get(e.from)!.push(e.to);
    if (e.fork === true) forkInto.set(e.to, e.from);
  }
  const graphOrder = new Map(graph.nodes.map((n, i) => [n.id, i]));
  for (const list of parents.values()) list.sort((a, b) => graphOrder.get(a)! - graphOrder.get(b)!);
  for (const list of children.values()) list.sort((a, b) => graphOrder.get(a)! - graphOrder.get(b)!);

  const divergence = (id: string): boolean =>
    parents.get(id)!.length === 0 || parents.get(id)!.length > 1 || children.get(id)!.length > 1 || forkInto.has(id);

  // Each divergence emits one outgoing chain per child. The divergence node is
  // also the last node of each incoming chain; a fork target starts fresh without
  // duplicating the source. Chains stop AT the next divergence (inclusive).
  interface Chain { nodes: string[]; start: string }
  const chains: Chain[] = [];
  for (const n of graph.nodes) {
    if (!divergence(n.id)) continue;
    const outs = children.get(n.id)!;
    const forkChildren = outs.filter((c) => forkInto.has(c));
    // A source whose children are all fork targets still gets its own lane.
    if (outs.length && forkChildren.length === outs.length && parents.get(n.id)!.length === 0)
      chains.push({ nodes: [n.id], start: n.id });
    if (!outs.length && parents.get(n.id)!.length === 0) chains.push({ nodes: [n.id], start: n.id });
    for (const child of outs) {
      const chain: string[] = forkInto.has(child) ? [] : [n.id];
      let cur = child;
      let guard = 0;
      while (guard++ <= graph.nodes.length) {
        chain.push(cur);
        if (divergence(cur)) break;
        const next = children.get(cur)!;
        if (next.length !== 1 || parents.get(next[0]!)!.length !== 1) break;
        cur = next[0]!;
      }
      chains.push({ nodes: chain, start: n.id });
    }
  }
  // Unconnected nodes still need a lane.
  const covered = new Set<string>();
  for (const c of chains) for (const id of c.nodes) covered.add(id);
  for (const n of graph.nodes) if (!covered.has(n.id)) chains.push({ nodes: [n.id], start: n.id });

  // Nodes present in several lanes are shared/divergence nodes; ids prefer the
  // first node unique to a lane, falling back to "<source>-<child>".
  const occurrences = new Map<string, number>();
  for (const c of chains) for (const id of c.nodes) occurrences.set(id, (occurrences.get(id) ?? 0) + 1);

  const usedIds = new Set<string>();
  const laneOf: Record<string, string> = {};
  const chainIds: string[] = [];
  for (const chain of chains) {
    const first = chain.nodes.find((id) => occurrences.get(id) === 1);
    const baseName = first ?? `${chain.start}-${chain.nodes.at(-1) ?? "lane"}`;
    let id = slug(baseName);
    for (let n = 2; usedIds.has(id); n++) id = `${slug(baseName)}-${n}`;
    usedIds.add(id);
    chainIds.push(id);
    for (const nodeId of chain.nodes) if (laneOf[nodeId] === undefined) laneOf[nodeId] = id;
  }

  const memberships = forkMembership(graph, parents, forkInto);
  const lanes: Lane[] = chains.map((chain, index) => {
    const id = chainIds[index]!;
    const joinId = chain.nodes.find((id) => graph.nodes.some((n) => n.id === id && (n.kind === "join" || n.join !== undefined)));
    const forkRoot = memberships.get(joinId ?? chain.nodes[0] ?? "");
    const forkSource = forkRoot ? forkInto.get(forkRoot) : undefined;
    const branchName = forkRoot ? `gv/${graph.name}/f/${forkRoot}` : `gv/${graph.name}`;
    const parentLanes: string[] = [];
    for (const nodeId of chain.nodes) {
      for (const p of parents.get(nodeId)!) {
        const pl = laneOf[p];
        if (pl !== undefined && pl !== id && !parentLanes.includes(pl)) parentLanes.push(pl);
      }
    }
    parentLanes.sort((a, b) => chainIds.indexOf(a) - chainIds.indexOf(b));
    return {
      id,
      nodes: chain.nodes,
      base: branchName,
      target: branchName,
      parentLanes,
      ...(forkRoot ? { forkRoot } : {}),
      ...(forkSource ? { forkSource } : {}),
      ...(forkSource ? { parentForkLane: laneOf[forkSource] } : {}),
    };
  });
  return { lanes, laneOf };
}
