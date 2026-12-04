import type { RunDocState } from "./run.ts";

export type RaiseKind = "node-failed" | "check-failed" | "loop-exhausted" | "max-attempts" | "conflict" | "contract" | "changes-requested" | "base-moved" | "merge-denied";

/** Apply a raise in the same durable transaction as any associated node state. */
export function raise(run: RunDocState, nodeId: string, kind: RaiseKind, details: string): void {
  const node = run.nodes[nodeId];
  if (!node) return;
  node.status = "held";
  node.failure = details;
  if (run.inbox.some((item) => item.node === nodeId && item.kind === "raise" && item.reason === kind && !item.resolved)) return;
  run.inbox = [...run.inbox, {
    id: `raise-${nodeId}.${node.seq}.${kind}`, kind: "raise", node: nodeId,
    conversationId: node.conversationId ?? 0, taskId: null, reason: kind, text: details, resolved: false,
  }];
}
