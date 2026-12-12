import type { RunDocState } from "./run.ts";
import { buildFailureDigest, classifyFailure } from "./failure-digest.ts";

export type RaiseKind = "node-failed" | "check-failed" | "loop-exhausted" | "max-attempts" | "conflict" | "contract" | "changes-requested" | "base-moved" | "merge-denied";

/** Apply a raise in the same durable transaction as any associated node state. */
export function raise(run: RunDocState, nodeId: string, kind: RaiseKind, details: string): void {
  const node = run.nodes[nodeId];
  if (!node) return;
  node.status = "held";
  node.failure = details;
  // Recompute the class for THIS failure: a stale class/digest from an earlier, different failure must
  // not survive under the new text. When the class matches (e.g. recordCheckFailure just built the
  // check_failed digest, files included), keep that digest; otherwise rebuild it deterministically.
  const failureClass = classifyFailure({ why: details, lastModelError: node.lastModelError, reason: kind });
  const stale = node.failureClass !== failureClass;
  if (stale) node.failureClass = failureClass;
  if (stale || !node.failureDigest) {
    node.failureDigest = buildFailureDigest({
      failureClass, why: details, attempt: node.attempt, maxAttempts: node.maxAttempts,
      checkFailures: node.checkFailures, noProgressChecks: node.noProgressChecks, recentErrors: [node.lastModelError],
    });
  }
  if (run.inbox.some((item) => item.node === nodeId && item.kind === "raise" && item.reason === kind && !item.resolved)) return;
  run.inbox = [...run.inbox, {
    id: `raise-${nodeId}.${node.seq}.${kind}`, kind: "raise", node: nodeId,
    conversationId: node.conversationId ?? 0, taskId: null, reason: kind, text: details, resolved: false,
  }];
}
