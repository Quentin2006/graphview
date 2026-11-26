import type { NodeStatus } from "../shared/runstate.ts";

export const ST: Record<NodeStatus, { color: string; label: string; short: string }> = {
  waiting: { color: "var(--waiting)", label: "waiting for inputs", short: "waiting for inputs" },
  running: { color: "var(--running)", label: "running", short: "running" },
  done: { color: "var(--done)", label: "done", short: "done" },
  "needs-you": { color: "var(--you)", label: "needs you", short: "needs you" },
  checkpoint: { color: "var(--check)", label: "checkpoint · awaiting your OK", short: "awaiting your OK" },
  failed: { color: "var(--failed)", label: "failed", short: "failed" },
  stale: { color: "var(--stale)", label: "stale · input changed, will re-run", short: "stale" },
};
