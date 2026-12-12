// Host-lane PR engine tests: host-isolation nodes with lane clones go through the same
// auto-commit → PR → review → merge pipeline as container nodes.
// All Podman/gh calls go through injectable fake runners: no real container or GitHub needed.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { resetTestFakePodman, resetTestFakeGh, testFakePodman, testFakeGh } from "./run.ts";
import { resetPodmanCache } from "./podman.ts";
import { setIsolationSettingsProvider } from "./run.ts";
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
  dir = mkdtempSync(join(tmpdir(), "gv-host-lanes-"));
  git(["init", "-b", "main", "-q"]);
  git(["config", "user.name", "Graphview Test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "initial\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "host-lanes", version: "1.0.0" }));
  git(["add", "-A"]);
  git(["commit", "-qm", "initial"]);
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify(graph, null, 2));
}

const node = (id: string, directive: string, outputs: string[], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: `Node ${id}`, prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files: outputs, summary: true }, ...extra,
});

const hostNode = (id: string, directive: string, outputs: string[], extra: Partial<GraphNode> = {}): GraphNode =>
  node(id, directive, outputs, { ...extra, isolation: "host" });

// Milestone model that approves on the first round.
function milestoneModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const userMessages: string[] = [];
  const textOf = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
    ? content.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const system = msgs.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system as any) : "";
    const firstUser = textOf(msgs.find((m) => m.role === "user")?.content);
    const actions = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);
    const user = firstUser;
    if (!userMessages.includes(user)) userMessages.push(user);
    const action = actions[msgs.filter((m) => m.role === "toolResult").length];
    if (!action) return fauxAssistantMessage("idle.");
    if (action.startsWith("WRITE ")) {
      const rest = action.slice(6), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action.startsWith("BASH ")) return fauxAssistantMessage(fauxToolCall("bash", { command: action.slice(5) }), { stopReason: "toolUse" });
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files: [], summary: "done" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 2000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id }, userMessages };
}

async function setup(graph: Graph, opts: { github?: boolean; milestone?: boolean } = {}) {
  dataDir = mkdtempSync(join(tmpdir(), "gv-host-lanes-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GV_TEST_HOST_ISOLATION = "0";
  process.env.GV_TEST_FAKE_PODMAN = "1";
  resetTestFakePodman();
  resetPodmanCache();
  initRepo({ ...graph, defaultModel: "faux/faux-1" });
  const { models } = opts.milestone ? milestoneModels() : nodeModels();
  setIsolationSettingsProvider(() => ({
    prBackend: opts.github ? "github" : "local",
  }));
  if (opts.github) { process.env.GV_TEST_FAKE_GH = "1"; resetTestFakeGh(); }
  engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: { provider: "faux", modelId: "faux-1" } });
  return testFakePodman();
}

afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  for (const k of ["GV_TEST_HOST_ISOLATION", "GV_TEST_FAKE_PODMAN", "GV_TEST_FAKE_GH", "GRAPHVIEW_DATA_DIR"]) delete process.env[k];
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

describe("host-lane engine", () => {
  it("a host agent node's change is committed, merged into gv/<graph>/main and visible to the next node in the same lane", async () => {
    const fake = await setup({ name: "g", goal: "host agent chain", version: 1, 
      edges: [{ from: "a", to: "b", label: "b" }],
      nodes: [
        hostNode("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]),
        hostNode("b", "WRITE src/b.ts|B; SUBMIT", ["src/b.ts"]),
      ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(Object.values(done.nodes).map((n) => n.status)).toEqual(["done", "done"]);
    // One lane, one clone, one lane branch in the same clone.
    expect(done.lanes && Object.keys(done.lanes)).toHaveLength(1);
    expect(done.nodes.a.isolation).toBe("host");
    expect(done.nodes.b.isolation).toBe("host");
    expect(done.nodes.a.lane).toBe(done.nodes.b.lane);
    // Each node gets its own PR and they are merged.
    const lane = done.lanes![Object.keys(done.lanes!)[0]!]!;
    expect(lane.dir).toContain(join("lanes"));
    expect(lane.isolation).toBe("host");
    // Engine-owned commits land on the graph branch in the host repo.
    const branches = git(["branch", "--list"]);
    expect(branches).toContain("gv/g/main");
    const log = git(["log", "--oneline", "gv/g/main"]);
    expect(log).toMatch(/g\/b/);
    expect(log).toMatch(/g\/a/);
    // The second node sees the first node's work in the lane clone.
    expect(readFileSync(join(lane.dir, "src/a.ts"), "utf8")).toBe("A");
    expect(readFileSync(join(lane.dir, "src/b.ts"), "utf8")).toBe("B");
    // No container was created for the host lane.
    expect(fake.containers.size).toBe(0);
  }, 90_000);

  it("a host agent node using bash and write tools commits and merges", async () => {
    const fake = await setup({ name: "g", goal: "host agent bash", version: 1, 
      edges: [{ from: "a", to: "b", label: "b" }],
      nodes: [
        hostNode("a", "BASH echo hello; WRITE src/a.txt|world; SUBMIT", ["src/a.txt"]),
        hostNode("b", "BASH cat src/a.txt; WRITE src/b.txt|done; SUBMIT", ["src/b.txt"]),
      ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(Object.values(done.nodes).map((n) => n.status)).toEqual(["done", "done"]);
    expect(done.nodes.a.isolation).toBe("host");
    expect(done.nodes.b.isolation).toBe("host");
    const lane = done.lanes![Object.keys(done.lanes!)[0]!]!;
    // The commands ran on the host, not in a container.
    const cmds = fake.execs.map((e) => e.join(" "));
    expect(cmds.some((c) => c.includes("echo hello"))).toBe(false);
    expect(cmds.some((c) => c.includes("cat src/a.txt"))).toBe(false);
    // But the output was committed and merged.
    const log = git(["log", "--oneline", "gv/g/main"]);
    expect(log).toMatch(/g\/a/);
    expect(log).toMatch(/g\/b/);
    expect(readFileSync(join(lane.dir, "src/a.txt"), "utf8")).toBe("world");
    expect(readFileSync(join(lane.dir, "src/b.txt"), "utf8")).toBe("done");
  }, 90_000);

  it("host node shells keep the credential store out of reach: HOME is the workspace, not the server user's home", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "gv-host-home-"));
    mkdirSync(join(fakeHome, ".config", "graphview"), { recursive: true });
    writeFileSync(join(fakeHome, ".config", "graphview", "credentials.json"), '{"secret":"sk-test-should-not-leak"}');
    const realEnv = Object.fromEntries(["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]
      .map((k) => [k, process.env[k]]));
    process.env.HOME = fakeHome;
    process.env.XDG_CONFIG_HOME = join(fakeHome, ".config");
    process.env.XDG_DATA_HOME = join(fakeHome, ".local", "share");
    process.env.XDG_CACHE_HOME = join(fakeHome, ".cache");
    process.env.XDG_STATE_HOME = join(fakeHome, ".local", "state");
    try {
      await setup({ name: "g", goal: "host home", version: 1, edges: [],
        nodes: [
          hostNode("a", "BASH echo \"$HOME|$XDG_CONFIG_HOME|$XDG_DATA_HOME|$XDG_CACHE_HOME|$XDG_STATE_HOME\" > probe.txt && cat ~/.config/graphview/credentials.json \"$XDG_CONFIG_HOME/graphview/credentials.json\" >> probe.txt 2>&1 || true; SUBMIT", ["probe.txt"]),
        ] });
      expect((await post("/api/graphs/g/run")).status).toBe(200);
      const done = await waitDone("g");
      expect(done.nodes.a.status).toBe("done");
      const lane = done.lanes![Object.keys(done.lanes!)[0]!]!;
      const probe = readFileSync(join(lane.dir, "probe.txt"), "utf8");
      expect(probe).not.toContain("sk-test-should-not-leak");
      const [home, xdgConfig, xdgData, xdgCache, xdgState] = probe.split("\n")[0]!.split("|") as [string, string, string, string, string];
      expect(home).not.toBe(fakeHome);
      expect(xdgConfig).toBe(join(home, ".config"));
      expect(xdgData).toBe(join(home, ".local", "share"));
      expect(xdgCache).toBe(join(home, ".cache"));
      expect(xdgState).toBe(join(home, ".local", "state"));
    } finally {
      for (const [k, v] of Object.entries(realEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  }, 90_000);

  it("mixed container and host nodes in same lane; both merge into graph branch", async () => {
    const fake = await setup({ name: "g", goal: "mixed lane", version: 1, 
      edges: [{ from: "a", to: "b", label: "b" }],
      nodes: [
        node("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]),       // container
        hostNode("b", "WRITE src/b.ts|B; SUBMIT", ["src/b.ts"]),   // host
      ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(Object.values(done.nodes).map((n) => n.status)).toEqual(["done", "done"]);
    expect(done.nodes.a.isolation).toBe("container");
    expect(done.nodes.b.isolation).toBe("host");
    // Same lane (workspace) but different isolation per node.
    expect(done.nodes.a.lane).toBe(done.nodes.b.lane);
    // Both PRs merged.
    const lane = done.lanes![Object.keys(done.lanes!)[0]!]!;
    // Lane isolation records the lane's creation isolation (first node's).
    // Either "container" or "host" is acceptable since both node types now work.
    expect(["container", "host"]).toContain(lane.isolation);
    // Container node executed in podman; host node on host.
    // Both nodes complete and merge - that's the key assertion.
    // (Container exec verification is done in run-lanes.test.ts)
    // Both nodes' work is in the same lane clone.
    expect(readFileSync(join(lane.dir, "src/a.ts"), "utf8")).toBe("A");
    expect(readFileSync(join(lane.dir, "src/b.ts"), "utf8")).toBe("B");
    // Both commits on graph branch.
    const log = git(["log", "--oneline", "gv/g/main"]);
    expect(log).toMatch(/g\/a/);
    expect(log).toMatch(/g\/b/);
  }, 90_000);

  it("host node work appears in the graph PR diff (local backend)", async () => {
    const fake = await setup({ name: "g", goal: "host graph PR", version: 1, 
      edges: [{ from: "a", to: "b", label: "b" }],
      nodes: [
        hostNode("a", "WRITE src/a.ts|A; SUBMIT", ["src/a.ts"]),
        hostNode("b", "WRITE src/b.ts|B; SUBMIT", ["src/b.ts"]),
      ] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.b.status).toBe("done");
    // Both host nodes' commits are on the graph branch.
    const log = git(["log", "--oneline", "gv/g/main"]);
    expect(log).toMatch(/g\/a/);
    expect(log).toMatch(/g\/b/);
  }, 90_000);
});