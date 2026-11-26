// Review fixes: lazy-open race, path validation, archive/run mutex, repository git lock, poll cache.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { createEngine, type Engine } from "./engine/engine.ts";
import { repoGitStats, resetRepoGitStats, withRepoGit } from "./engine/run.ts";
import { nodeModels } from "./testing/nodemodels.ts";
import type { Graph, GraphNode } from "../shared/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(30);
  }
}
const hashOf = (p: string) => createHash("sha256").update(p).digest("hex").slice(0, 16);
const graphOf = (name: string, nodes: GraphNode[] = []): Graph =>
  ({ name, goal: `goal of ${name}`, version: 1, parallelCap: 2, nodes, edges: [] });
const node = (id: string, directive: string, files: string[]): GraphNode => ({
  id, title: id.toUpperCase(), prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files, summary: true }, checkpoint: false,
});

let home: string;
let dataDir: string;
let configDir: string;
let engines: Engine[];
let app: ReturnType<typeof createApp>;
let modelRef: { provider: string; modelId: string };
let models: ReturnType<typeof nodeModels>["models"];
let opens = 0;
let openEngine: (p: string) => Promise<Engine>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "gvrev-home-"));
  configDir = join(home, ".config", "graphview");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(home, ".pi"), { recursive: true });
  dataDir = mkdtempSync(join(tmpdir(), "gvrev-data-"));
  process.env.HOME = home;
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  engines = [];
  opens = 0;
  const m = nodeModels();
  models = m.models;
  modelRef = m.model;
  openEngine = async (projectDir: string) => {
    opens++;
    const e = await createEngine({ projectDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    engines.push(e);
    return e;
  };
});
afterEach(async () => {
  for (const e of engines) await e.close().catch(() => {});
  await app?.close?.().catch(() => {});
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.HOME;
});

const git = (p: string, args: string[]) => execFileSync("git", args, { cwd: p, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function initProject(graphs: Graph[]): string {
  const p = mkdtempSync(join(tmpdir(), "gvrev-project-"));
  mkdirSync(join(p, ".graph"), { recursive: true });
  for (const g of graphs) {
    mkdirSync(join(p, ".graph", g.name), { recursive: true });
    writeFileSync(join(p, ".graph", g.name, "graph.json"), JSON.stringify({ ...g, defaultModel: `${modelRef.provider}/${modelRef.modelId}` }, null, 2) + "\n");
  }
  writeFileSync(join(p, "README.md"), "tiny\n");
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
const scopedId = (id: string, suffix: string) => `/api/projects/${id}${suffix}`;

describe("review P1: lazy project open", () => {
  it("ten concurrent first requests for one unopened project all succeed and open exactly one engine", async () => {
    const a = initProject([graphOf("ga")]);
    const b = initProject([graphOf("gb")]);
    app = createApp({ projectDir: a, openEngine, defaultModel: modelRef });
    expect((await post("/api/projects", { path: b })).status).toBe(201);

    const results = await Promise.all(Array.from({ length: 10 }, () =>
      post(scopedId(hashOf(b), "/graphs/gb/run"))));
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(opens).toBe(1);
    expect(engines).toHaveLength(1);
  }, 60_000);
});

describe("review P1: project path validation", () => {
  it("rejects the filesystem root, home, its config parent, symlinks to ~/.pi and to home, and accepts a plain temp dir", async () => {
    const a = initProject([]);
    app = createApp({ projectDir: a, openEngine, defaultModel: modelRef });
    const toPi = join(configDir, "link-pi");
    const toHome = join(configDir, "link-home");
    symlinkSync(join(home, ".pi"), toPi);
    symlinkSync(home, toHome);
    const bad = ["/", home, join(home, ".config"), toPi, toHome];
    for (const path of bad) {
      const res = await post("/api/projects", { path });
      expect([path, res.status]).toEqual([path, 400]);
    }
    const temp = mkdtempSync(join(tmpdir(), "gvrev-ok-"));
    expect((await post("/api/projects", { path: temp })).status).toBe(201);
  });
});

describe("review P1: archive/run mutex", () => {
  it("refuses to run an archived graph with 409", async () => {
    const g = graphOf("g", [node("a", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])]);
    const p = initProject([g]);
    app = createApp({ projectDir: p, openEngine, defaultModel: modelRef });
    expect((await post("/api/graphs/g/archive")).status).toBe(200);
    const run = await post("/api/graphs/g/run");
    expect(run.status).toBe(409);
    expect(run.body.errors.join(" ")).toMatch(/archived/);
  });

  it("concurrent archive and run leave exactly one winner and a consistent graph state", async () => {
    const g = graphOf("g", [node("a", "BASH sleep 3; WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])]);
    const p = initProject([g]);
    app = createApp({ projectDir: p, openEngine, defaultModel: modelRef });
    const [a, r] = await Promise.all([post("/api/graphs/g/archive"), post("/api/graphs/g/run")]);
    expect([a.status, r.status].sort()).toEqual([200, 409]);
    const cards = (await json("/api/graphs?archived=1")).body;
    const card = cards.find((x: any) => x.name === "g");
    if (a.status === 200) {
      expect(r.body.errors.join(" ")).toMatch(/archived/);
      expect(card.archived).toBe(true);
      expect(card.status).toBe("draft");
    } else {
      expect(a.body.errors.join(" ")).toMatch(/running/);
      expect(card.archived).toBe(false);
      await until("the run to finish", async () => {
        const v = (await json("/api/graphs/g")).body.live;
        return v?.status === "done" ? v : null;
      }, 20_000);
    }
  }, 60_000);
});

describe("review P1: repository git lock", () => {
  it("two graphs starting and finishing nodes together never overlap repository git ops (max 1)", async () => {
    const one = graphOf("one", [node("a", "BASH sleep 0.4; WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
      node("b", "BASH sleep 0.4; WRITE src/b.ts|b; SUBMIT", ["src/b.ts"])]);
    const two = graphOf("two", [node("c", "BASH sleep 0.4; WRITE src/c.ts|c; SUBMIT", ["src/c.ts"]),
      node("d", "BASH sleep 0.4; WRITE src/d.ts|d; SUBMIT", ["src/d.ts"])]);
    const p = initProject([one, two]);
    app = createApp({ projectDir: p, openEngine, defaultModel: modelRef });
    resetRepoGitStats(p);
    expect((await post("/api/graphs/one/run")).status).toBe(200);
    expect((await post("/api/graphs/two/run")).status).toBe(200);
    await until("both runs to finish", async () => {
      const [v1, v2] = await Promise.all([json("/api/graphs/one"), json("/api/graphs/two")]);
      return v1.body.live?.status === "done" && v2.body.live?.status === "done" ? true : null;
    }, 30_000);
    expect(repoGitStats(p).max).toBe(1);
    expect(repoGitStats(p).active).toBe(0);
  }, 60_000);

  it("same-named graphs in two different projects do not block each other's repository git ops", async () => {
    const a = initProject([graphOf("same")]);
    const b = initProject([graphOf("same")]);
    let entered = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const wait = async (dir: string) => withRepoGit(dir, async () => { entered++; await gate; });
    const both = Promise.all([wait(a), wait(b)]);
    try {
      await until("both projects to enter their own repo lock", () => entered === 2, 3000);
    } finally {
      release();
    }
    expect(entered).toBe(2);
    await both;
  });
});

describe("review P2: polling endpoint and cached run views", () => {
  it("one poll endpoint returns projects and cross-graph inbox, and repeated polls reuse a cached run view", async () => {
    const p = initProject([graphOf("g", [node("a", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])])]);
    app = createApp({ projectDir: p, openEngine, defaultModel: modelRef });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("the run to finish", async () => {
      const v = (await json("/api/graphs/g")).body.live;
      return v?.status === "done" ? v : null;
    }, 20_000);

    const eng = engines[0]!;
    const original = eng.run.runView.bind(eng.run);
    let calls = 0;
    eng.run.runView = async (name: string) => { calls++; return original(name); };
    const poll = await json("/api/poll");
    expect(poll.status).toBe(200);
    expect(Array.isArray(poll.body.projects)).toBe(true);
    expect(Array.isArray(poll.body.inbox)).toBe(true);
    for (let i = 0; i < 4; i++) expect((await json("/api/poll")).status).toBe(200);
    expect(calls).toBe(0); // already cached by the earlier GET, no recomputation per poll
  }, 60_000);
});
