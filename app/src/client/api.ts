import type { Graph } from "../shared/types.ts";
import type { GraphStatus, RunState } from "../shared/runstate.ts";

export interface Proposal {
  graph: Graph;
  /** Added / changed / removed nodes (and edges), as human lines. */
  diff: string[];
  createdAt: string;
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
};
