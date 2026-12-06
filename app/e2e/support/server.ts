import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import type { BuiltModel } from "./models.ts";
import { defaultModelRef } from "./models.ts";
import { qaLegacy, VALID_SCENARIOS } from "./graphs.ts";
import type { CatalogState } from "./catalog.ts";
void (undefined as CatalogState | undefined);

export interface ServerOptions { root?: string; projectName?: string; model?: BuiltModel; catalog?: CatalogState; port?: number }
export interface IsolatedServer {
  readonly root: string; readonly projectDir: string; readonly baseURL: string; readonly port: number;
  readonly process: ChildProcess;
  restart(): Promise<void>;
  assertHealthy(): Promise<void>;
  close(): Promise<void>;
}
const appRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const execFile = promisify(execFileCallback);
const allowedEnv = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "NODE_OPTIONS"];

/** Start the real production server with isolated HOME/config/data and no inherited provider credentials. */
export async function startIsolatedServer(options: ServerOptions = {}): Promise<IsolatedServer> {
  const root = options.root ? resolve(options.root) : await mkdtemp(join(tmpdir(), "graphview-e2e-"));
  const ownedRoot = !options.root;
  const projectDir = join(root, options.projectName ?? "project");
  const home = join(root, "home");
  const config = join(root, "config");
  const data = join(root, "data");
  const scratch = join(root, "tmp");
  await Promise.all([projectDir, home, config, data, scratch, join(projectDir, ".graph", "skills")].map((p) => mkdir(p, { recursive: true })));
  await writeFile(join(projectDir, "README.md"), "# Isolated Graphview fixture project\n");
  await seedProject(projectDir);
  await execFile("git", ["init", "-q"], { cwd: projectDir });
  await execFile("git", ["-c", "user.name=Graphview E2E", "-c", "user.email=e2e@localhost", "add", "."], { cwd: projectDir });
  await execFile("git", ["-c", "user.name=Graphview E2E", "-c", "user.email=e2e@localhost", "commit", "-qm", "Seed E2E project"], { cwd: projectDir });
  const secondProject = join(projectDir, "second-project");
  await execFile("git", ["init", "-q"], { cwd: secondProject });
  await execFile("git", ["-c", "user.name=Graphview E2E", "-c", "user.email=e2e@localhost", "add", "."], { cwd: secondProject });
  await execFile("git", ["-c", "user.name=Graphview E2E", "-c", "user.email=e2e@localhost", "commit", "-qm", "Seed second E2E project"], { cwd: secondProject });
  // Settings provide a deterministic local model; no provider API key is present or needed.
  await writeFile(join(config, "settings.json"), JSON.stringify({ architectModel: options.model ? defaultModelRef(options.model) : "fixture/directive", defaultNodeModel: options.model ? defaultModelRef(options.model) : "fixture/directive", customEndpoints: [], prBackend: "local" }, null, 2));
  const server = await launch(root, projectDir, home, config, data, scratch, options.port ?? 0, options.model);
  let closed = false;
  return {
    root, projectDir, get baseURL() { return server.url; }, get port() { return server.port; }, get process() { return server.child; },
    async restart() {
      if (closed) throw new Error("Cannot restart a closed fixture server");
      await stop(server.child);
      const next = await launch(root, projectDir, home, config, data, scratch, server.port, options.model);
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
    async close() {
      if (closed) return;
      closed = true;
      await stop(server.child);
      if (ownedRoot) await rm(root, { recursive: true, force: true });
    },
  };
}

async function seedProject(projectDir: string): Promise<void> {
  const graphs = join(projectDir, ".graph", "graphs");
  const projects = join(projectDir, "second-project");
  await mkdir(graphs, { recursive: true }); await mkdir(projects, { recursive: true });
  for (const [key, graph] of Object.entries(VALID_SCENARIOS)) {
    await writeFile(join(graphs, `${key}.json`), `${JSON.stringify(graph, null, 2)}\n`);
  }
  await writeFile(join(graphs, "qa-legacy.json"), `${JSON.stringify(qaLegacy, null, 2)}\n`);
  await writeFile(join(projects, "README.md"), "# Second project fixture\n");
  await writeFile(join(projects, "fixture.txt"), "second project data\n");
  // Catalog/model fixture metadata is consumed by API smoke verification and remains local.
  await writeFile(join(projectDir, ".graph", "e2e-fixtures.json"), JSON.stringify({ finished: { id: "qa-finished", status: "finished", title: "Finished fixture" }, titled: { id: "qa-titled", title: "A titled fixture" }, fallback: { id: "qa-fallback", title: "" }, secondProject: "second-project" }, null, 2) + "\n");
}

async function launch(root: string, projectDir: string, home: string, config: string, data: string, scratch: string, port: number, model?: BuiltModel) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowedEnv) if (process.env[key] !== undefined) env[key] = process.env[key];
  Object.assign(env, { NODE_ENV: "production", PROJECT_DIR: projectDir, HOME: home, XDG_CONFIG_HOME: config, GRAPHVIEW_CONFIG_DIR: config, GRAPHVIEW_DATA_DIR: data, TMPDIR: scratch, PORT: String(port), GRAPHVIEW_E2E: "1", GV_TEST_HOST_ISOLATION: "1" });
  if (model) env.GRAPHVIEW_E2E_MODEL = defaultModelRef(model);
  const child = spawn(process.execPath, [join(appRoot, "src/server/index.ts")], { cwd: appRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Fixture server exited (${child.exitCode}):\n${output}`);
    const hit = output.match(/GRAPHVIEW_READY (\{[^\n]+\})/);
    if (hit) {
      const ready = JSON.parse(hit[1]!) as { url: string; port: number };
      return { child, url: ready.url, port: ready.port };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill("SIGTERM");
  throw new Error(`Timed out waiting for fixture server ready JSON:\n${output}`);
}
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 5_000))]);
  if (child.exitCode === null) { child.kill("SIGKILL"); await once(child, "exit").catch(() => {}); }
}
