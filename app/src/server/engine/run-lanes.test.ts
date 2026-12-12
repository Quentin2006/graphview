// Lane/container engine tests: chain, parallel and diamond graphs; exec routing; host nodes;
// engine-owned auto-commit; file-tool confinement; Podman blocking; port-in-use recreate.
// All Podman calls go through the injectable fake runner: no real container is needed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { setRunSettings } from "./settings.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { resetTestFakePodman, RunDoc, testFakePodman } from "./run.ts";
import * as gitflow from "./gitflow.ts";
import { dockerfileHash, resetPodmanCache } from "./podman.ts";
import { projectDataDir } from "./paths.ts";
import { forgetSecretValues, setSecret } from "./secrets.ts";
import { getNodeFileRoots, setNodeFileRoots, ConfineError, resolveInRoots } from "./confined.ts";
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

function initRepo(graph: Graph | ((dir: string) => Graph)): void {
  dir = mkdtempSync(join(tmpdir(), "gv-lanes-"));
  git(["init", "-b", "main", "-q"]);
  git(["config", "user.name", "Graphview Test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "initial\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "lanes", version: "1.0.0" }));
  git(["add", "-A"]);
  git(["commit", "-qm", "initial"]);
  const g = typeof graph === "function" ? graph(dir) : graph;
  mkdirSync(join(dir, ".graph", g.name), { recursive: true });
  writeFileSync(join(dir, ".graph", g.name, "graph.json"), JSON.stringify(g, null, 2));
}

const node = (id: string, directive: string, outputs: string[], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: `Node ${id}`, prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files: outputs, summary: true }, ...extra,
});

async function setup(graph: Graph | ((dir: string) => Graph), opts: { symlinkedProject?: boolean } = {}) {
  dataDir = mkdtempSync(join(tmpdir(), "gv-lanes-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GV_TEST_HOST_ISOLATION = "0";
  process.env.GV_TEST_FAKE_PODMAN = "1";
  resetTestFakePodman();
  resetPodmanCache();
  initRepo((d) => ({ ...(typeof graph === "function" ? graph(d) : graph), defaultModel: "faux/faux-1" }));
  // A symlinked project dir: the refs path cited/mounted must still be the canonical one.
  const projectDir = opts.symlinkedProject
    ? (() => { const link = join(mkdtempSync(join(tmpdir(), "gv-lanes-link-")), "project"); symlinkSync(dir, link); return link; })()
    : dir;
  const { models } = nodeModels();
  engine = await createEngine({ projectDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir, engine, defaultModel: { provider: "faux", modelId: "faux-1" } });
  return testFakePodman();
}

afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  forgetSecretValues();
  vi.restoreAllMocks();
  for (const k of ["GV_TEST_HOST_ISOLATION", "GV_TEST_FAKE_PODMAN", "GV_TEST_RETRY_HOLD_MS", "GRAPHVIEW_DATA_DIR"]) delete process.env[k];
});

const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;
const waitDone = (name: string, timeout = 60_000) => until(`run ${name} done`, async () => {
  const v = await view(name);
  return v && ["done", "attention"].includes(v.status) ? v : null;
}, timeout);

/** Read or rewrite a run doc while no engine owns the data dir. */
async function withStoredRun<T>(fn: (harness: Harness) => Promise<T>): Promise<T> {
  const { models } = nodeModels();
  const storage = await openNodeSqliteStorage(join(projectDataDir(dir), "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try { return await fn(harness); }
  finally { await harness.close(BACKGROUND_CONTEXT); await storage.close(BACKGROUND_CONTEXT).catch(() => {}); }
}
const storedRun = (name: string) => withStoredRun((harness) => harness.snapshot(RunDoc, name, BACKGROUND_CONTEXT));
const editStoredRun = (name: string, mutate: (doc: any) => void) => withStoredRun(async (harness) => {
  await harness.commit(async (tx) => { mutate(await tx.doc(RunDoc, name, name)); }, BACKGROUND_CONTEXT);
});

describe("continue seeding", () => {
  it("merges every seed tip into the graph branch, so parallel sibling work is kept", async () => {
    await setup({ name: "child", goal: "continue", version: 1, edges: [], nodes: [
      node("x", "SUBMIT", ["x.txt"]), node("y", "SUBMIT", ["y.txt"]),
    ] });
    // Two divergent accepted tips, as parallel branches of a source run leave them.
    writeFileSync(join(dir, "x.txt"), "x\n");
    git(["add", "-A"]); git(["commit", "-qm", "x"]);
    const xTip = git(["rev-parse", "HEAD"]);
    git(["checkout", "-q", "-b", "side", "HEAD~1"]);
    writeFileSync(join(dir, "y.txt"), "y\n");
    git(["add", "-A"]); git(["commit", "-qm", "y"]);
    const yTip = git(["rev-parse", "HEAD"]);
    git(["checkout", "-q", "main"]);
    const seeded = await engine!.run.seedRecords("child", [
      { node: "x", summary: "x", outputFiles: ["x.txt"], route: null, routeReason: null, sha: xTip, defHash: "h" },
      { node: "y", summary: "y", outputFiles: ["y.txt"], route: null, routeReason: null, sha: yTip, defHash: "h" },
    ], { parent: { graph: "source", runId: "run-1" } });
    expect(seeded).toEqual({ ok: true });
    // Both tips are ancestors of gv/child/main, not only the last topological seed.
    for (const tip of [xTip, yTip]) expect(() => git(["merge-base", "--is-ancestor", tip, "gv/child/main"])).not.toThrow();
    expect(git(["ls-tree", "--name-only", "gv/child/main"]).split("\n")).toEqual(expect.arrayContaining(["x.txt", "y.txt"]));
    expect((await storedRun("child"))!.nodes.x).toMatchObject({ status: "done", origin: { kind: "continued", graph: "source", node: "x", sha: xTip } });
    expect(git(["branch", "--list", "gv/child/seed/*"]).split("\n").filter(Boolean)).toHaveLength(2);
  }, 60_000);

  it("leaves no seed refs behind when the graph branch cannot be seeded", async () => {
    await setup({ name: "child", goal: "continue", version: 1, edges: [], nodes: [
      node("x", "SUBMIT", ["x.txt"]), node("y", "SUBMIT", ["y.txt"]),
    ] });
    // Two tips that edit the same file differently: merging both into gv/child/main conflicts.
    writeFileSync(join(dir, "shared.txt"), "one\n");
    git(["add", "-A"]); git(["commit", "-qm", "x"]);
    const xTip = git(["rev-parse", "HEAD"]);
    git(["checkout", "-q", "-b", "side", "HEAD~1"]);
    writeFileSync(join(dir, "shared.txt"), "two\n");
    git(["add", "-A"]); git(["commit", "-qm", "y"]);
    const yTip = git(["rev-parse", "HEAD"]);
    git(["checkout", "-q", "main"]);
    const failed = await engine!.run.seedRecords("child", [
      { node: "x", summary: null, outputFiles: null, route: null, routeReason: null, sha: xTip, defHash: "h" },
      { node: "y", summary: null, outputFiles: null, route: null, routeReason: null, sha: yTip, defHash: "h" },
    ], { parent: { graph: "source", runId: "run-1" } });
    expect(failed).toMatchObject({ ok: false });
    // A later graph with the same name must not inherit the seed refs (or the graph branch) of the failure.
    expect(git(["branch", "--list", "gv/child/*"])).toBe("");
    // Nor a half-seeded run doc pointing at refs that were discarded.
    expect(await storedRun("child")).toBeUndefined();
  }, 60_000);
});

describe("lane engine", () => {
  it("downgrades a seeded descendant when an ancestor's output contract no longer covers it", async () => {
    await setup({ name: "g", goal: "downgrade", version: 1, edges: [{ from: "a", to: "b", label: "b" }], nodes: [
      node("a", "SUBMIT", ["a/**"]), node("b", "SUBMIT", ["b/**"]),
    ] });
    const tip = git(["rev-parse", "HEAD"]);
    expect(await engine!.run.seedRecords("g", [
      { node: "a", summary: "a", outputFiles: ["a/one.txt"], route: null, routeReason: null, sha: tip, defHash: "h" },
      { node: "b", summary: "b", outputFiles: ["b/two.txt"], route: null, routeReason: null, sha: tip, defHash: "h" },
    ], { parent: { graph: "source", runId: "run-1" } })).toEqual({ ok: true });
    // a's declared outputs shrink to a/only/**: its seeded file no longer fits, so b must not stay done.
    const graphPath = join(dir, ".graph", "g", "graph.json");
    const g = JSON.parse(readFileSync(graphPath, "utf8")) as Graph;
    g.nodes = g.nodes.map((n) => n.id === "a" ? { ...n, output: { files: ["a/only/**"], summary: true } } : n);
    writeFileSync(graphPath, JSON.stringify(g, null, 2));
    await engine!.run.syncGraph("g");
    const doc = (await storedRun("g"))!;
    expect(doc.nodes.a).toMatchObject({ status: "waiting", origin: null });
    expect(doc.nodes.b).toMatchObject({ status: "waiting", origin: null });
  }, 60_000);

  it("downgrades a seeded descendant listed before its ancestor", async () => {
    // Author order [b, a] with edge a -> b: one pass would see b first and leave it done.
    await setup({ name: "g", goal: "downgrade-order", version: 1, edges: [{ from: "a", to: "b", label: "b" }], nodes: [
      node("b", "SUBMIT", ["b/**"]), node("a", "SUBMIT", ["a/**"]),
    ] });
    const tip = git(["rev-parse", "HEAD"]);
    expect(await engine!.run.seedRecords("g", [
      { node: "a", summary: "a", outputFiles: ["a/one.txt"], route: null, routeReason: null, sha: tip, defHash: "h" },
      { node: "b", summary: "b", outputFiles: ["b/two.txt"], route: null, routeReason: null, sha: tip, defHash: "h" },
    ], { parent: { graph: "source", runId: "run-1" } })).toEqual({ ok: true });
    const graphPath = join(dir, ".graph", "g", "graph.json");
    const g = JSON.parse(readFileSync(graphPath, "utf8")) as Graph;
    g.nodes = g.nodes.map((n) => n.id === "a" ? { ...n, output: { files: ["a/only/**"], summary: true } } : n);
    writeFileSync(graphPath, JSON.stringify(g, null, 2));
    await engine!.run.syncGraph("g");
    const doc = (await storedRun("g"))!;
    expect(doc.nodes.a).toMatchObject({ status: "waiting", origin: null });
    expect(doc.nodes.b).toMatchObject({ status: "waiting", origin: null });
  }, 60_000);

  it("a chain gets lane clones, a shared lane branch and an auto-commit on gv/<graph>/main", async () => {
    const fake = await setup({ name: "g", goal: "chain", version: 1,  edges: [{ from: "a", to: "b", label: "b" }],
      nodes: [node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]), node("b", "WRITE src/b.ts|B; SUBMIT", ["src/b.ts"])] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(Object.values(done.nodes).map((n) => n.status)).toEqual(["done", "done"]);
    // One lane, one container, two distinct per-a shared lane branch in the same clone.
    const lane = done.lanes![Object.keys(done.lanes!)[0]!]!;
    expect(done.lanes && Object.keys(done.lanes)).toHaveLength(1);
    expect(done.nodes.a.isolation).toBe("container");
    expect(done.nodes.a.lane).toBe(done.nodes.b.lane);
    expect(lane.dir).toContain(join("lanes"));
    expect(existsSync(join(lane.dir, ".git"))).toBe(true);
    expect(fake.containers.size).toBe(1);
    expect(git(["branch", "--show-current"], lane.dir)).toBe("gv/g/l/a");
    expect(git(["branch", "--list", "gv/g/l/*"])).toBe("gv/g/l/a");
    // Engine-owned commits land on the graph branch in the host repo.
    const branches = git(["branch", "--list"]);
    expect(branches).toContain("gv/g/main");
    expect(git(["log", "--oneline", "gv/g/main"])).toMatch(/g\/b/);
    expect(git(["log", "--oneline", "gv/g/main"])).toMatch(/g\/a/);
    // Each accepted node's tree is preserved under refs/graphview/runs/<graph>/<runId>/<node>.
    expect(done.runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    for (const id of ["a", "b"]) {
      const ref = `refs/graphview/runs/g/${done.runId}/${id}`;
      expect(git(["rev-parse", "--verify", ref])).toMatch(/^[0-9a-f]{40}$/);
      expect(() => git(["merge-base", "--is-ancestor", ref, "gv/g/main"])).not.toThrow();
    }
    // Finish keeps them (they sit outside the cleanup prefixes); deleting the graph prunes them.
    expect((await post("/api/graphs/g/finish", { force: true })).status).toBe(200);
    expect(git(["for-each-ref", "--format=%(refname)", "refs/graphview/runs/g"])).toContain(`refs/graphview/runs/g/${done.runId}/a`);
    await engine!.run.forgetGraph("g");
    expect(git(["for-each-ref", "--format=%(refname)", "refs/graphview/runs/g"])).toBe("");
  }, 90_000);

  it("refills both slots when a node finishes during slow startup of another lane", async () => {
    setRunSettings({ parallelCap: 2 });
    let notifyClone!: () => void;
    let resumeClone!: () => void;
    const cloneStarted = new Promise<void>((resolve) => { notifyClone = resolve; });
    const cloneGate = new Promise<void>((resolve) => { resumeClone = resolve; });
    const gitRunner = gitflow.systemGitRunner;
    vi.spyOn(gitflow, "systemGitRunner").mockImplementation(async (args, cwd, env) => {
      if (args[0] === "clone" && args.at(-1)?.endsWith("/c")) {
        notifyClone();
        await cloneGate;
      }
      return gitRunner(args, cwd, env);
    });
    const names = ["a", "b", "c", "d"];
    const questions = async () => (await view("g"))?.inbox.filter((i) => i.kind === "question" && !i.resolved) ?? [];
    const answer = async (id: string) => {
      const item = (await questions()).find((i) => i.node === id)!;
      expect((await post(`/api/graphs/g/nodes/${id}/answer`, { taskId: item.taskId, text: "continue" })).status).toBe(200);
    };
    try {
      await setup({ name: "g", goal: "Refill slots during lane startup", version: 1, edges: [],
        nodes: names.map((id) => node(id, `ASK Continue ${id}?; WRITE ${id}.txt|done; SUBMIT`, [`${id}.txt`])) });
      expect((await post("/api/graphs/g/run")).status).toBe(200);
      await until("first two workers park", async () => (await questions()).length === 2, 3000);
      await answer("a");
      await Promise.race([cloneStarted, sleep(3000).then(() => { throw new Error("third lane did not start"); })]);
      await answer("b");
      await until("second worker finishes during clone", async () => (await view("g"))?.nodes.b?.status === "done", 3000);
      // Outlast the old 100 ms best-effort poke while the scheduler still holds its one-slot snapshot.
      await sleep(250);
      resumeClone();
      await until("both remaining workers park without any additional nudge", async () => (await questions()).length === 2, 3000);
      await Promise.all([answer("c"), answer("d")]);
      expect((await waitDone("g", 3000)).status).toBe("done");
    } finally {
      resumeClone();
    }
  }, 20_000);

  it("parallel nodes each get their own lane and container; diamonds share the converging lane", async () => {
    setRunSettings({ maxAttempts: 5, parallelCap: 3 });
    await setup({ name: "g", goal: "parallel", version: 1, 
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
    expect(new Set(Object.values(done.nodes).map((n) => n.lane)).size).toBe(4);
    const parent = git(["rev-parse", "gv/g/l/root"]);
    expect(git(["rev-parse", "gv/g/l/left^", "gv/g/l/right^"])).toBe(`${parent}\n${parent}`);
    for (const file of ["root.txt", "left.txt", "right.txt", "joined.txt"])
      expect(git(["ls-tree", "--name-only", "gv/g/main"])).toContain(file);
    expect(testFakePodman().containers.size).toBe(Object.keys(done.lanes ?? {}).length);
  }, 90_000);

  it("agent bash and the declared check run through podman exec; a host node uses the host shell", async () => {
    const fake = await setup({ name: "g", goal: "exec routing", version: 1, 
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

  it("gives a host-isolated node its declared secrets and layered env in bash", async () => {
    const A = "sk-test-EXAMPLE-host-555555";
    const LAYER = "sk-test-EXAMPLE-hostlayer-666666";
    await setup({ name: "g", goal: "host secrets", version: 1, edges: [], nodes: [
      node("h", `BASH echo "$A_ONLY"; BASH echo "$LAYER_ONLY"; BASH printf '%s\\n' "$A_ONLY" "$LAYER_ONLY" > observed.txt; WRITE h.txt|H; SUBMIT`, ["h.txt"], { isolation: "host", secrets: ["A_ONLY"] }),
    ] });
    writeFileSync(join(dir, ".env"), `LAYER_ONLY=${LAYER}\n`);
    setSecret(dir, "A_ONLY", A);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.h.status).toBe("done");
    // Host bash runs on the host with the same per-node env as container bash.
    expect(readFileSync(join(done.nodes.h.workspaceDir!, "observed.txt"), "utf8")).toBe(`${A}\n${LAYER}\n`);
    // Layered values are remembered too: echoing them into the transcript is redacted.
    const items = JSON.stringify((await engine!.items(done.nodes.h.conversationId!)).items);
    expect(items).not.toContain(A);
    expect(items).not.toContain(LAYER);
  }, 90_000);

  it("injects only a node's declared secrets and redacts their values from transcript and run view", async () => {
    const A = "sk-test-EXAMPLE-alpha-123456";
    const B = "sk-test-EXAMPLE-bravo-987654";
    // Layered files reach every node too, so their values must be redacted like declared secrets.
    const LAYER = "sk-test-EXAMPLE-layer-333333";
    const CONTAINER = "sk-test-EXAMPLE-container-444444";
    const fake = await setup({ name: "g", goal: "secrets", version: 1, edges: [], nodes: [
      node("a", `BASH echo ${A}; BASH echo ${LAYER}; BASH echo ${CONTAINER}; WRITE a.txt|A; SUBMIT`, ["a.txt"], {
        secrets: ["A_ONLY"], output: { files: ["a.txt"], summary: true, check: `echo ${A}` },
      }),
      node("b", `BASH echo ${B}; WRITE b.txt|B; SUBMIT`, ["b.txt"], { secrets: ["B_ONLY"] }),
    ] });
    writeFileSync(join(dir, ".env"), `LAYER_ONLY=${LAYER}\n`);
    writeFileSync(join(dir, ".graph", "container.env"), `CONTAINER_ONLY=${CONTAINER}\n`);
    setSecret(dir, "A_ONLY", A);
    setSecret(dir, "B_ONLY", B);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a).toMatchObject({ status: "done" });
    expect(done.nodes.b).toMatchObject({ status: "done" });
    // Each exec carries only its own node's secret, through a host env file (never the lane clone).
    const entry = (literal: string) => fake.execEnvFiles.find((e) => e.cmd.join(" ").includes(literal));
    const aEnv = entry(A)!;
    const bEnv = entry(B)!;
    expect(aEnv.content).toContain(`A_ONLY=${A}`);
    expect(aEnv.content).toContain(`LAYER_ONLY=${LAYER}`);
    expect(aEnv.content).not.toContain("B_ONLY");
    expect(bEnv.content).toContain(`B_ONLY=${B}`);
    expect(bEnv.content).not.toContain("A_ONLY");
    // A passing check whose command contains a secret still verifies: the stored command is redacted.
    expect(done.nodes.a.evidence?.verified).toBe(true);
    // The agent echoed the values into its transcript: every read is redacted.
    const aItems = JSON.stringify((await engine!.items(done.nodes.a.conversationId!)).items);
    for (const value of [A, LAYER, CONTAINER]) expect(aItems).not.toContain(value);
    expect(aItems).toContain("[redacted]");
    // Not just reads: the bash tool result was stored redacted (write-time hook), not as plaintext.
    const storedEntries = await withStoredRun(async (harness) => {
      const conv = await harness.conversation(done.nodes.a.conversationId! as never, BACKGROUND_CONTEXT);
      const page = await conv!.entries({} as any, 100, undefined, BACKGROUND_CONTEXT);
      return page.items as unknown[];
    });
    const bashResults = storedEntries.filter((e) => JSON.stringify(e).includes('"toolName":"bash"'));
    expect(bashResults.length).toBeGreaterThan(0);
    for (const e of bashResults) {
      for (const value of [A, LAYER, CONTAINER]) expect(JSON.stringify(e)).not.toContain(value);
      expect(JSON.stringify(e)).toContain("[redacted]");
    }
    const viewText = JSON.stringify(done);
    for (const value of [A, B, LAYER, CONTAINER]) expect(viewText).not.toContain(value);
    // The short-lived env file is gone after every exec.
    const envDir = join(dataDir, "node-env");
    expect(existsSync(envDir) ? readdirSync(envDir) : []).toEqual([]);
  }, 90_000);

  it("redacts a secret from a failed node's stored run record", async () => {
    const A = "sk-test-EXAMPLE-charlie-246810";
    const fake = await setup({ name: "g", goal: "secret failure", version: 1, edges: [], nodes: [
      node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"], {
        secrets: ["A_ONLY"],
        output: { files: ["a.txt"], summary: true, check: `echo ${A}; exit 1` },
      }),
    ] });
    setSecret(dir, "A_ONLY", A);
    // The fake runtime does not run a shell: fail the declared check so its command text (with A) is the failure.
    fake.failExec = (cmd) => cmd.join(" ").includes("exit 1");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.failure).toBeTruthy();
    expect(JSON.stringify(done)).not.toContain(A);
    // The run doc itself is stored redacted, not only the view.
    const stored = JSON.stringify(await storedRun("g"));
    expect(stored).not.toContain(A);
  }, 90_000);

  it("redacts a secret from a failed clean join's resolver conversation at rest", async () => {
    const A = "sk-test-EXAMPLE-join-888888";
    let checkFailed = false;
    const fake = await setup({ name: "g", goal: "join secret", version: 1,
      edges: [{ from: "root", to: "left", label: "left", fork: true }, { from: "root", to: "right", label: "right", fork: true },
        { from: "left", to: "join", label: "join" }, { from: "right", to: "join", label: "join2" }],
      nodes: [
        node("root", "WRITE root.txt|root; SUBMIT", ["root.txt"]),
        node("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
        node("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
        node("join", "WRITE joined.txt|J; SUBMIT", [], {
          kind: "join", join: { mode: "merge-all" },
          output: { files: [], summary: true, check: `echo ${A}; test -f joined.txt` },
        }),
      ] });
    setSecret(dir, "A_ONLY", A);
    // Fail the clean-join check once (its command text carries the secret); the resolver's re-check passes.
    fake.failExec = (cmd) => {
      if (checkFailed || !cmd.join(" ").includes(A)) return false;
      checkFailed = true;
      return true;
    };
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.join.status).toBe("done");
    expect(done.nodes.join.conversationId).not.toBeNull();
    const entries = await withStoredRun(async (harness) => {
      const conv = await harness.conversation(done.nodes.join.conversationId! as never, BACKGROUND_CONTEXT);
      const page = await conv!.entries({} as any, 100, undefined, BACKGROUND_CONTEXT);
      return page.items as unknown[];
    });
    expect(JSON.stringify(entries)).not.toContain(A);
  }, 90_000);

  it("redacts a secret from a clean join's delivery failure handed to the resolver", async () => {
    const A = "sk-test-EXAMPLE-deliver-121212";
    const realGit = gitflow.systemGitRunner;
    let failed = false;
    vi.spyOn(gitflow, "systemGitRunner").mockImplementation(async (args, cwd, env, opts) => {
      // Fail only the join lane's publish fetch (fetchToHost) once, with the secret in stderr:
      // that error reaches cleanJoinFinish as delivered.error, an unredacted return pre-fix.
      if (!failed && args[0] === "fetch" && args.includes("--atomic") && args.join(" ").includes("/l/join")) {
        failed = true;
        return { ok: false, code: 128, stdout: "", stderr: `fatal: cannot fetch ${A}` };
      }
      return realGit(args, cwd, env, opts);
    });
    const fake = await setup({ name: "g", goal: "join delivery secret", version: 1,
      edges: [{ from: "root", to: "left", label: "left", fork: true }, { from: "root", to: "right", label: "right", fork: true },
        { from: "left", to: "join", label: "join" }, { from: "right", to: "join", label: "join2" }],
      nodes: [
        node("root", "WRITE root.txt|root; SUBMIT", ["root.txt"]),
        node("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
        node("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
        node("join", "WRITE joined.txt|J; SUBMIT", [], {
          kind: "join", join: { mode: "merge-all" },
          output: { files: [], summary: true, check: "true" },
        }),
      ] });
    void fake;
    setSecret(dir, "A_ONLY", A);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(failed).toBe(true);
    expect(done.nodes.join.status).toBe("done");
    expect(done.nodes.join.conversationId).not.toBeNull();
    const entries = await withStoredRun(async (harness) => {
      const conv = await harness.conversation(done.nodes.join.conversationId! as never, BACKGROUND_CONTEXT);
      const page = await conv!.entries({} as any, 100, undefined, BACKGROUND_CONTEXT);
      return page.items as unknown[];
    });
    expect(JSON.stringify(entries)).not.toContain(A);
    expect(JSON.stringify(entries)).toContain("[redacted]");
  }, 90_000);

  it("redacts a held command and the stored last command at the write site", async () => {
    const A = "sk-test-EXAMPLE-held-777777";
    await setup({ name: "g", goal: "held secret", version: 1, edges: [], nodes: [
      node("h", `BASH false ${A}; BASH echo ${A} && rm -rf scratch; SUBMIT`, ["h.txt"], { isolation: "host" }),
    ] });
    setSecret(dir, "A_ONLY", A);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("held command", async () => (await view("g"))?.inbox.find((i) => i.node === "h" && i.kind === "held" && !i.resolved));
    // The stored doc, not only the redacted view, never carries the literal.
    const stored = (await storedRun("g"))!;
    expect(stored.nodes.h!.lastCommand).toBeTruthy();
    expect(stored.nodes.h!.lastCommand).not.toContain(A);
    expect(JSON.stringify(stored.inbox)).not.toContain(A);
  }, 90_000);

  it("redacts a secret from an Architect notice in the stored inbox", async () => {
    const A = "sk-test-EXAMPLE-notice-999999";
    await setup({ name: "g", goal: "notice secret", version: 1, edges: [], nodes: [
      node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
    ] });
    setSecret(dir, "A_ONLY", A);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("node a exists", async () => (await view("g"))?.nodes.a);
    expect(await engine!.run.notifyUser("g", "a", `heads up: ${A}`)).toMatchObject({ ok: true, node: "a" });
    // The stored doc, not only the redacted view/push, never carries the literal.
    const stored = (await storedRun("g"))!;
    const notice = stored.inbox.find((i) => i.reason === "architect-notice");
    expect(notice?.text).toBe("heads up: [redacted]");
    expect(JSON.stringify(stored.inbox)).not.toContain(A);
  }, 90_000);

  it("file tools are confined to the clone plus mounts (realpath-checked)", async () => {
    await setup({ name: "g", goal: "confinement", version: 1,  edges: [], nodes: [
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

  it("makes applied reference screenshots readable from a lane node and mounts them read-only", async () => {
    const fake = await setup({ name: "g", goal: "refs", version: 1, edges: [], nodes: [
      node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]),
    ] });
    const refs = join(dir, ".graph", "g", "refs");
    mkdirSync(refs, { recursive: true });
    writeFileSync(join(refs, "shot-1.png"), "screenshot bytes");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    const convId = done.nodes.a.conversationId!;
    const roots = getNodeFileRoots(convId)!;
    expect(roots.readRoots).toContain(refs);
    // The refs folder is read-only: it must never leak into the write roots.
    expect(roots.writeRoots).not.toContain(refs);
    expect(roots.writeRoots.some((r) => r === refs || r.startsWith(refs + "/"))).toBe(false);
    await expect(resolveInRoots(roots.readRoots, join(refs, "shot-1.png"))).resolves.toBe(join(refs, "shot-1.png"));
    // The lane container bind-mounts the refs folder read-only at the same project path.
    const run = fake.calls.find((c) => c[0] === "run" && c.some((a) => a.includes(`${refs}:${refs}`)))!;
    expect(run).toContain(`${refs}:${refs}:ro`);
  }, 90_000);

  it("gives a condition node the refs folder as a read root, never a write root", async () => {
    await setup({ name: "g", goal: "condition refs", version: 1,
      edges: [
        { from: "c", to: "p", label: "p", route: "pass" },
        { from: "c", to: "f", label: "f", route: "fail" },
      ],
      nodes: [
        { id: "c", title: "c", kind: "condition",
          condition: { routes: [{ name: "pass", description: "ok" }, { name: "fail", description: "no" }], default: "fail" },
          prompt: "DIRECTIVE: SUBMIT_ROUTE pass", input: { files: [] }, output: { files: [], summary: true } },
        node("p", "WRITE src/p.ts|P; SUBMIT", ["src/p.ts"]),
        node("f", "WRITE src/f.ts|F; SUBMIT", ["src/f.ts"]),
      ] });
    const refs = join(dir, ".graph", "g", "refs");
    mkdirSync(refs, { recursive: true });
    writeFileSync(join(refs, "shot-1.png"), "screenshot bytes");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    const roots = getNodeFileRoots(done.nodes.c.conversationId!)!;
    expect(roots.readRoots).toContain(refs);
    expect(roots.writeRoots).not.toContain(refs);
  }, 90_000);

  it("never follows a symlinked refs folder out of the project", async () => {
    await setup({ name: "g", goal: "refs escape", version: 1, edges: [], nodes: [
      node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]),
    ] });
    const secrets = mkdtempSync(join(tmpdir(), "gv-lanes-secrets-"));
    writeFileSync(join(secrets, "id_rsa"), "PRIVATE KEY");
    symlinkSync(secrets, join(dir, ".graph", "g", "refs"));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    const roots = getNodeFileRoots(done.nodes.a.conversationId!)!;
    expect(roots.readRoots).not.toContain(secrets);
    expect(roots.writeRoots).not.toContain(secrets);
    await expect(resolveInRoots(roots.readRoots, join(secrets, "id_rsa"))).rejects.toBeInstanceOf(ConfineError);
  }, 90_000);

  it("never follows a refs symlink to the project root or another project folder", async () => {
    await setup({ name: "g", goal: "refs escape inside project", version: 1, edges: [], nodes: [
      node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]),
    ] });
    writeFileSync(join(dir, ".env"), "SECRET=1");
    symlinkSync(dir, join(dir, ".graph", "g", "refs"));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    const roots = getNodeFileRoots(done.nodes.a.conversationId!)!;
    // The project root (and anything below it) must not become a read root.
    expect(roots.readRoots).not.toContain(dir);
    expect(roots.readRoots.some((r) => r === dir || r.startsWith(dir + "/"))).toBe(false);
    await expect(resolveInRoots(roots.readRoots, join(dir, ".env"))).rejects.toBeInstanceOf(ConfineError);
    await expect(resolveInRoots(roots.readRoots, join(dir, ".git", "config"))).rejects.toBeInstanceOf(ConfineError);
  }, 90_000);

  it("cites and mounts the refs folder at the canonical project path when the project is a symlink", async () => {
    const fake = await setup({ name: "g", goal: "refs symlink", version: 1, edges: [], nodes: [
      node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]),
    ] }, { symlinkedProject: true });
    const refs = join(dir, ".graph", "g", "refs");
    mkdirSync(refs, { recursive: true });
    writeFileSync(join(refs, "shot-1.png"), "screenshot bytes");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    const roots = getNodeFileRoots(done.nodes.a.conversationId!)!;
    expect(roots.readRoots).toContain(refs);
    expect(roots.readRoots.some((r) => r.includes("gv-lanes-link-"))).toBe(false);
    const run = fake.calls.find((c) => c[0] === "run" && c.some((a) => a.includes(`${refs}:${refs}`)))!;
    expect(run).toContain(`${refs}:${refs}:ro`);
  }, 90_000);

  it("dedupes the refs mount against a node that already declared it rw", async () => {
    const fake = await setup((d) => ({ name: "g", goal: "refs rw", version: 1, edges: [], nodes: [
      node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"], { mounts: [{ path: join(d, ".graph", "g", "refs"), mode: "rw", why: "test" }] }),
    ] }));
    const refs = join(dir, ".graph", "g", "refs");
    mkdirSync(refs, { recursive: true });
    writeFileSync(join(refs, "shot-1.png"), "screenshot bytes");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    // A ro refs mount appended next to the declared rw one would make the lane refuse to start.
    expect(done.nodes.a.status).toBe("done");
    const run = fake.calls.find((c) => c[0] === "run" && c.some((a) => a.includes(`${refs}:${refs}`)))!;
    expect(run.filter((arg) => arg.includes(`${refs}:${refs}`))).toEqual([`${refs}:${refs}:rw`]);
  }, 90_000);

  it("releases a node conversation's file roots when the run is retired", async () => {
    await setup({ name: "g", goal: "roots lifecycle", version: 1, edges: [], nodes: [
      node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]),
    ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    const convId = done.nodes.a.conversationId;
    expect(convId).not.toBeNull();
    expect(getNodeFileRoots(convId!)).toBeDefined();
    expect((await post("/api/graphs/g/run/reset", { force: true })).status).toBe(200);
    expect(getNodeFileRoots(convId!)).toBeUndefined();
  }, 90_000);

  it("refreshes a running node's file roots when the graph's mounts change mid-run", async () => {
    const mountDir = mkdtempSync(join(tmpdir(), "gv-mount-"));
    await setup({ name: "g", goal: "mount refresh", version: 1, edges: [], nodes: [
      node("a", "ASK mount ready?; WRITE src/a.ts|A; SUBMIT", ["src/a.ts"], {
        mounts: [{ path: mountDir, mode: "rw", why: "test mount for the file tools" }],
      }),
    ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const ask = await until("question", async () => (await view("g"))?.inbox.find((i) => i.kind === "question"));
    const convId = (await view("g"))!.nodes.a.conversationId!;
    expect(getNodeFileRoots(convId)!.writeRoots).toContain(mountDir);
    const graphPath = join(dir, ".graph", "g", "graph.json");
    // The edit_graph path: graph.json is written, then syncGraph applies it to the run.
    const editMounts = async (mounts: GraphNode["mounts"]) => {
      const g = JSON.parse(readFileSync(graphPath, "utf8")) as Graph;
      g.nodes = g.nodes.map((n) => n.id === "a" ? { ...n, mounts } : n);
      writeFileSync(graphPath, JSON.stringify(g, null, 2));
      await engine!.run.syncGraph("g");
    };
    // Removed: the host-side roots must go even though the container still has the mount.
    await editMounts([]);
    expect(getNodeFileRoots(convId)!.writeRoots).not.toContain(mountDir);
    expect(getNodeFileRoots(convId)!.readRoots).not.toContain(mountDir);
    // Added back read-only: readable, not writable.
    await editMounts([{ path: mountDir, mode: "ro", why: "test mount for the file tools" }]);
    expect(getNodeFileRoots(convId)!.readRoots).toContain(mountDir);
    expect(getNodeFileRoots(convId)!.writeRoots).not.toContain(mountDir);
    await engine!.run.answerQuestion("g", "a", ask.taskId!, "ready");
    expect((await waitDone("g")).nodes.a.status).toBe("done");
  }, 90_000);

  it("refreshes a running host node's file roots when syncGraph removes a mount", async () => {
    const mountDir = mkdtempSync(join(tmpdir(), "gv-mount-"));
    await setup({ name: "g", goal: "host mount refresh", version: 1, edges: [], nodes: [
      node("a", "ASK mount ready?; SUBMIT", [], {
        isolation: "host",
        mounts: [{ path: mountDir, mode: "rw", why: "test mount for the file tools" }],
      }),
    ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const ask = await until("question", async () => (await view("g"))?.inbox.find((i) => i.kind === "question"));
    const convId = (await view("g"))!.nodes.a.conversationId!;
    // The start path installs mount roots for host conversations too.
    expect(getNodeFileRoots(convId)!.writeRoots).toContain(mountDir);
    const graphPath = join(dir, ".graph", "g", "graph.json");
    const g = JSON.parse(readFileSync(graphPath, "utf8")) as Graph;
    g.nodes = g.nodes.map((n) => n.id === "a" ? { ...n, mounts: [] } : n);
    writeFileSync(graphPath, JSON.stringify(g, null, 2));
    await engine!.run.syncGraph("g");
    expect(getNodeFileRoots(convId)!.writeRoots).not.toContain(mountDir);
    expect(getNodeFileRoots(convId)!.readRoots).not.toContain(mountDir);
    await engine!.run.answerQuestion("g", "a", ask.taskId!, "ready");
    expect((await waitDone("g")).nodes.a.status).toBe("done");
  }, 90_000);

  it("re-reads the graph after ensureLaneRunning before installing file roots", async () => {
    const mountDir = mkdtempSync(join(tmpdir(), "gv-mount-"));
    const fake = await setup({ name: "g", goal: "stale graph guard", version: 1, edges: [], nodes: [
      node("a", "ASK mount ready?; BASH echo first; BASH echo second; SUBMIT", [], {
        mounts: [{ path: mountDir, mode: "rw", why: "test mount for the file tools" }],
      }),
    ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const ask = await until("question", async () => (await view("g"))?.inbox.find((i) => i.kind === "question"));
    const convId = (await view("g"))!.nodes.a.conversationId!;
    expect(getNodeFileRoots(convId)!.writeRoots).toContain(mountDir);
    const graphPath = join(dir, ".graph", "g", "graph.json");
    let fired = false;
    const get = fake.containers.get.bind(fake.containers);
    fake.containers.get = (name: string) => {
      // The second BASH: execForNode already read the graph for this exec and ensureLaneRunning
      // is now inspecting the lane. Removing the mount here is a concurrent syncGraph refresh.
      if (!fired && fake.calls.at(-1)?.[0] === "inspect" && fake.execs.at(-1)?.at(-1) === "echo first") {
        fired = true;
        const g = JSON.parse(readFileSync(graphPath, "utf8")) as Graph;
        g.nodes = g.nodes.map((n) => n.id === "a" ? { ...n, mounts: [] } : n);
        writeFileSync(graphPath, JSON.stringify(g, null, 2));
      }
      return get(name);
    };
    await engine!.run.answerQuestion("g", "a", ask.taskId!, "ready");
    expect((await waitDone("g")).nodes.a.status).toBe("done");
    expect(fired).toBe(true);
    expect(getNodeFileRoots(convId)!.writeRoots).not.toContain(mountDir);
  }, 90_000);

  it("refreshes file roots when an exec retries after the container stopped", async () => {
    const mountDir = mkdtempSync(join(tmpdir(), "gv-mount-"));
    const fake = await setup({ name: "g", goal: "retry refresh", version: 1, edges: [], nodes: [
      node("a", "ASK mount ready?; BASH echo retry-refresh; SUBMIT", [], {
        mounts: [{ path: mountDir, mode: "rw", why: "test mount for the file tools" }],
      }),
    ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const ask = await until("question", async () => (await view("g"))?.inbox.find((i) => i.kind === "question"));
    const convId = (await view("g"))!.nodes.a.conversationId!;
    expect(getNodeFileRoots(convId)!.writeRoots).toContain(mountDir);
    const graphPath = join(dir, ".graph", "g", "graph.json");
    let fired = false;
    const has = fake.containers.has.bind(fake.containers);
    fake.containers.has = (name: string) => {
      // The exec that will fail was just recorded. Change the graph behind the engine's back and
      // stop the container, so the retry path re-resolves the lane and must refresh the roots.
      if (!fired && fake.calls.at(-1)?.[0] === "exec" && fake.execs.at(-1)?.at(-1) === "echo retry-refresh") {
        fired = true;
        const g = JSON.parse(readFileSync(graphPath, "utf8")) as Graph;
        g.nodes = g.nodes.map((n) => n.id === "a" ? { ...n, mounts: [] } : n);
        writeFileSync(graphPath, JSON.stringify(g, null, 2));
        fake.containers.get(name)!.stopped = true;
      }
      return has(name);
    };
    await engine!.run.answerQuestion("g", "a", ask.taskId!, "ready");
    expect((await waitDone("g")).nodes.a.status).toBe("done");
    expect(fired).toBe(true);
    expect(getNodeFileRoots(convId)!.writeRoots).not.toContain(mountDir);
    expect(getNodeFileRoots(convId)!.readRoots).not.toContain(mountDir);
  }, 90_000);

  it("re-reads the graph after the retry's ensureLaneRunning before installing file roots", async () => {
    const mountDir = mkdtempSync(join(tmpdir(), "gv-mount-"));
    const fake = await setup({ name: "g", goal: "retry stale graph guard", version: 1, edges: [], nodes: [
      node("a", "ASK mount ready?; BASH echo retry-stale; SUBMIT", [], {
        mounts: [{ path: mountDir, mode: "rw", why: "test mount for the file tools" }],
      }),
    ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const ask = await until("question", async () => (await view("g"))?.inbox.find((i) => i.kind === "question"));
    const convId = (await view("g"))!.nodes.a.conversationId!;
    expect(getNodeFileRoots(convId)!.writeRoots).toContain(mountDir);
    const graphPath = join(dir, ".graph", "g", "graph.json");
    let fired = false;
    const has = fake.containers.has.bind(fake.containers);
    fake.containers.has = (name: string) => {
      // The exec about to run is recorded: stop the container so it fails with 125 and the retry
      // path re-resolves the lane.
      if (fake.calls.at(-1)?.[0] === "exec" && fake.execs.at(-1)?.at(-1) === "echo retry-stale" && !fired)
        fake.containers.get(name)!.stopped = true;
      return has(name);
    };
    // The retry re-reads the graph before ensureLaneRunning; remove the mount only while that call
    // is awaiting (its inspect), so only a refresh that re-reads afterwards can see the removal.
    // syncGraph is a no-op here (the engine's graph is unchanged).
    const get = fake.containers.get.bind(fake.containers);
    fake.containers.get = (name: string) => {
      if (!fired && fake.calls.at(-1)?.[0] === "inspect" && fake.execs.some((e) => e.at(-1) === "echo retry-stale")) {
        fired = true;
        const g = JSON.parse(readFileSync(graphPath, "utf8")) as Graph;
        g.nodes = g.nodes.map((n) => n.id === "a" ? { ...n, mounts: [] } : n);
        writeFileSync(graphPath, JSON.stringify(g, null, 2));
      }
      return get(name);
    };
    await engine!.run.answerQuestion("g", "a", ask.taskId!, "ready");
    expect((await waitDone("g")).nodes.a.status).toBe("done");
    expect(fired).toBe(true);
    expect(getNodeFileRoots(convId)!.writeRoots).not.toContain(mountDir);
    expect(getNodeFileRoots(convId)!.readRoots).not.toContain(mountDir);
  }, 90_000);

  it("releases a condition child's file roots when a parent retry resets it", async () => {
    await setup({ name: "g", goal: "child roots", version: 1,
      edges: [
        { from: "a", to: "c", label: "c" },
        { from: "c", to: "p", label: "p", route: "pass" },
        { from: "c", to: "f", label: "f", route: "fail" },
      ],
      nodes: [
        node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]),
        { id: "c", title: "c", kind: "condition",
          condition: { routes: [{ name: "pass", description: "ok" }, { name: "fail", description: "no" }], default: "fail" },
          prompt: "DIRECTIVE: SUBMIT_ROUTE pass", input: { files: [] }, output: { files: [], summary: true } },
        node("p", "WRITE src/p.ts|P; SUBMIT", ["src/p.ts"]),
        node("f", "WRITE src/f.ts|F; SUBMIT", ["src/f.ts"]),
      ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    const childConv = done.nodes.c.conversationId;
    expect(childConv).not.toBeNull();
    expect(getNodeFileRoots(childConv!)).toBeDefined();
    // A retry of the parent resets its condition child without aborting it: the id is dropped in a commit.
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const after = await until("condition child reset", async () => {
      const v = await view("g");
      return v?.nodes.c.conversationId === null ? v : null;
    }, 45_000);
    expect(after.nodes.c.conversationId).toBeNull();
    expect(getNodeFileRoots(childConv!)).toBeUndefined();
  }, 90_000);

  it("refuses to start a graph whose graph.json declares an unsafe mount", async () => {
    await setup({ name: "g", goal: "unsafe mount", version: 1, edges: [], nodes: [
      node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"], {
        mounts: [{ path: "/etc/shadow", mode: "ro", why: "needs to read the shadow file" }],
      }),
    ] });
    const started = await post("/api/graphs/g/run");
    expect(started.status).toBe(409);
    expect(started.body.errors.join(" ")).toMatch(/unsafe mount/);
  }, 90_000);

  it("Podman missing blocks a container run with setup instructions, not a host-only graph", async () => {
    process.env.GV_TEST_HOST_ISOLATION = "0";
    process.env.GV_TEST_FAKE_PODMAN = "missing";
    resetPodmanCache();
    initRepo({ name: "g", goal: "no podman", version: 1,  defaultModel: "faux/faux-1", edges: [],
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
    initRepo({ name: "h", goal: "host only", version: 1,  defaultModel: "faux/faux-1", edges: [],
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
    const fake = await setup({ name: "g", goal: "reattach", version: 1,  edges: [],
      nodes: [node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"])] });
    // Simulate a container that survived a restart but cannot reclaim its published port.
    fake.failNextRuns.push("port is already allocated");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.notes?.some((n) => n.includes("recreated lane container"))).toBe(true);
    expect(fake.calls.filter((c) => c[0] === "rm").length).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it("a committed .graph/Dockerfile change rebuilds the image and recreates the lane container at the next node", async () => {
    const fake = await setup({ name: "g", goal: "dockerfile from tip", version: 1, edges: [{ from: "a", to: "b", label: "b" }],
      nodes: [node("a", "WRITE .graph/Dockerfile|FROM debian:stable-slim; SUBMIT", [".graph/Dockerfile"]), node("b", "WRITE src/b.ts|B; SUBMIT", ["src/b.ts"])] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(Object.values(done.nodes).map((n) => n.status)).toEqual(["done", "done"]);
    const lane = done.lanes![done.nodes.b.lane!]!;
    // The host checkout has no .graph/Dockerfile: only a's committed lane tip can supply this text.
    expect(existsSync(join(dir, ".graph", "Dockerfile"))).toBe(false);
    expect(git(["show", "gv/g/l/a:.graph/Dockerfile"])).toBe("FROM debian:stable-slim");
    expect(lane.imageHash).toBe(dockerfileHash("FROM debian:stable-slim"));
    expect(lane.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(done.notes?.some((n) => n.includes("configuration changed"))).toBe(true);
    expect(fake.containers.size).toBe(1);
    expect(fake.calls.filter((c) => c[0] === "rm").length).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it("gitignores .graph/container.env when the file exists", async () => {
    await setup({ name: "g", goal: "env", version: 1,  edges: [],
      nodes: [node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"])] });
    writeFileSync(join(dir, ".graph", "container.env"), "SECRET=1\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await waitDone("g");
    expect(readFileSync(join(dir, ".graph", ".gitignore"), "utf8")).toContain("container.env");
  }, 90_000);

  it("resetting or finishing one graph keeps another graph's lane handles", async () => {
    // Both graphs use the same node id, so their lane ids can collide.
    const fake = await setup({ name: "g", goal: "first", version: 1,  edges: [],
      nodes: [node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"])] });
    mkdirSync(join(dir, ".graph", "other"), { recursive: true });
    writeFileSync(join(dir, ".graph", "other", "graph.json"), JSON.stringify({
      name: "other", goal: "second", version: 1,  edges: [], defaultModel: "faux/faux-1",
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

  it("refuses Run on a finished graph instead of reopening it without clearing finishedAt/previousStatus", async () => {
    await setup({ name: "g", goal: "finished guard", version: 1, edges: [],
      nodes: [node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await waitDone("g");
    expect((await post("/api/graphs/g/finish", { force: true })).status).toBe(200);
    const finished = await view("g");
    expect(finished?.status).toBe("finished");
    expect(finished?.finishedAt).toBeTruthy();
    // Run must not flip finished -> running behind reopenGraph's back: the finish bookkeeping would survive
    // and Reopen would then refuse because the graph is no longer finished.
    const started = await post("/api/graphs/g/run");
    expect(started.status).toBe(409);
    expect(started.body.errors[0]).toContain("reopen");
    const after = await view("g");
    expect(after?.status).toBe("finished");
    expect(after?.finishedAt).toBe(finished?.finishedAt);
    expect(after?.previousStatus).toBe(finished?.previousStatus);
    // Reopen is still the way out.
    expect((await post("/api/graphs/g/reopen")).status).toBe(200);
    expect((await view("g"))?.status).toBe("done");
  }, 120_000);
});

/** Helper for the confinement test: start the run and wait for it to finish. */
async function waitDoneForAfterSetup(name: string): Promise<LiveRunState> {
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  return waitDone(name);
}

it("delivers a node's own commit even with a clean workspace at submit", async () => {
  await setup({ name: "g", goal: "node-made commit", version: 1, edges: [],
    nodes: [node("a", "ASK commit ready?; SUBMIT", ["a.txt"])] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const ask = await until("question", async () => (await view("g"))?.inbox.find((i) => i.kind === "question"));
  const cwd = (await view("g"))!.nodes.a.workspaceDir!;
  writeFileSync(join(cwd, "a.txt"), "from a node commit");
  git(["add", "a.txt"], cwd);
  git(["commit", "-qm", "own commit"], cwd);
  const sha = git(["rev-parse", "HEAD"], cwd);
  expect(git(["status", "--porcelain"], cwd)).toBe("");
  await engine!.run.answerQuestion("g", "a", ask.taskId!, "ready");
  expect((await waitDone("g")).nodes.a.status).toBe("done");
  expect(git(["rev-parse", "gv/g/main", "gv/g/l/a"])).toBe(`${sha}\n${sha}`);
  expect(git(["show", "gv/g/main:a.txt"])).toBe("from a node commit");
});

it("resolves a plain convergence conflict in the converging node's conversation", async () => {
  const nodes = [node("a", "WRITE same.txt|A; SUBMIT", ["same.txt"]), node("b", "WRITE same.txt|B; SUBMIT", ["same.txt"]),
    node("next", "WRITE same.txt|RESOLVED; SUBMIT", ["same.txt"]), node("other", "WRITE other.txt|OK; SUBMIT", ["other.txt"])];
  await setup({ name: "g", goal: "non-join conflict", version: 1, nodes,
    edges: [{ from: "a", to: "next", label: "A" }, { from: "b", to: "next", label: "B" }] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const run = await waitDone("g");
  expect(run.nodes.next.status).toBe("done");
  expect(run.nodes.other.status).toBe("done");
  expect(git(["show", "gv/g/l/a:same.txt"])).toBe("A");
  expect(git(["show", "gv/g/l/b:same.txt"])).toBe("B");
  expect(git(["show", "gv/g/main:same.txt"])).toBe("RESOLVED");
  expect(git(["show", "gv/g/main:other.txt"])).toBe("OK");
});

it("rewinds a paused container lane to its attempt-start checkpoint, then retry reruns it", async () => {
  await setup({ name: "g", goal: "rewind", version: 1, edges: [{ from: "a", to: "b", label: "b" }],
    nodes: [
      node("a", "WRITE out.txt|original; SUBMIT", ["out.txt"]),
      node("b", "ASK before?; WRITE out.txt|modified; ASK pause?; SUBMIT", ["out.txt"]),
    ] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const openQuestion = async (text: string) => (await view("g"))?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "b" && i.text.includes(text));
  const firstAsk = await until("b asks before", async () => openQuestion("before?"));
  // Rewind refuses while the node (and graph) is running.
  const refused = await post("/api/graphs/g/nodes/b/rewind");
  expect(refused.status).toBe(409);
  expect(refused.body.errors[0]).toMatch(/running|pause/);
  expect((await post("/api/graphs/g/nodes/b/answer", { taskId: firstAsk.taskId, text: "go" })).status).toBe(200);
  // b overwrites out.txt with uncommitted work, then parks on its second question.
  await until("b asks pause", async () => openQuestion("pause?"));
  const laneDir = (await view("g"))!.nodes.b.workspaceDir!;
  expect(readFileSync(join(laneDir, "out.txt"), "utf8")).toBe("modified");
  // Pause checkpoints the dirty tree; the attempt-start checkpoint still holds a's original.
  expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
  const lastSha = ((await view("g"))!.nodes.b as any)?.checkpointLastSha as string | undefined;
  expect(lastSha).toBeTruthy();
  expect(git(["log", "--format=%s", "-1", lastSha!], laneDir)).toContain("graphview checkpoint: b attempt 1 pause");
  const startSha = ((await view("g"))!.nodes.b as any)?.checkpointStartSha as string | undefined;
  expect(startSha).toBeTruthy();
  expect(git(["show", `${startSha}:out.txt`], laneDir)).toBe("original");
  // Untracked junk is cleaned by the rewind; ignored deps (node_modules/) survive it.
  writeFileSync(join(laneDir, "junk.txt"), "junk");
  writeFileSync(join(laneDir, ".git", "info", "exclude"), "node_modules/\n");
  mkdirSync(join(laneDir, "node_modules"), { recursive: true });
  writeFileSync(join(laneDir, "node_modules", "keep.txt"), "keep");
  const rewound = await post("/api/graphs/g/nodes/b/rewind");
  expect(rewound.status).toBe(200);
  expect(rewound.body.live.nodes.b.status).toBe("waiting");
  expect(rewound.body.live.nodes.b.conversationId).toBeNull();
  expect(readFileSync(join(laneDir, "out.txt"), "utf8")).toBe("original");
  expect(existsSync(join(laneDir, "junk.txt"))).toBe(false);
  expect(existsSync(join(laneDir, "node_modules", "keep.txt"))).toBe(true);
  // Retry composes with the rewind: a fresh conversation reruns the directive on the restored tree.
  expect((await post("/api/graphs/g/nodes/b/retry")).status).toBe(200);
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const done = await until("b done after retry", async () => {
    const v = await view("g");
    const q = v?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "b");
    if (q) await post("/api/graphs/g/nodes/b/answer", { taskId: q.taskId, text: "go" });
    return v?.nodes.b?.status === "done" ? v : null;
  }, 60_000);
  expect(done.nodes.b.attempt).toBe(2);
  expect(git(["show", "gv/g/main:out.txt"])).toBe("modified");
}, 90_000);

it("rewind and retry discard a node's stale join merge state", async () => {
  await setup({ name: "g", goal: "join state", version: 1, edges: [{ from: "a", to: "b", label: "b" }],
    nodes: [
      node("a", "WRITE out.txt|original; SUBMIT", ["out.txt"]),
      node("b", "ASK before?; WRITE out.txt|modified; ASK pause?; SUBMIT", ["out.txt"]),
    ] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const openQuestion = async (text: string) => (await view("g"))?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "b" && i.text.includes(text));
  const firstAsk = await until("b asks before", async () => openQuestion("before?"));
  expect((await post("/api/graphs/g/nodes/b/answer", { taskId: firstAsk.taskId, text: "go" })).status).toBe(200);
  await until("b asks pause", async () => openQuestion("pause?"));
  expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
  const reopen = async () => {
    engine = await createEngine({ projectDir: dir, models: nodeModels().models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: { provider: "faux", modelId: "faux-1" } });
  };
  const seedJoinState = () => editStoredRun("g", (d) => {
    d.joins.b = { source: "x", merged: [], branchFiles: { x: ["stale.txt"] }, bases: { x: "deadbeef" }, conflicts: [], picked: null, resolverStarted: false };
  });
  await engine!.close(); engine = undefined;
  await seedJoinState();
  await reopen();
  expect((await post("/api/graphs/g/nodes/b/rewind")).status).toBe(200);
  expect((await storedRun("g"))!.joins.b).toBeUndefined();
  await engine!.close(); engine = undefined;
  await seedJoinState();
  await reopen();
  expect((await post("/api/graphs/g/nodes/b/retry")).status).toBe(200);
  await engine!.close(); engine = undefined;
  expect((await storedRun("g"))!.joins.b).toBeUndefined();
}, 90_000);

it("refuses to rewind a done node (downstream may have built on it)", async () => {
  await setup({ name: "g", goal: "rewind done", version: 1, edges: [{ from: "a", to: "b", label: "b" }],
    nodes: [
      node("a", "WRITE out.txt|original; SUBMIT", ["out.txt"]),
      node("b", "WRITE out.txt|modified; SUBMIT", ["out.txt"]),
    ] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const done = await waitDone("g");
  expect(done.nodes.b.status).toBe("done");
  for (const id of ["a", "b"]) {
    const rewound = await post(`/api/graphs/g/nodes/${id}/rewind`);
    expect(rewound.status).toBe(409);
    expect(rewound.body.errors[0]).toMatch(/done/);
  }
  // Nothing was discarded: the published tree still holds b's output.
  expect(git(["show", "gv/g/main:out.txt"])).toBe("modified");
}, 90_000);

it("a Run started during rewind's git ops does not lose the rewind or corrupt the lane", async () => {
  let armed = false;
  let gateUsed = false;
  let notifyGate!: () => void;
  let releaseGate!: () => void;
  const gateHit = new Promise<void>((resolve) => { notifyGate = resolve; });
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const realRunner = gitflow.systemGitRunner;
  vi.spyOn(gitflow, "systemGitRunner").mockImplementation(async (args, cwd, env, opts) => {
    if (armed && !gateUsed && args[0] === "reset" && cwd.includes("lanes")) {
      gateUsed = true;
      notifyGate();
      await gate; // held on rewindLane's reset --hard, after the claim commit
    }
    return realRunner(args, cwd, env, opts);
  });
  await setup({ name: "g", goal: "rewind race", version: 1, edges: [{ from: "a", to: "b", label: "b" }],
    nodes: [
      node("a", "WRITE out.txt|original; SUBMIT", ["out.txt"]),
      node("b", "ASK before?; WRITE out.txt|modified; ASK pause?; SUBMIT", ["out.txt"]),
    ] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const openQuestion = async (text: string) => (await view("g"))?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "b" && i.text.includes(text));
  const firstAsk = await until("b asks before", async () => openQuestion("before?"));
  expect((await post("/api/graphs/g/nodes/b/answer", { taskId: firstAsk.taskId, text: "go" })).status).toBe(200);
  await until("b asks pause", async () => openQuestion("pause?"));
  expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
  const convAtPause = (await view("g"))!.nodes.b.conversationId;
  expect(convAtPause).not.toBeNull();
  const laneDir = (await view("g"))!.nodes.b.workspaceDir!;
  expect(readFileSync(join(laneDir, "out.txt"), "utf8")).toBe("modified");
  // Start the rewind, hold it on its reset, then start the run underneath it.
  armed = true;
  const rewindPromise = post("/api/graphs/g/nodes/b/rewind");
  await Promise.race([gateHit, sleep(10_000).then(() => { throw new Error("rewind never reached its reset"); })]);
  // Direct engine call, bypassing the HTTP route's per-graph key: the Architect's run tools reach
  // startRun this way, which is how a Run can start underneath an in-flight rewind.
  expect(await engine!.run.startRun("g")).toEqual({ ok: true });
  await until("graph running under rewind", async () => ((await view("g"))?.status === "running") ? true : null);
  await sleep(300); // let scheduler passes run: b must stay parked on the rewind claim, not start
  expect((await view("g"))!.nodes.b.status).toBe("waiting");
  releaseGate();
  const rewound = await rewindPromise;
  expect(rewound.status).toBe(200);
  expect(readFileSync(join(laneDir, "out.txt"), "utf8")).toBe("original");
  expect((await view("g"))!.nodes.b.conversationId).toBeNull();
  // The run that started underneath now starts b fresh on the rewound tree, and b completes.
  const doneB = await until("b done after rewind", async () => {
    const v = await view("g");
    const q = v?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "b");
    if (q) await post("/api/graphs/g/nodes/b/answer", { taskId: q.taskId, text: "go" });
    if (v?.nodes.b?.status === "done") return v;
    if (v && v.nodes.b?.status === "waiting" && v.status !== "running" && !q) throw new Error(`b stuck: ${JSON.stringify({ b: v.nodes.b, status: v.status })}`);
    return null;
  }, 60_000);
  expect(doneB.nodes.b.conversationId).not.toBe(convAtPause);
  expect(git(["show", "gv/g/main:out.txt"])).toBe("modified");
}, 90_000);

it("a rewind whose git ops throw releases its claim so the node can be rewound again", async () => {
  let armed = false;
  const realRunner = gitflow.systemGitRunner;
  vi.spyOn(gitflow, "systemGitRunner").mockImplementation(async (args, cwd, env, opts) => {
    if (armed && args[0] === "reset" && cwd.includes("lanes")) {
      armed = false;
      throw new Error("git reset exploded");
    }
    return realRunner(args, cwd, env, opts);
  });
  await setup({ name: "g", goal: "rewind throw", version: 1, edges: [{ from: "a", to: "b", label: "b" }],
    nodes: [
      node("a", "WRITE out.txt|original; SUBMIT", ["out.txt"]),
      node("b", "ASK before?; WRITE out.txt|modified; ASK pause?; SUBMIT", ["out.txt"]),
    ] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const openQuestion = async (text: string) => (await view("g"))?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "b" && i.text.includes(text));
  const firstAsk = await until("b asks before", async () => openQuestion("before?"));
  expect((await post("/api/graphs/g/nodes/b/answer", { taskId: firstAsk.taskId, text: "go" })).status).toBe(200);
  await until("b asks pause", async () => openQuestion("pause?"));
  expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
  armed = true;
  // The first rewind throws out of rewindLane; the route reports it, and the claim must be gone.
  const failed = await app!.request("/api/graphs/g/nodes/b/rewind", { method: "POST" });
  expect(failed.status).toBe(500);
  // Without the finally/rollback this second rewind would be refused as still in flight.
  const second = await post("/api/graphs/g/nodes/b/rewind");
  expect(second.status).toBe(200);
  expect(second.body.live.nodes.b.status).toBe("waiting");
  expect(readFileSync(join((await view("g"))!.nodes.b.workspaceDir!, "out.txt"), "utf8")).toBe("original");
}, 90_000);

it("a throw after the lane was rewound restores the pre-rewind checkpoint instead of stranding the node", async () => {
  await setup({ name: "g", goal: "rewind post-throw", version: 1, edges: [{ from: "a", to: "b", label: "b" }],
    nodes: [
      node("a", "WRITE out.txt|original; SUBMIT", ["out.txt"]),
      node("b", "ASK before?; WRITE out.txt|modified; ASK pause?; SUBMIT", ["out.txt"]),
    ] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const openQuestion = async (text: string) => (await view("g"))?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "b" && i.text.includes(text));
  const firstAsk = await until("b asks before", async () => openQuestion("before?"));
  expect((await post("/api/graphs/g/nodes/b/answer", { taskId: firstAsk.taskId, text: "go" })).status).toBe(200);
  await until("b asks pause", async () => openQuestion("pause?"));
  expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
  const before = (await view("g"))!.nodes.b;
  const laneDir = before.workspaceDir!;
  expect(before.conversationId).not.toBeNull();
  expect(readFileSync(join(laneDir, "out.txt"), "utf8")).toBe("modified");
  // Let the real rewind run, then throw as a step after it returned: the lane is reset but the
  // node's final commit never happened.
  const realRewind = gitflow.rewindLane;
  let threw = false;
  vi.spyOn(gitflow, "rewindLane").mockImplementation(async (args) => {
    const result = await realRewind(args);
    if (!threw) {
      threw = true;
      throw new Error("post-rewind step exploded");
    }
    return result;
  });
  const failed = await app!.request("/api/graphs/g/nodes/b/rewind", { method: "POST" });
  expect(failed.status).toBe(500);
  expect(threw).toBe(true);
  // The catch put the pre-rewind checkpoint back and kept the node's attempt: no half-rewound lane.
  const after = (await view("g"))!.nodes.b;
  expect(readFileSync(join(laneDir, "out.txt"), "utf8")).toBe("modified");
  expect(after.conversationId).toBe(before.conversationId);
  expect(after.checkpointStartSha).toBe(before.checkpointStartSha);
  const second = await post("/api/graphs/g/nodes/b/rewind");
  expect(second.status).toBe(200);
  expect(second.body.live.nodes.b.status).toBe("waiting");
  expect(readFileSync(join(laneDir, "out.txt"), "utf8")).toBe("original");
}, 90_000);

it("a rewind claim left by a crash is cleared on restart instead of blocking the node forever", async () => {
  let armed = false;
  let notifyGate!: () => void;
  let releaseGate!: () => void;
  const gateHit = new Promise<void>((resolve) => { notifyGate = resolve; });
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const realRunner = gitflow.systemGitRunner;
  vi.spyOn(gitflow, "systemGitRunner").mockImplementation(async (args, cwd, env, opts) => {
    if (armed && args[0] === "reset" && cwd.includes("lanes")) {
      armed = false;
      notifyGate();
      await gate; // held after the claim commit, before the lane is reset
    }
    return realRunner(args, cwd, env, opts);
  });
  await setup({ name: "g", goal: "rewind crash", version: 1, edges: [{ from: "a", to: "b", label: "b" }],
    nodes: [
      node("a", "WRITE out.txt|original; SUBMIT", ["out.txt"]),
      node("b", "ASK before?; WRITE out.txt|modified; ASK pause?; SUBMIT", ["out.txt"]),
    ] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const openQuestion = async (text: string) => (await view("g"))?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "b" && i.text.includes(text));
  const firstAsk = await until("b asks before", async () => openQuestion("before?"));
  expect((await post("/api/graphs/g/nodes/b/answer", { taskId: firstAsk.taskId, text: "go" })).status).toBe(200);
  await until("b asks pause", async () => openQuestion("pause?"));
  expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
  const before = (await engine!.run.nodeRecordForTests!("g", "b"))!;
  armed = true;
  const pending = post("/api/graphs/g/nodes/b/rewind").catch((e) => e);
  await Promise.race([gateHit, sleep(10_000).then(() => { throw new Error("rewind never reached its reset"); })]);
  // Simulate a crash between the claim commit and the final commit: close the engine mid-rewind.
  await engine!.close();
  engine = undefined;
  app = undefined;
  releaseGate();
  await pending;
  // Restart on the same data dir: startup reconcile must clear the stale claim.
  const { models } = nodeModels();
  engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: { provider: "faux", modelId: "faux-1" } });
  // The claim bumped seq/notifyKey; reconcile must restore them. Leaving the claim key would park a
  // failed node forever on a SubmissionSettled signal that no submission ever emits.
  const afterRestart = (await engine!.run.nodeRecordForTests!("g", "b"))!;
  expect(afterRestart.seq).toBe(before.seq);
  expect(afterRestart.notifyKey).toBe(before.notifyKey);
  const rewound = await post("/api/graphs/g/nodes/b/rewind");
  expect(rewound.status).toBe(200);
  expect(rewound.body.live.nodes.b.status).toBe("waiting");
}, 120_000);

it("a retry that loses to a rewind claim drops its supersede mark", async () => {
  let armed = false;
  let notifyGate!: () => void;
  let releaseGate!: () => void;
  const gateHit = new Promise<void>((resolve) => { notifyGate = resolve; });
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const realRunner = gitflow.systemGitRunner;
  vi.spyOn(gitflow, "systemGitRunner").mockImplementation(async (args, cwd, env, opts) => {
    if (armed && args[0] === "reset" && cwd.includes("lanes")) {
      armed = false;
      notifyGate();
      await gate; // held after the claim commit, before the lane is reset
    }
    return realRunner(args, cwd, env, opts);
  });
  await setup({ name: "g", goal: "retry loses to rewind", version: 1, edges: [{ from: "a", to: "b", label: "b" }],
    nodes: [
      node("a", "WRITE out.txt|original; SUBMIT", ["out.txt"]),
      node("b", "ASK before?; WRITE out.txt|modified; ASK pause?; SUBMIT", ["out.txt"]),
    ] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const openQuestion = async (text: string) => (await view("g"))?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "b" && i.text.includes(text));
  const firstAsk = await until("b asks before", async () => openQuestion("before?"));
  expect((await post("/api/graphs/g/nodes/b/answer", { taskId: firstAsk.taskId, text: "go" })).status).toBe(200);
  await until("b asks pause", async () => openQuestion("pause?"));
  expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
  // Call the engine directly: the HTTP routes serialize on the graph lock, but the scheduler and
  // other callers can still race a retry with a rewind. Hold the retry between its supersede mark
  // and its commit, then claim the node with a rewind.
  process.env.GV_TEST_RETRY_HOLD_MS = "10000";
  const retryPromise = engine!.run.retryNode("g", "b");
  await sleep(1_500);
  armed = true;
  const rewindPromise = engine!.run.rewindNode("g", "b");
  const outcome = await Promise.race([rewindPromise.then((r) => `rewind ${JSON.stringify(r)}`), gateHit.then(() => "gate"), sleep(10_000).then(() => "timeout")]);
  if (outcome !== "gate") throw new Error(outcome);
  const retried = await Promise.race([retryPromise, sleep(20_000).then(() => { throw new Error("retry did not finish"); })]);
  expect(retried.ok).toBe(false);
  if (!retried.ok) expect(retried.error).toMatch(/being rewound/);
  // A stale mark would make the next submission at the rolled-back seq look superseded.
  expect(engine!.run.cacheStatsForTests!().superseded).toBe(0);
  releaseGate();
  expect((await rewindPromise).ok).toBe(true);
}, 60_000);

it("a rewind that loses its final commit says what really happened to the tree", async () => {
  let armed = false;
  let notifyGate!: () => void;
  let releaseGate!: () => void;
  const gateHit = new Promise<void>((resolve) => { notifyGate = resolve; });
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const realRunner = gitflow.systemGitRunner;
  vi.spyOn(gitflow, "systemGitRunner").mockImplementation(async (args, cwd, env, opts) => {
    if (armed && args[0] === "reset" && cwd.includes("lanes")) {
      armed = false;
      notifyGate();
      await gate;
    }
    return realRunner(args, cwd, env, opts);
  });
  await setup({ name: "g", goal: "rewind lost commit", version: 1, edges: [{ from: "a", to: "b", label: "b" }],
    nodes: [
      node("a", "WRITE out.txt|original; SUBMIT", ["out.txt"]),
      node("b", "ASK before?; ASK pause?; SUBMIT", ["out.txt"]),
    ] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  const openQuestion = async (text: string) => (await view("g"))?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "b" && i.text.includes(text));
  const firstAsk = await until("b asks before", async () => openQuestion("before?"));
  expect((await post("/api/graphs/g/nodes/b/answer", { taskId: firstAsk.taskId, text: "go" })).status).toBe(200);
  await until("b asks pause", async () => openQuestion("pause?"));
  expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
  const rec = (await view("g"))!.nodes.b as any;
  // b changed no files, so the pause checkpoint is the attempt-start checkpoint: nothing to restore.
  expect(rec.checkpointLastSha).toBe(rec.checkpointStartSha);
  armed = true;
  const rewindPromise = post("/api/graphs/g/nodes/b/rewind");
  await Promise.race([gateHit, sleep(10_000).then(() => { throw new Error("rewind never reached its reset"); })]);
  // Delete b under the in-flight rewind: the guarded final commit loses.
  const graphPath = join(dir, ".graph", "g", "graph.json");
  const graph = JSON.parse(readFileSync(graphPath, "utf8"));
  graph.nodes = graph.nodes.filter((n: { id: string }) => n.id !== "b");
  graph.edges = [];
  writeFileSync(graphPath, JSON.stringify(graph));
  await engine!.run.syncGraph("g");
  releaseGate();
  const lost = await rewindPromise;
  expect(lost.status).toBe(409);
  expect(lost.body.errors[0]).toMatch(/no later checkpoint exists to restore/);
  expect(lost.body.errors[0]).not.toMatch(/pre-rewind tree was restored/);
}, 90_000);

it("refuses to rewind a host node", async () => {
  await setup({ name: "g", goal: "host rewind", version: 1, edges: [],
    nodes: [node("a", "ASK wait?; WRITE out.txt|H; SUBMIT", ["out.txt"], { isolation: "host" })] });
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  await until("host node asks", async () => (await view("g"))?.inbox.find((i) => i.kind === "question" && !i.resolved && i.node === "a"));
  expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
  const rewound = await post("/api/graphs/g/nodes/a/rewind");
  expect(rewound.status).toBe(409);
  expect(rewound.body.errors[0]).toMatch(/container/);
}, 90_000);
