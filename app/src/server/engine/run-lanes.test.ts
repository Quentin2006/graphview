// Lane/container engine tests: chain, parallel and diamond graphs; exec routing; host nodes;
// engine-owned auto-commit; file-tool confinement; Podman blocking; port-in-use recreate.
// All Podman calls go through the injectable fake runner: no real container is needed.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { resetTestFakePodman, testFakePodman } from "./run.ts";
import { resetPodmanCache } from "./podman.ts";
import { setNodeFileRoots, ConfineError, resolveInRoots } from "./confined.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

function git(args: string[], cwd = dir): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

function initRepo(graph: Graph): void {
  dir = mkdtempSync(join(tmpdir(), "gv-lanes-"));
  git(["init", "-b", "main", "-q"]);
  git(["config", "user.name", "Graphview Test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "initial\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "lanes", version: "1.0.0" }));
  git(["add", "-A"]);
  git(["commit", "-qm", "initial"]);
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify(graph, null, 2));
}

const node = (id: string, directive: string, outputs: string[], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: `Node ${id}`, prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files: outputs, summary: true }, review: false, ...extra,
});

async function setup(graph: Graph) {
  dataDir = mkdtempSync(join(tmpdir(), "gv-lanes-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GV_TEST_HOST_ISOLATION = "0";
  process.env.GV_TEST_FAKE_PODMAN = "1";
  resetTestFakePodman();
  resetPodmanCache();
  initRepo({ ...graph, defaultModel: "faux/faux-1" });
  const { models } = nodeModels();
  engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: { provider: "faux", modelId: "faux-1" } });
  return testFakePodman();
}

afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  for (const k of ["GV_TEST_HOST_ISOLATION", "GV_TEST_FAKE_PODMAN", "GRAPHVIEW_DATA_DIR"]) delete process.env[k];
});

const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;
const waitDone = (name: string) => until(`run ${name} done`, async () => {
  const v = await view(name);
  return v && ["done", "attention"].includes(v.status) ? v : null;
}, 60_000);

describe("lane engine", () => {
  it("a chain gets lane clones, node branches and an auto-commit on gv/<graph>/main", async () => {
    const fake = await setup({ name: "g", goal: "chain", version: 1, parallelCap: 2, edges: [{ from: "a", to: "b", label: "b" }],
      nodes: [node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]), node("b", "WRITE src/b.ts|B; SUBMIT", ["src/b.ts"])] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(Object.values(done.nodes).map((n) => n.status)).toEqual(["done", "done"]);
    // One lane, one container, two distinct per-node branches in the same clone.
    const lane = done.lanes![Object.keys(done.lanes!)[0]!]!;
    expect(done.lanes && Object.keys(done.lanes)).toHaveLength(1);
    expect(done.nodes.a.isolation).toBe("container");
    expect(done.nodes.a.lane).toBe(done.nodes.b.lane);
    expect(done.nodes.a.pr?.head).toBe("gv/g/n/a");
    expect(done.nodes.b.pr?.head).toBe("gv/g/n/b");
    expect(lane.dir).toContain(join("lanes"));
    expect(existsSync(join(lane.dir, ".git"))).toBe(true);
    expect(fake.containers.size).toBe(1);
    // Engine-owned commits land on the graph branch in the host repo.
    const branches = git(["branch", "--list"]);
    expect(branches).toContain("gv/g/main");
    expect(git(["log", "--oneline", "gv/g/main"])).toMatch(/Node b/);
    expect(git(["log", "--oneline", "gv/g/main"])).toMatch(/Node a/);
    expect(done.nodes.b.pr?.state).toBe("merged");
  }, 90_000);

  it("parallel nodes each get their own lane and container; diamonds share the converging lane", async () => {
    await setup({ name: "g", goal: "parallel", version: 1, parallelCap: 3,
      edges: [{ from: "root", to: "left", label: "left" }, { from: "root", to: "right", label: "right" }, { from: "left", to: "join", label: "join" }, { from: "right", to: "join", label: "join2" }],
      nodes: [
        node("root", "WRITE root.txt|root; SUBMIT", ["root.txt"]),
        node("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
        node("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
        node("join", "WRITE joined.txt|J; SUBMIT", ["joined.txt"]),
      ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(Object.values(done.nodes).map((n) => n.status)).toEqual(["done", "done", "done", "done"]);
    expect(Object.keys(done.lanes ?? {}).length).toBeGreaterThanOrEqual(3);
    expect(new Set(Object.values(done.nodes).map((n) => n.lane)).size).toBeGreaterThanOrEqual(3);
    expect(testFakePodman().containers.size).toBe(Object.keys(done.lanes ?? {}).length);
  }, 90_000);

  it("agent bash and the declared check run through podman exec; a host node uses the host shell", async () => {
    const fake = await setup({ name: "g", goal: "exec routing", version: 1, parallelCap: 2,
      edges: [{ from: "a", to: "h", label: "h" }],
      nodes: [
        node("a", "BASH git status; BASH echo hello; WRITE src/a.ts|A; SUBMIT", ["src/a.ts"], { output: { files: ["src/a.ts"], summary: true, check: "echo checked" } }),
        node("h", "BASH echo host; WRITE src/h.ts|H; SUBMIT", ["src/h.ts"], { isolation: "host" }),
      ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.h.status).toBe("done");
    expect(done.nodes.h.isolation).toBe("host");
    const cmds = fake.execs.map((e) => e.join(" "));
    // git is allowed inside a container; the check and the agent bash both go through exec.
    expect(cmds.some((c) => c.includes("git status"))).toBe(true);
    expect(cmds.some((c) => c.includes("echo hello"))).toBe(true);
    expect(cmds.some((c) => c.includes("echo checked"))).toBe(true);
    // The host node never enters the container.
    expect(cmds.some((c) => c.includes("echo host"))).toBe(false);
    const hostLane = done.lanes![Object.keys(done.lanes!).find((k) => done.lanes![k]!.isolation === "host")!]!;
    expect(existsSync(join(hostLane.dir, "src/h.ts"))).toBe(true);
  }, 90_000);

  it("file tools are confined to the clone plus mounts (realpath-checked)", async () => {
    await setup({ name: "g", goal: "confinement", version: 1, parallelCap: 1, edges: [], nodes: [
      node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]),
    ] });
    const done = await waitDoneForAfterSetup("g");
    const root = done.lanes![Object.keys(done.lanes!)[0]!]!.dir;
    setNodeFileRoots(42, { readRoots: [root, "/tmp"], writeRoots: [root] });
    await expect(resolveInRoots([root], "src/a.ts", false, root)).resolves.toBe(join(root, "src/a.ts"));
    await expect(resolveInRoots([root], "/etc/passwd", false, root)).rejects.toBeInstanceOf(ConfineError);
    await expect(resolveInRoots([root], "../secret", true, root)).rejects.toBeInstanceOf(ConfineError);
    await expect(resolveInRoots([root], "/tmp", false, root)).rejects.toBeInstanceOf(ConfineError);
    setNodeFileRoots(42, undefined);
  }, 90_000);

  it("Podman missing blocks a container run with setup instructions, not a host-only graph", async () => {
    process.env.GV_TEST_HOST_ISOLATION = "0";
    process.env.GV_TEST_FAKE_PODMAN = "missing";
    resetPodmanCache();
    initRepo({ name: "g", goal: "no podman", version: 1, parallelCap: 1, defaultModel: "faux/faux-1", edges: [],
      nodes: [node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"])] });
    dataDir = mkdtempSync(join(tmpdir(), "gv-lanes-data-"));
    process.env.GRAPHVIEW_DATA_DIR = dataDir;
    const { models } = nodeModels();
    engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: { provider: "faux", modelId: "faux-1" } });
    const blocked = await post("/api/graphs/g/run");
    expect(blocked.status).toBe(409);
    expect(blocked.body.errors[0]).toMatch(/Podman is not installed/);
    expect(blocked.body.errors[0]).toMatch(/sudo apt install podman/);

    // A host-only graph never checks Podman.
    initRepo({ name: "h", goal: "host only", version: 1, parallelCap: 1, defaultModel: "faux/faux-1", edges: [],
      nodes: [node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"], { isolation: "host" })] });
    await engine!.close();
    engine = undefined;
    engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: { provider: "faux", modelId: "faux-1" } });
    expect((await post("/api/graphs/h/run")).status).toBe(200);
    const done = await waitDone("h");
    expect(done.nodes.a.status).toBe("done");
  }, 90_000);

  it("reattaching a lane container that hits port-in-use recreates it and records a note", async () => {
    const fake = await setup({ name: "g", goal: "reattach", version: 1, parallelCap: 1, edges: [],
      nodes: [node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"])] });
    // Simulate a container that survived a restart but cannot reclaim its published port.
    fake.failNextRuns.push("port is already allocated");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.notes?.some((n) => n.includes("recreated lane container"))).toBe(true);
    expect(fake.calls.filter((c) => c[0] === "rm").length).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it("gitignores .graph/container.env when the file exists", async () => {
    await setup({ name: "g", goal: "env", version: 1, parallelCap: 1, edges: [],
      nodes: [node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"])] });
    writeFileSync(join(dir, ".graph", "container.env"), "SECRET=1\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await waitDone("g");
    expect(readFileSync(join(dir, ".graph", ".gitignore"), "utf8")).toContain("container.env");
  }, 90_000);

  it("resetting or finishing one graph keeps another graph's lane handles", async () => {
    // Both graphs use the same node id, so their lane ids can collide.
    const fake = await setup({ name: "g", goal: "first", version: 1, parallelCap: 1, edges: [],
      nodes: [node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"])] });
    mkdirSync(join(dir, ".graph", "other"), { recursive: true });
    writeFileSync(join(dir, ".graph", "other", "graph.json"), JSON.stringify({
      name: "other", goal: "second", version: 1, parallelCap: 1, edges: [], defaultModel: "faux/faux-1",
      nodes: [node("a", "WRITE src/o.ts|O; SUBMIT", ["src/o.ts"])],
    }, null, 2));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await waitDone("g");
    expect((await post("/api/graphs/other/run")).status).toBe(200);
    await waitDone("other");
    const otherContainers = [...fake.containers].filter(([, c]) => c.labels["graphview.graph"] === "other").map(([n]) => n);
    const gContainers = [...fake.containers].filter(([, c]) => c.labels["graphview.graph"] === "g").map(([n]) => n);
    expect(otherContainers).toHaveLength(1);
    expect(gContainers).toHaveLength(1);

    /** The other graph's handle is still cached: listing its containers needs no reattach (`container exists`). */
    const expectOtherHandleKept = async () => {
      const mark = fake.calls.length;
      const listed = await json("/api/graphs/other/containers");
      expect(listed.status).toBe(200);
      expect(listed.body.containers).toHaveLength(1);
      expect(fake.calls.slice(mark).filter((c) => c[0] === "container" && c[1] === "exists")).toEqual([]);
    };
    await expectOtherHandleKept();

    let mark = fake.calls.length;
    const reset = await post("/api/graphs/g/run/reset", { force: true });
    expect(reset.status).toBe(200);
    const resetCalls = fake.calls.slice(mark);
    expect(resetCalls.some((c) => c[0] === "rm" && c.includes(gContainers[0]!))).toBe(true);
    expect(resetCalls.some((c) => c.includes(otherContainers[0]!))).toBe(false);
    await expectOtherHandleKept();

    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await waitDone("g");
    mark = fake.calls.length;
    const finished = await post("/api/graphs/g/finish", { force: true });
    expect(finished.status).toBe(200);
    const finishCalls = fake.calls.slice(mark);
    expect(finishCalls.some((c) => c[0] === "rm" && c.includes(gContainers[0]!))).toBe(true);
    expect(finishCalls.some((c) => c.includes(otherContainers[0]!))).toBe(false);
    await expectOtherHandleKept();
  }, 120_000);
});

/** Helper for the confinement test: start the run and wait for it to finish. */
async function waitDoneForAfterSetup(name: string): Promise<LiveRunState> {
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  return waitDone(name);
}
