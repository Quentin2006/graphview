import type { Graph } from "../shared/types.ts";
import type { LiveRunState } from "../shared/runstate.ts";
import type { ProjectSummary } from "../shared/projects.ts";
import type { BrowseEntry, BrowseResult } from "../shared/browse.ts";
import type { SkillProposal } from "../shared/skills.ts";
import { projectSkills } from "./skillsApi.ts";

export type { ProjectSummary, BrowseEntry, BrowseResult };

export interface Proposal {
  graph: Graph;
  diff: string[];
  createdAt: string;
}

export interface GraphSummary {
  name: string;
  title?: string;
  goal: string;
  version: number;
  status: string;
  counts: Record<string, number>;
  needYou: number;
  maxAttemptRaises?: string[];
  /** Open items waiting for the user (not raises the Architect is handling). */
  userItems?: Array<{ id: string; node: string; reason?: string; text: string }>;
  /** The Architect's latest run-control actions (up to 10, oldest first). */
  actions?: Array<{ id: string; tool: string; title: string; reasoning?: string }>;
  draft?: boolean;
  invalid?: boolean;
  /** Set when the graph uses removed features: read-only, cannot be started. */
  legacy?: string;
  error?: string;
  lastActivity?: string;
  /** Architect / default model of the graph ("provider/id"), when known. */
  model?: string;
}

export interface UploadedImage {
  id: string;
  mime: string;
  bytes: number;
  url: string;
}

export interface GraphData {
  graph: Graph;
  title?: string;
  live?: LiveRunState | null;
  proposal?: Proposal | null;
  draft?: boolean;
  architect?: boolean;
  /** The Architect's current model ("provider/id"); "" when unknown. */
  architectModel?: string;
  /** Why the graph is legacy (it uses command nodes, timeouts or exit-code routes): shown read-only, never runnable. */
  legacy?: string;
  /** Skill edits proposed by the Architect, awaiting approval. */
  skillProposals?: SkillProposal[];
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errors = (body as { errors?: string[] }).errors ?? [res.statusText];
    const unsaved = (body as { unsaved?: Array<{ kind: string; name: string; detail: string }> }).unsaved;
    throw new ApiError(res.status, errors, unsaved);
  }
  return body as T;
}
export class ApiError extends Error {
  status: number;
  errors: string[];
  /** Present when the server returns unsaved-work details (Finish / Reset guard). */
  unsaved?: Array<{ kind: string; name: string; detail: string }>;
  constructor(status: number, errors: string[], unsaved?: Array<{ kind: string; name: string; detail: string }>) {
    super(errors.join("; "));
    this.status = status;
    this.errors = errors;
    this.unsaved = unsaved;
  }
}

const post = (path: string, body?: unknown) =>
  fetch(path, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });

const projectPath = (id: string) => `/api/projects/${encodeURIComponent(id)}`;

/** Project-level calls (not tied to one project's graphs). */
export const api = {
  projects: () => fetch("/api/projects").then((r) => json<ProjectSummary[]>(r)),
  addProject: (path: string) => post("/api/projects", { path }).then((r) => json<ProjectSummary>(r)),
  /** List sub-folders of an absolute path (home directory when omitted). */
  browse: (path?: string, hidden?: boolean, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    if (path) q.set("path", path);
    if (hidden) q.set("hidden", "1");
    const qs = q.toString();
    return fetch("/api/fs/dirs" + (qs ? `?${qs}` : ""), { signal }).then((r) => json<BrowseResult>(r));
  },
  removeProject: (id: string) =>
    fetch(projectPath(id), { method: "DELETE" }).then((r) => json<{ ok: true }>(r)),
};

function makeProjectApi(projectId: string) {
  const base = projectPath(projectId);
  /** Effective skills (project overrides global), plus proposal decisions. */
  const skills = projectSkills(base);
  const graphsPath = `${base}/graphs`;
  const graphPath = (name: string) => `${graphsPath}/${encodeURIComponent(name)}`;
  const nodePath = (name: string, node: string) => `${graphPath(name)}/nodes/${encodeURIComponent(node)}`;
  return {
    graphs: () => fetch(graphsPath).then((r) => json<GraphSummary[]>(r)),
    graph: (name: string, signal?: AbortSignal) => fetch(graphPath(name), { signal }).then((r) => json<GraphData>(r)),
    /** Create a graph from a goal. Without `name` the server generates one; without `model` it uses the Architect default. */
    createGraph: (goal: string, opts?: { name?: string; model?: string; attachments?: string[] }) =>
      post(graphsPath, {
        goal,
        ...(opts?.name ? { name: opts.name } : {}),
        ...(opts?.model ? { model: opts.model } : {}),
        ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
      })
        .then((r) => json<{ name: string; title: string; goal: string; model: string }>(r)),
    /** Switch the Architect's model (same conversation). 409 while it is answering. */
    setArchitectModel: (name: string, model: string) =>
      post(`${graphPath(name)}/architect/model`, { model }).then((r) => json<{ ok: true; model: string }>(r)),
    /** Set (or with null clear) one node's model. 409 for running/done nodes. */
    setNodeModel: (name: string, node: string, model: string | null) =>
      post(`${nodePath(name, node)}/model`, { model }).then((r) => json<{ ok: true; graph: Graph }>(r)),
    deleteGraph: (name: string) => fetch(graphPath(name), { method: "DELETE" }).then((r) => json<{ ok: true }>(r)),
    /** Stop and remove the graph's containers and lane clones; mark the graph finished.
     *  With force:true skips the unsaved-work guard.
     *  Throws ApiError with unsaved items when refused.
     */
    finishGraph: (name: string, opts?: { force?: boolean }) =>
      post(`${graphPath(name)}/finish`, opts).then((r) => json<{ ok: true; previousStatus: string; unsaved?: Array<{ kind: string; name: string; detail: string }> }>(r)),
    /** Return a finished graph to the status it had before finishing. */
    reopenGraph: (name: string) =>
      post(`${graphPath(name)}/reopen`).then((r) => json<{ ok: true; status: string }>(r)),
    /** Reset run: refuse while running, check for unsaved work (force skips), delete lanes/branches, retire state but keep graph.json/Architect. */
    resetRun: (name: string, opts?: { force?: boolean }) =>
      post(`${graphPath(name)}/run/reset`, opts).then((r) => json<{ ok: true; previousStatus: string; unsaved?: Array<{ kind: string; name: string; detail: string }> }>(r)),
    /** `attachments` are ids returned by uploadImage. */
    architectMessage: (name: string, text: string, attachments?: string[]) =>
      post(`${graphPath(name)}/architect/messages`, { text, ...(attachments?.length ? { attachments } : {}) })
        .then((r) => json<{ ok: true }>(r)),
    /** Upload one image (raw bytes, content-type from the file). 415/413/400 come back as ApiError. */
    uploadImage: (file: Blob) =>
      fetch(`${base}/uploads`, { method: "POST", headers: { "content-type": file.type || "application/octet-stream" }, body: file })
        .then((r) => json<UploadedImage>(r)),
    /** Project-scoped GET url of an uploaded image (for <img src>). */
    uploadUrl: (id: string) => `${base}/uploads/${encodeURIComponent(id)}`,
    architectStream: (name: string) => `${graphPath(name)}/architect/stream`,
    approve: (name: string) => post(`${graphPath(name)}/proposal/approve`).then((r) => json<{ graph: Graph }>(r)),
    discard: (name: string) => post(`${graphPath(name)}/proposal/discard`).then((r) => json<{ ok: true }>(r)),
    run: (name: string) => post(`${graphPath(name)}/run`).then((r) => json<{ ok: true }>(r)),
    pause: (name: string) => post(`${graphPath(name)}/run/pause`).then((r) => json<{ ok: true }>(r)),
    answer: (name: string, node: string, taskId: number, text: string) =>
      post(`${nodePath(name, node)}/answer`, { taskId, text }).then((r) => json<{ ok: true }>(r)),
    decideHeld: (name: string, node: string, taskId: number, allow: boolean) =>
      post(`${nodePath(name, node)}/held`, { taskId, allow }).then((r) => json<{ ok: true }>(r)),
    /** Retry a failed node. By default the existing conversation resumes; `fresh` starts a new one. */
    retryNode: (name: string, node: string, opts?: { fresh?: boolean }) =>
      post(`${nodePath(name, node)}/retry`, opts?.fresh ? { fresh: true } : undefined).then((r) => json<{ ok: true }>(r)),
    /** Steer a RUNNING node: queued for its next turn. 409 when the node is not running or has an open question. */
    nodeMessage: (name: string, node: string, text: string) =>
      post(`${nodePath(name, node)}/messages`, { text }).then((r) => json<{ ok: true }>(r)),
    runStream: (name: string) => `${graphPath(name)}/run/stream`,
    nodeStream: (name: string, node: string) => `${nodePath(name, node)}/stream`,
    /** Effective skills for this project (project skills override globals), with markdown content. */
    skills: skills.list,
    projectSkills: skills.listProject,
    saveSkill: skills.save,
    setSkillDefault: skills.setDefault,
    removeSkill: skills.remove,
    approveSkillProposal: skills.approveProposal,
    rejectSkillProposal: skills.rejectProposal,
  };
}

export type ProjectApi = ReturnType<typeof makeProjectApi>;

const projectApis = new Map<string, ProjectApi>();
/** Graph-level client for one project; memoized per id so identity is stable. */
export function projectApi(projectId: string): ProjectApi {
  let c = projectApis.get(projectId);
  if (!c) { c = makeProjectApi(projectId); projectApis.set(projectId, c); }
  return c;
}
