// Graphview remote worker: a dumb, per-lane executor on a second machine.
//
// This file is streamed to the worker by the server and run as-is, so it is deliberately
// self-contained: node builtins only, and imports from app code are `import type` (erased).
// worker-protocol.test.ts keeps the duplicated runtime constants in sync with shared/worker-protocol.ts.
//
// RPC is JSON lines on stdin/stdout. The server is the only brain: this process owns no state
// beyond its lane directory and the containers it starts.

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  AbortParams, ExecParams, ExecResult, FsEditParams, FsEditResult, FsReadParams, FsReadResult, FsStatParams,
  FsStatResult, FsWriteParams, GitCheckpointParams, GitCommitParams, GitCommitResult, GitContainsParams,
  GitDiffNamesParams, GitMergeParams, GitMergeResult, GitPublishParams, GitPublishResult, GitRewindParams,
  GitSeedParams, GitStashParams, GitTipParams, GitTipResult, InspectParams, InspectRaw, LaneEnsureParams,
  LaneGcParams, LaneRemoveParams, WorkerFrame, WorkerHello, WorkerRequest,
} from "../../shared/worker-protocol.ts";

// Duplicated from shared/worker-protocol.ts because the worker artifact cannot import app code.
const PROTOCOL_VERSION = 1;
const MAX_FRAME_BYTES = 96 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const OUTPUT_TAIL = 64 * 1024;
const PROJECT_RE = /^[a-f0-9]{16}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SHA_RE = /^[a-f0-9]{4,64}$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.\/-]{0,200}$/;
// Duplicated from shared/worker-protocol.ts because the worker artifact cannot import app code.
// main.test.ts keeps this validator in sync with parseWorkerRequest.
const METHODS = new Set<string>([
  "hello", "ping", "abort", "lane.ensure", "lane.remove", "lane.gc", "exec",
  "fs.read", "fs.write", "fs.edit", "fs.stat",
  "git.seed", "git.commitAll", "git.merge", "git.checkpoint", "git.rewind", "git.stash",
  "git.publish", "git.tip", "git.contains", "git.diffNames", "inspect",
]);

const inside = (root: string, p: string): boolean => p === root || p.startsWith(root + sep);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Mirror of shared/worker-protocol.ts' parseWorkerRequest; null when the line is not a well-formed request. */
export function parseWorkerRequest(line: string): WorkerRequest | null {
  let v: unknown;
  try { v = JSON.parse(line); } catch { return null; }
  if (!isRecord(v) || typeof v.id !== "string" || v.id.length === 0 || v.id.length > 200) return null;
  if (typeof v.method !== "string" || !METHODS.has(v.method)) return null;
  if (v.epoch !== undefined && (!Number.isInteger(v.epoch) || (v.epoch as number) < 0)) return null;
  return { id: v.id, method: v.method as WorkerRequest["method"], params: v.params, ...(v.epoch !== undefined ? { epoch: v.epoch as number } : {}) };
}

/** Duplicated runtime constants, checked against shared/worker-protocol.ts by main.test.ts. */
export const WORKER_ARTIFACT = { protocol: PROTOCOL_VERSION, maxFrameBytes: MAX_FRAME_BYTES, maxBundleBytes: MAX_BUNDLE_BYTES } as const;

export function workerRoot(home = homedir()): string {
  return join(home, ".local", "share", "graphview", "workers");
}

/** The worker root, created 0700 and realpath'd. */
export async function ensureWorkerRoot(home = homedir()): Promise<string> {
  const root = workerRoot(home);
  await mkdir(root, { recursive: true, mode: 0o700 });
  return await realpath(root);
}

/**
 * Resolve a lane path against the worker root (realpath, no symlink escape), copying
 * confined.ts' nearest-existing-ancestor rule for writes.
 */
export async function resolveWorkerPath(root: string, p: string, forWrite = false): Promise<string> {
  if (typeof p !== "string" || p === "" || p.includes("\0")) throw new Error("path must be a non-empty string");
  if (p.split(/[\\/]/).includes("..")) throw new Error(`"${p}" contains ".."; paths must stay inside the worker root`);
  const target = isAbsolute(p) ? p : resolve(root, p);
  let real: string;
  try {
    real = await realpath(target);
  } catch (e) {
    if (!forWrite || (e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`"${p}" does not exist`);
    const missing: string[] = [];
    let ancestor = dirname(target);
    for (;;) {
      try { ancestor = await realpath(ancestor); break; }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`"${p}" is outside the worker root`);
        const up = dirname(ancestor);
        if (up === ancestor) throw new Error(`"${p}" is outside the worker root`);
        missing.unshift(ancestor.slice(up.length + 1));
        ancestor = up;
      }
    }
    real = join(ancestor, ...missing, p.split(/[\\/]/).at(-1)!);
    let tail = ancestor;
    for (const seg of [...missing, p.split(/[\\/]/).at(-1)!]) {
      tail = join(tail, seg);
      const st = await lstat(tail).catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT" || e.code === "ENOTDIR") return undefined;
        throw new Error(`"${p}" is outside the worker root`);
      });
      if (st?.isSymbolicLink()) throw new Error(`"${p}" is a symlink; refused`);
    }
  }
  const rootReal = await realpath(root);
  if (!inside(rootReal, real)) throw new Error(`"${p}" is outside the worker root`);
  return real;
}

/** A lane directory must be <root>/<projectId16>/...; returns its resolved path. */
async function laneDirFor(root: string, laneDir: string, forWrite: boolean): Promise<string> {
  const real = await resolveWorkerPath(root, laneDir, forWrite);
  const rel = relative(root, real);
  const first = rel.split(sep)[0] ?? "";
  if (!PROJECT_RE.test(first)) throw new Error("lane directory must be under <root>/<projectId16>/");
  return real;
}

const epochFile = (laneDir: string): string => join(laneDir, ".graphview", "epoch");

/** The stored epoch, or null when the file is missing or not a non-negative integer. */
async function readEpoch(laneDir: string): Promise<{ raw: string; value: number | null }> {
  const raw = (await readFile(epochFile(laneDir), "utf8").catch(() => "")).trim();
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return { raw, value: Number.isSafeInteger(n) ? n : null };
}

async function requireEpoch(laneDir: string, epoch: number | undefined): Promise<void> {
  if (epoch === undefined) throw new Error("mutating request is missing its epoch");
  const { raw, value } = await readEpoch(laneDir);
  if (value === null || value !== epoch) {
    throw new Error(`stale epoch: lane is at ${raw || "unknown"}, request is ${epoch}`);
  }
}

async function writeEpoch(laneDir: string, epoch: number): Promise<void> {
  const dir = join(laneDir, ".graphview");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = epochFile(laneDir);
  const tmp = `${file}.tmp-${randomUUID()}`;
  await writeFile(tmp, String(epoch), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

const EPOCH_LOCK_WAIT_MS = 10_000;
const EPOCH_LOCK_STALE_MS = 30_000;

/**
 * Serializes the epoch read-check-write across worker processes: each ssh channel is its own
 * worker, so an in-process mutex is not enough. The lock is an O_EXCL file; a lock older than
 * EPOCH_LOCK_STALE_MS is presumed abandoned by a crashed worker and removed.
 */
async function withEpochLock<T>(laneDir: string, fn: () => Promise<T>): Promise<T> {
  const dir = join(laneDir, ".graphview");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, "epoch.lock");
  const deadline = Date.now() + EPOCH_LOCK_WAIT_MS;
  for (;;) {
    let handle;
    try {
      handle = await open(lock, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const st = await stat(lock).catch(() => undefined);
      if (st && Date.now() - st.mtimeMs > EPOCH_LOCK_STALE_MS) {
        await rm(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error("timed out waiting for the lane epoch lock");
      await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 20)));
      continue;
    }
    try {
      return await fn();
    } finally {
      await handle.close().catch(() => {});
      await rm(lock, { force: true }).catch(() => {});
    }
  }
}

interface CliResult { ok: boolean; code: number; stdout: string; stderr: string }

function run(cmd: string, args: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}): Promise<CliResult> {
  return new Promise((res) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let out = Buffer.alloc(0), err = Buffer.alloc(0);
    let settled = false;
    let force: NodeJS.Timeout | undefined;
    const timer = opts.timeoutMs ? setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      force = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2_000);
    }, opts.timeoutMs) : undefined;
    const finish = (ok: boolean, code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (force) clearTimeout(force);
      res({ ok, code, stdout: out.toString("utf8"), stderr: err.toString("utf8") });
    };
    child.stdout.on("data", (c: Buffer) => { out = Buffer.concat([out, c]).subarray(-OUTPUT_TAIL); });
    child.stderr.on("data", (c: Buffer) => { err = Buffer.concat([err, c]).subarray(-OUTPUT_TAIL); });
    child.once("error", (e) => { err = Buffer.from(e.message); finish(false, 127); });
    child.once("close", (code) => finish(code === 0, code ?? 1));
    // A child that exits before reading stdin (e.g. `git --version`) makes end() emit EPIPE;
    // the close/error handlers above still settle the promise, so the pipe error is not fatal.
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
  });
}

const git = (cwd: string, args: string[], opts: { input?: string; timeoutMs?: number } = {}) => run("git", args, { cwd, ...opts });
const podman = (args: string[], opts: { timeoutMs?: number } = {}) => run("podman", args, opts);

function refArg(ref: string): string {
  if (!REF_RE.test(ref) || ref.includes("..") || ref.startsWith("-") || ref.endsWith("/") || ref.endsWith(".lock")) {
    throw new Error(`invalid git ref ${JSON.stringify(ref)}`);
  }
  return ref;
}

function shaArg(sha: string): string {
  if (!SHA_RE.test(sha)) throw new Error("invalid git sha");
  return sha;
}

function decodeBundle(data: string, sha256: string): Buffer {
  if (typeof data !== "string" || typeof sha256 !== "string") throw new Error("bundle and bundleSha256 must be strings");
  const buf = Buffer.from(data, "base64");
  if (buf.length > MAX_BUNDLE_BYTES) throw new Error("bundle is too large");
  const got = createHash("sha256").update(buf).digest("hex");
  if (got !== sha256) throw new Error("bundle sha256 does not match");
  return buf;
}

/** Write a bundle inside the lane's .graphview dir (0600) and return its path. */
async function writeBundle(laneDir: string, buf: Buffer): Promise<string> {
  const dir = join(laneDir, ".graphview");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `bundle-${randomUUID()}.gitbundle`);
  await writeFile(file, buf, { mode: 0o600 });
  return file;
}

async function requireGit(result: CliResult, what: string): Promise<CliResult> {
  if (!result.ok) throw new Error(`${what} failed: ${(result.stderr || result.stdout).trim().slice(-2000)}`);
  return result;
}

async function gitSeed(root: string, p: GitSeedParams, epoch: number | undefined): Promise<void> {
  const lane = await laneDirFor(root, p.laneDir, true);
  await requireEpoch(lane, epoch);
  await mkdir(lane, { recursive: true, mode: 0o700 });
  await requireGit(await git(lane, ["init", "-q"]), "git init");
  const name = p.identity?.name?.trim() || "Graphview Worker";
  const email = p.identity?.email?.trim() || "worker@graphview.invalid";
  await requireGit(await git(lane, ["config", "user.name", name]), "git config user.name");
  await requireGit(await git(lane, ["config", "user.email", email]), "git config user.email");
  await requireGit(await git(lane, ["config", "core.hooksPath", "/dev/null"]), "git config core.hooksPath");
  await requireGit(await git(lane, ["config", "commit.gpgsign", "false"]), "git config commit.gpgsign");
  const bundle = await writeBundle(lane, decodeBundle(p.bundle, p.bundleSha256));
  try {
    await requireGit(await git(lane, ["fetch", "--no-tags", bundle, "+refs/heads/*:refs/remotes/seed/*"]), "git fetch seed");
  } finally {
    await rm(bundle, { force: true });
  }
  const branch = refArg(p.branch);
  const seeded = await git(lane, ["rev-parse", "--verify", "--quiet", `refs/remotes/seed/${branch}`]);
  const target = seeded.ok ? seeded.stdout.trim() : (p.baseSha ? shaArg(p.baseSha) : "");
  if (!target) throw new Error(`seed bundle has no tip for ${branch} and no baseSha was given`);
  await requireGit(await git(lane, ["checkout", "-B", branch, target]), "git checkout");
}

async function gitCommitAll(root: string, p: GitCommitParams, epoch: number | undefined): Promise<GitCommitResult> {
  const lane = await laneDirFor(root, p.laneDir, false);
  await requireEpoch(lane, epoch);
  await requireGit(await git(lane, ["add", "-A"]), "git add");
  const status = await git(lane, ["status", "--porcelain"]);
  await requireGit(await git(lane, ["commit", "--allow-empty", "--no-gpg-sign", "-m", p.message]), "git commit");
  const sha = (await requireGit(await git(lane, ["rev-parse", "HEAD"]), "git rev-parse")).stdout.trim();
  return { sha, changed: status.stdout.trim().length > 0 };
}

async function gitMerge(root: string, p: GitMergeParams, epoch: number | undefined): Promise<GitMergeResult> {
  const lane = await laneDirFor(root, p.laneDir, false);
  await requireEpoch(lane, epoch);
  const bundle = await writeBundle(lane, decodeBundle(p.bundle, p.bundleSha256));
  try {
    await requireGit(await git(lane, ["fetch", "--no-tags", bundle, "+refs/heads/*:refs/remotes/incoming/*"]), "git fetch merge");
  } finally {
    await rm(bundle, { force: true });
  }
  const ref = refArg(p.ref);
  const branch = ref.replace(/^refs\/heads\//, "");
  const mergeRef = `refs/remotes/incoming/${branch}`;
  const merged = await git(lane, ["merge", "--no-edit", "--no-gpg-sign", mergeRef]);
  if (merged.ok) {
    return { ok: true, conflicts: [], sha: (await git(lane, ["rev-parse", "HEAD"])).stdout.trim() };
  }
  const conflicts = (await git(lane, ["diff", "--name-only", "--diff-filter=U"])).stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  if (!conflicts.length) throw new Error(`git merge failed: ${(merged.stderr || merged.stdout).trim().slice(-2000)}`);
  return { ok: false, conflicts, sha: null };
}

async function gitCheckpoint(root: string, p: GitCheckpointParams, epoch: number | undefined): Promise<GitCommitResult> {
  const lane = await laneDirFor(root, p.laneDir, false);
  await requireEpoch(lane, epoch);
  await requireGit(await git(lane, ["add", "-A"]), "git add");
  const status = await git(lane, ["status", "--porcelain"]);
  await requireGit(await git(lane, ["commit", "--allow-empty", "--no-gpg-sign", "-m", p.message]), "git commit");
  const sha = (await requireGit(await git(lane, ["rev-parse", "HEAD"]), "git rev-parse")).stdout.trim();
  return { sha, changed: status.stdout.trim().length > 0 };
}

async function gitRewind(root: string, p: GitRewindParams, epoch: number | undefined): Promise<void> {
  const lane = await laneDirFor(root, p.laneDir, false);
  await requireEpoch(lane, epoch);
  await requireGit(await git(lane, ["reset", "--hard", shaArg(p.sha)]), "git reset --hard");
}

async function gitStash(root: string, p: GitStashParams, epoch: number | undefined): Promise<void> {
  const lane = await laneDirFor(root, p.laneDir, false);
  await requireEpoch(lane, epoch);
  if (p.action === "save") await requireGit(await git(lane, ["stash", "push", "--include-untracked"]), "git stash push");
  else if (p.action === "pop") await requireGit(await git(lane, ["stash", "pop"]), "git stash pop");
  else await requireGit(await git(lane, ["stash", "drop"]), "git stash drop");
}

async function gitPublish(root: string, p: GitPublishParams, epoch: number | undefined): Promise<GitPublishResult> {
  const lane = await laneDirFor(root, p.laneDir, false);
  await requireEpoch(lane, epoch);
  const branch = refArg(p.branch);
  const head = (await requireGit(await git(lane, ["rev-parse", "--verify", branch]), "git rev-parse")).stdout.trim();
  const file = join(lane, ".graphview", `publish-${randomUUID()}.gitbundle`);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await requireGit(await git(lane, ["bundle", "create", file, branch]), "git bundle create");
    const st = await stat(file);
    if (st.size > MAX_BUNDLE_BYTES) throw new Error("bundle is too large");
    const buf = await readFile(file);
    return { bundle: buf.toString("base64"), sha256: createHash("sha256").update(buf).digest("hex"), head };
  } finally {
    await rm(file, { force: true });
  }
}

async function gitTip(root: string, p: GitTipParams): Promise<GitTipResult> {
  const lane = await laneDirFor(root, p.laneDir, false);
  const ref = refArg(p.ref);
  const r = await git(lane, ["rev-parse", "--verify", "--quiet", ref]);
  return { sha: r.ok ? r.stdout.trim() : null };
}

async function gitContains(root: string, p: GitContainsParams): Promise<boolean> {
  const lane = await laneDirFor(root, p.laneDir, false);
  const r = await git(lane, ["merge-base", "--is-ancestor", shaArg(p.sha), "HEAD"]);
  return r.ok;
}

async function gitDiffNames(root: string, p: GitDiffNamesParams): Promise<string[]> {
  const lane = await laneDirFor(root, p.laneDir, false);
  const r = await requireGit(await git(lane, ["diff", "--name-only", shaArg(p.from), shaArg(p.to)]), "git diff");
  return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
}

async function fsRead(root: string, p: FsReadParams): Promise<FsReadResult> {
  const file = await resolveWorkerPath(root, p.path, false);
  const st = await stat(file);
  if (!st.isFile()) throw new Error(`"${p.path}" is not a file`);
  const max = Math.max(1, Math.min(p.maxBytes ?? 50_000, 5_000_000));
  const buf = await readFile(file);
  const slice = buf.subarray(0, max);
  return { content: slice.toString("utf8"), truncated: buf.length > max, bytes: buf.length };
}

async function fsWrite(root: string, p: FsWriteParams): Promise<void> {
  const file = await resolveWorkerPath(root, p.path, true);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, p.content, { mode: 0o600 });
}

async function fsEdit(root: string, p: FsEditParams): Promise<FsEditResult> {
  const file = await resolveWorkerPath(root, p.path, false);
  const text = await readFile(file, "utf8");
  if (!p.oldText.length) throw new Error("oldText must not be empty");
  const parts = text.split(p.oldText);
  if (parts.length === 1) throw new Error("oldText was not found");
  await writeFile(file, parts.join(p.newText), { mode: 0o600 });
  return { replacements: parts.length - 1 };
}

async function fsStat(root: string, p: FsStatParams): Promise<FsStatResult> {
  let file: string;
  try { file = await resolveWorkerPath(root, p.path, false); }
  catch { return { exists: false, isFile: false, isDirectory: false, size: 0 }; }
  const st = await stat(file);
  return { exists: true, isFile: st.isFile(), isDirectory: st.isDirectory(), size: st.size };
}

async function inspectContainer(p: InspectParams): Promise<InspectRaw> {
  if (!NAME_RE.test(p.name)) throw new Error("invalid container name");
  const [inspect, top, ss, port] = await Promise.all([
    podman(["inspect", p.name], { timeoutMs: 30_000 }),
    podman(["top", p.name], { timeoutMs: 30_000 }),
    podman(["exec", p.name, "ss", "-ltnpH"], { timeoutMs: 30_000 }),
    podman(["port", p.name], { timeoutMs: 30_000 }),
  ]);
  return { inspect: inspect.stdout, top: top.stdout, ss: ss.stdout, port: port.stdout };
}

interface ExecState { child: ChildProcess; killed: boolean }

interface WorkerState {
  root: string;
  version: string;
  send(frame: WorkerFrame): void;
  execs: Map<string, ExecState>;
}

function execContainer(state: WorkerState, req: WorkerRequest, p: ExecParams): Promise<ExecResult> {
  if (!NAME_RE.test(p.container)) throw new Error("invalid container name");
  if (!Array.isArray(p.argv) || p.argv.length === 0 || p.argv.length > 1000 || p.argv.some((a) => typeof a !== "string" || a.includes("\0"))) {
    throw new Error("argv must be a non-empty array of strings");
  }
  const timeoutMs = Math.max(1_000, Math.min(p.timeoutMs ?? 600_000, 3_600_000));
  const args = ["exec", ...(p.cwd ? ["-w", p.cwd] : []), p.container, ...p.argv];
  return new Promise((res) => {
    const child = spawn("podman", args, { stdio: ["ignore", "pipe", "pipe"] });
    const entry: ExecState = { child, killed: false };
    state.execs.set(req.id, entry);
    let done = false;
    let force: NodeJS.Timeout | undefined;
    const finish = (ok: boolean, code: number) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (force) clearTimeout(force);
      state.execs.delete(req.id);
      res({ ok, code, killed: entry.killed });
    };
    const stop = () => {
      if (entry.killed) return;
      entry.killed = true;
      try { child.kill("SIGTERM"); } catch {}
      force = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2_000);
    };
    const timer = setTimeout(stop, timeoutMs);
    child.stdout.on("data", (c: Buffer) => state.send({ id: req.id, type: "output", stream: "stdout", chunk: c.toString("utf8") }));
    child.stderr.on("data", (c: Buffer) => state.send({ id: req.id, type: "output", stream: "stderr", chunk: c.toString("utf8") }));
    child.once("error", (e) => {
      state.send({ id: req.id, type: "output", stream: "stderr", chunk: e.message });
      finish(false, 127);
    });
    child.once("close", (code) => finish(code === 0, code ?? 1));
  });
}

async function laneEnsure(state: WorkerState, req: WorkerRequest, p: LaneEnsureParams): Promise<unknown> {
  if (req.epoch === undefined || p.epoch !== req.epoch) throw new Error("lane.ensure needs matching epoch fields");
  if (!Number.isInteger(p.epoch) || p.epoch < 0) throw new Error("epoch must be a non-negative integer");
  const lane = await laneDirFor(state.root, p.laneDir, true);
  await mkdir(lane, { recursive: true, mode: 0o700 });
  await withEpochLock(lane, async () => {
    const { value: stored } = await readEpoch(lane);
    // Creation has no stored epoch; otherwise a stale server must never reclaim a newer lane.
    if (stored !== null && p.epoch < stored) throw new Error(`stale epoch: lane is at ${stored}, request is ${p.epoch}`);
    // Under the lock, only ever move the epoch forward; equal is a no-op.
    if (stored === null || p.epoch > stored) await writeEpoch(lane, p.epoch);
    if (p.envContent !== undefined) {
      const file = join(lane, ".graphview", "container.env");
      await writeFile(file, p.envContent, { mode: 0o600 });
      await chmod(file, 0o600);
    }
    if (p.dockerfileText !== undefined) {
      await writeFile(join(lane, ".graphview", "Dockerfile"), p.dockerfileText, { mode: 0o600 });
    }
  });
  if (p.seedBundle !== undefined) {
    await gitSeed(state.root, {
      laneDir: lane, bundle: p.seedBundle, bundleSha256: p.seedBundleSha256 ?? "",
      branch: p.branch, ...(p.baseSha ? { baseSha: p.baseSha } : {}), ...(p.identity ? { identity: p.identity } : {}),
    }, req.epoch);
  }
  if (p.runArgs) {
    if (!Array.isArray(p.runArgs) || p.runArgs.some((a) => typeof a !== "string" || a.includes("\0"))) throw new Error("runArgs must be an array of strings");
    const r = await podman(p.runArgs, { timeoutMs: 120_000 });
    return { ok: r.ok, code: r.code, output: (r.stdout + r.stderr).slice(-OUTPUT_TAIL) };
  }
  return { ok: true };
}

async function laneRemove(state: WorkerState, req: WorkerRequest, p: LaneRemoveParams): Promise<void> {
  const lane = await laneDirFor(state.root, p.laneDir, true);
  await requireEpoch(lane, req.epoch);
  await rm(lane, { recursive: true, force: true });
}

async function laneGc(state: WorkerState, req: WorkerRequest, p: LaneGcParams): Promise<string[]> {
  if (req.epoch === undefined) throw new Error("mutating request is missing its epoch");
  const keep = new Set<string>();
  for (const dir of p.keepDirs ?? []) keep.add(await laneDirFor(state.root, dir, true));
  const removed: string[] = [];
  for (const project of await readdir(state.root, { withFileTypes: true })) {
    if (!project.isDirectory() || !PROJECT_RE.test(project.name)) continue;
    const projectDir = join(state.root, project.name);
    for (const entry of await readdir(projectDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.includes(".stale-")) continue;
      const full = join(projectDir, entry.name);
      if (keep.has(full)) continue;
      // Fence each candidate: a stale caller must not delete a lane newer than its epoch.
      // No epoch file means it cannot be proven stale, so it is left for a later pass.
      const { value: stored } = await readEpoch(full);
      if (stored === null || stored > req.epoch) continue;
      await rm(full, { recursive: true, force: true });
      removed.push(full);
    }
  }
  return removed;
}

export async function dispatch(state: WorkerState, req: WorkerRequest): Promise<void> {
  const p = (req.params ?? {}) as Record<string, unknown>;
  let result: unknown;
  try {
    switch (req.method) {
      case "hello": result = await helloInfo(state); break;
      case "ping": result = "pong"; break;
      case "abort": {
        const id = (p as unknown as AbortParams).id;
        const entry = state.execs.get(id);
        if (entry) {
          entry.killed = true;
          try { entry.child.kill("SIGTERM"); } catch {}
          setTimeout(() => { try { entry.child.kill("SIGKILL"); } catch {} }, 2_000).unref();
        }
        result = { aborted: !!entry };
        break;
      }
      case "lane.ensure": result = await laneEnsure(state, req, p as unknown as LaneEnsureParams); break;
      case "lane.remove": await laneRemove(state, req, p as unknown as LaneRemoveParams); result = { ok: true }; break;
      case "lane.gc": result = { removed: await laneGc(state, req, p as unknown as LaneGcParams) }; break;
      case "exec": {
        const ep = p as unknown as ExecParams;
        await requireEpoch(await laneDirFor(state.root, ep.laneDir, false), req.epoch);
        result = await execContainer(state, req, ep);
        break;
      }
      case "fs.read": {
        const fp = p as unknown as FsReadParams;
        result = await fsRead(await laneDirFor(state.root, fp.root, false), fp); break;
      }
      case "fs.write": {
        const fp = p as unknown as FsWriteParams;
        const lane = await laneDirFor(state.root, fp.root, false);
        await requireEpoch(lane, req.epoch);
        await fsWrite(lane, fp); result = { ok: true }; break;
      }
      case "fs.edit": {
        const fp = p as unknown as FsEditParams;
        const lane = await laneDirFor(state.root, fp.root, false);
        await requireEpoch(lane, req.epoch);
        result = await fsEdit(lane, fp); break;
      }
      case "fs.stat": {
        const fp = p as unknown as FsStatParams;
        result = await fsStat(await laneDirFor(state.root, fp.root, false), fp); break;
      }
      case "git.seed": await gitSeed(state.root, p as unknown as GitSeedParams, req.epoch); result = { ok: true }; break;
      case "git.commitAll": result = await gitCommitAll(state.root, p as unknown as GitCommitParams, req.epoch); break;
      case "git.merge": result = await gitMerge(state.root, p as unknown as GitMergeParams, req.epoch); break;
      case "git.checkpoint": result = await gitCheckpoint(state.root, p as unknown as GitCheckpointParams, req.epoch); break;
      case "git.rewind": await gitRewind(state.root, p as unknown as GitRewindParams, req.epoch); result = { ok: true }; break;
      case "git.stash": await gitStash(state.root, p as unknown as GitStashParams, req.epoch); result = { ok: true }; break;
      case "git.publish": result = await gitPublish(state.root, p as unknown as GitPublishParams, req.epoch); break;
      case "git.tip": result = await gitTip(state.root, p as unknown as GitTipParams); break;
      case "git.contains": result = { contains: await gitContains(state.root, p as unknown as GitContainsParams) }; break;
      case "git.diffNames": result = { names: await gitDiffNames(state.root, p as unknown as GitDiffNamesParams) }; break;
      case "inspect": result = await inspectContainer(p as unknown as InspectParams); break;
      default: throw new Error(`unknown method ${String(req.method)}`);
    }
    state.send({ id: req.id, ok: true, result });
  } catch (e) {
    state.send({ id: req.id, ok: false, error: e instanceof Error ? e.message.slice(0, 4000) : "worker error" });
  }
}

async function helloInfo(state: WorkerState): Promise<WorkerHello> {
  const ver = async (cmd: string, args: string[]): Promise<string | null> => {
    const r = await run(cmd, args, { timeoutMs: 10_000 });
    const line = (r.stdout || r.stderr).split("\n")[0]?.trim();
    return r.ok && line ? line : null;
  };
  return {
    version: state.version,
    protocol: PROTOCOL_VERSION,
    node: process.version,
    git: await ver("git", ["--version"]),
    podman: await ver("podman", ["--version"]),
    root: state.root,
    uid: typeof process.getuid === "function" ? process.getuid() : -1,
  };
}

export async function workerVersion(): Promise<string> {
  const src = await readFile(fileURLToPath(import.meta.url));
  return createHash("sha256").update(src).digest("hex");
}

async function main(): Promise<void> {
  const root = await ensureWorkerRoot();
  const state: WorkerState = {
    root,
    version: await workerVersion(),
    send: (frame) => process.stdout.write(JSON.stringify(frame) + "\n"),
    execs: new Map(),
  };
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > MAX_FRAME_BYTES) {
      process.stderr.write("worker: request frame is too large\n");
      process.exit(1);
    }
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      const req = parseWorkerRequest(line);
      if (!req) {
        state.send({ id: "?", ok: false, error: "malformed request" });
        continue;
      }
      void dispatch(state, req);
    }
  });
  process.stdin.on("end", () => {
    for (const entry of state.execs.values()) { try { entry.child.kill("SIGTERM"); } catch {} }
    process.exit(0);
  });
}

const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === invoked) void main();
