import type { NodeStatus } from "../shared/runstate.ts";

export const ST: Record<string, { color: string; label: string; short: string }> = {
  waiting: { color: "var(--waiting)", label: "waiting for inputs", short: "waiting" },
  running: { color: "var(--running)", label: "running", short: "running" },
  done: { color: "var(--done)", label: "done", short: "done" },
  failed: { color: "var(--failed)", label: "failed", short: "failed" },
  attention: { color: "var(--attention, #f2b84b)", label: "needs you", short: "needs you" },
};

/** What a node looks like: its run status, or "attention" when it waits on the user (a failed node stays failed). */
export type DisplayStatus = NodeStatus | "attention";

export function displayStatus(status: NodeStatus, attention?: boolean): DisplayStatus {
  if (status === "failed") return "failed";
  if (attention) return "attention";
  return status;
}
