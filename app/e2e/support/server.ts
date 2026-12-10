import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

import type { CatalogState } from "./catalog.ts";


export interface ServerOptions { root?: string; projectName?: string; catalog?: CatalogState; port?: number; signal?: AbortSignal }
export interface IsolatedServer {
  readonly root: string; readonly projectDir: string; readonly baseURL: string; readonly port: number;
  readonly process: ChildProcess;
  restart(): Promise<void>;
  setCatalog(state: CatalogState): Promise<void>;
  assertHealthy(): Promise<void>;
  close(signal?: AbortSignal): Promise<void>;
}
const appRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const execFile = promisify(execFileCallback);
const allowedEnv = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "NODE_OPTIONS"];

/** Start the real application with isolated HOME/config/data and no inherited provider credentials. */
export async function startIsolatedServer(options: ServerOptions = {}): Promise<IsolatedServer> {
  const root = options.root ? resolve(options.root) : await mkdtemp(join(tmpdir(), "graphview-e2e-"));
  const ownedRoot = !options.root;
  const projectDir = join(root, options.projectName ?? "project");
  const home = join(root, "home");
  const config = join(root, "config");
  const data = join(root, "data");
  const scratch = join(root, "tmp");
  try {
  throwIfAborted(options.signal);
  await Promise.all([projectDir, home, config, data, scratch, join(projectDir, ".graph", "skills")].map((p) => mkdir(p, { recursive: true })));
  await writeFile(join(projectDir, "README.md"), "# Isolated Graphview fixture project\n");
  await seedProject(projectDir);
  await execFile("git", ["init", "-q", "-b", "main"], { cwd: projectDir, signal: options.signal });
  await execFile("git", ["-c", "user.name=Graphview E2E", "-c", "user.email=e2e@localhost", "add", "."], { cwd: projectDir, signal: options.signal });
  await execFile("git", ["-c", "user.name=Graphview E2E", "-c", "user.email=e2e@localhost", "commit", "-qm", "Seed E2E project"], { cwd: projectDir, signal: options.signal });
  await execFile("git", ["config", "user.name", "Graphview E2E"], { cwd: projectDir, signal: options.signal });
  await execFile("git", ["config", "user.email", "e2e@localhost"], { cwd: projectDir, signal: options.signal });
  const secondProject = join(projectDir, "second-project");
  await execFile("git", ["init", "-q", "-b", "main"], { cwd: secondProject, signal: options.signal });
  await execFile("git", ["-c", "user.name=Graphview E2E", "-c", "user.email=e2e@localhost", "add", "."], { cwd: secondProject, signal: options.signal });
  await execFile("git", ["-c", "user.name=Graphview E2E", "-c", "user.email=e2e@localhost", "commit", "-qm", "Seed second E2E project"], { cwd: secondProject, signal: options.signal });
  await execFile("git", ["config", "user.name", "Graphview E2E"], { cwd: secondProject, signal: options.signal });
  await execFile("git", ["config", "user.email", "e2e@localhost"], { cwd: secondProject, signal: options.signal });
  // Keep fixture settings aligned with the faux model registered by e2e-server.
  const { directiveModels } = await import("../../src/server/engine/directive-model.ts");
  const fixtureModel = directiveModels().model;
  const fixtureRef = `${fixtureModel.provider}/${fixtureModel.modelId}`;
  await writeFile(join(config, "settings.json"), JSON.stringify({ architectModel: fixtureRef, defaultNodeModel: fixtureRef, customEndpoints: [], prBackend: "local", run: { mergeNeedsApproval: false } }, null, 2));
  const setCatalog = (state: CatalogState) => writeFile(join(config, "fixture-catalog.json"), JSON.stringify(state));
  await setCatalog(options.catalog ?? "initial");
  const server = await launch(projectDir, home, config, data, scratch, options.port ?? 0, options.signal);
  let closed = false;
  return {
    root, projectDir, get baseURL() { return server.url; }, get port() { return server.port; }, get process() { return server.child; },
    setCatalog,
    async restart() {
      if (closed) throw new Error("Cannot restart a closed fixture server");
      await stop(server.child);
      const next = await launch(projectDir, home, config, data, scratch, server.port);
      Object.assign(server, next);
    },
    async assertHealthy() {
      const response = await fetch(`${server.url}/api/projects`);
      if (!response.ok) throw new Error(`Fixture server unhealthy: GET /api/projects returned ${response.status}`);
      const projects = await response.json() as unknown;
      if (!Array.isArray(projects)) throw new Error("GET /api/projects did not return a project list");
      const catalog = await fetch(`${server.url}/api/models`);
      if (!catalog.ok) throw new Error(`GET /api/models returned ${catalog.status}`);
    },
    async close(signal?: AbortSignal) {
      if (closed) return;
      closed = true;
      try {
        await stop(server.child, signal);
      } finally {
        if (ownedRoot) {
          await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
            .catch((err) => console.warn(`[e2e] scratch cleanup incomplete for ${root}:`, (err as Error).message));
        }
      }
    },
  };
  } catch (err) {
    // Start failed or was aborted before a handle was returned: the caller has
    // nothing to close, so remove the owned temp root here (kill/wait already
    // happened in launch()/execFile via the signal) instead of leaking it.
    if (ownedRoot) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
        .catch((rmErr) => console.warn(`[e2e] scratch cleanup incomplete for ${root}:`, (rmErr as Error).message));
    }
    throw err;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
}

async function seedProject(projectDir: string): Promise<void> {
  const projects = join(projectDir, "second-project");
  await mkdir(projects, { recursive: true });
  await writeFile(join(projects, "README.md"), "# Second project fixture\n");
  await writeFile(join(projects, "fixture.txt"), "second project data\n");
  await writeFile(join(projectDir, ".gitignore"), "second-project/\n");
}

async function launch(projectDir: string, home: string, config: string, data: string, scratch: string, port: number, signal?: AbortSignal) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowedEnv) if (process.env[key] !== undefined) env[key] = process.env[key];
  Object.assign(env, { NODE_ENV: "test", PROJECT_DIR: projectDir, HOME: home, XDG_CONFIG_HOME: config, GRAPHVIEW_CONFIG_DIR: config, GRAPHVIEW_DATA_DIR: data, TMPDIR: scratch, PORT: String(port), GV_TEST_HOST_ISOLATION: "0", GV_TEST_FAKE_PODMAN: "1", GV_TEST_FAKE_GH: "1" });
  const child = spawn(process.execPath, [join(appRoot, "e2e/support/e2e-server.ts")], { cwd: appRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) { await stop(child, signal); throw signal.reason ?? new Error("aborted"); }
    if (child.exitCode !== null) throw new Error(`Fixture server exited (${child.exitCode}):\n${output}`);
    const hit = output.match(/GRAPHVIEW_READY (\{[^\n]+\})/);
    if (hit) {
      const ready = JSON.parse(hit[1]!) as { url: string; port: number };
      return { child, url: ready.url, port: ready.port };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  await stop(child, signal);
  throw new Error(`Timed out waiting for fixture server ready JSON:\n${output}`);
}
/** A child is gone once it has an exit code or a signal; a signal death leaves exitCode null. */
const hasExited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

export async function stop(child: ChildProcess, signal?: AbortSignal): Promise<void> {
  if (hasExited(child)) return;
  const exited = once(child, "exit").catch(() => {});
  if (signal?.aborted) { child.kill("SIGKILL"); await exited; return; }
  child.kill("SIGTERM");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000)), aborted]);
  if (onAbort) signal?.removeEventListener("abort", onAbort);
  if (!hasExited(child)) {
    child.kill("SIGKILL");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
  }
}
