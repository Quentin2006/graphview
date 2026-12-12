import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { TokenStore } from "./api-tokens.ts";
import { createProjects, type Projects } from "./projects.ts";
import { projectDataDir } from "./engine/paths.ts";
import type { Engine } from "./engine/engine.ts";
import type { LiveRunState } from "../shared/runstate.ts";

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const model = { provider: "faux", modelId: "m" };

let defaultDir: string, otherDir: string, configDir: string, dataDir: string;
let projects: Projects, app: ReturnType<typeof createApp>, defaultId: string, otherId: string;

const liveOf = (state: LiveRunState) => ({
  runView: async () => state,
  sidebarView: async () => state,
  answerQuestion: async () => true,
  decideHeld: async () => true,
  retryNode: async () => ({ ok: true as const }),
});
const fakeEngine = (state: LiveRunState) => ({ close: async () => {}, run: liveOf(state) }) as unknown as Engine;

const writeGraph = (dir: string, name: string) => {
  mkdirSync(join(dir, ".graph", name), { recursive: true });
  writeFileSync(join(dir, ".graph", name, "graph.json"), JSON.stringify({
    name, goal: "Goal", version: 1,
    nodes: [{ id: "n1", title: "Node One", prompt: "p", input: { files: [] }, output: { files: [], summary: true } }],
    edges: [],
  }));
};

beforeEach(async () => {
  configDir = tmp("graphview-fcfg-"); dataDir = tmp("graphview-fdata-");
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  defaultDir = tmp("graphview-fdef-"); otherDir = tmp("graphview-foth-");
  const base = (over: Partial<LiveRunState>): LiveRunState => ({ status: "running", nodes: {}, inbox: [], ...over });
  const defaultEngine = fakeEngine(base({
    nodes: { n1: { status: "needs-user", conversationId: 1 } },
    inbox: [{ id: "q1", kind: "question", node: "n1", conversationId: 1, taskId: 7, text: "Which db?" }],
  }));
  projects = createProjects({
    defaultProjectDir: defaultDir, models: {} as never, defaultEngine,
    makeEngine: async () => fakeEngine(base({
      nodes: { n1: { status: "failed", conversationId: 1, failure: "boom" } },
      inbox: [{ id: "h1", kind: "held", node: "n1", conversationId: 1, taskId: 3, text: "make deploy" }],
    })),
  });
  app = createApp({ projectDir: defaultDir, engine: defaultEngine, defaultModel: model, projects, tokens: new TokenStore() });
  const list = (await (await app.request("/api/projects")).json()) as Array<{ id: string }>;
  defaultId = list[0]!.id;
  const added = await app.request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: otherDir }),
  });
  otherId = ((await added.json()) as { id: string }).id;
});

afterEach(async () => {
  await projects.close();
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  delete process.env.GRAPHVIEW_DATA_DIR;
  for (const d of [defaultDir, otherDir, configDir, dataDir]) rmSync(d, { recursive: true, force: true });
});

describe("GET /api/inbox", () => {
  it("aggregates items across two projects with the fields the inline actions need", async () => {
    writeGraph(defaultDir, "alpha");
    writeGraph(otherDir, "beta");
    // A pending Architect proposal in the other project.
    const pDir = join(projectDataDir(otherDir), "graphs", "beta");
    mkdirSync(pDir, { recursive: true });
    writeFileSync(join(pDir, "proposal.json"), JSON.stringify({ graph: null, diff: [], createdAt: "2026-01-01T00:00:00Z", base: { version: 0, sha256: null } }));

    const res = await app.request("/api/inbox");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<Record<string, unknown>>; total: number };
    expect(body.total).toBe(body.items.length);
    expect(body.items).toMatchObject([
      { kind: "question", projectId: defaultId, graph: "alpha", node: "n1", nodeTitle: "Node One", taskId: 7, inboxId: "q1", text: "Which db?" },
      { kind: "held", projectId: otherId, graph: "beta", node: "n1", taskId: 3, text: "make deploy" },
      { kind: "proposal", projectId: otherId, graph: "beta", createdAt: "2026-01-01T00:00:00Z" },
    ]);
  });

  it("answers the same on /api/v1/inbox and an empty inbox for a graph-less server", async () => {
    const empty = (await (await app.request("/api/v1/inbox")).json()) as { items: unknown[]; total: number };
    expect(empty).toEqual({ items: [], total: 0 });
  });

  it("filters /api/v1/inbox by the token's project allowlist (never leaks another project)", async () => {
    writeGraph(defaultDir, "alpha");
    writeGraph(otherDir, "beta");
    const tokens = new TokenStore();
    const scoped = await tokens.create({ name: "alpha-only", scopes: ["read"], projects: [defaultId] });
    const none = await tokens.create({ name: "no-projects", scopes: ["read"], projects: [] });
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

    const res = await app.request("/api/v1/inbox", { headers: bearer(scoped.token) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<Record<string, unknown>>; total: number };
    expect(body.items).toMatchObject([
      { kind: "question", projectId: defaultId, graph: "alpha", taskId: 7 },
    ]);
    expect(body.items.every((i) => i.projectId === defaultId)).toBe(true);
    expect(body.total).toBe(body.items.length);

    const emptyRes = await app.request("/api/v1/inbox", { headers: bearer(none.token) });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ items: [], total: 0 });
  });
});
