// Protected-path hold: a submission touching hooks/container config/CI/env waits for the user
// before it is committed or published. Host lanes keep the test fast (no container needed).
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { resetTestFakePodman, testFakePodman } from "./run.ts";
import { resetPodmanCache } from "./podman.ts";
import { setIsolationSettingsProvider } from "./run.ts";
import { systemGitRunner, type GitRunner } from "./gitflow.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 60_000): Promise<T> {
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
const hasFile = (ref: string, path: string): boolean => {
  try { execFileSync("git", ["cat-file", "-e", `${ref}:${path}`], { cwd: dir, stdio: "ignore" }); return true; }
  catch { return false; }
};

/** Fake runtime whose `exec` really runs the command on the host, in the lane dir. */
function bashPodman() {
  const fake = testFakePodman();
  return async (args: string[], o?: any) => {
    if (args[0] === "exec") {
      let i = 1;
      while (args[i] === "-w") i += 2;
      const cwd = args[i - 1] ?? dir;
      const cmd = args.slice(i + 1);
      try {
        return { ok: true, code: 0, stdout: execFileSync(cmd[0]!, cmd.slice(1), { cwd, encoding: "utf8", env: process.env }), stderr: "" };
      } catch (e: any) {
        return { ok: false, code: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? String(e) };
      }
    }
    return fake.runner(args, o);
  };
}

const hostNode = (id: string, directive: string): GraphNode => ({
  id, title: `Node ${id}`, prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files: [], summary: true }, isolation: "host",
});

async function setup(graph: Graph, extra: { podmanRunner?: Parameters<typeof createEngine>[0]["podmanRunner"]; gitRunner?: GitRunner } = {}): Promise<void> {
  dataDir = mkdtempSync(join(tmpdir(), "gv-protected-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GV_TEST_HOST_ISOLATION = "0";
  process.env.GV_TEST_FAKE_PODMAN = "1";
  resetTestFakePodman();
  resetPodmanCache();
  dir = mkdtempSync(join(tmpdir(), "gv-protected-"));
  git(["init", "-b", "main", "-q"]);
  git(["config", "user.name", "Graphview Test"]);
  git(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "initial\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "initial"]);
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: "faux/faux-1" }, null, 2));
  setIsolationSettingsProvider(() => ({ prBackend: "local" }));
  const { models } = nodeModels();
  engine = await createEngine({ projectDir: dir, models, ...(extra.podmanRunner ? { podmanRunner: extra.podmanRunner } : {}), ...(extra.gitRunner ? { gitRunner: extra.gitRunner } : {}), onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: { provider: "faux", modelId: "faux-1" } });
  await testFakePodman();
}

afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  for (const k of ["GV_TEST_HOST_ISOLATION", "GV_TEST_FAKE_PODMAN", "GRAPHVIEW_DATA_DIR"]) delete process.env[k];
});

const post = (path: string, body?: unknown) => app!.request(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await (await app!.request(`/api/graphs/${name}`)).json() as any).live as LiveRunState | null;
const waitDone = (name: string) => until(`run ${name} done`, async () => {
  const v = await view(name);
  return v && ["done", "attention"].includes(v.status) ? v : null;
});
const graph = (nodes: GraphNode[]): Graph => ({ name: "g", goal: "protected paths", version: 1, nodes, edges: [] });

describe("protected-path hold", () => {
  it("holds a protected change, shows its diff, and Allow commits it", async () => {
    await setup(graph([hostNode("a", `WRITE .graph/hooks.json|{"events":{}}; SUBMIT`)]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("protected hold", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "a" && i.kind === "held" && !i.resolved));
    expect(item.reason).toBe("protected paths");
    expect(item.text).toContain(".graph/hooks.json");
    expect(item.text).toContain(`+{"events":{}}`); // the diff of just that file
    expect(await engine!.run.decideHeld("g", "a", item.taskId!, true)).toBe(true);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(git(["show", "gv/g/main:.graph/hooks.json"])).toBe(`{"events":{}}`);
  }, 90_000);

  it("Deny records the rejection and leaves the protected change uncommitted", async () => {
    await setup(graph([hostNode("a", `WRITE .graph/hooks.json|{"events":{}}; SUBMIT`)]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("protected hold", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "a" && i.kind === "held" && !i.resolved));
    expect(await engine!.run.decideHeld("g", "a", item.taskId!, false)).toBe(true);
    const held = await waitDone("g");
    expect(held.nodes.a.status).toBe("held");
    expect(held.inbox.filter((i) => !i.resolved)).toMatchObject([
      { kind: "raise", node: "a", reason: "changes-requested" },
    ]);
    expect(hasFile("gv/g/main", ".graph/hooks.json")).toBe(false);
  }, 90_000);

  it("does not hold an ordinary change", async () => {
    await setup(graph([hostNode("a", "WRITE src/a.ts|A; SUBMIT")]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.inbox.filter((i) => i.kind === "held")).toEqual([]);
  }, 90_000);

  it("holds a protected file the node's check wrote into the same lane", async () => {
    const node = hostNode("a", "WRITE src/a.ts|A; SUBMIT");
    node.output = { files: [], summary: true, check: `mkdir -p .graph && echo '{"events":{}}' > .graph/hooks.json` };
    await setup(graph([node]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // The check runs after the node's own writes, and commitAll would publish its file too.
    const item = await until("check-written protected hold", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "a" && i.kind === "held" && !i.resolved));
    expect(item.reason).toBe("protected paths");
    expect(item.text).toContain(".graph/hooks.json");
    expect(await engine!.run.decideHeld("g", "a", item.taskId!, false)).toBe(true);
    const held = await waitDone("g");
    expect(held.nodes.a.status).toBe("held");
    expect(hasFile("gv/g/main", ".graph/hooks.json")).toBe(false);
  }, 90_000);

  it("holds a protected change the node committed itself before submitting a clean tree", async () => {
    // Container nodes run bash without the host command gate, and the fake runtime below really
    // executes it, so this node can `git commit` the protected file and then submit a clean tree.
    await setup(graph([{ ...hostNode("a", "BASH mkdir -p .graph && echo > .graph/hooks.json && git add .graph/hooks.json && git -c user.name=T -c user.email=t@e commit -qm node-commit; SUBMIT"), isolation: "container" as const }]), { podmanRunner: bashPodman() });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("committed protected hold", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "a" && i.kind === "held" && !i.resolved));
    expect(item.reason).toBe("protected paths");
    expect(item.text).toContain(".graph/hooks.json");
    expect(item.text).toContain("diff --git"); // the diff from the base, not the (clean) worktree
    expect(await engine!.run.decideHeld("g", "a", item.taskId!, false)).toBe(true);
    const held = await waitDone("g");
    expect(held.nodes.a.status).toBe("held");
    expect(hasFile("gv/g/main", ".graph/hooks.json")).toBe(false); // a Deny publishes nothing, committed or not
  }, 90_000);

  it("holds a protected commit left by an earlier attempt even when this attempt does not touch it", async () => {
    // Attempt 1 commits the protected file, then ends its turn without submitting, so the retry
    // resets the per-attempt checkpoint. Attempt 2's baseline snapshots that leftover, and it still
    // publishes the whole lane head.
    const node = {
      ...hostNode("a", "BASH mkdir -p .graph && echo > .graph/hooks.json && git add .graph/hooks.json && git -c user.name=T -c user.email=t@e commit -qm node-commit; SUBMIT ON RETRY"),
      isolation: "container" as const,
    };
    await setup(graph([node]), { podmanRunner: bashPodman() });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("leftover protected hold", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "a" && i.kind === "held" && !i.resolved && i.reason === "protected paths"));
    expect(item.text).toContain(".graph/hooks.json");
    expect((await view("g"))!.nodes.a.attempt).toBe(2);
    expect(await engine!.run.decideHeld("g", "a", item.taskId!, false)).toBe(true);
    expect((await waitDone("g")).nodes.a.status).toBe("held");
    expect(hasFile("gv/g/main", ".graph/hooks.json")).toBe(false);
  }, 90_000);

  it("holds instead of skipping when the ranged diff from the base fails", async () => {
    const gitRunner: GitRunner = async (args, cwd, env, opts) => {
      if (args[0] === "diff" && args.includes("--name-only")) return { ok: false, code: 128, stdout: "", stderr: "fatal: bad base" };
      return systemGitRunner(args, cwd, env, opts);
    };
    await setup(graph([hostNode("a", "WRITE .graph/hooks.json|{}; SUBMIT")]), { gitRunner });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("ranged-failure hold", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "a" && i.kind === "held" && !i.resolved));
    expect(item.reason).toBe("protected paths");
    expect(item.text).toContain("fatal: bad base");
    expect(item.text).toContain(".graph/hooks.json"); // the status hit is kept, not discarded
    expect(await engine!.run.decideHeld("g", "a", item.taskId!, false)).toBe(true);
    expect((await waitDone("g")).nodes.a.status).toBe("held");
  }, 90_000);

  it("holds a differently-cased variant of a protected path", async () => {
    await setup(graph([hostNode("a", "WRITE .GRAPH/hooks.json|{\"events\":{}}; SUBMIT")]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("case-variant hold", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "a" && i.kind === "held" && !i.resolved));
    expect(item.reason).toBe("protected paths");
    expect(item.text).toContain(".GRAPH/hooks.json");
    expect(await engine!.run.decideHeld("g", "a", item.taskId!, false)).toBe(true);
    expect((await waitDone("g")).nodes.a.status).toBe("held");
  }, 90_000);

  it("protects a project-configured path in addition to the defaults", async () => {
    await setup(graph([hostNode("a", "WRITE deploy/secret.txt|s3cret; SUBMIT")]));
    writeFileSync(join(dir, ".graph", "protected-paths.json"), JSON.stringify({ paths: ["deploy/**"] }));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("configured hold", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "a" && i.kind === "held" && !i.resolved));
    expect(item.reason).toBe("protected paths");
    expect(item.text).toContain("deploy/secret.txt");
  }, 90_000);
});
