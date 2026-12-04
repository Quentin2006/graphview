import type { NodeStatus } from "../shared/runstate.ts";

export const ST: Record<string, { color: string; label: string; short: string }> = {
  waiting: { color: "var(--waiting)", label: "waiting for inputs", short: "waiting" },
  running: { color: "var(--running)", label: "running", short: "running" },
  done: { color: "var(--done)", label: "done", short: "done" },
  failed: { color: "var(--failed)", label: "failed", short: "failed" },
  skipped: { color: "var(--waiting)", label: "skipped — route not taken", short: "skipped" },
  held: { color: "var(--attention)", label: "held", short: "held" },
  "needs-user": { color: "var(--attention)", label: "needs your help", short: "needs you" },
  attention: { color: "var(--attention, #f2b84b)", label: "needs you", short: "needs you" },
  finished: { color: "var(--muted)", label: "finished — containers stopped", short: "finished" },
};

/** What a node looks like: its run status, or "attention" when it waits on the user (a failed node stays failed). */
export type RunNodeStatus = NodeStatus;
export type DisplayStatus = RunNodeStatus | "attention";

export function isHeldStatus(status: RunNodeStatus): boolean {
  return status === "held" || status === "needs-user";
}

export function displayStatus(status: RunNodeStatus, attention?: boolean): DisplayStatus {
  if (status === "failed") return "failed";
  if (status === "skipped" || isHeldStatus(status)) return status;
  if (attention) return "attention";
  return status;
}

/** Skipped nodes are finished (never failed, never needing attention). */
export function isFinishedStatus(status: RunNodeStatus): boolean {
  return status === "done" || status === "skipped";
}

/** Finished node count from a status tally, including skipped nodes. */
export function finishedCount(counts: Record<string, number | undefined>): number {
  return (counts.done ?? 0) + (counts.skipped ?? 0);
}

/** Nodes held while the Architect handles their raise (inbox items with `to: "architect"`). */
export function heldByArchitect(inbox: ReadonlyArray<{ node: string; kind: string; to?: string; resolved?: boolean }> | undefined): Set<string> {
  return new Set((inbox ?? []).filter((i) => !i.resolved && i.kind === "raise" && i.to === "architect").map((i) => i.node));
}

/** Short status text on a canvas card: "held · Architect" for a node the Architect is fixing, else the usual word. */
export function statusShort(status: string, byArchitect: boolean): string {
  if (byArchitect && (status === "held" || status === "needs-user" || status === "attention")) return "held · Architect";
  return ST[status]?.short ?? status;
}
