import type { Graph } from "../shared/types.ts";
import type { LiveRunState } from "../shared/runstate.ts";

export interface Proposal {
  graph: Graph;
  diff: string[];
  createdAt: string;
}

export interface GraphSummary {
  name: string;
  goal: string;
  version: number;
  status: string;
  counts: Record<string, number>;
  needYou: number;
  draft?: boolean;
  invalid?: boolean;
  error?: string;
  lastActivity?: string;
}

export interface GraphData {
  graph: Graph;
  live?: LiveRunState | null;
  proposal?: Proposal | null;
  draft?: boolean;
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
const graphPath = (name: string) => `/api/graphs/${encodeURIComponent(name)}`;

export const api = {
  graphs: () => fetch("/api/graphs").then((r) => json<GraphSummary[]>(r)),
  graph: (name: string, signal?: AbortSignal) => fetch(graphPath(name), { signal }).then((r) => json<GraphData>(r)),
  createGraph: (name: string, goal: string) => post("/api/graphs", { name, goal }).then((r) => json<{ name: string }>(r)),
  architectMessage: (name: string, text: string) =>
    post(`${graphPath(name)}/architect/messages`, { text }).then((r) => json<{ ok: true }>(r)),
  architectStream: (name: string) => `${graphPath(name)}/architect/stream`,
  approve: (name: string) => post(`${graphPath(name)}/proposal/approve`).then((r) => json<{ graph: Graph }>(r)),
  discard: (name: string) => post(`${graphPath(name)}/proposal/discard`).then((r) => json<{ ok: true }>(r)),
  run: (name: string) => post(`${graphPath(name)}/run`).then((r) => json<{ ok: true }>(r)),
  pause: (name: string) => post(`${graphPath(name)}/run/pause`).then((r) => json<{ ok: true }>(r)),
  answer: (name: string, node: string, taskId: number, text: string) =>
    post(`${graphPath(name)}/nodes/${encodeURIComponent(node)}/answer`, { taskId, text }).then((r) => json<{ ok: true }>(r)),
  decideHeld: (name: string, node: string, taskId: number, allow: boolean) =>
    post(`${graphPath(name)}/nodes/${encodeURIComponent(node)}/held`, { taskId, allow }).then((r) => json<{ ok: true }>(r)),
  retryNode: (name: string, node: string) =>
    post(`${graphPath(name)}/nodes/${encodeURIComponent(node)}/retry`).then((r) => json<{ ok: true }>(r)),
  runStream: (name: string) => `${graphPath(name)}/run/stream`,
  nodeStream: (name: string, node: string) => `${graphPath(name)}/nodes/${encodeURIComponent(node)}/stream`,
};
