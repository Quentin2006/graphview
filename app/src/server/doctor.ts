// Environment doctor: checks the tools, paths and project state Graphview depends on.
// Every command is injectable so tests never touch the real binaries.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, stat } from "node:fs/promises";
import type { DoctorCheck, DoctorReport } from "../shared/doctor.ts";
import type { PodmanDetection } from "./engine/podman.ts";
import { detectPodman, PODMAN_SETUP } from "./engine/podman.ts";
import { configDir, dataRoot } from "./engine/paths.ts";
import { redactSecrets } from "./export.ts";
import { execTailscaleStatus, type TailscaleSelf } from "./remote.ts";

/** The minimum Node version Graphview supports (app/package.json engines). */
const MIN_NODE = [22, 19] as const;

export interface ExecResult { ok: boolean; stdout: string; stderr: string }
export type DoctorExec = (
  command: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
) => Promise<ExecResult>;

const defaultExec: DoctorExec = (command, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(command, args, { cwd: opts.cwd, timeout: opts.timeoutMs ?? 5_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? (err ? err.message : "")),
      });
    });
  });

export interface DoctorSeams {
  exec?: DoctorExec;
  podman?: (refresh: boolean) => Promise<PodmanDetection>;
  tailscale?: () => Promise<TailscaleSelf>;
  /** process.version in production; tests pin it. */
  nodeVersion?: string;
}

export interface DoctorOptions extends DoctorSeams {
  projectDir: string;
  port: number;
  /** Host header of the request, shown by the port check. */
  host?: string;
  /** Re-probe the container runtime instead of using the startup cache. */
  refresh?: boolean;
  configDir?: string;
  dataDir?: string;
}

function versionAtLeast(version: string, [minMajor, minMinor]: readonly [number, number]): boolean {
  const m = /^v?(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

async function checkNode(version: string): Promise<DoctorCheck> {
  const ok = versionAtLeast(version, MIN_NODE);
  return {
    id: "node", label: "Node.js", status: ok ? "ok" : "fail",
    detail: `${version} (needs ${MIN_NODE[0]}.${MIN_NODE[1]} or newer)`,
    ...(ok ? {} : { hint: `Upgrade Node.js to ${MIN_NODE[0]}.${MIN_NODE[1]} or newer.` }),
  };
}

async function checkGit(exec: DoctorExec): Promise<DoctorCheck> {
  const r = await exec("git", ["--version"]);
  const version = (r.stdout || r.stderr).trim();
  if (!r.ok) {
    return { id: "git", label: "Git", status: "fail", detail: version || "git not found", hint: "Install git; lanes and pull requests need it." };
  }
  return { id: "git", label: "Git", status: "ok", detail: version };
}

async function checkPodman(run: (refresh: boolean) => Promise<PodmanDetection>, exec: DoctorExec, refresh: boolean): Promise<DoctorCheck> {
  const detection = await run(refresh);
  if (!detection.available) {
    return {
      id: "podman", label: "Podman", status: "warn",
      detail: detection.error ? `Not available: ${detection.error}` : "Not installed",
      hint: `${PODMAN_SETUP.commands.arch} (or the package for your OS). ${PODMAN_SETUP.rootlessHint} Host-only graphs still run.`,
    };
  }
  const rootless = await exec("podman", ["info", "--format", "{{.Host.Security.Rootless}}"], { timeoutMs: 5_000 });
  const value = rootless.stdout.trim().toLowerCase();
  if (rootless.ok && value === "true") {
    return { id: "podman", label: "Podman", status: "ok", detail: `${detection.version ?? "installed"} · rootless` };
  }
  if (rootless.ok && value === "false") {
    return {
      id: "podman", label: "Podman", status: "warn",
      detail: `${detection.version ?? "installed"} · rootful`,
      hint: `Rootful containers run as your user with fewer isolation guarantees. ${PODMAN_SETUP.rootlessHint}`,
    };
  }
  return {
    id: "podman", label: "Podman", status: "warn",
    detail: `${detection.version ?? "installed"} · could not determine rootless mode`,
    hint: PODMAN_SETUP.rootlessHint,
  };
}

function checkPort(port: number, host?: string): DoctorCheck {
  const valid = Number.isInteger(port) && port > 0 && port <= 65535;
  return {
    id: "port", label: "Server port", status: valid ? "ok" : "fail",
    detail: valid ? `Answering on port ${port}${host ? ` (${host})` : ""}` : `Invalid port: ${port}`,
    ...(valid ? {} : { hint: "Set PORT to a number between 1 and 65535." }),
  };
}

async function writable(path: string): Promise<string | null> {
  try {
    await mkdir(path, { recursive: true });
    await access(path, constants.W_OK);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

async function checkDirs(config: string, data: string): Promise<DoctorCheck> {
  const [configError, dataError] = await Promise.all([writable(config), writable(data)]);
  const bad = [
    ...(configError ? [`config ${config}: ${configError}`] : []),
    ...(dataError ? [`data ${data}: ${dataError}`] : []),
  ];
  if (bad.length) {
    return { id: "dirs", label: "Directories", status: "fail", detail: bad.join("; "), hint: "Make these directories writable by the user running Graphview." };
  }
  return { id: "dirs", label: "Directories", status: "ok", detail: `config ${config} · data ${data}` };
}

async function checkProject(projectDir: string, exec: DoctorExec): Promise<DoctorCheck> {
  try {
    if (!(await stat(projectDir)).isDirectory()) {
      return { id: "project", label: "Project repository", status: "fail", detail: `Not a directory: ${projectDir}`, hint: "Point PROJECT_DIR at an existing folder." };
    }
  } catch {
    return { id: "project", label: "Project repository", status: "fail", detail: `Missing: ${projectDir}`, hint: "Point PROJECT_DIR at an existing folder." };
  }
  const inside = await exec("git", ["-C", projectDir, "rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return { id: "project", label: "Project repository", status: "warn", detail: `${projectDir} is not a git repository`, hint: "Run `git init` in the project; lanes and pull requests need git." };
  }
  const remote = await exec("git", ["-C", projectDir, "remote", "get-url", "origin"]);
  const url = remote.stdout.trim();
  if (!remote.ok || !url) {
    return { id: "project", label: "Project repository", status: "warn", detail: `${projectDir} · git, no origin remote`, hint: "Add a remote (`git remote add origin …`) to open pull requests; otherwise PRs are recorded locally." };
  }
  // The origin URL can embed credentials (https://user:token@host/…); the report is served to
  // every client that can reach /api/doctor, so redact it like exported run data.
  return { id: "project", label: "Project repository", status: "ok", detail: `${projectDir} · ${String(redactSecrets(url))}` };
}

async function checkTailscale(detect: () => Promise<TailscaleSelf>): Promise<DoctorCheck> {
  try {
    const self = await detect();
    if (self.host) return { id: "tailscale", label: "Tailscale", status: "ok", detail: `${self.host}${self.userLogin ? ` · ${self.userLogin}` : ""}` };
    return { id: "tailscale", label: "Tailscale", status: "warn", detail: "Installed, but no tailnet host was reported", hint: "Run `tailscale up` to join a tailnet; phone access is optional." };
  } catch (e) {
    return { id: "tailscale", label: "Tailscale", status: "warn", detail: `Not available: ${(e as Error).message}`, hint: "Optional: install Tailscale only if you want phone access." };
  }
}

/** Runs every check; the report is ok when none of them failed. */
export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  const exec = opts.exec ?? defaultExec;
  const podman = opts.podman ?? ((refresh: boolean) => detectPodman(undefined, refresh));
  const tailscale = opts.tailscale ?? (() => execTailscaleStatus(2_000));
  const checks = await Promise.all([
    checkNode(opts.nodeVersion ?? process.version),
    checkGit(exec),
    checkPodman(podman, exec, opts.refresh === true),
    Promise.resolve(checkPort(opts.port, opts.host)),
    checkDirs(opts.configDir ?? configDir(), opts.dataDir ?? dataRoot()),
    checkProject(opts.projectDir, exec),
    checkTailscale(tailscale),
  ]);
  return { ok: checks.every((c) => c.status !== "fail"), checkedAt: new Date().toISOString(), checks };
}
