import type { LiveRunState } from "./runstate.ts";

export type DigestEvent = {
  id: string;
  project: string;
  graph: string;
  kind: "node-finished" | "node-failed" | "run-completed" | "question" | "merge" | "milestone";
  title: string;
  time?: string;
};

/** `project` is the display name (titles); `projectId` is the stable id used in event ids. */
export type DigestRun = { projectId: string; project: string; graph: string; live: LiveRunState | null };

/** Build a stable, time-windowed digest from current project run snapshots. */
export function buildDigest(runs: DigestRun[], since: Date, until = new Date()): DigestEvent[] {
  const start = since.getTime();
  const end = until.getTime();
  const inWindow = (value?: string) => {
    const time = value ? Date.parse(value) : NaN;
    return Number.isFinite(time) && time >= start && time <= end;
  };
  const events: DigestEvent[] = [];
  for (const { projectId, project, graph, live } of runs) {
    if (!live) continue;
    for (const [node, state] of Object.entries(live.nodes)) {
      const title = `${project} · ${graph} · ${node}`;
      if (state.status === "done" && inWindow(state.finishedAt)) {
        events.push({ id: `${projectId}/${graph}/${node}/done/${state.finishedAt}`, project, graph,
          kind: state.kind === "milestone" ? "milestone" : "node-finished", title, time: state.finishedAt });
      } else if (state.status === "failed" && inWindow(state.finishedAt)) {
        events.push({ id: `${projectId}/${graph}/${node}/failed/${state.finishedAt}`, project, graph,
          kind: "node-failed", title, time: state.finishedAt });
      }
      if ((state.mergedBranches?.length ?? 0) > 0 && inWindow(state.finishedAt)) {
        events.push({ id: `${projectId}/${graph}/${node}/merge/${state.finishedAt}`, project, graph,
          kind: "merge", title: `${title} merged ${state.mergedBranches!.length} branch${state.mergedBranches!.length === 1 ? "" : "es"}`,
          time: state.finishedAt });
      }
    }
    if (["done", "finished"].includes(live.status) && inWindow(live.finishedAt)) {
      events.push({ id: `${projectId}/${graph}/run/${live.finishedAt}`, project, graph, kind: "run-completed",
        title: `${project} · ${graph} completed`, time: live.finishedAt });
    }
    for (const item of live.inbox) {
      // Inbox items do not carry their own timestamp. Use the run start as the best
      // available timestamp so historical windows do not include today's questions.
      if (!item.resolved && item.kind === "question" && inWindow(live.startedAt)) events.push({ id: `${projectId}/${graph}/question/${item.id}`,
        project, graph, kind: "question", title: `${project} · ${graph} · ${item.text}`, time: live.startedAt });
    }
  }
  return events.sort((a, b) => (a.time ?? "").localeCompare(b.time ?? "") || a.id.localeCompare(b.id));
}
