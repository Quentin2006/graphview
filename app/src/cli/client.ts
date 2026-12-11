import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ProjectSummary } from "../shared/projects.ts";
import type { GraphStatus, LiveInboxItem, LiveNode, LiveRunState } from "../shared/runstate.ts";
import type { Graph } from "../shared/types.ts";
import { projectId } from "../server/engine/paths.ts";
import type { FlagValue } from "./args.ts";

/** The single exit-code contract of the CLI (also in HELP and the design). */
export const EXIT = { ok: 0, error: 1, usage: 2, needsInput: 3, auth: 4, timeout: 124, detached: 130 } as const;

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly details?: unknown;

  constructor(code: string, message: string, exitCode: number = EXIT.error, details?: unknown) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export interface CliConfig {
  url: string;
  token?: string;
  /** Project directory to resolve into a project id (--project). */
  projectDir: string;
}

const readJsonFile = async (path: string): Promise<Record<string, unknown>> => {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
};

const readTextFile = async (path: string): Promise<string | undefined> => {
  try {
    const text = (await readFile(path, "utf8")).trim();
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
};

/**
 * --flag > environment > ~/.config/graphview/cli.json / cli-token > defaults.
 * The config files are read-only here; nothing in the CLI writes them.
 */
export async function loadConfig(values: Record<string, FlagValue>, env: NodeJS.ProcessEnv = process.env, home: string = homedir(), cwd: string = process.cwd()): Promise<CliConfig> {
  const dir = join(home, ".config", "graphview");
  const file = await readJsonFile(join(dir, "cli.json"));
  const rawUrl = typeof values.url === "string" ? values.url : env.GRAPHVIEW_URL ?? (typeof file.url === "string" ? file.url : undefined) ?? "http://127.0.0.1:4317";
  const token = (typeof values.token === "string" ? values.token : undefined) ?? env.GRAPHVIEW_TOKEN ?? await readTextFile(join(dir, "cli-token"));
  const projectDir = resolve(typeof values.project === "string" ? values.project : cwd);
  return { url: rawUrl.replace(/\/+$/, ""), ...(token ? { token } : {}), projectDir };
}

export interface RequestOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

/** Thin HTTP client: bearer token, one error mapping, no retries. */
export class ApiClient {
  readonly config: CliConfig;
  readonly #fetch: typeof fetch;

  constructor(config: CliConfig, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.#fetch = fetchImpl;
  }

  url(path: string): string {
    return `${this.config.url}${path}`;
  }

  async request(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<Response> {
    const headers = new Headers(options.headers);
    if (this.config.token) headers.set("authorization", `Bearer ${this.config.token}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    let res: Response;
    try {
      res = await this.#fetch(this.url(path), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw new CliError("aborted", "request aborted", EXIT.detached);
      throw new CliError("unreachable", `cannot reach the Graphview server at ${this.config.url}: ${(e as Error).message}`, EXIT.error);
    }
    if (!res.ok) throw await errorFrom(res);
    return res;
  }

  async json<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
    const res = await this.request(method, path, body, options);
    return await res.json() as T;
  }
}

/** Exit code for an HTTP status: auth, then client mistakes, then everything else. */
export function exitForStatus(status: number): number {
  if (status === 401 || status === 403) return EXIT.auth;
  if (status === 400 || status === 422) return EXIT.usage;
  return EXIT.error;
}

export function codeForStatus(status: number): string {
  switch (status) {
    case 400: case 422: return "validation";
    case 401: return "unauthorized";
    case 403: return "forbidden";
    case 404: return "not_found";
    case 409: return "conflict";
    case 503: return "engine_unavailable";
    default: return status >= 500 ? "error" : "request_failed";
  }
}

/** Reads both envelopes: v1 `{error:{code,message}}` and legacy `{errors:[...]}`. */
async function errorFrom(res: Response): Promise<CliError> {
  const text = await res.text().catch(() => "");
  let message = `${res.status} ${res.statusText}`.trim();
  let code = codeForStatus(res.status);
  let details: unknown;
  try {
    const body = JSON.parse(text) as { error?: { code?: string; message?: string; details?: unknown }; errors?: unknown };
    if (body.error) {
      if (body.error.code) code = body.error.code;
      if (body.error.message) message = body.error.message;
      details = body.error.details;
    } else if (Array.isArray(body.errors)) {
      message = body.errors.map(String).join("; ");
    }
  } catch { /* not JSON: keep the status text */ }
  return new CliError(code, message, exitForStatus(res.status), details);
}

/** The project id for a directory, registering the directory through the existing project routes when needed. */
export async function resolveProjectId(api: ApiClient, projectDir: string): Promise<string> {
  const dir = resolve(projectDir);
  const id = projectId(dir);
  const projects = await api.json<ProjectSummary[]>("GET", "/api/projects");
  if (projects.some((p) => p.id === id)) return id;
  try {
    await api.json("POST", "/api/projects", { path: dir });
  } catch (e) {
    // Another CLI (or the UI) added it between the list and the add: attach, don't fail.
    if (!(e instanceof CliError) || !/already added/.test(e.message)) throw e;
  }
  return id;
}

export const projectBase = (pid: string): string => `/api/v1/projects/${pid}`;

/** GET /graphs/:name as the CLI uses it. */
export interface GraphResponse {
  graph: Graph | null;
  title?: string;
  live: LiveRunState | null;
  proposal: unknown | null;
  draft: boolean;
  architect: boolean;
  architectModel?: string;
  legacy?: string;
}

export interface NodeEnvelope {
  status: string;
  summary?: string;
  failure?: string;
  exitCode?: number;
  attempt?: number;
  usage?: LiveNode["usage"];
}

/** The one object --json writes to stdout. */
export interface RunEnvelope {
  schemaVersion: 1;
  projectId: string;
  graph: string;
  status: GraphStatus | "draft" | "missing";
  exitReason: string;
  nodes: Record<string, NodeEnvelope>;
  inbox: LiveInboxItem[];
  graphPr?: LiveRunState["graphPr"];
  usage?: LiveRunState["usage"];
  links: { export: string };
  startedAt?: string;
  finishedAt?: string;
}

const openInbox = (live: LiveRunState | null): LiveInboxItem[] => (live?.inbox ?? []).filter((item) => !item.resolved);
const hasFailedNode = (live: LiveRunState | null): boolean => Object.values(live?.nodes ?? {}).some((node) => node.status === "failed");

export function exitReasonFor(live: LiveRunState | null, options: { proposalPending?: boolean; override?: string } = {}): string {
  if (options.override) return options.override;
  if (options.proposalPending) return "proposal-pending";
  if (!live) return "draft";
  if (live.status === "done" || live.status === "finished") {
    if (hasFailedNode(live)) return "failed-node";
    if (openInbox(live).length) return "needs-input";
    return "done";
  }
  if (live.status === "paused") return live.budget === "stop" ? "budget-stop" : "paused";
  if (live.status === "attention") return "needs-input";
  return live.status;
}

/** 0 ok, 1 error, 3 needs input. Running and draft are "not finished yet"; waitForRun keeps waiting. */
export function exitCodeFor(live: LiveRunState | null, options: { proposalPending?: boolean } = {}): number {
  if (options.proposalPending) return EXIT.needsInput;
  if (!live) return EXIT.needsInput;
  if (live.status === "done" || live.status === "finished") {
    if (hasFailedNode(live)) return EXIT.error;
    return openInbox(live).length ? EXIT.needsInput : EXIT.ok;
  }
  if (live.status === "paused" || live.status === "attention") return EXIT.needsInput;
  if (live.status === "running") return EXIT.ok;
  return EXIT.needsInput;
}

/** Waiting stops on anything but running/draft, or as soon as a proposal is pending. */
export function isTerminal(live: LiveRunState | null, proposalPending = false): boolean {
  if (proposalPending) return true;
  if (!live) return true;
  return live.status !== "running";
}

export function buildEnvelope(pid: string, name: string, graph: GraphResponse | null, options: { override?: string } = {}): RunEnvelope {
  const live = graph?.live ?? null;
  const proposalPending = graph?.proposal != null;
  const nodes: Record<string, NodeEnvelope> = {};
  for (const [id, node] of Object.entries(live?.nodes ?? {})) {
    nodes[id] = {
      status: node.status,
      ...(node.summary !== undefined ? { summary: node.summary } : {}),
      ...(node.failure !== undefined ? { failure: node.failure } : {}),
      ...(node.exitCode !== undefined ? { exitCode: node.exitCode } : {}),
      ...(node.attempt !== undefined ? { attempt: node.attempt } : {}),
      ...(node.usage !== undefined ? { usage: node.usage } : {}),
    };
  }
  return {
    schemaVersion: 1,
    projectId: pid,
    graph: name,
    status: live?.status ?? "draft",
    exitReason: exitReasonFor(live, { proposalPending, ...(options.override ? { override: options.override } : {}) }),
    nodes,
    inbox: live?.inbox ?? [],
    ...(live?.graphPr ? { graphPr: live.graphPr } : {}),
    ...(live?.usage ? { usage: live.usage } : {}),
    links: { export: `${projectBase(pid)}/graphs/${name}/export` },
    ...(live?.finishedAt ? { finishedAt: live.finishedAt } : {}),
  };
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolveSleep) => {
  if (signal?.aborted || ms <= 0) return resolveSleep();
  const timer = setTimeout(done, ms);
  function done(): void {
    clearTimeout(timer);
    signal?.removeEventListener("abort", done);
    resolveSleep();
  }
  signal?.addEventListener("abort", done, { once: true });
});

export interface WaitResult {
  graph: GraphResponse | null;
  exitCode: number;
  exitReason: string;
}

/**
 * Reattach by graph name and poll runView every 2 s until terminal, --timeout, or SIGINT.
 * SIGINT detaches (the run continues server-side) and exits 130.
 * shortcut: this is the design's 2 s polling fallback; the run/stream SSE fast path is not consumed yet.
 * Add SSE when wait latency matters.
 */
export async function waitForRun(api: ApiClient, pid: string, name: string, timeoutMs: number): Promise<WaitResult> {
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  let detached = false;
  const onSigint = (): void => { detached = true; controller.abort(); };
  process.once("SIGINT", onSigint);
  try {
    while (true) {
      let graph: GraphResponse | null = null;
      try {
        graph = await api.json<GraphResponse>("GET", `${projectBase(pid)}/graphs/${name}`, undefined, { signal: controller.signal });
      } catch (e) {
        if (!detached) throw e;
      }
      if (detached) return { graph, exitCode: EXIT.detached, exitReason: "detached" };
      const proposalPending = graph?.proposal != null;
      const live = graph?.live ?? null;
      if (isTerminal(live, proposalPending)) {
        return { graph, exitCode: exitCodeFor(live, { proposalPending }), exitReason: exitReasonFor(live, { proposalPending }) };
      }
      if (Date.now() >= deadline) return { graph, exitCode: EXIT.timeout, exitReason: "timeout" };
      await sleep(Math.min(2000, deadline - Date.now()), controller.signal);
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

/** Wait for the Architect's proposal (or for a graph that no longer needs one), up to --proposal-timeout. */
export async function waitForProposal(api: ApiClient, pid: string, name: string, timeoutMs: number): Promise<{ graph: GraphResponse; timedOut: boolean }> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const graph = await api.json<GraphResponse>("GET", `${projectBase(pid)}/graphs/${name}`);
    if (graph.proposal != null) return { graph, timedOut: false };
    if (!graph.draft) return { graph, timedOut: false };
    if (!graph.architect) return { graph, timedOut: false };
    if (Date.now() >= deadline) return { graph, timedOut: true };
    await sleep(2000);
  }
}
