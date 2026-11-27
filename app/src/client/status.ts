import type { NodeStatus } from "../shared/runstate.ts";

export const ST: Record<string, { color: string; label: string; short: string }> = {
  waiting: { color: "var(--waiting)", label: "waiting for inputs", short: "waiting" },
  running: { color: "var(--running)", label: "running", short: "running" },
  done: { color: "var(--done)", label: "done", short: "done" },
  "needs-you": { color: "var(--you)", label: "needs you", short: "needs you" },
  failed: { color: "var(--failed)", label: "failed", short: "failed" },
};
