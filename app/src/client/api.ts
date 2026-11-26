import type { Graph } from "../shared/types.ts";
import type { GraphStatus, RunState } from "../shared/runstate.ts";

export interface GraphSummary {
  name: string;
  goal: string;
  version: number;
  status: GraphStatus;
  counts: Record<string, number>;
  needYou: number;
  /** graph.json could not be read; `error` says why. */
  invalid?: boolean;
  error?: string;
}
export interface GraphData {
  graph: Graph;
  runstate: RunState | null;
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
};
