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

export const api = {
  project: () => fetch("/api/project").then((r) => json<{ name: string }>(r)),
  graphs: () => fetch("/api/graphs").then((r) => json<GraphSummary[]>(r)),
  graph: (name: string, signal?: AbortSignal) => fetch(`/api/graphs/${encodeURIComponent(name)}`, { signal }).then((r) => json<GraphData>(r)),
  save: (graph: Graph) =>
    fetch(`/api/graphs/${encodeURIComponent(graph.name)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(graph),
    }).then((r) => json<GraphData>(r)),
  createGraph: (name: string, goal: string) => post("/api/graphs", { name, goal }).then((r) => json<{ name: string }>(r)),
  architectMessage: (name: string, text: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/architect/messages`, { text }).then((r) => json<{ ok: true }>(r)),
  architectStream: (name: string) => `/api/graphs/${encodeURIComponent(name)}/architect/stream`,
  approve: (name: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/proposal/approve`).then((r) => json<{ graph: Graph; committed: boolean; reason?: string }>(r)),
  discard: (name: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/proposal/discard`).then((r) => json<{ ok: true }>(r)),
  run: (name: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/run`).then((r) => json<{ ok: true; branch: string }>(r)),
  pause: (name: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/run/pause`).then((r) => json<{ ok: true }>(r)),
  answer: (name: string, node: string, taskId: number, text: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/nodes/${encodeURIComponent(node)}/answer`, { taskId, text }).then((r) => json<{ ok: true }>(r)),
  decideHeld: (name: string, node: string, taskId: number, allow: boolean) =>
    post(`/api/graphs/${encodeURIComponent(name)}/nodes/${encodeURIComponent(node)}/held`, { taskId, allow }).then((r) => json<{ ok: true }>(r)),
  retryNode: (name: string, node: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/nodes/${encodeURIComponent(node)}/retry`).then((r) => json<{ ok: true }>(r)),
  approveCheckpoint: (name: string, node: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/nodes/${encodeURIComponent(node)}/checkpoint/approve`).then((r) => json<{ ok: true }>(r)),
  sendBackCheckpoint: (name: string, node: string, notes: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/nodes/${encodeURIComponent(node)}/checkpoint/send-back`, { notes }).then((r) => json<{ ok: true }>(r)),
  resumeSpecIssue: (name: string, node: string, notes: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/nodes/${encodeURIComponent(node)}/resume`, { notes }).then((r) => json<{ ok: true }>(r)),
  decideRerun: (name: string, node: string, yes: boolean) =>
    post(`/api/graphs/${encodeURIComponent(name)}/nodes/${encodeURIComponent(node)}/rerun`, { yes }).then((r) => json<{ ok: true }>(r)),
  resolveItem: (name: string, item: string) =>
    post(`/api/graphs/${encodeURIComponent(name)}/inbox/${encodeURIComponent(item)}/resolve`).then((r) => json<{ ok: true }>(r)),
  runStream: (name: string) => `/api/graphs/${encodeURIComponent(name)}/run/stream`,
  nodeStream: (name: string, node: string) => `/api/graphs/${encodeURIComponent(name)}/nodes/${encodeURIComponent(node)}/stream`,
};
