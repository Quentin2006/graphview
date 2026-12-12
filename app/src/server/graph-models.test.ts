// Auto-named graphs, Architect model switching, per-node models and the Architect's model awareness.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "./app.ts";
import { createProposeHandler, createProposeSpecHandler, readArchitect, readProposal, readSpec, readSpecProposal, writeArchitect } from "./architect.ts";
import { FileCredentialStore } from "./engine/credentials.ts";
import { createEngine, type Engine } from "./engine/engine.ts";
import { createGraphviewModels } from "./engine/models.ts";
import { architectPrompt, listAvailableModels, modelsSection } from "./engine/prompt.ts";
import { generateGraphTitle, sanitizeName, slugFromGoal, uniqueName } from "./engine/titles.ts";
import { validGraph } from "./testing/faux.ts";
import { nodeModels } from "./testing/nodemodels.ts";
import type { Graph } from "../shared/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(20);
  }
}

const JSON_HEADERS = { "content-type": "application/json" };

// ---------------------------------------------------------------------------- titles.ts (unit)

describe("generateGraphTitle", () => {
  const fakeModels = (completeSimple: (...a: any[]) => Promise<any>, known = true) =>
    ({ getModel: () => (known ? { id: "t", provider: "p" } : undefined), completeSimple }) as any;
  const reply = (text: string, stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason });
  const title = { provider: "p", modelId: "t" };

  it("asks for a tiny human title and preserves meaningful case and accents", async () => {
    let seen: any;
    const models = fakeModels(async (_m, ctx, opts) => {
      seen = { ctx, opts };
      return reply("  `améliorer    le cache HTTP!`\nextra line");
    });
    const human = await generateGraphTitle("improve caching", { models, titleModel: title });
    expect(human).toBe("Améliorer le cache HTTP");
    expect(sanitizeName(human)).toBe("ameliorer-le-cache-http");
    expect(seen.opts.maxTokens).toBeLessThanOrEqual(30);
    expect(seen.ctx.systemPrompt).toMatch(/human title of 2 to 5 words.*spaces and normal capitalisation/);
    expect(seen.ctx.messages[0].content).toBe("Goal: improve caching\nTitle:");
  });

  it("caps model suggestions at five words", async () => {
    const models = fakeModels(async () => reply("Fix the new search panel today"));
    expect(await generateGraphTitle("a goal", { models, titleModel: title })).toBe("Fix the new search panel");
  });

  it("falls back to a humanised goal slug without a usable model or reply", async () => {
    const goal = "Add a dark mode toggle to the settings page, please";
    const expected = "Add dark mode toggle";
    expect(await generateGraphTitle(goal, {})).toBe(expected);
    expect(await generateGraphTitle(goal, { models: fakeModels(async () => reply("never")) })).toBe(expected);
    expect(await generateGraphTitle(goal, { models: fakeModels(async () => reply("never"), false), titleModel: title })).toBe(expected);
    expect(await generateGraphTitle(goal, { models: fakeModels(async () => { throw new Error("boom"); }), titleModel: title })).toBe(expected);
    expect(await generateGraphTitle(goal, { models: fakeModels(async () => reply("", "error")), titleModel: title })).toBe(expected);
    expect(await generateGraphTitle(goal, { models: fakeModels(async () => reply("!!! ???")), titleModel: title })).toBe(expected);
  });

  it("falls back when completion hangs or model resolution throws", async () => {
    const models = fakeModels(() => new Promise(() => {}));
    expect(await generateGraphTitle("Fix login bug", { models, titleModel: title, timeoutMs: 30 })).toBe("Fix login bug");
    expect(await generateGraphTitle("Fix login bug", { models: { ...models, getModel() { throw new Error("nope"); } }, titleModel: title })).toBe("Fix login bug");
  });

  it("an already-aborted signal skips completion", async () => {
    let called = false;
    const models = fakeModels(async () => { called = true; return reply("Fix things"); });
    const ctl = new AbortController();
    ctl.abort();
    expect(await generateGraphTitle("Fix login bug", { models, titleModel: title, signal: ctl.signal })).toBe("Fix login bug");
    expect(called).toBe(false);
  });

  it("makes ids unique with -2, -3 ... (case-insensitively)", () => {
    expect(uniqueName("dark-mode", ["dark-mode"])).toBe("dark-mode-2");
    expect(uniqueName("dark-mode", ["Dark-Mode", "dark-mode-2"])).toBe("dark-mode-3");
  });

  it("always produces a valid name of at most 40 characters", async () => {
    const long = "Refactor the entire authentication subsystem including sessions tokens and refresh handling";
    const slug = slugFromGoal(long);
    expect(slug).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
    expect(slug.length).toBeLessThanOrEqual(40);
    expect(sanitizeName("a".repeat(100)).length).toBe(40);
    const base = "x".repeat(40);
    const next = uniqueName(base, [base]);
    expect(next.length).toBeLessThanOrEqual(40);
    expect(next.endsWith("-2")).toBe(true);
    expect(slugFromGoal("!!! ???")).toBe("graph");
    expect(slugFromGoal("Übergrößenträger für 3 Nutzer")).toMatch(/^[a-z0-9-]+$/);
  });
});

// ---------------------------------------------------------------------------- the prompt and the propose handler

describe("architect prompt", () => {
  it("lists the available models and documents the node.model rules", async () => {
    const prompt = architectPrompt("g", [
      { ref: "anthropic/claude-opus", name: "Claude Opus", reasoning: true, contextWindow: 200_000 },
      { ref: "local/small", name: "Small" },
    ]);
    expect(prompt).toContain("- anthropic/claude-opus — Claude Opus (reasoning, 200k context)");
    expect(prompt).toContain("- local/small — Small");
    expect(prompt).toContain('"model": "provider/modelId"');
    expect(prompt).toMatch(/OMIT "model"/);
    expect(prompt).toMatch(/exactly one of the refs/);
    expect(prompt).not.toContain("clearly fits that node");
    expect(prompt).not.toContain("Suggest 2 or 3");
    expect(prompt).toMatch(/On an agent, condition, or join, set "model": "provider\/modelId" only when the user asked/i);
    expect(prompt).toMatch(/approved/i);
    expect(prompt).toMatch(/Never set it on your own initiative/i);
    expect(prompt).toMatch(/until the user agrees/i);
    expect(prompt).toMatch(/Do not set "defaultModel" on the graph/i);
    expect(prompt).toContain("Global Run settings are managed outside the graph");
    expect(architectPrompt("g")).toContain("do not set \"model\"");
    expect(modelsSection([])).toContain("do not set");
  });

  it("listAvailableModels reads the registry and never throws", async () => {
    const fake = { getAvailable: async () => [{ provider: "p", id: "m", name: "M", reasoning: true, contextWindow: 1_000_000 }] } as any;
    expect(await listAvailableModels(fake)).toEqual([{ ref: "p/m", name: "M", reasoning: true, contextWindow: 1_000_000 }]);
    expect(await listAvailableModels({ getAvailable: async () => { throw new Error("x"); } } as any)).toEqual([]);
    expect(await listAvailableModels(undefined)).toEqual([]);
  });
});

describe("propose_graph model checks", () => {
  let dir: string;
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "gm-data-"));
    process.env.GRAPHVIEW_DATA_DIR = dataDir;
    dir = mkdtempSync(join(tmpdir(), "gm-proj-"));
  });
  afterEach(() => { delete process.env.GRAPHVIEW_DATA_DIR; });

  const models = { getAvailable: async () => [{ provider: "fx", id: "big" }, { provider: "fx", id: "small" }] } as any;
  const settings = { resolveNodeModel: async () => ({ provider: "fx", modelId: "small" }) };
  const withNodeModel = (model: unknown) => {
    const g = validGraph("g") as any;
    g.nodes[1].model = model;
    return g;
  };

  it("rejects an unknown node.model with the usual error text, listing the valid refs", async () => {
    await writeArchitect(dir, "g", { conversationId: 7, goal: "x", model: "fx/big" });
    const propose = createProposeHandler(dir, () => {}, { models, settings });
    const r = await propose(7, withNodeModel("nope/none"));
    expect(r.ok).toBe(false);
    expect(r.text).toContain("The graph was rejected");
    expect(r.text).toContain('node "b": model "nope/none" is not one of the available models');
    expect(r.text).toContain("fx/big, fx/small");
    expect(await readProposal(dir, "g")).toBeNull();
  });

  it("accepts a listed node.model and takes graph.defaultModel from the node-model setting", async () => {
    await writeArchitect(dir, "g", { conversationId: 7, goal: "x", model: "fx/big" });
    const propose = createProposeHandler(dir, () => {}, { models, settings });
    const r = await propose(7, withNodeModel("fx/big"));
    expect(r.ok).toBe(true);
    const proposal = await readProposal(dir, "g");
    expect(proposal!.graph.defaultModel).toBe("fx/small");
    expect(proposal!.graph.nodes[1]!.model).toBe("fx/big");
    expect(proposal!.graph.nodes[0]!.model).toBeUndefined();
  });

  it("falls back to the Architect's model when no node model resolves, and does not check models without a registry", async () => {
    await writeArchitect(dir, "g", { conversationId: 7, goal: "x", model: "fx/big" });
    const failing = { resolveNodeModel: async () => { throw new Error("no model configured"); } };
    expect((await createProposeHandler(dir, () => {}, { models, settings: failing })(7, withNodeModel(undefined))).ok).toBe(true);
    expect((await readProposal(dir, "g"))!.graph.defaultModel).toBe("fx/big");
    expect((await createProposeHandler(dir)(7, withNodeModel("anything/goes"))).ok).toBe(true);
  });

  it("a non-string node.model is left to the schema check", async () => {
    await writeArchitect(dir, "g", { conversationId: 7, goal: "x", model: "fx/big" });
    const r = await createProposeHandler(dir, () => {}, { models, settings })(7, withNodeModel(42));
    expect(r.ok).toBe(false);
    expect(r.text).toContain("model must be a string");
  });
});

// ---------------------------------------------------------------------------- HTTP: real engine, faux providers

describe("graph creation, Architect model switch and node models over HTTP", () => {
  let dir: string;
  let dataDir: string;
  let configDir: string;
  let engine: Engine;
  let app: ReturnType<typeof createApp>;
  let built: ReturnType<typeof createGraphviewModels>;
  let usedModels: string[];
  let gate: Promise<void> | null;
  let titles: ReturnType<typeof fauxProvider>;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "gm-data-"));
    configDir = mkdtempSync(join(tmpdir(), "gm-config-"));
    dir = mkdtempSync(join(tmpdir(), "gm-proj-"));
    process.env.GRAPHVIEW_DATA_DIR = dataDir;
    process.env.GRAPHVIEW_CONFIG_DIR = configDir;
    for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "OPENAI_API_KEY", "OPENCODE_API_KEY"]) process.env[k] = "";
    built = createGraphviewModels(new FileCredentialStore());
    usedModels = [];
    gate = null;
    const arch = fauxProvider({ provider: "fx", models: [{ id: "big", name: "Big", reasoning: true }, { id: "small", name: "Small" }] });
    arch.appendResponses(Array.from({ length: 60 }, () => async (_c: unknown, _o: unknown, _s: unknown, model: { id: string }) => {
      usedModels.push(model.id);
      if (gate) await gate;
      return fauxAssistantMessage("ok");
    }));
    titles = fauxProvider({ provider: "tt", models: [{ id: "title" }] });
    built.models.setProvider(arch.provider);
    built.models.setProvider(titles.provider);
    await built.settings.update({ architectModel: "fx/big", defaultNodeModel: "fx/small", titleModel: "tt/title" });
    engine = await createEngine({
      projectDir: dir, models: built.models, settings: built.settings,
      onPropose: createProposeHandler(dir, () => {}, { models: built.models, settings: built.settings }),
      onProposeSpec: createProposeSpecHandler(dir),
    });
    app = createApp({ projectDir: dir, engine, settings: { models: built.models, store: built.store, settings: built.settings } });
  });

  afterEach(async () => {
    gate = null;
    await app.close();
    await engine.close().catch(() => {});
    for (const k of ["GRAPHVIEW_DATA_DIR", "GRAPHVIEW_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "OPENAI_API_KEY", "OPENCODE_API_KEY"]) delete process.env[k];
    for (const d of [dir, dataDir, configDir]) rmSync(d, { recursive: true, force: true });
  });

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, ...(body === undefined ? {} : { headers: JSON_HEADERS, body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const createGraph = (body: Record<string, unknown>) => call("POST", "/api/graphs", body);

  it("requires a reviewed spec before compilation and stores a task-traceable graph proposal", async () => {
    const created = await createGraph({ name: "spec-guide", goal: "Write a guide", specFirst: true });
    expect(created.status).toBe(201);
    const meta = await readArchitect(dir, "spec-guide");
    expect(meta?.specFirst).toBe(true);
    const spec = {
      requirements: [{ id: "R1", text: "Write a guide" }], design: ["Use one file"],
      tasks: [{ id: "T1", title: "Draft", description: "Write the guide", requirements: ["R1"], dependsOn: [], outputs: ["guide.md"] }],
    };
    expect(await createProposeSpecHandler(dir)(meta!.conversationId, spec)).toMatchObject({ ok: true });
    expect(await readSpecProposal(dir, "spec-guide")).toEqual(spec);
    const approved = await call("POST", "/api/graphs/spec-guide/spec/approve");
    expect(approved.status).toBe(200);
    expect(await readSpec(dir, "spec-guide")).toEqual(spec);
    const graphView = await call("GET", "/api/graphs/spec-guide");
    expect(graphView.body.proposal.graph.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "t1", taskIds: ["T1"] }),
      expect.objectContaining({ id: "spec-coverage", kind: "milestone" }),
    ]));
    expect(graphView.body.coverage).toEqual([{ requirement: "R1", tasks: ["T1"], nodes: ["t1"], result: "pending" }]);
  });

  it("approve returns 422, not 500, for a malformed on-disk spec proposal", async () => {
    expect((await createGraph({ name: "bad-spec", goal: "Write a guide", specFirst: true })).status).toBe(201);
    const proposalPath = join(dir, ".graph", "bad-spec", "spec-proposal.json");
    writeFileSync(proposalPath, JSON.stringify({
      requirements: [{ id: "R1", text: "Write a guide" }], design: ["Use one file"],
      tasks: [{ id: "T1", title: "Draft", description: "Write it", requirements: ["R1"], outputs: ["guide.md"] }],
    }) + "\n");
    const approved = await call("POST", "/api/graphs/bad-spec/spec/approve");
    expect(approved.status).toBe(422);
    expect((approved.body.errors as string[]).join(" ")).toMatch(/dependsOn/);
    expect(existsSync(proposalPath)).toBe(true); // left in place for the user to fix or reject
    expect(existsSync(join(dir, ".graph", "bad-spec", "spec.json"))).toBe(false);
  });

  describe("POST /graphs", () => {
    it("generates a name from the goal with the title model, and makes it unique", async () => {
      titles.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("Dark Mode Toggle")));
      const a = await createGraph({ goal: "Add a dark mode toggle" });
      expect(a.status).toBe(201);
      expect(a.body).toEqual({ name: "dark-mode-toggle", title: "Dark Mode Toggle", goal: "Add a dark mode toggle", model: "fx/big" });
      const b = await createGraph({ goal: "Add a dark mode toggle", name: "  " });
      expect(b.status).toBe(201);
      expect(b.body.name).toBe("dark-mode-toggle-2");
      expect(existsSync(join(dataDir))).toBe(true);
      const graphDir = join(dir, ".graph", a.body.name);
      expect(JSON.parse(readFileSync(join(graphDir, "meta.json"), "utf8"))).toEqual({ title: "Dark Mode Toggle" });
      expect(existsSync(join(graphDir, "graph.json"))).toBe(false);
      expect((await call("GET", "/api/graphs/dark-mode-toggle")).body.title).toBe("Dark Mode Toggle");
      const list = (await call("GET", "/api/graphs")).body.map((g: any) => [g.name, g.title]);
      expect(list).toEqual([["dark-mode-toggle", "Dark Mode Toggle"], ["dark-mode-toggle-2", "Dark Mode Toggle"]]);
    });

    it("falls back to a slug of the goal when the title model fails", async () => {
      titles.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" })]);
      const r = await createGraph({ goal: "Fix the flaky login test" });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ name: "fix-flaky-login-test", title: "Fix flaky login test" });
    });

    it("two concurrent creates with the same generated name get different names", async () => {
      titles.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("Same name")));
      const [a, b] = await Promise.all([createGraph({ goal: "one" }), createGraph({ goal: "two" })]);
      expect([a.status, b.status]).toEqual([201, 201]);
      expect([a.body.name, b.body.name].sort()).toEqual(["same-name", "same-name-2"]);
    });

    it("an explicit name still validates and 409s on a duplicate", async () => {
      expect((await createGraph({ goal: "x", name: "bad name!" })).status).toBe(400);
      expect((await createGraph({ goal: "x", name: 5 })).status).toBe(400);
      expect((await createGraph({ name: "ok", goal: "  " })).status).toBe(400);
      const first = await createGraph({ name: "mine", goal: "x" });
      expect(first.status).toBe(201);
      expect(first.body.name).toBe("mine");
      expect((await createGraph({ name: "mine", goal: "x" })).status).toBe(409);
    });

    it("takes an optional Architect model, validated against the available models", async () => {
      const bad = await createGraph({ goal: "x", name: "a1", model: "nope/none" });
      expect(bad.status).toBe(400);
      expect(bad.body.errors[0]).toContain("not available");
      expect((await createGraph({ goal: "x", name: "a1", model: "garbage" })).status).toBe(400);
      expect(await readArchitect(dir, "a1")).toBeNull();
      const ok = await createGraph({ goal: "x", name: "a1", model: "fx/small" });
      expect(ok.status).toBe(201);
      expect(ok.body.model).toBe("fx/small");
      expect((await readArchitect(dir, "a1"))!.model).toBe("fx/small");
      await until("the Architect used the small model", () => usedModels.includes("small"));
      expect((await call("GET", "/api/graphs/a1")).body.architectModel).toBe("fx/small");
    });

    it("defaults the Architect model to the architect setting", async () => {
      await built.settings.update({ architectModel: "fx/small" });
      const r = await createGraph({ goal: "x", name: "d1" });
      expect(r.body.model).toBe("fx/small");
    });

    it("works the same under /projects/:pid", async () => {
      const pid = (await call("GET", "/api/projects")).body[0].id;
      titles.setResponses([fauxAssistantMessage("Scoped name")]);
      const r = await createGraph({ goal: "x" }).then(() => call("POST", `/api/projects/${pid}/graphs`, { goal: "y" }));
      expect(r.status).toBe(201);
      expect(r.body.name).toMatch(/^(scoped-name|y)/);
    });

    it("a draft graph (no graph.json yet) reports architectModel", async () => {
      await createGraph({ name: "drafty", goal: "x" });
      const g = (await call("GET", "/api/graphs/drafty")).body;
      expect(g.draft).toBe(true);
      expect(g.architectModel).toBe("fx/big");
      expect(g.graph.defaultModel).toBe("fx/big");
    });
  });

  describe("POST /graphs/:name/architect/model", () => {
    it("switches the model of the existing conversation and keeps the transcript", async () => {
      await createGraph({ name: "sw", goal: "plan it" });
      const before = (await readArchitect(dir, "sw"))!;
      await until("first turn", async () => usedModels.length > 0 && !(await engine.items(before.conversationId)).busy);
      const r = await call("POST", "/api/graphs/sw/architect/model", { model: "fx/small" });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, model: "fx/small" });
      const after = (await readArchitect(dir, "sw"))!;
      expect(after).toEqual({ ...before, model: "fx/small" }); // same conversation, only the model changed
      expect((await call("GET", "/api/graphs/sw")).body.architectModel).toBe("fx/small");
      const items = (await engine.items(before.conversationId)).items;
      expect(items.length).toBeGreaterThan(0);
      usedModels.length = 0;
      expect((await call("POST", "/api/graphs/sw/architect/messages", { text: "and now?" })).status).toBe(200);
      await until("next turn on the new model", () => usedModels.at(-1) === "small");
    });

    it("is refused with 409 while the Architect is mid-turn", async () => {
      let release!: () => void;
      gate = new Promise<void>((r) => { release = r; });
      await createGraph({ name: "busy", goal: "plan it" });
      await until("turn started", () => usedModels.length > 0);
      const meta = (await readArchitect(dir, "busy"))!;
      const r = await call("POST", "/api/graphs/busy/architect/model", { model: "fx/small" });
      expect(r.status).toBe(409);
      expect(r.body.errors[0]).toMatch(/answering/);
      expect((await readArchitect(dir, "busy"))!.model).toBe("fx/big");
      release();
      await until("idle", async () => !(await engine.items(meta.conversationId)).busy);
      expect((await call("POST", "/api/graphs/busy/architect/model", { model: "fx/small" })).status).toBe(200);
    });

    it("validates the request", async () => {
      await createGraph({ name: "val", goal: "x" });
      expect((await call("POST", "/api/graphs/val/architect/model", { model: "nope/none" })).status).toBe(400);
      expect((await call("POST", "/api/graphs/val/architect/model", {})).status).toBe(400);
      expect((await call("POST", "/api/graphs/val/architect/model", { model: null })).status).toBe(400);
      expect((await call("POST", "/api/graphs/missing/architect/model", { model: "fx/small" })).status).toBe(404);
      expect((await call("POST", "/api/graphs/bad name/architect/model", { model: "fx/small" })).status).toBe(400);
      expect((await readArchitect(dir, "val"))!.model).toBe("fx/big");
    });
  });

  describe("PUT/POST /graphs/:name/nodes/:node/model", () => {
    const writeGraph = () => {
      mkdirSync(join(dir, ".graph", "g"), { recursive: true });
      const g = { ...(validGraph("g") as any), version: 3, defaultModel: "fx/small" };
      writeFileSync(join(dir, ".graph", "g", "graph.json"), JSON.stringify(g, null, 2) + "\n");
    };
    const onDisk = () => JSON.parse(readFileSync(join(dir, ".graph", "g", "graph.json"), "utf8")) as Graph;

    it("sets and clears a node's model, bumping the version each write (PUT CAS sees it)", async () => {
      writeGraph();
      const set = await call("PUT", "/api/graphs/g/nodes/b/model", { model: "fx/big" });
      expect(set.status).toBe(200);
      expect(set.body.ok).toBe(true);
      expect(set.body.graph.nodes.find((n: any) => n.id === "b").model).toBe("fx/big");
      expect(set.body.graph.version).toBe(4);
      expect(onDisk().nodes[1]!.model).toBe("fx/big");
      expect(onDisk().nodes[0]!.model).toBeUndefined();
      expect(onDisk().version).toBe(4);
      const cleared = await call("POST", "/api/graphs/g/nodes/b/model", { model: null });
      expect(cleared.status).toBe(200);
      expect("model" in onDisk().nodes[1]!).toBe(false);
      expect(onDisk().version).toBe(5);
      expect(onDisk().defaultModel).toBe("fx/small");
      expect((await call("GET", "/api/graphs/g")).body.graph.nodes[1].model).toBeUndefined();
    });

    it("rejects unknown models, missing bodies, unknown nodes and graphs", async () => {
      writeGraph();
      expect((await call("PUT", "/api/graphs/g/nodes/b/model", { model: "nope/none" })).status).toBe(400);
      expect((await call("PUT", "/api/graphs/g/nodes/b/model", { model: 3 })).status).toBe(400);
      expect((await call("PUT", "/api/graphs/g/nodes/b/model", {})).status).toBe(400);
      expect((await call("PUT", "/api/graphs/g/nodes/zzz/model", { model: "fx/big" })).status).toBe(404);
      expect((await call("PUT", "/api/graphs/nope/nodes/b/model", { model: "fx/big" })).status).toBe(404);
      expect(onDisk().nodes[1]!.model).toBeUndefined();
    });

    it("is refused with 409 for running and done nodes, allowed for waiting and failed ones", async () => {
      writeGraph();
      const nodes: Record<string, { status: string }> = { a: { status: "done" }, b: { status: "running" } };
      const fake = { run: { runView: async () => ({ status: "running", nodes, inbox: [] }) } };
      const fakeApp = createApp({ projectDir: dir, engine: fake as any });
      const put = (node: string, model: string | null) =>
        fakeApp.request(`/api/graphs/g/nodes/${node}/model`, { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ model }) });
      expect((await put("a", "x/y")).status).toBe(409);
      expect((await put("b", "x/y")).status).toBe(409);
      expect((await put("b", null)).status).toBe(409);
      expect(onDisk().nodes.every((n) => n.model === undefined)).toBe(true);
      nodes.b!.status = "failed";
      expect((await put("b", "x/y")).status).toBe(200);
      nodes.a!.status = "waiting";
      expect((await put("a", "x/z")).status).toBe(200);
      expect(onDisk().nodes.map((n) => n.model)).toEqual(["x/z", "x/y"]);
    });

    it("serializes concurrent edits of different nodes (no lost update)", async () => {
      writeGraph();
      const [r1, r2] = await Promise.all([
        call("PUT", "/api/graphs/g/nodes/a/model", { model: "fx/big" }),
        call("PUT", "/api/graphs/g/nodes/b/model", { model: "fx/small" }),
      ]);
      expect([r1.status, r2.status]).toEqual([200, 200]);
      expect(onDisk().nodes.map((n) => n.model)).toEqual(["fx/big", "fx/small"]);
      expect(onDisk().version).toBe(5); // one bump per serialized write
    });
  });
});

// ---------------------------------------------------------------------------- run.ts: model resolution

describe("running nodes picks the right model", () => {
  let dir: string;
  let dataDir: string;
  let engine: Engine | undefined;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "gm-run-data-"));
    process.env.GRAPHVIEW_DATA_DIR = dataDir;
    dir = mkdtempSync(join(tmpdir(), "gm-run-proj-"));
  });
  afterEach(async () => {
    await engine?.close().catch(() => {});
    engine = undefined;
    delete process.env.GRAPHVIEW_DATA_DIR;
    for (const d of [dir, dataDir]) rmSync(d, { recursive: true, force: true });
  });

  const node = (id: string, directive: string, out: string, model?: string) => ({
    id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: [] }, output: { files: [out], summary: true as const }, ...(model ? { model } : {}),
  });

  it("uses the settings' default node model when neither the node nor the graph sets one, and fails a node whose model is unavailable", async () => {
    const { models, model } = nodeModels();
    let asked = 0;
    const settings = { resolveNodeModel: async () => { asked++; return model; } };
    engine = await createEngine({ projectDir: dir, models, settings, onPropose: async () => ({ ok: true, text: "stub" }) });
    const graph: Graph = {
      name: "g", goal: "x", version: 1,  edges: [],
      nodes: [node("a", "WRITE src/a.ts|a; SUBMIT", "src/a.ts"), node("b", "WRITE src/b.ts|b; SUBMIT", "src/b.ts", "nope/none")],
    };
    mkdirSync(join(dir, ".graph", "g"), { recursive: true });
    writeFileSync(join(dir, ".graph", "g", "graph.json"), JSON.stringify(graph));
    const app = createApp({ projectDir: dir, engine });
    expect((await app.request("/api/graphs/g/run", { method: "POST" })).status).toBe(200);
    const live = await until("the run to settle", async () => {
      const v = ((await (await app.request("/api/graphs/g")).json()) as any).live;
      return v && (v.status === "attention" || v.status === "done") ? v : null;
    });
    expect(live.nodes.a.status).toBe("done");
    expect(asked).toBeGreaterThan(0);
    expect(live.nodes.b.status).toBe("failed");
    expect(live.nodes.b.failure).toContain("nope/none");
    expect(live.nodes.b.failure).toMatch(/not available/);
    expect(existsSync(join(dir, "src", "b.ts"))).toBe(false);

    // Fix the node's model, retry: the new conversation uses it.
    const put = await app.request("/api/graphs/g/nodes/b/model", { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ model: null }) });
    expect(put.status).toBe(200);
    expect((await app.request("/api/graphs/g/nodes/b/retry", { method: "POST" })).status).toBe(200);
    const again = await until("b to finish after the retry", async () => {
      const v = ((await (await app.request("/api/graphs/g")).json()) as any).live;
      return v?.nodes.b.status === "done" ? v : null;
    });
    expect(again.nodes.b.status).toBe("done");
  });

  it("fails the node with a readable message when no default model can be resolved", async () => {
    const { models } = nodeModels();
    const settings = { resolveNodeModel: async () => { throw new Error("no model configured: open Settings"); } };
    engine = await createEngine({ projectDir: dir, models, settings, onPropose: async () => ({ ok: true, text: "stub" }) });
    const graph: Graph = { name: "g", goal: "x", version: 1,  edges: [], nodes: [node("a", "SUBMIT", "src/a.ts")] };
    mkdirSync(join(dir, ".graph", "g"), { recursive: true });
    writeFileSync(join(dir, ".graph", "g", "graph.json"), JSON.stringify(graph));
    const app = createApp({ projectDir: dir, engine });
    expect((await app.request("/api/graphs/g/run", { method: "POST" })).status).toBe(200);
    const live = await until("the run to need attention", async () => {
      const v = ((await (await app.request("/api/graphs/g")).json()) as any).live;
      return v?.status === "attention" ? v : null;
    });
    expect(live.nodes.a.status).toBe("failed");
    expect(live.nodes.a.failure).toContain("no model configured: open Settings");
  });
});
