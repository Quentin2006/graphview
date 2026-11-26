// Phase 5: several projects, project-scoped routes, fork/archive and a cross-graph inbox.
// Faux node model + temp git repos, no network and no real credentials.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createApp } from "./app.ts";
import { readArchitect } from "./architect.ts";
import { createEngine, type Engine } from "./engine/engine.ts";
import { projectDataDir } from "./engine/paths.ts";
import { nodeModels } from "./testing/nodemodels.ts";
import type { Graph, GraphNode } from "../shared/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 40_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(40);
  }
}
const hashOf = (p: string) => createHash("sha256").update(p).digest("hex").slice(0, 16);
const node = (id: string, directive: string, files: string[]): GraphNode => ({
  id, title: id.toUpperCase(), prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files, summary: true }, checkpoint: false,
});
const graphOf = (name: string, nodes: GraphNode[], cap = 2): Graph =>
  ({ name, goal: `goal of ${name}`, version: 1, parallelCap: cap, nodes, edges: [] });

let dirs: string[] = [];
let dataDir: string;
let configDir: string;
let engines: Engine[] = [];
let app: ReturnType<typeof createApp>;
let models: ReturnType<typeof nodeModels>["models"];
let modelRef: { provider: string; modelId: string };
let openEngine: (p: string) => Promise<Engine>;

beforeEach(() => {
  dirs = [];
  engines = [];
  dataDir = mkdtempSync(join(tmpdir(), "gvp5-data-"));
  configDir = mkdtempSync(join(tmpdir(), "gvp5-config-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.HOME = configDir;
  const m = nodeModels();
  models = m.models;
  modelRef = m.model;
  openEngine = async (projectDir: string) => {
    const e = await createEngine({ projectDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    engines.push(e);
    return e;
  };
});

afterEach(async () => {
  for (const e of engines) await e.close().catch(() => {});
  await app?.close?.().catch(() => {});
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.GRAPHVIEW_CONFIG_DIR;
});

const git = (p: string, args: string[]) => execFileSync("git", args, { cwd: p, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function initProject(graphs: Graph[]): string {
  const p = mkdtempSync(join(tmpdir(), "gvp5-project-"));
  dirs.push(p);
  mkdirSync(join(p, ".graph"), { recursive: true });
  for (const g of graphs) {
    mkdirSync(join(p, ".graph", g.name), { recursive: true });
    writeFileSync(join(p, ".graph", g.name, "graph.json"), JSON.stringify({ ...g, defaultModel: `${modelRef.provider}/${modelRef.modelId}` }, null, 2) + "\n");
  }
  writeFileSync(join(p, "README.md"), "tiny project\n");
  git(p, ["init", "-q"]);
  git(p, ["config", "user.name", "Graphview Test"]);
  git(p, ["config", "user.email", "test@example.invalid"]);
  git(p, ["add", "."]);
  git(p, ["commit", "-q", "-m", "initial"]);
  return p;
}
const json = async (path: string, init?: RequestInit) => {
  const res = await app.request(path, init);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const scoped = (p: string, suffix: string) => `/api/projects/${hashOf(p)}${suffix}`;
const view = async (p: string, name: string) => (await json(scoped(p, `/graphs/${name}`))).body;
const liveOf = async (p: string, name: string) => (await view(p, name)).live;
const waitDone = (p: string, name: string, ms = 60_000) => until(`run ${name} to settle`, async () => {
  const v = await liveOf(p, name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
}, ms);

describe("Phase 5: two graphs in one project", () => {
  it("two graphs run side by side on separate branches, honour their own parallel caps and leave the project untouched", async () => {
    const one = graphOf("one", [
      node("a", "BASH sleep 2; WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
      node("b", "BASH sleep 2; WRITE src/b.ts|b; SUBMIT", ["src/b.ts"]),
    ], 1);
    const two = graphOf("two", [
      node("c", "BASH sleep 2; WRITE src/c.ts|c; SUBMIT", ["src/c.ts"]),
      node("d", "BASH sleep 2; WRITE src/d.ts|d; SUBMIT", ["src/d.ts"]),
    ], 2);
    const p = initProject([one, two]);
    app = createApp({ projectDir: p, openEngine, defaultModel: modelRef });
    const head = git(p, ["rev-parse", "HEAD"]);

    expect((await post(scoped(p, "/graphs/one/run"))).status).toBe(200);
    expect((await post(scoped(p, "/graphs/two/run"))).status).toBe(200);

    const maxOne = { n: 0 };
    const maxTwo = { n: 0 };
    await until("both graphs running at once", async () => {
      const [v1, v2] = await Promise.all([liveOf(p, "one"), liveOf(p, "two")]);
      if (!v1 || !v2) return false;
      const r1 = Object.values(v1.nodes as Record<string, { status: string }>).filter((n) => n.status === "running").length;
      const r2 = Object.values(v2.nodes as Record<string, { status: string }>).filter((n) => n.status === "running").length;
      maxOne.n = Math.max(maxOne.n, r1);
      maxTwo.n = Math.max(maxTwo.n, r2);
      return r1 > 0 && r2 > 0 && maxTwo.n === 2 ? true : undefined;
    }, 20_000);
    expect(maxOne.n).toBe(1); // graph "one" cap=1, never two at once
    expect(maxTwo.n).toBe(2); // graph "two" cap=2, two nodes really overlap

    await Promise.all([waitDone(p, "one"), waitDone(p, "two")]);
    const logOne = git(p, ["log", "--format=%s", "graph/one"]);
    const logTwo = git(p, ["log", "--format=%s", "graph/two"]);
    expect(logOne).toContain("graphview: A");
    expect(logOne).toContain("graphview: B");
    expect(logOne).not.toContain("graphview: C");
    expect(logTwo).toContain("graphview: C");
    expect(logTwo).toContain("graphview: D");
    expect(logTwo).not.toContain("graphview: A");
    expect(() => git(p, ["show", "graph/one:src/c.ts"])).toThrow();
    expect(() => git(p, ["show", "graph/two:src/a.ts"])).toThrow();
    expect(git(p, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(p, ["status", "--porcelain"])).toBe("");
  }, 90_000);
});

describe("Phase 5: projects", () => {
  it("opens two projects at once with separate databases and lists them on the home screen", async () => {
    const a = initProject([graphOf("ga", [node("a", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])])]);
    const b = initProject([graphOf("gb", [node("b", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"])])]);
    app = createApp({ projectDir: a, openEngine, defaultModel: modelRef });

    const added = await post("/api/projects", { path: b });
    expect(added.status).toBe(201);
    expect(added.body.id).toBe(hashOf(b));
    expect(JSON.parse(readFileSync(join(configDir, "projects.json"), "utf8"))).toEqual([b]);

    const home = (await json("/api/projects")).body;
    expect(home.map((p: any) => p.id)).toEqual([hashOf(a), hashOf(b)]);
    expect(home.map((p: any) => p.name)).toEqual([basename(a), basename(b)]);
    expect(home[0].graphs[0]).toMatchObject({ name: "ga", goal: "goal of ga", status: "draft", needYou: 0 });
    expect(home[0].graphs[0].invalid).toBeUndefined();
    expect(home[0].graphs[0].counts).toMatchObject({ waiting: 1 });
    expect(typeof home[0].graphs[0].lastActivity).toBe("string");
    expect((await json(scoped(b, "/graphs"))).body.map((g: any) => g.name)).toEqual(["gb"]);
    expect((await json(scoped(a, "/graphs"))).body.map((g: any) => g.name)).toEqual(["ga"]);

    const dbs = readdirSync(dataDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    expect(dbs.map((d) => d.name).sort()).toEqual([hashOf(a), hashOf(b)].sort());
    for (const d of dbs) expect(existsSync(join(dataDir, d.name, "graphview.sqlite"))).toBe(true);

    // Legacy unscoped routes still address the default (first) project.
    expect((await json("/api/graphs")).body.map((g: any) => g.name)).toEqual(["ga"]);
    expect((await json("/api/graphs/ga")).body.graph.name).toBe("ga");
    expect((await post("/api/graphs/ga/run")).status).toBe(200);
  }, 60_000);

  it("archive refuses while running, hides a graph from the default list and unarchive restores it outside the repo", async () => {
    const p = initProject([graphOf("g", [node("a", "BASH sleep 2; WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])])]);
    app = createApp({ projectDir: p, openEngine, defaultModel: modelRef });

    const running = await post(scoped(p, "/graphs/g/run"));
    expect(running.status).toBe(200);
    const refused = await post(scoped(p, "/graphs/g/archive"));
    expect(refused.status).toBe(409);
    expect(refused.body.errors.join(" ")).toMatch(/running/);
    await waitDone(p, "g");

    const archivedFile = join(projectDataDir(p), "archived.json");
    expect((await post(scoped(p, "/graphs/g/archive"))).status).toBe(200);
    expect((await json(scoped(p, "/graphs"))).body).toEqual([]);
    const withArchived = (await json(scoped(p, "/graphs?archived=1"))).body;
    expect(withArchived).toHaveLength(1);
    expect(withArchived[0].archived).toBe(true);
    expect(existsSync(archivedFile)).toBe(true);
    expect(existsSync(join(p, "archived.json"))).toBe(false);
    expect((await json("/api/projects")).body[0].graphs).toEqual([]);
    expect((await post(scoped(p, "/graphs/g/unarchive"))).status).toBe(200);
    expect((await json(scoped(p, "/graphs"))).body.map((g: any) => g.name)).toEqual(["g"]);
    expect(JSON.parse(readFileSync(archivedFile, "utf8")).archived).toEqual([]);
  }, 60_000);

  it("rejects non-directory, missing and protected registry paths and stores valid ones absolute", async () => {
    const p = initProject([]);
    app = createApp({ projectDir: p, openEngine, defaultModel: modelRef });
    const file = join(configDir, "a-file.txt");
    writeFileSync(file, "x");
    mkdirSync(join(configDir, ".pi"));
    const bad = ["/no/such/graphview/project", file, configDir, join(configDir, ".pi")];
    for (const path of bad) {
      const res = await post("/api/projects", { path });
      expect([path, res.status]).toEqual([path, 400]);
      expect(res.body.errors.join(" ")).toMatch(/path/);
    }
    const ok = await post("/api/projects", { path: p });
    expect(ok.status).toBe(409); // the default project is already open
    const other = mkdtempSync(join(tmpdir(), "gvp5-added-"));
    dirs.push(other);
    const added = await post("/api/projects", { path: other });
    expect(added.status).toBe(201);
    expect(added.body.path).toBe(other);
    expect(JSON.parse(readFileSync(join(configDir, "projects.json"), "utf8"))).toEqual([other]);
  });
});

describe("Phase 5: fork", () => {
  it("forks a graph as a draft with a fresh Architect summary and no run state", async () => {
    const src = graphOf("source", [node("a", "BASH sleep 0.1; WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])]);
    const p = initProject([src]);
    app = createApp({ projectDir: p, openEngine, defaultModel: modelRef });
    expect((await post(scoped(p, "/graphs/source/run"))).status).toBe(200);
    await waitDone(p, "source");

    const forked = await post(scoped(p, "/graphs/source/fork"), { name: "copy" });
    expect(forked.status).toBe(201);
    const data = await view(p, "copy");
    expect(data.draft).toBe(true);
    expect(data.live).toBeFalsy();
    expect(data.graph.name).toBe("copy");
    expect(data.graph.nodes.map((n: any) => n.id)).toEqual(["a"]);
    expect(data.graph.goal).toBe("goal of source");
    expect(existsSync(join(p, ".graph/copy/runstate.json"))).toBe(false);
    const meta = await readArchitect(p, "copy");
    expect(meta?.goal).toMatch(/source/);
    const items = (await engines[0]!.items(meta!.conversationId)).items;
    expect(items.some((i: any) => i.kind === "user" && /source/.test(i.text) && /goal of source/.test(i.text))).toBe(true);
    expect((await post(scoped(p, "/graphs/source/fork"), { name: "copy" })).status).toBe(409);
    expect((await view(p, "source")).live.status).toBe("done"); // source untouched
  }, 60_000);
});

describe("Phase 5: cross-graph inbox", () => {
  it("lists needs-you items from both projects with the right project ▸ graph and navigates by id", async () => {
    const a = initProject([graphOf("ga", [node("ask-a", "ASK which color?; WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])])]);
    const b = initProject([graphOf("gb", [node("ask-b", "ASK which shape?; WRITE src/b.ts|b; SUBMIT", ["src/b.ts"])])]);
    app = createApp({ projectDir: a, openEngine, defaultModel: modelRef });
    await post("/api/projects", { path: b });

    await post(scoped(a, "/graphs/ga/run"));
    await post(scoped(b, "/graphs/gb/run"));
    const items = await until("two cross-graph inbox items", async () => {
      const all = (await json("/api/inbox/all")).body;
      return all.length === 2 ? all : null;
    }, 30_000);
    expect(items.map((i: any) => `${i.project} ▸ ${i.graph}`).sort())
      .toEqual([`${basename(a)} ▸ ga`, `${basename(b)} ▸ gb`].sort());
    expect(items.map((i: any) => i.kind)).toEqual(["question", "question"]);
    expect(items.every((i: any) => i.projectId && i.node)).toBe(true);
    // Each item carries the id the UI needs to navigate straight to its graph.
    for (const i of items) {
      const r = await json(`/api/projects/${i.projectId}/graphs/${i.graph}`);
      expect(r.status).toBe(200);
      expect(r.body.graph.name).toBe(i.graph);
    }
  }, 90_000);
});
