// Podman-backed lane containers. Every CLI call goes through an injectable runner with an
// args array (no shell string); production uses execFile/spawn as worktree.ts does with git.
// Host ports are NEVER stored: `podman port` is read afresh on every inspection.
import { runSettings } from "./settings.ts";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { NodeMount } from "../../shared/types.ts";
import { PROTECTED_HOME_SUBTREES, PROTECTED_MOUNT_SUBTREES } from "../../shared/validate.ts";

const execFileAsync = promisify(execFile);
const OUTPUT_TAIL = 64 * 1024;

export interface CliResult { ok: boolean; code: number; stdout: string; stderr: string }
export type OutputStream = "stdout" | "stderr";
export type CliRunner = (args: string[], opts: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  onOutput?: (chunk: string, stream?: OutputStream) => void;
}) => Promise<CliResult>;

/** Production runner: `podman` with an args array, killable on timeout/abort, 64 KB output tail. */
export const systemPodmanRunner: CliRunner = (args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn("podman", args, {
      cwd: opts.cwd,
      // Podman itself needs HOME/XDG_RUNTIME_DIR for rootless storage; no host environment
      // reaches the container (the run args never use --env, only an optional --env-file).
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME,
        USER: process.env.USER,
        LOGNAME: process.env.LOGNAME,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
        ...opts.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = Buffer.alloc(0);
    let err = Buffer.alloc(0);
    let settled = false;
    let killed = false;
    let forceKill: NodeJS.Timeout | undefined;
    let closeWait: NodeJS.Timeout | undefined;
    const append = (target: "out" | "err", chunk: Buffer): void => {
      const bytes = chunk.length > OUTPUT_TAIL ? chunk.subarray(-OUTPUT_TAIL) : chunk;
      const prior = target === "out" ? out : err;
      const next = prior.length === 0 ? Buffer.from(bytes) : Buffer.concat([prior, bytes]).subarray(-OUTPUT_TAIL);
      if (target === "out") out = next; else err = next;
      opts.onOutput?.(chunk.toString("utf8"), target === "out" ? "stdout" : "stderr");
    };
    const finish = (ok: boolean, code: number, extra = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKill) clearTimeout(forceKill);
      if (closeWait) clearTimeout(closeWait);
      opts.signal?.removeEventListener("abort", stop);
      let stdout = Buffer.concat([out, Buffer.from(extra)]).subarray(-OUTPUT_TAIL).toString("utf8");
      let start = 0;
      while (start < stdout.length && (stdout.charCodeAt(start) & 0xc0) === 0x80) start++;
      stdout = stdout.slice(start);
      resolve({ ok, code, stdout, stderr: err.subarray(-OUTPUT_TAIL).toString("utf8") });
    };
    const stop = () => {
      killed = true;
      if (!child.pid) { finish(false, 137); return; }
      try { child.kill("SIGTERM"); } catch {}
      if (!forceKill) forceKill = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2000);
      if (!closeWait) closeWait = setTimeout(() => finish(false, 137, killed ? "\npodman command timed out or was aborted" : ""), 4000);
    };
    child.stdout?.on("data", (c: Buffer) => append("out", c));
    child.stderr?.on("data", (c: Buffer) => append("err", c));
    child.once("error", (e) => finish(false, killed ? 137 : 127, `\n${e.message}`));
    child.once("close", (code) => finish(!killed && code === 0, code ?? 137));
    const timer = setTimeout(stop, opts.timeoutMs ?? 10 * 60_000);
    opts.signal?.addEventListener("abort", stop, { once: true });
    if (opts.signal?.aborted) stop();
  });

export interface PodmanDetection { available: boolean; version?: string; error?: string }
let detectionCache: PodmanDetection | undefined;

export function resetPodmanCache(): void { detectionCache = undefined; }
export function cachedPodman(): PodmanDetection | undefined { return detectionCache; }

export const PODMAN_SETUP = {
  commands: {
    arch: "sudo pacman -S podman",
    debian: "sudo apt install podman",
    fedora: "sudo dnf install podman",
    macos: "brew install podman && podman machine init && podman machine start",
  } as Record<"arch" | "debian" | "fedora" | "macos", string>,
  rootlessHint: "For rootless containers make sure your user is listed in /etc/subuid and /etc/subgid (and run `podman system migrate` after changing them).",
};

/** Detect `podman version` once per process; `force` rechecks for the status route. */
export async function detectPodman(runner: CliRunner = systemPodmanRunner, force = false): Promise<PodmanDetection> {
  if (detectionCache && !force) return detectionCache;
  try {
    const result = await runner(["version", "--format", "{{.Client.Version}}"], { timeoutMs: 15_000 });
    const version = result.stdout.trim();
    detectionCache = result.ok && version
      ? { available: true, version }
      : { available: false, error: result.stderr.trim() || result.stdout.trim() || "podman version failed" };
  } catch (err) {
    detectionCache = { available: false, error: `podman is not installed or cannot be started: ${(err as Error).message}` };
  }
  return detectionCache;
}

/** sha256, first 16 hex characters. */
export function dockerfileHash(dockerfileText: string): string {
  return createHash("sha256").update(dockerfileText).digest("hex").slice(0, 16);
}

export type EnsureImageResult =
  | { ok: true; tag: string; hash: string; rebuilt: boolean }
  | { ok: false; error: string };

// One build per image tag at a time: parallel lanes must not race the same stamp/tag.
const imageBuilds = new Map<string, Promise<unknown>>();
const keyedBuild = <T>(tag: string, fn: () => Promise<T>): Promise<T> => {
  const run = (imageBuilds.get(tag) ?? Promise.resolve()).catch(() => {}).then(fn);
  imageBuilds.set(tag, run);
  return run.finally(() => { if (imageBuilds.get(tag) === run) imageBuilds.delete(tag); });
};

/** Lazily build `graphview-<hash>` from the project Dockerfile or the bundled one. */
export async function ensureImage(args: {
  projectDir: string;
  bundledDockerfile: string;
  dataDir: string;
  runner?: CliRunner;
  /** Committed Dockerfile text (e.g. from the graph branch tip); wins over the host checkout file. */
  dockerfileText?: string;
}): Promise<EnsureImageResult> {
  const runner = args.runner ?? systemPodmanRunner;
  // Threaded text wins over the host checkout, whose file may be uncommitted or on another branch;
  // identical text feeds the identical hash whether it came from the file or the caller.
  let text: string;
  let source: string | null = null;
  if (args.dockerfileText !== undefined) {
    text = args.dockerfileText;
  } else {
    try {
      source = join(args.projectDir, ".graph", "Dockerfile");
      text = await readFile(source, "utf8");
    } catch {
      source = args.bundledDockerfile;
      try { text = await readFile(source, "utf8"); }
      catch (err) { return { ok: false, error: `cannot read Dockerfile ${source}: ${(err as Error).message}` }; }
    }
  }
  const hash = dockerfileHash(text);
  const tag = `graphview-${hash}`;
  const stampDir = join(args.dataDir, "images", hash);
  const stamp = join(stampDir, "built");
  // The exists check sits inside the lock, so a waiter re-checks after the builder finishes.
  return keyedBuild(tag, async () => {
    try {
      const exists = await runner(["image", "exists", tag], { timeoutMs: 15_000 });
      if (exists.ok) {
        try { await writeFile(stamp, `${tag}\n`, "utf8"); } catch { /* stamp is only a cache hint */ }
        return { ok: true, tag, hash, rebuilt: false };
      }
      await mkdir(stampDir, { recursive: true });
      const dockerfile = join(stampDir, "Dockerfile");
      if (source !== null) await copyFile(source, dockerfile);
      else await writeFile(dockerfile, text, "utf8");
      const build = await runner(["build", "-t", tag, "-f", dockerfile, stampDir], { timeoutMs: 20 * 60_000 });
      if (!build.ok) return { ok: false, error: `podman build failed: ${build.stderr.trim() || build.stdout.trim()}` };
      await writeFile(stamp, `${tag}\n`, "utf8");
      return { ok: true, tag, hash, rebuilt: true };
    } catch (err) {
      return { ok: false, error: `cannot ensure image ${tag}: ${(err as Error).message}` };
    }
  });
}

export function laneContainerName(shortProjectHash: string, graph: string, lane: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "-");
  return `gv-${clean(shortProjectHash)}-${clean(graph)}-${clean(lane)}`;
}

export interface BuildRunArgsInput {
  name: string;
  image: string;
  laneDir: string;
  workdir: string;
  mounts: NodeMount[];
  envFile?: string;
  labels: Record<string, string>;
  /** Defaults to the global run setting `publishedPorts`, read when the container is started. */
  publishedPorts?: readonly number[];
  /** Podman network mode (e.g. "none"); omitted = Podman's default network, as lanes have always run. */
  network?: string;
}

/**
 * Canonical host mount path: expand a leading `~`, collapse `//`/`.`/`..` lexically, then
 * realpath the nearest existing ancestor (resolving symlinked components) and re-append the
 * non-existent remainder. Synchronous on purpose: mount lists are tiny and the callers
 * (buildRunArgs, containerFingerprint, lane start) are synchronous.
 */
export function canonicalMountPath(raw: string, home: string = homedir()): string {
  const expanded = raw === "~" ? home
    : raw.startsWith("~/") || raw.startsWith("~\\") ? join(home, raw.slice(2))
    : raw;
  const lexical = resolve(expanded);
  let cur = lexical;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return lexical;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

// Mirrors PROTECTED_MOUNT_DIRS in shared/validate.ts (the client checks stay as UX; this is the
// authoritative server-side copy, applied to the RESOLVED path so lexical/symlink bypasses fail).
const PROTECTED_MOUNT_DIRS = [
  "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/dev", "/proc", "/sys", "/var", "/home", "/root",
] as const;

// A root that already ends in the separator ("/", "C:\\") must not get a second one: "//" matches nothing.
const insideOrEqual = (root: string, p: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

export type CanonicalMountsResult =
  | { ok: true; mounts: NodeMount[] }
  | { ok: false; error: string };

/**
 * Canonicalise + authorise a lane's unioned mounts. Denies, on the resolved path: the filesystem
 * root, the home directory itself, any protected system directory or a parent of one, anything
 * inside a protected credential/kernel subtree (ro included: a mounted file can be read), a
 * credential home subtree or Graphview's config directory (or a parent of either). The same
 * canonical path twice with different modes is an error; with the same mode it dedupes silently.
 */
export function resolveCanonicalMounts(
  mounts: readonly NodeMount[],
  opts?: { home?: string },
): CanonicalMountsResult {
  const homeArg = opts?.home ?? homedir();
  const home = canonicalMountPath(homeArg);
  // Protected dirs compared in both lexical and canonical form (/bin realpaths to /usr/bin).
  const protectedDirs = PROTECTED_MOUNT_DIRS.flatMap((d) => [...new Set([d, canonicalMountPath(d, homeArg)])]);
  // Subtrees are resolved too: a symlinked component must not smuggle a credential store past the check.
  const protectedSubtrees = [
    ...PROTECTED_MOUNT_SUBTREES.map((dir) => ({ dir: canonicalMountPath(dir, homeArg), label: dir })),
    ...PROTECTED_HOME_SUBTREES.map((seg) => ({ dir: canonicalMountPath(join(home, seg), homeArg), label: `~/${seg}` })),
  ];
  const configDir = process.env.GRAPHVIEW_CONFIG_DIR;
  const configRoot = configDir ? canonicalMountPath(configDir, homeArg) : undefined;
  const byPath = new Map<string, NodeMount>();
  for (const m of mounts) {
    const resolved = canonicalMountPath(m.path, homeArg);
    const refuse = (detail: string): CanonicalMountsResult =>
      ({ ok: false, error: `refusing mount "${m.path}" (resolves to "${resolved}"): ${detail}` });
    if (resolved === "/" || resolved === home) {
      return refuse("is the home directory or filesystem root");
    }
    const protectedHit = protectedDirs.find((d) => resolved === d);
    if (protectedHit) return refuse(`is the protected system directory "${protectedHit}"`);
    const parentHit = protectedDirs.find((d) => d.startsWith(resolved + sep));
    if (parentHit) return refuse(`is a parent of the protected system directory "${parentHit}"`);
    const subtreeHit = protectedSubtrees.find((s) => insideOrEqual(s.dir, resolved));
    if (subtreeHit) return refuse(`is inside the protected directory "${subtreeHit.label}"`);
    const subtreeParentHit = protectedSubtrees.find((s) => s.dir.startsWith(resolved + sep));
    if (subtreeParentHit) return refuse(`is a parent of the protected directory "${subtreeParentHit.label}"`);
    if (configRoot && (insideOrEqual(configRoot, resolved) || configRoot.startsWith(resolved + sep)))
      return refuse("is Graphview's config directory or a parent of it");
    const prev = byPath.get(resolved);
    if (prev) {
      if (prev.mode !== m.mode) {
        return { ok: false, error: `refusing conflicting mounts for "${resolved}": declared as both "${prev.mode}" and "${m.mode}" (mount "${m.path}")` };
      }
      continue;
    }
    byPath.set(resolved, { path: resolved, mode: m.mode, why: m.why });
  }
  return { ok: true, mounts: [...byPath.values()] };
}

/** Pure arg builder. Least privilege: a path shared by nodes is rw only if one of them asks for rw. */
export function buildRunArgs(input: BuildRunArgsInput): string[] {
  const args = ["run", "-d", "--name", input.name];
  for (const key of Object.keys(input.labels).sort()) {
    args.push("--label", `${key}=${input.labels[key]}`);
  }
  if (input.network) args.push(`--network=${input.network}`);
  if (input.envFile) args.push("--env-file", input.envFile);
  const lane = input.laneDir.replace(/\/+$/, "") || "/";
  args.push("-v", `${lane}:${lane}:rw`);
  const laneCanon = canonicalMountPath(lane);
  const byPath = new Map<string, "ro" | "rw">();
  for (const mount of input.mounts) {
    // Canonical paths are what podman receives; production callers pre-authorise via
    // resolveCanonicalMounts, so the rw-wins dedupe below is only a final safety net here.
    const path = canonicalMountPath(mount.path);
    if (path === lane || path === laneCanon || byPath.get(path) === "rw" || (byPath.has(path) && mount.mode !== "rw")) continue;
    byPath.set(path, mount.mode);
  }
  for (const path of [...byPath.keys()].sort()) {
    if (path === lane || path === laneCanon) continue;
    args.push("-v", `${path}:${path}:${byPath.get(path)}`);
  }
  args.push("-w", input.workdir);
  // An empty host port makes the kernel choose a free one; Graphview never stores the choice.
  for (const port of input.publishedPorts ?? runSettings().publishedPorts) args.push("-p", `127.0.0.1::${port}`);
  args.push("--init", input.image, "sleep", "infinity");
  return args;
}

/** sha256 over the exact `podman run` args plus env-file bytes; the content is hashed, never logged. */
export function containerFingerprint(input: BuildRunArgsInput, envFileContent?: string | Buffer): string {
  const hash = createHash("sha256");
  hash.update(buildRunArgs(input).join("\0"));
  if (envFileContent !== undefined) { hash.update("\0"); hash.update(envFileContent); }
  return hash.digest("hex");
}

export interface ExecOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  onOutput?: (chunk: string, stream?: OutputStream) => void;
  cmd: string[];
  cwd?: string;
}
export interface ExecResult { ok: boolean; code: number; out: string; killed: boolean }
export interface LaneInspection {
  name: string;
  status: string;
  image: string;
  labels: Record<string, string>;
  node?: string;
  processes: Array<Record<string, string>>;
  listening: Array<{ port: number; address: string; process: string; reachable: boolean }>;
  published: Array<{ containerPort: number; hostPort: number | null; hostIp: string }>;
  /** Worker the lane runs on; absent = local. */
  workerId?: string;
  workerLabel?: string;
  /** True when the worker could not be reached (the rest of the fields are a stub). */
  offline?: boolean;
}
export interface LaneHandle {
  name: string;
  exec(cmd: string[], opts: ExecOptions): Promise<ExecResult>;
  start(): Promise<void>;
  stop(): Promise<void>;
  remove(): Promise<void>;
  inspect(): Promise<LaneInspection>;
}

export interface StartLaneArgs {
  name: string; image: string; laneDir: string; workdir: string; mounts: NodeMount[];
  envFile?: string; labels: Record<string, string>; runner?: CliRunner;
  publishedPorts?: readonly number[];
  network?: string;
}
export type StartLaneResult =
  | { ok: true; handle: LaneHandle; recreated: boolean; note?: string }
  | { ok: false; error: string; recreates: number };

const PORT_IN_USE = /address already in use|port is already allocated|EADDRINUSE|bind: permission denied|failed to bind|Error starting userland proxy/i;

function isPortInUse(result: CliResult): boolean {
  return PORT_IN_USE.test(`${result.stderr}\n${result.stdout}`);
}

function makeHandle(name: string, runner: CliRunner): LaneHandle {
  const call = (args: string[], timeoutMs = 60_000) => runner(args, { timeoutMs });
  const requireOk = async (args: string[]): Promise<void> => {
    const result = await call(args);
    if (!result.ok) throw new Error(`podman ${args[0]} failed for ${name}: ${result.stderr.trim() || result.stdout.trim()}`);
  };
  return {
    name,
    async exec(cmd, opts) {
      // podman stops parsing its own options at the container name: -w must come before it.
      const args = ["exec", ...(opts.cwd ? ["-w", opts.cwd] : []), name, ...cmd];
      let streamed = "";
      const result = await runner(args, {
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        onOutput: (chunk, stream) => {
          // `streamed` is only the stdout fallback for `result.stdout`; stderr is in result.stderr.
          if (stream !== "stderr") streamed = (streamed + chunk).slice(-OUTPUT_TAIL);
          opts.onOutput?.(chunk, stream);
        },
      });
      const killed = result.code === 137 || /\b(timed out|aborted)\b/i.test(result.stderr) ||
        (!!opts.signal?.aborted && !result.ok);
      // The runner's stdout tail already includes the streamed chunks; its stderr is separate.
      const stdout = result.stdout || streamed;
      const separator = stdout && result.stderr && !stdout.endsWith("\n") && !result.stderr.startsWith("\n") ? "\n" : "";
      const out = (stdout + separator + result.stderr).slice(-OUTPUT_TAIL);
      return { ok: result.ok, code: result.code, out, killed };
    },
    async start() { await requireOk(["start", name]); },
    async stop() { await requireOk(["stop", "-t", "5", name]); },
    async remove() { await requireOk(["rm", "-f", name]); },
    async inspect() { return inspectLane(name, runner); },
  };
}

/** Start (or recreate on port collision) one lane container from the same image and clone. */
export async function startLaneContainer(args: StartLaneArgs): Promise<StartLaneResult> {
  const runner = args.runner ?? systemPodmanRunner;
  const resolved = resolveCanonicalMounts(args.mounts);
  if (!resolved.ok) return { ok: false, error: `cannot start lane container ${args.name}: ${resolved.error}`, recreates: 0 };
  const runArgs = buildRunArgs({
    name: args.name, image: args.image, laneDir: args.laneDir, workdir: args.workdir,
    mounts: resolved.mounts, envFile: args.envFile, labels: args.labels,
    publishedPorts: args.publishedPorts, network: args.network,
  });
  let recreates = 0;
  let note: string | undefined;
  for (;;) {
    const result = await runner(runArgs, { timeoutMs: 120_000 });
    if (result.ok) return { ok: true, handle: makeHandle(args.name, runner), recreated: recreates > 0, note };
    const reason = result.stderr.trim() || result.stdout.trim() || `podman run exited ${result.code}`;
    if (!isPortInUse(result) || recreates >= 2) {
      if (recreates >= 2 && isPortInUse(result)) {
        return { ok: false, error: `cannot start lane container: a published host port is in use after 2 recreates: ${reason}`, recreates };
      }
      return { ok: false, error: `cannot start lane container ${args.name}: ${reason}`, recreates };
    }
    // The clone is outside the container: destroying it loses no work.
    recreates++;
    note = `recreated lane container ${args.name} ${recreates} time(s): a published host port was in use`;
    await runner(["rm", "-f", args.name], { timeoutMs: 60_000 });
  }
}

export interface RunEphemeralCheckArgs {
  image: string;
  /** Candidate worktree, bind-mounted read-write at this same absolute path inside the container. */
  dir: string;
  command: string;
  timeoutMs: number;
  signal?: AbortSignal;
  runner?: CliRunner;
  name?: string;
  labels?: Record<string, string>;
  /** Extra mounts (e.g. host-installed deps the candidate tree symlinks to), at their host paths. */
  mounts?: NodeMount[];
}

export interface EphemeralCheckResult {
  ok: boolean; code: number; out: string; killed: boolean;
  /** Set only when the image/container could not be started; a check that ran and failed omits it. */
  unavailable?: string;
}

/**
 * One-off, networkless container for a single check command, reusing the lane machinery
 * (buildRunArgs/startLaneContainer, so the rootless user mapping is the lanes': container
 * root maps to the host user and written files stay host-owned). `podman rm -f` always runs
 * once the container started, so a timeout/abort cannot orphan it. No ports, no env
 * file: the candidate tree (plus any seeded-dep mounts) is the only host path inside.
 */
export async function runEphemeralCheck(args: RunEphemeralCheckArgs): Promise<EphemeralCheckResult> {
  const name = args.name ?? `gv-check-${randomUUID().slice(0, 12)}`;
  const started = await startLaneContainer({
    name, image: args.image, laneDir: args.dir, workdir: args.dir, mounts: args.mounts ?? [],
    labels: { ...args.labels, "graphview.check": "1" },
    publishedPorts: [], network: "none",
    ...(args.runner ? { runner: args.runner } : {}),
  });
  if (!started.ok) return { ok: false, code: 125, out: started.error, killed: false, unavailable: started.error };
  try {
    const cmd = ["bash", "-lc", args.command];
    const result = await started.handle.exec(cmd, { cmd, timeoutMs: args.timeoutMs, signal: args.signal, cwd: args.dir });
    return { ok: result.ok, code: result.code, out: result.out, killed: result.killed };
  } finally {
    await started.handle.remove().catch(() => {});
  }
}

export async function attachLaneContainer(name: string, runner: CliRunner = systemPodmanRunner): Promise<LaneHandle | null> {
  const result = await runner(["container", "exists", name], { timeoutMs: 15_000 });
  return result.ok ? makeHandle(name, runner) : null;
}

function parseLabels(json: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!json || typeof json !== "object") return out;
  for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
    else if (v && typeof v === "object" && "value" in v) out[k] = String((v as { value: unknown }).value);
  }
  return out;
}

function parseTop(raw: string): Array<Record<string, string>> {
  const lines = raw.split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) return [];
  const headers = lines[0].trim().split(/\s+/);
  return lines.slice(1).map((line) => {
    const cells = line.trim().split(/\s+/);
    const row: Record<string, string> = {};
    headers.forEach((header, i) => { row[header] = cells[i] ?? ""; });
    return row;
  });
}

/** `ss -ltnpH` lines like: LISTEN 0 511 0.0.0.0:3000 0.0.0.0:* users:(("node",pid=123,fd=18)) */
export function parseListening(raw: string): Array<{ port: number; address: string; process: string }> {
  const result: Array<{ port: number; address: string; process: string }> = [];
  for (const line of raw.split(/\r?\n/)) {
    const listen = /^LISTEN\s+\S+\s+\S+\s+(\S+):(\d+)/.exec(line);
    const processName = /users:\(\("([^"]+)"/.exec(line);
    const found = listen;
    const match = found && processName ? [found[0], found[1], found[2], processName[1]] : undefined;
    if (!found) continue;
    const address = found[1] === "*" || found[1] === "[::]" ? "0.0.0.0" : found[1].replace(/^\[|\]$/g, "");
    result.push({ address, port: Number(found[2]), process: match?.[3] ?? "" });
  }
  return result;
}

/** `podman port <ctr>` lines: `3000/tcp -> 0.0.0.0:49153` (or `127.0.0.1:49153`). */
export function parsePortMap(raw: string): Array<{ containerPort: number; hostPort: number | null; hostIp: string }> {
  const result: Array<{ containerPort: number; hostPort: number | null; hostIp: string }> = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = /^(\d+)\/(tcp|udp)\s*->\s*(?:(\S+):)?(\d+|\?)\s*$/.exec(line.trim());
    if (!match) continue;
    result.push({
      containerPort: Number(match[1]),
      hostIp: match[3] ?? "0.0.0.0",
      // Podman reports `0` (or `?`) when no host port is published; never treat that as usable.
      hostPort: /^\d+$/.test(match[4]) && Number(match[4]) > 0 ? Number(match[4]) : null,
    });
  }
  return result;
}

/** Inspection reads the port map fresh, on every request; nothing is cached. */
export async function inspectLane(name: string, runner: CliRunner = systemPodmanRunner): Promise<LaneInspection> {
  const format = '{{json .State.Status}}\n{{json .Config.Image}}\n{{json .Config.Labels}}';
  const meta = await runner(["inspect", "--format", format, name], { timeoutMs: 30_000 });
  const lines = meta.stdout.trim().split(/\r?\n/);
  const unquote = (s: string): string => { try { return String(JSON.parse(s)); } catch { return s; } };
  const status = unquote(lines[0] ?? "");
  const [top, ss, portMap] = await Promise.all([
    status === "running" ? runner(["top", name, "-o", "user,pid,ppid,args"], { timeoutMs: 30_000 }) : undefined,
    status === "running" ? runner(["exec", name, "ss", "-ltnpH"], { timeoutMs: 30_000 }) : undefined,
    // Fresh on every inspection, including after restarts and host-port collisions.
    runner(["port", name], { timeoutMs: 30_000 }),
  ]);
  const published = parsePortMap(portMap.stdout);
  const publishedPorts = new Set(published.filter((p) => p.hostPort !== null).map((p) => p.containerPort));
  return {
    name,
    status,
    image: unquote(lines[1] ?? ""),
    labels: parseLabels((() => { try { return JSON.parse(lines[2] ?? "{}"); } catch { return {}; } })()),
    processes: parseTop(top?.ok ? top.stdout : ""),
    listening: parseListening(ss?.ok ? ss.stdout : "").map((p) => ({ ...p, reachable: publishedPorts.has(p.port) })),
    published,
  };
}

export async function listGraphviewContainers(runner: CliRunner = systemPodmanRunner): Promise<Array<{ name: string; labels: Record<string, string>; status: string }>> {
  const result = await runner([
    "ps", "-a", "--filter", "label=graphview.server", "--format", "{{.Names}}\t{{.Status}}\t{{.Labels}}",
  ], { timeoutMs: 30_000 });
  const items: Array<{ name: string; labels: Record<string, string>; status: string }> = [];
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const [name, status, labels = ""] = line.split("\t");
    const parsed: Record<string, string> = {};
    for (const pair of labels.split(",")) {
      const at = pair.indexOf("=");
      if (at > 0) parsed[pair.slice(0, at)] = pair.slice(at + 1);
    }
    items.push({ name: name ?? "", status: status ?? "", labels: parsed });
  }
  return items;
}

/** Remove only this server's (and, when given, this project's) containers whose graph is no longer live.
 *  One server hosts several projects: a container stamped graphview.project=<other> is never reaped here.
 *  Unlabeled legacy containers stay eligible by server+graph. */
export async function reapStaleContainers(args: { liveGraphs: string[]; serverId: string; projectHash?: string; runner?: CliRunner }): Promise<string[]> {
  const runner = args.runner ?? systemPodmanRunner;
  const items = await listGraphviewContainers(runner);
  const live = new Set(args.liveGraphs);
  const removed: string[] = [];
  for (const item of items) {
    if (item.labels["graphview.server"] !== args.serverId) continue;
    if (args.projectHash && item.labels["graphview.project"] && item.labels["graphview.project"] !== args.projectHash) continue;
    const graph = item.labels["graphview.graph"];
    if (!graph || live.has(graph)) continue;
    const result = await runner(["rm", "-f", item.name], { timeoutMs: 60_000 });
    if (result.ok) removed.push(item.name);
  }
  return removed;
}

// execFileAsync is exported for tests/modules that need a one-shot Podman call without a runner.
export const podmanExecFile = (args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> =>
  execFileAsync("podman", args, { cwd, maxBuffer: OUTPUT_TAIL });

/** Probe without exec (inspection for the UI also runs `ss`). */
export async function laneContainerStatus(name: string, runner: CliRunner): Promise<string | null> {
  const result = await runner(["inspect", "--format", "{{.State.Status}}", name], { timeoutMs: 15_000 });
  if (result.ok) return result.stdout.trim();
  if (!await attachLaneContainer(name, runner)) return null;
  throw new Error(`Cannot inspect lane container ${name}: ${result.stderr.trim()}`);
}
