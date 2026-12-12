// Fleet "needs you" inbox: everything across all projects waiting on the user,
// plus the pure helpers the attention tour navigates with. No file I/O here.

import { needsUser, type AskOption, type LiveRunState } from "./runstate.ts";

export type FleetItemKind = "question" | "held" | "failed" | "raise" | "proposal" | "skill-proposal";

export interface FleetItem {
  /** Stable across polls: project/graph/kind/node plus the inbox or proposal id. */
  id: string;
  kind: FleetItemKind;
  projectId: string;
  projectName: string;
  graph: string;
  graphTitle?: string;
  node?: string;
  nodeTitle?: string;
  /** Parked tool task for question/held items (the answer/held endpoints need it). */
  taskId?: number | null;
  /** The underlying LiveInboxItem id, when this item came from a run inbox. */
  inboxId?: string;
  /** Skill proposal id, for skill-proposal items. */
  proposalId?: string;
  text: string;
  reason?: string;
  options?: Array<string | AskOption>;
  createdAt?: string;
}

/** One graph's inputs to the fleet aggregation (assembled server-side from disk + engine). */
export interface FleetGraphInput {
  projectId: string;
  projectName: string;
  graph: string;
  title?: string;
  live: LiveRunState | null;
  /** True when the graph uses removed features: live items are not offered (read-only). */
  legacy?: boolean;
  proposal?: { createdAt?: string } | null;
  skillProposals?: Array<{ id: string; createdAt?: string; skill: { name: string; description: string } }>;
  nodeTitles?: Record<string, string>;
}

const KIND_ORDER: Record<FleetItemKind, number> = { failed: 0, question: 1, held: 2, raise: 3, proposal: 4, "skill-proposal": 5 };

/** Everything in one graph waiting on the user: open inbox items, failed/held nodes with no item, proposals. */
export function collectFleetItems(inputs: readonly FleetGraphInput[]): FleetItem[] {
  const items: FleetItem[] = [];
  for (const g of inputs) {
    const base = { projectId: g.projectId, projectName: g.projectName, graph: g.graph, ...(g.title ? { graphTitle: g.title } : {}) };
    const titleOf = (node: string) => g.nodeTitles?.[node];
    if (!g.legacy && g.live) {
      const open = g.live.inbox.filter(needsUser);
      const represented = new Set(g.live.inbox.filter((i) => !i.resolved).map((i) => i.node));
      for (const i of open) {
        items.push({
          ...base, kind: i.kind, node: i.node, ...(titleOf(i.node) ? { nodeTitle: titleOf(i.node) } : {}),
          taskId: i.taskId ?? null, inboxId: i.id, text: i.text,
          ...(i.reason ? { reason: i.reason } : {}), ...(i.options?.length ? { options: i.options } : {}),
          id: `${g.projectId}/${g.graph}/${i.kind}/${i.node}/${i.id}`,
        });
      }
      for (const [nodeId, n] of Object.entries(g.live.nodes)) {
        if (n.subgraph || represented.has(nodeId)) continue;
        if (n.status === "failed") {
          items.push({
            ...base, kind: "failed", node: nodeId, ...(titleOf(nodeId) ? { nodeTitle: titleOf(nodeId) } : {}),
            taskId: null, text: n.failure ?? "Node failed", id: `${g.projectId}/${g.graph}/failed/${nodeId}/node`,
          });
        } else if (n.status === "held" || n.status === "needs-user") {
          items.push({
            ...base, kind: "raise", node: nodeId, ...(titleOf(nodeId) ? { nodeTitle: titleOf(nodeId) } : {}),
            taskId: null, text: n.failure ?? "Node is waiting for you", id: `${g.projectId}/${g.graph}/raise/${nodeId}/node`,
          });
        }
      }
    }
    if (g.proposal) {
      items.push({
        ...base, kind: "proposal", taskId: null, text: "Architect proposal awaiting approval",
        ...(g.proposal.createdAt ? { createdAt: g.proposal.createdAt } : {}),
        id: `${g.projectId}/${g.graph}/proposal/graph`,
      });
    }
    for (const p of g.skillProposals ?? []) {
      items.push({
        ...base, kind: "skill-proposal", taskId: null, proposalId: p.id,
        text: `Skill "${p.skill.name}": ${p.skill.description}`,
        ...(p.createdAt ? { createdAt: p.createdAt } : {}),
        id: `${g.projectId}/${g.graph}/skill-proposal/${p.id}`,
      });
    }
  }
  return items.sort((a, b) =>
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    || a.projectName.localeCompare(b.projectName) || a.graph.localeCompare(b.graph)
    || (a.node ?? "").localeCompare(b.node ?? "") || a.id.localeCompare(b.id));
}

/** Clamp a tour index into [0, count) (0 when the tour is empty). */
export const clampTourIndex = (index: number, count: number): number =>
  count <= 0 ? 0 : Math.min(Math.max(index, 0), count - 1);

/** What a tour key does: j/Down next, k/Up previous, Enter acts on the current item. */
export type TourKey = "next" | "prev" | "act" | null;
export function tourKeyAction(key: string): TourKey {
  if (key === "j" || key === "ArrowDown") return "next";
  if (key === "k" || key === "ArrowUp") return "prev";
  if (key === "Enter") return "act";
  return null;
}

/** The index after a tour key; "act" (and unknown keys) leave it unchanged. */
export function tourStep(index: number, action: Exclude<TourKey, null>, count: number): number {
  if (action === "next") return clampTourIndex(index + 1, count);
  if (action === "prev") return clampTourIndex(index - 1, count);
  return clampTourIndex(index, count);
}
