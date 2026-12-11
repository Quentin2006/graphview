// JSON-lines RPC between the Graphview server and a remote worker (one ssh stdio channel per lane).
// The worker artifact is a single self-contained file, so worker/main.ts imports this module with
// `import type` only and repeats the runtime constants; worker-protocol.test.ts keeps them in sync.

/** Bumped when a frame shape changes incompatibly; the worker reports it in `hello`. */
export const WORKER_PROTOCOL_VERSION = 1;

/** Longest single JSON line either side accepts. A bundle travels base64 in one line, under this. */
export const WORKER_MAX_FRAME_BYTES = 96 * 1024 * 1024;
/** Largest git bundle either side will import; checked against its sha256 before use. */
export const WORKER_MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
/** How long a plain RPC waits for its response before it is rejected. */
export const WORKER_RPC_TIMEOUT_MS = 30_000;
/** Heartbeat cadence and the silence after which a worker counts as lost. */
export const WORKER_PING_INTERVAL_MS = 5_000;
export const WORKER_LOST_AFTER_MS = 15_000;

/** Where the server installs the worker program on the remote machine (relative to its home). */
export const WORKER_INSTALL_DIR = ".local/share/graphview/worker";
export const WORKER_INSTALL_FILE = "worker.ts";
/** Per-project lane roots live under this directory on the worker. */
export const WORKER_ROOT_DIR = ".local/share/graphview/workers";

/** Info a worker returns from `hello`; `version` is sha256 of the worker source it is running. */
export interface WorkerHello {
  version: string;
  protocol: number;
  node: string;
  git: string | null;
  podman: string | null;
  root: string;
  uid: number;
}

/** `POST /settings/workers/probe` result: a worker's `hello`, or why it could not be reached. */
export interface WorkerProbeResult {
  ok: boolean;
  version?: string;
  protocol?: number;
  node?: string;
  git?: string | null;
  podman?: string | null;
  root?: string;
  uid?: number;
  error?: string;
}

export type WorkerMethod =
  | "hello" | "ping" | "abort"
  | "lane.ensure" | "lane.remove" | "lane.gc"
  | "exec"
  | "fs.read" | "fs.write" | "fs.edit" | "fs.stat"
  | "git.seed" | "git.commitAll" | "git.merge" | "git.checkpoint" | "git.rewind" | "git.stash"
  | "git.publish" | "git.tip" | "git.contains" | "git.diffNames"
  | "inspect";

/** A request frame. `epoch` is required on every mutating method (see WORKER_MUTATING_METHODS). */
export interface WorkerRequest {
  id: string;
  method: WorkerMethod;
  params?: unknown;
  epoch?: number;
}

export type WorkerResponse =
  | { id: string; ok: true; result?: unknown }
  | { id: string; ok: false; error: string };

/** Streamed process output, sent between the request and its final response. */
export interface WorkerOutputFrame {
  id: string;
  type: "output";
  stream: "stdout" | "stderr";
  chunk: string;
}

export type WorkerFrame = WorkerResponse | WorkerOutputFrame;

/** Methods that change the worker's lane clone or container; each must carry `epoch`. */
export const WORKER_MUTATING_METHODS: readonly WorkerMethod[] = [
  "lane.ensure", "lane.remove", "lane.gc", "exec",
  "fs.write", "fs.edit",
  "git.seed", "git.commitAll", "git.merge", "git.checkpoint", "git.rewind", "git.stash", "git.publish",
];
export interface GitIdentity { name: string; email: string }

export interface LaneEnsureParams {
  laneDir: string;
  epoch: number;
  branch: string;
  baseSha?: string;
  /** Base64 git bundle with the lane base and incoming heads. */
  seedBundle?: string;
  seedBundleSha256?: string;
  dockerfileText?: string;
  /** `container.env` content; written 0600, never logged. */
  envContent?: string;
  /** `podman run` argv, already built and validated by the server. */
  runArgs?: string[];
  identity?: GitIdentity;
}

export interface LaneRemoveParams { laneDir: string }
export interface LaneGcParams { keepDirs: string[] }

export interface ExecParams {
  container: string;
  argv: string[];
  cwd?: string;
  timeoutMs?: number;
  /** Lane the container belongs to; the worker fences exec on its epoch. */
  laneDir: string;
}
export interface ExecResult { ok: boolean; code: number; killed: boolean }
export interface AbortParams { id: string }

export interface FsReadParams { root: string; path: string; maxBytes?: number }
export interface FsReadResult { content: string; truncated: boolean; bytes: number }
export interface FsWriteParams { root: string; path: string; content: string }
export interface FsEditParams { root: string; path: string; oldText: string; newText: string }
export interface FsEditResult { replacements: number }
export interface FsStatParams { root: string; path: string }
export interface FsStatResult { exists: boolean; isFile: boolean; isDirectory: boolean; size: number }

export interface GitSeedParams {
  laneDir: string;
  /** Base64 bundle from the host. */
  bundle: string;
  bundleSha256: string;
  branch: string;
  baseSha?: string;
  identity?: GitIdentity;
}
export interface GitCommitParams { laneDir: string; message: string }
export interface GitCommitResult { sha: string; changed: boolean }
export interface GitMergeParams {
  laneDir: string;
  bundle: string;
  bundleSha256: string;
  ref: string;
}
export interface GitMergeResult { ok: boolean; conflicts: string[]; sha: string | null }
export interface GitCheckpointParams { laneDir: string; message: string }
export interface GitRewindParams { laneDir: string; sha: string }
export interface GitStashParams { laneDir: string; action: "save" | "pop" | "drop" }
export interface GitPublishParams { laneDir: string; branch: string }
export interface GitPublishResult { bundle: string; sha256: string; head: string }
export interface GitTipParams { laneDir: string; ref: string }
export interface GitTipResult { sha: string | null }
export interface GitContainsParams { laneDir: string; sha: string }
export interface GitDiffNamesParams { laneDir: string; from: string; to: string }

export interface InspectParams { name: string }
/** Raw stdout of each podman command; the server parses it with podman.ts' parsers. */
export interface InspectRaw {
  inspect: string;
  top: string;
  ss: string;
  port: string;
}

const METHODS = new Set<string>([
  "hello", "ping", "abort", "lane.ensure", "lane.remove", "lane.gc", "exec",
  "fs.read", "fs.write", "fs.edit", "fs.stat",
  "git.seed", "git.commitAll", "git.merge", "git.checkpoint", "git.rewind", "git.stash",
  "git.publish", "git.tip", "git.contains", "git.diffNames", "inspect",
]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parse one request line; null when it is not a well-formed request (unknown methods included). */
export function parseWorkerRequest(line: string): WorkerRequest | null {
  let v: unknown;
  try { v = JSON.parse(line); } catch { return null; }
  if (!isRecord(v) || typeof v.id !== "string" || v.id.length === 0 || v.id.length > 200) return null;
  if (typeof v.method !== "string" || !METHODS.has(v.method)) return null;
  if (v.epoch !== undefined && (!Number.isInteger(v.epoch) || (v.epoch as number) < 0)) return null;
  return { id: v.id, method: v.method as WorkerMethod, params: v.params, ...(v.epoch !== undefined ? { epoch: v.epoch as number } : {}) };
}

/** Parse one server-bound frame (response or streamed output); null when malformed. */
export function parseWorkerFrame(line: string): WorkerFrame | null {
  let v: unknown;
  try { v = JSON.parse(line); } catch { return null; }
  if (!isRecord(v) || typeof v.id !== "string") return null;
  if (v.type === "output") {
    if ((v.stream !== "stdout" && v.stream !== "stderr") || typeof v.chunk !== "string") return null;
    return { id: v.id, type: "output", stream: v.stream, chunk: v.chunk };
  }
  if (v.ok === true) return { id: v.id, ok: true, result: v.result };
  if (v.ok === false && typeof v.error === "string") return { id: v.id, ok: false, error: v.error };
  return null;
}

/** One request line, newline-terminated. */
export function encodeWorkerRequest(req: WorkerRequest): string {
  return JSON.stringify(req) + "\n";
}

/** One response/output line, newline-terminated. */
export function encodeWorkerFrame(frame: WorkerFrame): string {
  return JSON.stringify(frame) + "\n";
}

/** A request's epoch is present and sane, or the reason it is not. */
export function workerEpochProblem(method: WorkerMethod, epoch: number | undefined): string | null {
  if (!WORKER_MUTATING_METHODS.includes(method)) return null;
  if (epoch === undefined) return `${method} is a mutating request and needs an epoch`;
  if (!Number.isInteger(epoch) || epoch < 0) return "epoch must be a non-negative integer";
  return null;
}
