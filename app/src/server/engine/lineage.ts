import { createHash } from "node:crypto";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { RunLineage } from "../../shared/lineage.ts";
import { backEdges, covers } from "../../shared/validate.ts";
import { canonical } from "../fsutil.ts";

export interface SeedNodeRecord {
  status: string;
  summary?: string | null;
  outputFiles?: string[] | null;
  route?: string | null;
  routeReason?: string | null;
  acceptedSha?: string | null;
  defHash?: string | null;
  failure?: string | null;
  usageArchived?: import("../../shared/runstate.ts").NodeUsage;
  usage?: import("../../shared/runstate.ts").NodeUsage | null;
}

export const definitionHash = (node: GraphNode): string => createHash("sha256").update(canonical(node)).digest("hex");

export interface SeedSelection {
  seeds: Array<{ node: GraphNode; rec: SeedNodeRecord; sha: string }>;
  dropped: string[];
  error?: string;
}

/** Select the accepted, unchanged ancestor prefix ending at `fromNode`. */
export function selectSeedSet(graph: Graph, records: Record<string, SeedNodeRecord>, fromNode?: string): SeedSelection {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  if (fromNode && !byId.has(fromNode)) return { seeds: [], dropped: [], error: `unknown node "${fromNode}"` };
  const ancestors = new Set<string>();
  const loops = new Set(backEdges(graph));
  const visit = (id: string) => {
    if (ancestors.has(id)) return;
    ancestors.add(id);
    for (const edge of graph.edges) if (!loops.has(edge) && edge.to === id) visit(edge.from);
  };
  if (fromNode) visit(fromNode); else graph.nodes.forEach((n) => ancestors.add(n.id));
  const pending = graph.nodes.filter((n) => ancestors.has(n.id));
  const ordered: GraphNode[] = [];
  const added = new Set<string>();
  while (ordered.length < pending.length) {
    const next = pending.find((n) => !added.has(n.id) && graph.edges.filter((e) => !loops.has(e) && e.to === n.id && ancestors.has(e.from)).every((e) => added.has(e.from)));
    if (!next) break;
    ordered.push(next); added.add(next.id);
  }
  const seeds: SeedSelection["seeds"] = [];
  const dropped: string[] = [];
  let cut = false;
  for (const node of ordered) {
    const rec = records[node.id];
    const sha = rec?.acceptedSha;
    const valid = rec?.status === "done" && !rec.failure && typeof sha === "string" && /^[0-9a-f]{40,64}$/.test(sha)
      && rec.defHash === definitionHash(node);
    if (!valid || cut) { cut = true; dropped.push(node.id); continue; }
    seeds.push({ node, rec, sha });
  }
  for (const node of pending) if (!added.has(node.id)) dropped.push(node.id);
  return { seeds, dropped };
}

/** True when a seeded result's files still fit the edited node's declared output contract. */
export function seededOutputsCovered(node: GraphNode, files: string[] | null | undefined): boolean {
  const outputs = node.output?.files ?? [];
  return (files ?? []).every((file) => outputs.some((pattern) => covers(pattern, file)));
}

export type ContinueLineage = RunLineage;
