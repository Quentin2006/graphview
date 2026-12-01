/** Client for the per-lane container inspection routes. Host ports are read fresh on every call. */
import type { LaneInspection } from "./container.ts";
import { ApiError, type ProjectApi } from "./api.ts";

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (body as { errors?: string[] }).errors ?? [res.statusText]);
  return body as T;
}

/** Project id of a graph client, derived from its upload URL (App.tsx owns the id). */
export function projectIdOf(client: Pick<ProjectApi, "uploadUrl">): string {
  const m = client.uploadUrl("").match(/^\/api\/projects\/([^/]+)\/uploads\//);
  return m ? decodeURIComponent(m[1]!) : "";
}

export function containerPath(projectId: string, graph: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/graphs/${encodeURIComponent(graph)}/containers`;
}

/** All lanes of a graph; [] when the graph has no lanes. */
export function inspectContainers(projectId: string, graph: string, signal?: AbortSignal): Promise<LaneInspection[]> {
  return fetch(containerPath(projectId, graph), { signal })
    .then((r) => json<{ containers: LaneInspection[] }>(r))
    .then((b) => b.containers ?? []);
}

/** One lane. Re-read before every browser navigation: the host port may have changed. */
export function inspectContainer(projectId: string, graph: string, lane: string, signal?: AbortSignal): Promise<LaneInspection> {
  return fetch(`${containerPath(projectId, graph)}/${encodeURIComponent(lane)}`, { signal })
    .then((r) => json<{ container: LaneInspection }>(r))
    .then((b) => b.container);
}
