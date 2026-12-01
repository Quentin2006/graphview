import type { CanvasMode, Selection } from "./Canvas.tsx";

export interface CurrentGraph { projectId: string; name: string | null }

/** View state shared by the open-graph and new-graph draft flows. */
export interface ViewReset {
  data: null;
  live: null;
  selection: Selection;
  error: string;
  canvasMode: CanvasMode;
  seenProposalKey: null;
}

/** The one set of resets applied on every navigation between a graph and a draft. */
export function resetView(): ViewReset {
  return {
    data: null,
    live: null,
    selection: { type: "architect" },
    error: "",
    canvasMode: "current",
    seenProposalKey: null,
  };
}

export interface DraftState { projectId: string; n: number }

/** Start (or restart) the New graph composer for a project.
 *  The graph being viewed is always dropped, including when drafting in the same project
 *  and when starting a draft from a project that has no graph open. */
export function startDraftState(current: CurrentGraph | null, draft: DraftState | null, pid: string): {
  draft: DraftState;
  current: CurrentGraph;
  reset: ViewReset;
} {
  return {
    draft: { projectId: pid, n: (draft?.n ?? 0) + 1 },
    // Keep the current project (so the crumb and "New graph" button stay on it), but close any graph.
    current: { projectId: pid, name: null },
    reset: resetView(),
  };
}

/** Open a graph from the sidebar, a notification, or after creating one. */
export function openGraphState(current: CurrentGraph | null, pid: string, name: string | null): {
  current: CurrentGraph;
  reset: ViewReset | null;
} {
  if (current?.projectId === pid && current.name === name) return { current, reset: null };
  return { current: { projectId: pid, name }, reset: resetView() };
}
