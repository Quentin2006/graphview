import type { Graph } from "../shared/types.ts";
import type { GraphStatus, LiveRunState, RunState } from "../shared/runstate.ts";

export interface Proposal {
  graph: Graph;
  /** Added / changed / removed nodes (and edges), as human lines. */
  diff: string[];
  createdAt: string;
  /** Nodes computed server-side that would go stale if this proposal is applied. */
  stale?: string[];
  rerun?: string[];
}

export interface GraphSummary {
  name: string;
  goal: string;
  version: number;
  status: GraphStatus;
  counts: Record<string, number>;
  needYou: number;
  model?: string;
  /** No graph.json yet (the Architect is still designing). */
  draft?: boolean;
  /** graph.json could not be read; `error` says why. */
  invalid?: boolean;
  error?: string;
  /** Hidden from the default list; restorable with Unarchive. */
  archived?: boolean;
  /** ISO time of the most recent node finish, proposal or graph edit. */
  lastActivity?: string;
}
export interface GraphData {
  graph: Graph;
  runstate: RunState | null;
  /** Phase 3: live run state from the engine, when the graph has ever run. */
  live?: LiveRunState | null;
  proposal?: Proposal | null;
  draft?: boolean;
  /** false for a graph created before phase 2 (no Architect conversation yet). */
  architect?: boolean;
  archived?: boolean;
}
export interface PollData {
  projects: ProjectView[];
  inbox: CrossInboxItem[];
}
export interface ProjectView {
  id: string;
  name: string;
  path: string;
  graphs: GraphSummary[];
  archived: GraphSummary[];
}
export interface CrossInboxItem {
  id: string;
  projectId: string;
  project: string;
  graph: string;
  kind: string;
  node: string;
  text: string;
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (body as { errors?: string[] }).errors ?? [res.statusText]);
  return body as T;
}
export class ApiError extends Error {
  status: number;
  errors: string[];
  constructor(status: number, errors: string[]) {
    super(errors.join("; "));
    this.status = status;
    this.errors = errors;
  }
}

const post = (path: string, body?: unknown) =>
  fetch(path, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });

/** The graph view talks to one project at a time; home/cross-graph calls pass ids explicitly. */
let currentProject: string | null = null;
const base = () => currentProject ? `/api/projects/${encodeURIComponent(currentProject)}` : "/api";
const scoped = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}`;
const graphPath = (name: string) => `${base()}/graphs/${encodeURIComponent(name)}`;

export const api = {
  setProject: (projectId: string | null) => { currentProject = projectId; },
  /** One request drives the 5 s poll on both home and graph views. */
  poll: () => fetch("/api/poll").then((r) => json<PollData>(r)),
  addProject: (path: string) => post("/api/projects", { path }).then((r) => json<{ id: string; name: string }>(r)),
  project: () => fetch(`${base()}/project`).then((r) => json<{ name: string }>(r)),
  graphs: () => fetch(`${base()}/graphs`).then((r) => json<GraphSummary[]>(r)),
  graph: (name: string, signal?: AbortSignal) => fetch(graphPath(name), { signal }).then((r) => json<GraphData>(r)),
  save: (graph: Graph) =>
    fetch(graphPath(graph.name), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(graph),
    }).then((r) => json<GraphData>(r)),
  createGraph: (name: string, goal: string) => post(`${base()}/graphs`, { name, goal }).then((r) => json<{ name: string }>(r)),
  createGraphFor: (projectId: string, name: string, goal: string) =>
    post(`${scoped(projectId)}/graphs`, { name, goal }).then((r) => json<{ name: string }>(r)),
  fork: (name: string, next: string) => post(`${graphPath(name)}/fork`, { name: next }).then((r) => json<{ name: string }>(r)),
  archive: (name: string) => post(`${graphPath(name)}/archive`).then((r) => json<{ ok: true }>(r)),
  unarchiveFor: (projectId: string, name: string) => post(`${scoped(projectId)}/graphs/${encodeURIComponent(name)}/unarchive`).then((r) => json<{ ok: true }>(r)),
  architectMessage: (name: string, text: string) =>
    post(`${graphPath(name)}/architect/messages`, { text }).then((r) => json<{ ok: true }>(r)),
  architectStream: (name: string) => `${graphPath(name)}/architect/stream`,
  approve: (name: string) =>
    post(`${graphPath(name)}/proposal/approve`).then((r) => json<{ graph: Graph; committed: boolean; reason?: string }>(r)),
  discard: (name: string) =>
    post(`${graphPath(name)}/proposal/discard`).then((r) => json<{ ok: true }>(r)),
  run: (name: string) =>
    post(`${graphPath(name)}/run`).then((r) => json<{ ok: true; branch: string }>(r)),
  pause: (name: string) =>
    post(`${graphPath(name)}/run/pause`).then((r) => json<{ ok: true }>(r)),
  answer: (name: string, node: string, taskId: number, text: string) =>
    post(`${graphPath(name)}/nodes/${encodeURIComponent(node)}/answer`, { taskId, text }).then((r) => json<{ ok: true }>(r)),
  decideHeld: (name: string, node: string, taskId: number, allow: boolean) =>
    post(`${graphPath(name)}/nodes/${encodeURIComponent(node)}/held`, { taskId, allow }).then((r) => json<{ ok: true }>(r)),
  retryNode: (name: string, node: string) =>
    post(`${graphPath(name)}/nodes/${encodeURIComponent(node)}/retry`).then((r) => json<{ ok: true }>(r)),
  approveCheckpoint: (name: string, node: string) =>
    post(`${graphPath(name)}/nodes/${encodeURIComponent(node)}/checkpoint/approve`).then((r) => json<{ ok: true }>(r)),
  sendBackCheckpoint: (name: string, node: string, notes: string) =>
    post(`${graphPath(name)}/nodes/${encodeURIComponent(node)}/checkpoint/send-back`, { notes }).then((r) => json<{ ok: true }>(r)),
  resumeSpecIssue: (name: string, node: string, notes: string) =>
    post(`${graphPath(name)}/nodes/${encodeURIComponent(node)}/resume`, { notes }).then((r) => json<{ ok: true }>(r)),
  decideRerun: (name: string, node: string, yes: boolean) =>
    post(`${graphPath(name)}/nodes/${encodeURIComponent(node)}/rerun`, { yes }).then((r) => json<{ ok: true }>(r)),
  resolveItem: (name: string, item: string) =>
    post(`${graphPath(name)}/inbox/${encodeURIComponent(item)}/resolve`).then((r) => json<{ ok: true }>(r)),
  runStream: (name: string) => `${graphPath(name)}/run/stream`,
  nodeStream: (name: string, node: string) => `${graphPath(name)}/nodes/${encodeURIComponent(node)}/stream`,
};
