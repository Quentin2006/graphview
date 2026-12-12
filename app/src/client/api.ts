import type { Graph } from "../shared/types.ts";
import type { PreflightResult } from "../shared/preflight.ts";
import type { LiveRunState } from "../shared/runstate.ts";
import type { RunLineage } from "../shared/lineage.ts";
import type { ProjectSummary } from "../shared/projects.ts";
import type { BrowseEntry, BrowseResult } from "../shared/browse.ts";
import type { SkillProposal } from "../shared/skills.ts";
import type { KnowledgeProposal } from "../shared/knowledge.ts";
import type { PartEntry, TemplateEntry } from "../shared/library.ts";
import type { DevServerConfig } from "../shared/preview.ts";
import type { FleetItem } from "../shared/fleetInbox.ts";

export type { FleetItem };
import { projectSkills } from "./skillsApi.ts";
import { projectKnowledge } from "./knowledgeApi.ts";
import { projectLibrary } from "./libraryApi.ts";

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
  /** Pinned to the top shelf of the sidebar (persisted in the graph's meta.json). */
  pin?: boolean;
  /** ISO wake time for a snoozed graph; null when not snoozed. */
  snoozeUntil?: string | null;
  invalid?: boolean;
  /** Set when the graph uses removed features: read-only, cannot be started. */
  legacy?: string;
  error?: string;
  lastActivity?: string;
  /** Architect / default model of the graph ("provider/id"), when known. */
  model?: string;
  continuedFrom?: RunLineage;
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
  /** Knowledge entries proposed by the Architect, awaiting approval. */
  knowledgeProposals?: KnowledgeProposal[];
  lineage?: RunLineage;
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errors = (body as { errors?: string[] }).errors ?? [res.statusText];
    const unsaved = (body as { unsaved?: Array<{ kind: string; name: string; detail: string }> }).unsaved;
    const preflight = (body as { preflight?: PreflightResult }).preflight;
    throw new ApiError(res.status, errors, unsaved, preflight);
  }
  return body as T;
}
export class ApiError extends Error {
  status: number;
  errors: string[];
  /** Present when the server returns unsaved-work details (Finish / Reset guard). */
  unsaved?: Array<{ kind: string; name: string; detail: string }>;
  /** Present when the run was refused by preflight (A4): the sheet to show the user. */
  preflight?: PreflightResult;
  constructor(status: number, errors: string[], unsaved?: Array<{ kind: string; name: string; detail: string }>, preflight?: PreflightResult) {
    super(errors.join("; "));
    this.status = status;
    this.errors = errors;
    this.unsaved = unsaved;
    this.preflight = preflight;
  }
}

const stripErrPrefix = (s: string): string => s.replace(/^(?:Error|TypeError|ReferenceError|RangeError|SyntaxError):\s*/g, "").trim();

/** True for fetch network failures (offline, server down/restarting) and aborted requests. */
export function isNetworkError(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  const name = (e as { name?: unknown })?.name;
  if (name === "AbortError") return true;
  const msg = e instanceof Error ? e.message : String(e);
  return /failed to fetch|networkerror|load failed|fetch.*aborted/i.test(msg);
}

/**
 * Humanized one-line error for display: server {errors} -> first error text;
 * fetch TypeError/abort -> "Couldn't reach the server"; leading Error:/TypeError: stripped.
 * Accepts ApiError/SettingsApiError-shaped values ({errors:[...]}) duck-typed.
 */
export function humanError(e: unknown): string {
  const errs = (e as { errors?: unknown })?.errors;
  if (Array.isArray(errs) && errs.length) {
    const first = stripErrPrefix(String(errs[0]));
    if (first) return first;
  }
  if (isNetworkError(e)) return "Couldn't reach the server";
  if (e instanceof Error) return stripErrPrefix(e.message) || "Something went wrong";
  return stripErrPrefix(String(e)) || "Something went wrong";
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
  /** Fleet "needs you" inbox across all projects (F1). */
  inbox: () => fetch("/api/inbox").then((r) => json<{ items: FleetItem[]; total: number }>(r)),
};

function makeProjectApi(projectId: string) {
  const base = projectPath(projectId);
  /** Effective skills (project overrides global), plus proposal decisions. */
  const skills = projectSkills(base);
  const knowledge = projectKnowledge(base);
  const library = projectLibrary(base);
  const graphsPath = `${base}/graphs`;
  const graphPath = (name: string) => `${graphsPath}/${encodeURIComponent(name)}`;
  const nodePath = (name: string, node: string) => `${graphPath(name)}/nodes/${encodeURIComponent(node)}`;
  return {
    graphs: () => fetch(graphsPath).then((r) => json<GraphSummary[]>(r)),
    graph: (name: string, signal?: AbortSignal) => fetch(graphPath(name), { signal }).then((r) => json<GraphData>(r)),
    /** Replace graph.json (human edit). 409 while the run is actively running — pause it first. */
    putGraph: (name: string, graph: Graph) =>
      fetch(graphPath(name), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(graph) })
        .then((r) => json<{ graph: Graph; live: LiveRunState | null }>(r)),
    /** Create a graph from a goal. Without `name` the server generates one; without `model` it uses the Architect default.
     *  With `template`, the server notes the Architect to load that library template and substitute the goal before proposing. */
    createGraph: (goal: string, opts?: { name?: string; model?: string; template?: string; attachments?: string[] }) =>
      post(graphsPath, {
        goal,
        ...(opts?.name ? { name: opts.name } : {}),
        ...(opts?.model ? { model: opts.model } : {}),
        ...(opts?.template ? { template: opts.template } : {}),
        ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
      })
        .then((r) => json<{ name: string; title: string; goal: string; model: string }>(r)),
    /** Switch the Architect's model (same conversation). 409 while it is answering. */
    setArchitectModel: (name: string, model: string) =>
      post(`${graphPath(name)}/architect/model`, { model }).then((r) => json<{ ok: true; model: string }>(r)),
    /** Set (or with null clear) one node's model. 409 for running/done nodes. */
    setNodeModel: (name: string, node: string, model: string | null) =>
      post(`${nodePath(name, node)}/model`, { model }).then((r) => json<{ ok: true; graph: Graph }>(r)),
    deleteGraph: (name: string) => fetch(graphPath(name), { method: "DELETE" }).then((r) => json<{ ok: true; trashId: string | null }>(r)),
    /** Undo a delete: restore the trashed design folder (engine/run state is not restored). */
    restoreGraph: (name: string, trashId: string) =>
      post(`${graphPath(name)}/restore`, { trashId }).then((r) => json<{ ok: true }>(r)),
    /** Rename a graph (meta.json title; folder name unchanged). Title trimmed/non-empty/≤120 server-side. */
    renameGraph: (name: string, title: string) =>
      fetch(`${graphPath(name)}/title`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) })
        .then((r) => json<{ ok: true; title: string }>(r)),
    /** Fresh draft copy of a graph (graph.json only; no Architect/run state). Without newName: `<name>-copy` unique-ified. */
    duplicateGraph: (name: string, newName?: string) =>
      post(`${graphPath(name)}/duplicate`, newName ? { newName } : {}).then((r) => json<{ name: string; title: string; source: string }>(r)),
    continueGraph: (name: string, opts: { newName?: string; fromNode?: string; start?: boolean } = {}) =>
      post(`${graphPath(name)}/continue`, opts).then((r) => json<{ name: string; seeded: string[]; dropped: string[]; started: boolean; lineage: RunLineage }>(r)),
    /** Update a graph's sidebar meta (pin / snooze). `snoozeUntil: null` clears the snooze. */
    setGraphMeta: (name: string, patch: { pin?: boolean; snoozeUntil?: string | null }) =>
      fetch(`${graphPath(name)}/meta`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) })
        .then((r) => json<{ ok: true; pin: boolean; snoozeUntil: string | null }>(r)),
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
    /** `attachments` are ids returned by uploadImage; `nodes` are referenced graph node ids.
     *  `mode: "interrupt"` stops the Architect's current turn first (idle: a normal send);
     *  `queued: true` in the reply means the interrupt failed after admission and the message
     *  will be delivered at the next turn instead. */
    architectMessage: (name: string, text: string, attachments?: string[], nodes?: string[], mode?: "queue" | "interrupt") =>
      post(`${graphPath(name)}/architect/messages`, { text, ...(attachments?.length ? { attachments } : {}), ...(nodes?.length ? { nodes } : {}), ...(mode ? { mode } : {}) })
        .then((r) => json<{ ok: true; queued?: boolean }>(r)),
    /** Upload one image (raw bytes, content-type from the file). 415/413/400 come back as ApiError. */
    uploadImage: (file: Blob) =>
      fetch(`${base}/uploads`, { method: "POST", headers: { "content-type": file.type || "application/octet-stream" }, body: file })
        .then((r) => json<UploadedImage>(r)),
    /** Project-scoped GET url of an uploaded image (for <img src>). */
    uploadUrl: (id: string) => `${base}/uploads/${encodeURIComponent(id)}`,
    /**
     * URL of a preview file of a graph (GET /graphs/:name/files/<relpath>): `relpath` keeps its
     * slashes, each segment encoded. `nodeId` (optional) points the server at that node's lane
     * workspace first; linked assets of the entry page resolve without it.
     */
    previewUrl: (graphName: string, relpath: string, nodeId?: string) => {
      const rel = relpath.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
      return `${graphPath(graphName)}/files/${rel}${nodeId ? `?node=${encodeURIComponent(nodeId)}` : ""}`;
    },
    /** URL of a node-scoped output artifact (the server enforces the node's output contract). */
    artifactUrl: (graphName: string, nodeId: string, relpath: string) => {
      const rel = relpath.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
      return `${nodePath(graphName, nodeId)}/outputs/${rel}`;
    },
    architectStream: (name: string) => `${graphPath(name)}/architect/stream`,
    /** Past proposals for this graph, newest first (the pending one included when present). */
    proposalHistory: (name: string) =>
      fetch(`${graphPath(name)}/proposal/history`).then((r) => json<{ history: Proposal[] }>(r)).then((b) => b.history),
    approve: (name: string) => post(`${graphPath(name)}/proposal/approve`).then((r) => json<{ graph: Graph }>(r)),
    discard: (name: string) => post(`${graphPath(name)}/proposal/discard`).then((r) => json<{ ok: true }>(r)),
    /** Preflight sheet for a run (A4): pass/warn/fail items with one-line fixes. */
    preflight: (name: string) =>
      fetch(`${graphPath(name)}/run/preflight`).then((r) => json<PreflightResult>(r)),
    /** Start/resume a run. `force` overrides preflight warnings (never failures). */
    run: (name: string, opts?: { force?: boolean }) => post(`${graphPath(name)}/run`, opts?.force ? { force: true } : undefined).then((r) => json<{ ok: true }>(r)),
    pause: (name: string) => post(`${graphPath(name)}/run/pause`).then((r) => json<{ ok: true }>(r)),
    /** Stop = pause server-side (run task aborted, status paused, completed nodes kept; Resume restarts it). */
    stop: (name: string) => post(`${graphPath(name)}/run/stop`).then((r) => json<{ ok: true; status: string }>(r)),
    answer: (name: string, node: string, taskId: number, text: string) =>
      post(`${nodePath(name, node)}/answer`, { taskId, text }).then((r) => json<{ ok: true }>(r)),
    decideHeld: (name: string, node: string, taskId: number, allow: boolean) =>
      post(`${nodePath(name, node)}/held`, { taskId, allow }).then((r) => json<{ ok: true }>(r)),
    /** Retry a failed node. By default the existing conversation resumes; `fresh` starts a new one. */
    retryNode: (name: string, node: string, opts?: { fresh?: boolean }) =>
      post(`${nodePath(name, node)}/retry`, opts?.fresh ? { fresh: true } : undefined).then((r) => json<{ ok: true }>(r)),
    /** Stop ONE running node; it waits until Retry/Resume. 404 unknown, 409 when not running. */
    stopNode: (name: string, node: string) =>
      post(`${nodePath(name, node)}/stop`, {}).then((r) => json<{ ok: true; live: LiveRunState | null }>(r)),
    /** Skip a waiting/held node (dead downstream settles skipped too). 404 unknown, 409 when running/done. */
    skipNode: (name: string, node: string) =>
      post(`${nodePath(name, node)}/skip`, {}).then((r) => json<{ ok: true; skipped: string[]; live: LiveRunState | null }>(r)),
    /** Re-run this node and everything downstream of it (upstream results kept), starting the run. 404 unknown graph/node, 409 while running. */
    runFromHere: (name: string, node: string) =>
      post(`${nodePath(name, node)}/run-from-here`, {}).then((r) => json<{ ok: true; reset: string[] }>(r)),
    /** Rewind a container lane's files to the node's current-attempt checkpoint; returns the updated view.
     *  409 while the node or graph is running, and for host nodes (no checkpoint). */
    rewindNode: (name: string, node: string) =>
      post(`${nodePath(name, node)}/rewind`).then((r) => json<{ ok: true; live: LiveRunState | null }>(r)),
    /** Steer a RUNNING node: `queue` (default) delivers at its next turn; `interrupt` stops its current work first.
     *  409 when the node is not running, has an open question, or (interrupt) an open held gate. */
    nodeMessage: (name: string, node: string, text: string, mode?: "queue" | "interrupt") =>
      post(`${nodePath(name, node)}/messages`, { text, ...(mode ? { mode } : {}) }).then((r) => json<{ ok: true }>(r)),
    /** Live per-lane diff: capped unified diff of the node's lane vs its parent branch (`ref`). 404 ApiError when the node has no lane yet. */
    nodeDiff: (name: string, node: string, signal?: AbortSignal) =>
      fetch(`${nodePath(name, node)}/diff`, { signal }).then((r) => json<{ diff: string; truncated: boolean; ref: string }>(r)),
    /** GET url of the run export bundle (JSON download; Content-Disposition names the file). */
    exportUrl: (name: string) => `${graphPath(name)}/export`,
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
    /** Approved project knowledge (rules and facts) and the Architect's pending knowledge proposals. */
    approveKnowledgeProposal: knowledge.approveProposal,
    rejectKnowledgeProposal: knowledge.rejectProposal,
    /** Library templates usable in this project (merged project > global > builtin), summaries only. */
    listTemplates: library.listTemplates,
    /** One full library part entry (GET /library/part/:name) for the insert splice. */
    getPart: (name: string) =>
      fetch(`${base}/library/part/${encodeURIComponent(name)}`).then((r) => json<PartEntry>(r)),
    /** Save a template into this project's library (PUT /library/template/:name). */
    saveTemplate: (entry: TemplateEntry) =>
      fetch(`${base}/library/template/${encodeURIComponent(entry.name)}`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(entry),
      }).then((r) => json<TemplateEntry>(r)),
    /** Import a graph bundle as a fresh graph; the server validates and unique-ifies the name. */
    importGraph: (graph: Graph) =>
      post(`${graphsPath}/import`, { graph }).then((r) => json<{ name: string; title: string }>(r)),
    /** Import a graph JSON from an https URL; the server fetches it under a strict policy, then validates it. */
    importGraphFromUrl: (url: string) =>
      post(`${graphsPath}/import/url`, { url }).then((r) => json<{ name: string; title: string }>(r)),
    /** This project's dev server port (null when unset). */
    devServer: () => fetch(`${base}/dev-server`).then((r) => json<{ devServer: DevServerConfig | null }>(r)),
    /** Set (or clear with null) the loopback port the /preview portal proxies to. */
    setDevServer: (port: number | null) =>
      fetch(`${base}/dev-server`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ port }) })
        .then((r) => json<{ devServer: DevServerConfig | null }>(r)),
    /** Authenticated preview portal URL: /preview/<projectId>/ (same origin, so phone access works too). */
    previewPortalUrl: () => `/preview/${encodeURIComponent(projectId)}/`,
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
