// Architect-only skills: listed by name in the Architect prompt, never in node instructions.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SkillStore } from "./skills.ts";
import { createProposeHandler, readProposal, writeArchitect } from "./architect.ts";
import { createEngine } from "./engine/engine.ts";
import { architectPrompt } from "./engine/prompt.ts";
import type { Graph } from "../shared/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

let projectDir: string;
let configDir: string;
let dataDir: string;
let store: SkillStore;
let engine: Awaited<ReturnType<typeof createEngine>> | undefined;
const capturedSystems: string[] = [];

const skillInput = (name: string, over: Record<string, unknown> = {}) => ({
  name, description: `Use ${name} carefully`, content: `# ${name}\n\nFull ${name} instructions.\n`, ...over,
});

beforeEach(() => {
  capturedSystems.length = 0;
  projectDir = mkdtempSync(join(tmpdir(), "graphview-architect-skills-project-"));
  configDir = mkdtempSync(join(tmpdir(), "graphview-architect-skills-config-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-architect-skills-data-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GRAPHVIEW_AGENTS_SKILLS_DIR = "";
  process.env.GRAPHVIEW_BUILTIN_SKILLS_DIR = "";
  store = new SkillStore();
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  for (const k of ["GRAPHVIEW_CONFIG_DIR", "GRAPHVIEW_DATA_DIR", "GRAPHVIEW_AGENTS_SKILLS_DIR", "GRAPHVIEW_BUILTIN_SKILLS_DIR"]) delete process.env[k];
  for (const d of [projectDir, configDir, dataDir]) rmSync(d, { recursive: true, force: true });
});

function modelsFor(proposals: unknown[] = [], architectCalls: Array<{ name: string; args: Record<string, unknown> }> = []) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const reply = (ctx: { messages: Message[] }) => {
    const system = ctx.messages.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system as any) : "";
    capturedSystems.push(sys);
    const results = ctx.messages.filter((m) => m.role === "toolResult").length;
    if (sys.includes("You are the Architect")) {
      const call = architectCalls[results];
      if (call) return fauxAssistantMessage(fauxToolCall(call.name, call.args as any), { stopReason: "toolUse" });
      const proposal = proposals[results];
      return proposal
        ? fauxAssistantMessage(fauxToolCall("propose_graph", { graph: proposal as any }), { stopReason: "toolUse" })
        : fauxAssistantMessage("Done designing.");
    }
    if (results === 0) return fauxAssistantMessage(fauxToolCall("submit_output", { files: ["out.txt"], summary: "done" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("node finished.");
  };
  faux.appendResponses(Array.from({ length: 300 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

const graph = (model: string): Graph => ({
  name: "arch-skills", goal: "test", version: 1,  defaultModel: model,
  nodes: [{
    id: "agent", title: "Agent", prompt: "do the work", input: { files: [] },
    output: { files: ["out.txt"], summary: true }, skills: ["design-guide"],
  }], edges: [],
});

describe("Architect-only skills in prompts", () => {
  it("lists Architect skills by name only and marks them Architect-only", () => {
    const p = architectPrompt("g", [], [
      { name: "design-guide", description: "Design guide", default: false, architect: true, scope: "global" },
      { name: "normal", description: "Normal", default: true, scope: "global" },
    ], [{ name: "design-guide", description: "Design guide" }]);
    expect(p).toContain("# Architect skills (for you only)");
    expect(p).toContain("- design-guide — Design guide");
    expect(p).toContain("Call load_skill with a name below before relying on one");
    expect(p).toContain("- normal — Normal [default]");
    expect(p).toContain("never put their names in a node's \"skills\" field");
  });

  it("loads an Architect-only skill through the Architect's load_skill", async () => {
    await store.save("global", skillInput("design-guide", { architect: true }));
    const graphName = "arch-load";
    const { models, model } = modelsFor([], [{ name: "load_skill", args: { name: "design-guide" } }]);
    engine = await createEngine({ projectDir, models, skills: store, onPropose: async () => ({ ok: true, text: "stub" }) });
    const id = await engine.createArchitect({ graphName, model });
    await writeArchitect(projectDir, graphName, { conversationId: id, goal: "g", model: `${model.provider}/${model.modelId}` });
    await engine.sendMessage(id, "read your design guide");
    const loaded = await until("architect load_skill result", async () => {
      const items = (await engine!.items(id)).items as any[];
      return items.find((x) => x.kind === "tool" && x.name === "load_skill" && x.status === "done");
    });
    expect(loaded.result).toContain("Full design-guide instructions.");
    const architectSystem = capturedSystems.find((s) => s.includes("You are the Architect"))!;
    expect(architectSystem).toContain("- design-guide — Use design-guide carefully");
    expect(architectSystem).not.toContain("Full design-guide instructions.");
  }, 60_000);

  it("never includes architect skill bodies in a node's instructions or defaults", async () => {
    await store.save("global", skillInput("design-guide", { architect: true }));
    await store.save("global", skillInput("normal", { default: true }));
    expect((await store.defaults(projectDir)).map((s) => s.name)).toEqual(["normal"]);
    expect((await store.architectSkills(projectDir)).map((s) => s.name)).toEqual(["design-guide"]);

    const { models, model } = modelsFor();
    const ref = `${model.provider}/${model.modelId}`;
    const g = graph(ref);
    execFileSync("git", ["init", "-q"], { cwd: projectDir });
    mkdirSync(join(projectDir, ".graph", g.name), { recursive: true });
    writeFileSync(join(projectDir, ".graph", g.name, "graph.json"), JSON.stringify(g));
    engine = await createEngine({
      projectDir, models, skills: store, onPropose: async () => ({ ok: true, text: "stub" }),
      onProposeSkill: async () => ({ ok: true, text: "stub" }),
    });
    expect(await engine.run.startRun(g.name)).toEqual({ ok: true });
    const nodeId = await until("node conversation", () => engine!.run.nodeConversation(g.name, "agent"));
    await until("node system captured", () => capturedSystems.find((s) => s.includes("do the work")));
    const nodeSystem = capturedSystems.find((s) => s.includes("# Graphview node rules"))!;
    expect(nodeSystem).toContain("## Skill: normal");
    expect(nodeSystem).not.toContain("Full design-guide instructions.");
    expect(nodeSystem).not.toContain("## Skill: design-guide\nUse design-guide carefully\n\n# design-guide");
    expect(nodeSystem).toContain("Architect-only");
    void nodeId;
  }, 60_000);

  it("rejects old proposal fields and accepts a condition loop through the tool", async () => {
    const graphName = "condition-loop";
    const proposal: Graph = {
      name: graphName, goal: "Iterate until the draft is ready", version: 1,
      nodes: [
        { id: "draft", title: "Draft", prompt: "Write or revise draft.md", input: { files: [] },
          output: { files: ["draft.md"], summary: true } },
        { id: "decision", title: "Decide", prompt: "Read the draft for missing sections", kind: "condition",
          input: { files: ["draft.md"] }, output: { files: [], summary: true },
          condition: { routes: [{ name: "ready", description: "All sections are present" }, { name: "revise", description: "Sections are missing" }] } },
        { id: "release", title: "Release", prompt: "Review the graph diff", kind: "milestone",
          input: { files: ["draft.md"] }, output: { files: [], summary: true, check: "test -s draft.md" } },
      ],
      edges: [
        { from: "draft", to: "decision", label: "draft.md" },
        { from: "decision", to: "draft", label: "revise the draft", route: "revise" },
        { from: "decision", to: "release", label: "ready for review", route: "ready" },
      ],
    };
    const { models, model } = modelsFor([{ ...proposal, parallelCap: 2 }, proposal]);
    const handler = createProposeHandler(projectDir);
    const received: unknown[] = [];
    engine = await createEngine({ projectDir, models, onPropose: async (id, raw) => {
      received.push(raw);
      return handler(id, raw);
    } });
    const id = await engine.createArchitect({ graphName, model });
    await writeArchitect(projectDir, graphName, { conversationId: id, goal: proposal.goal, model: `${model.provider}/${model.modelId}` });
    await engine.sendMessage(id, "Plan the draft iteration");
    const saved = await until("loop proposal stored", () => readProposal(projectDir, graphName).catch(() => null));
    expect(received).toEqual([proposal]);
    expect(saved.graph).toMatchObject(proposal);
  }, 60_000);

  it("rejects a proposed graph whose node.skills names an Architect-only skill", async () => {
    await store.save("global", skillInput("design-guide", { architect: true }));
    await store.save("global", skillInput("normal", { default: true }));
    const graphName = "arch-skills";
    const handler = createProposeHandler(projectDir, () => {}, { skills: store });
    const { models, model } = modelsFor();
    engine = await createEngine({ projectDir, models, onPropose: handler });
    const id = await engine.createArchitect({ graphName, model });
    await writeArchitect(projectDir, graphName, { conversationId: id, goal: "g", model: `${model.provider}/${model.modelId}` });
    const base = {
      name: graphName, goal: "g", version: 1, 
      nodes: [{ id: "a", title: "A", prompt: "p", input: { files: [] }, output: { files: ["a.txt"], summary: true }, skills: ["design-guide"] }],
      edges: [],
    };
    const bad = await handler(id, base);
    expect(bad.ok).toBe(false);
    expect(bad.text).toMatch(/skill "design-guide" is Architect-only; it cannot be put in node\.skills/);
    const good = await handler(id, { ...base, nodes: [{ ...base.nodes[0], skills: ["normal"] }] });
    expect(good.ok).toBe(true);
  }, 60_000);
});
