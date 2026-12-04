import type { NodeStatus } from "../shared/runstate.ts";

export const ST: Record<string, { color: string; label: string; short: string }> = {
  waiting: { color: "var(--waiting)", label: "waiting for inputs", short: "waiting" },
  running: { color: "var(--running)", label: "running", short: "running" },
  done: { color: "var(--done)", label: "done", short: "done" },
  failed: { color: "var(--failed)", label: "failed", short: "failed" },
  skipped: { color: "var(--waiting)", label: "skipped — route not taken", short: "skipped" },
  held: { color: "var(--attention, #f2b84b)", label: "raised for attention", short: "held" },
  attention: { color: "var(--attention, #f2b84b)", label: "needs you", short: "needs you" },
  finished: { color: "var(--muted)", label: "finished — containers stopped", short: "finished" },
};

/** What a node looks like: its run status, or "attention" when it waits on the user (a failed node stays failed). */
export type DisplayStatus = NodeStatus | "attention";

export function displayStatus(status: NodeStatus, attention?: boolean): DisplayStatus {
  if (status === "failed") return "failed";
  if (status === "skipped") return "skipped";
  if (attention) return "attention";
  return status;
}

/** Skipped nodes are finished (never failed, never needing attention). */
export function isFinishedStatus(status: NodeStatus): boolean {
  return status === "done" || status === "skipped";
}

/** Finished node count from a status tally, including skipped nodes. */
export function finishedCount(counts: Record<string, number | undefined>): number {
  return (counts.done ?? 0) + (counts.skipped ?? 0);
}
