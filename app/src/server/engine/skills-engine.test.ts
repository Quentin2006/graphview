// End-to-end wiring of skills into node prompts, node/Architect tools and @mentions.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "../testing/tmp.ts";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createEngine, type Engine } from "./engine.ts";
import { createProposeHandler, createProposeSkillHandler, writeArchitect } from "../architect.ts";
import { SkillStore } from "../skills.ts";
import { KnowledgeStore } from "../knowledge.ts";
import { createProposeKnowledgeHandler } from "../architect.ts";
import type { KnowledgeProposal } from "../../shared/knowledge.ts";
import type { Graph } from "../../shared/types.ts";

const textOf = (c: unknown): string => typeof c === "string" ? c
  : Array.isArray(c) ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

let projectDir: string;
let configDir: string;
let dataDir: string;
let store: SkillStore;
let engine: Engine | undefined;

beforeEach(() => {
  capturedSystems.length = 0;
  projectDir = mkdtempSync(join(tmpdir(), "graphview-skills-engine-project-"));
  configDir = mkdtempSync(join(tmpdir(), "graphview-skills-engine-config-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-skills-engine-data-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GRAPHVIEW_AGENTS_SKILLS_DIR = join(configDir, "agents", "skills");
  mkdirSync(process.env.GRAPHVIEW_AGENTS_SKILLS_DIR, { recursive: true });
  store = new SkillStore(configDir);
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  for (const k of ["GRAPHVIEW_CONFIG_DIR", "GRAPHVIEW_DATA_DIR", "GRAPHVIEW_AGENTS_SKILLS_DIR"]) delete process.env[k];
  for (const d of [projectDir, configDir, dataDir]) rmSync(d, { recursive: true, force: true });
});

const skillInput = (name: string, over: Record<string, unknown> = {}) => ({
  name, description: `Use ${name} carefully`, content: `# ${name}\n\nFull ${name} instructions.\n`, ...over,
});

/** Faux model: node calls load_skill (if asked) then submits; Architect performs one preset tool call sequence. */
const capturedSystems: string[] = [];
function modelsFor(architectCalls: Array<{ name: string; args: Record<string, unknown> }>) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const system = msgs.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system as any) : "";
    capturedSystems.push(sys);
    const results = msgs.filter((m) => m.role === "toolResult").length;
    if (sys.includes("You are the Architect")) {
      const call = architectCalls[results];
      return call
        ? fauxAssistantMessage(fauxToolCall(call.name, call.args as any), { stopReason: "toolUse" })
        : fauxAssistantMessage("Done — the skill awaits your approval.");
    }
    if (sys.includes("ROUTE_WITHOUT_SKILLS")) return results === 0
      ? fauxAssistantMessage(fauxToolCall("submit_route", { route: "done", reason: "Evidence inspected" }), { stopReason: "toolUse" })
      : fauxAssistantMessage("route finished.");
    const prompt = /NODE_LOAD: (\S+)/.exec(sys)?.[1];
    if (results === 0 && prompt) return fauxAssistantMessage(fauxToolCall("load_skill", { name: prompt }), { stopReason: "toolUse" });
    const file = sys.includes("FINISH_AFTER_ROUTE") ? "final.txt" : "out.txt";
    const writeOutput = prompt === "beta" || file === "final.txt";
    const afterLoad = prompt ? 1 : 0;
    if (writeOutput && results === afterLoad) return fauxAssistantMessage(fauxToolCall("write", { path: file, content: "evidence" }), { stopReason: "toolUse" });
    if (results === afterLoad + Number(writeOutput)) return fauxAssistantMessage(fauxToolCall("submit_output", { files: [file], summary: "done" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("node finished.");
  };
  faux.appendResponses(Array.from({ length: 500 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

const graph = (model: string, nodes: Graph["nodes"]): Graph => ({
  name: "skills-graph", goal: "skills", version: 1,  defaultModel: model,
  nodes, edges: [],
});
const node = (id: string, prompt: string, extra: Record<string, unknown> = {}): Graph["nodes"][number] => ({
  id, title: id, prompt, input: { files: [] }, output: { files: ["out.txt"], summary: true }, ...extra,
});

describe("skills in node conversations", () => {
  it("puts default then node skills in an agent's instructions, and none in a condition's", async () => {
    await store.save("global", skillInput("alpha", { default: true }));
    await store.save("global", skillInput("default-only", { default: true }));
    const { models, model } = modelsFor([]);
    const ref = `${model.provider}/${model.modelId}`;
    await store.save("project", skillInput("beta"), projectDir);
    const g = graph(ref, [
      node("agent", "NODE_LOAD: beta", { skills: ["beta", "alpha", "ghost-skill"] }),
      node("route", "ROUTE_WITHOUT_SKILLS", {
        kind: "condition", output: { files: [], summary: true },
        condition: { routes: [{ name: "done", description: "work is complete" }, { name: "repeat", description: "work is incomplete" }] },
      }),
      node("finish", "FINISH_AFTER_ROUTE", { output: { files: ["final.txt"], summary: true } }),
    ]);
    g.edges = [
      { from: "agent", to: "route", label: "evidence" },
      { from: "route", to: "agent", label: "try again", route: "repeat" },
      { from: "route", to: "finish", label: "continue", route: "done" },
    ];
    execFileSync("git", ["init", "-q"], { cwd: projectDir });
    mkdirSync(join(projectDir, ".graph", g.name), { recursive: true });
    writeFileSync(join(projectDir, ".graph", g.name, "graph.json"), JSON.stringify(g));
    engine = await createEngine({
      projectDir, models, skills: store, onPropose: async () => ({ ok: true, text: "stub" }),
      onProposeSkill: createProposeSkillHandler(projectDir, store),
    });
    expect(await engine.run.startRun(g.name)).toEqual({ ok: true });
    for (let i = 0; i < 400; i++) {
      const v = await engine.run.runView(g.name);
      if (v?.status === "done" || v?.status === "attention") break;
      await sleep(50);
    }
    const agentId = (await engine.run.nodeConversation(g.name, "agent"))!;
    const items = (await engine.items(agentId)).items;
    const nodeSystem = capturedSystems.find((s) => s.includes("NODE_LOAD: beta")) ?? "";
    expect(nodeSystem).toContain("# Skills");
    expect(nodeSystem).toContain("## Skill: alpha\nUse alpha carefully\n\n# alpha");
    expect(nodeSystem).toContain("## Skill: beta\nUse beta carefully\n\n# beta");
    expect(nodeSystem).toContain("Full alpha instructions.");
    expect(nodeSystem).toContain("Full beta instructions.");
    expect(nodeSystem).toContain("(unavailable: no skill with this name exists in this project)");
    expect(nodeSystem.match(/## Skill: alpha/g)).toHaveLength(1); // default + node.skills, deduplicated
    const ordered = ["## Skill: alpha", "## Skill: default-only", "## Skill: beta"].map((x) => nodeSystem.indexOf(x));
    expect(ordered[0]).toBeLessThan(ordered[1]!);
    expect(ordered[1]).toBeLessThan(ordered[2]!);
    const load = items.find((i: any) => i.kind === "tool" && i.name === "load_skill") as any;
    expect(load?.summary).toBe("load_skill beta");
    expect(load?.result).toContain("Full beta instructions.");
    expect((await engine.run.runView(g.name))?.status).toBe("done");
    const conditionSystem = capturedSystems.find((x) => x.includes("ROUTE_WITHOUT_SKILLS"));
    expect(conditionSystem).toBeDefined();
    expect(conditionSystem).not.toContain("# Skills");
    const { architectPrompt } = await import("./prompt.ts");
    const archSystem = architectPrompt(g.name, [], await store.list(projectDir));
    expect(archSystem).toContain("# Skills");
    expect(archSystem).toContain("- alpha — Use alpha carefully [default]");
    expect(archSystem).toContain('Add "skills": ["name"] on an agent or join node');
    // A direct prompt check: defaults first, then node skills, deduplicated; unknown names do not crash.
    const { nodeSkillsSection } = await import("./run.ts");
    const section = nodeSkillsSection([
      { name: "alpha", description: "Use alpha carefully", content: "Full alpha instructions.\n" },
      { name: "default-only", description: "Use default-only carefully", content: "Full default-only instructions.\n" },
      { name: "beta", description: "Use beta carefully", content: "Full beta instructions.\n" },
    ], ["ghost-skill"]);
    expect(section.indexOf("## Skill: alpha")).toBeLessThan(section.indexOf("## Skill: default-only"));
    expect(section.indexOf("## Skill: default-only")).toBeLessThan(section.indexOf("## Skill: beta"));
    expect(section).toContain("## Skill: ghost-skill\n(unavailable:");

    const conditionId = (await engine.run.nodeConversation(g.name, "route"))!;
    const names = (await engine.items(conditionId)).items.filter((i: any) => i.kind === "tool").map((i: any) => i.name);
    expect(names).toEqual(["submit_route"]);
  }, 60_000);
});

describe("skills from .agents/skills", () => {
  it("loads an .agents skill with a node's load_skill tool", async () => {
    const dir = join(configDir, "agents", "skills", "agents-note");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), [
      "---",
      "name: agents-note",
      "description: Notes from the user's .agents folder",
      "---",
      "# Agents note",
      "",
      "Full agents-note instructions.",
    ].join("\n"));
    expect(await store.get("agents-note", projectDir)).toMatchObject({ source: "agents", scope: "global" });
    const { models, model } = modelsFor([]);
    const ref = `${model.provider}/${model.modelId}`;
    const g = graph(ref, [node("agent", "NODE_LOAD: agents-note")]);
    execFileSync("git", ["init", "-q"], { cwd: projectDir });
    mkdirSync(join(projectDir, ".graph", g.name), { recursive: true });
    writeFileSync(join(projectDir, ".graph", g.name, "graph.json"), JSON.stringify(g));
    engine = await createEngine({
      projectDir, models, skills: store, onPropose: async () => ({ ok: true, text: "stub" }),
      onProposeSkill: createProposeSkillHandler(projectDir, store),
    });
    expect(await engine.run.startRun(g.name)).toEqual({ ok: true });
    for (let i = 0; i < 400; i++) {
      const v = await engine.run.runView(g.name);
      if (v?.status === "done" || v?.status === "attention") break;
      await sleep(50);
    }
    const id = (await engine.run.nodeConversation(g.name, "agent"))!;
    const load = (await engine.items(id)).items.find((i: any) => i.kind === "tool" && i.name === "load_skill") as any;
    expect(load?.summary).toBe("load_skill agents-note");
    expect(load?.result).toContain("Full agents-note instructions.");
  }, 60_000);
});

describe("Architect skill tools", () => {
  it("offers list_skills/load_skill/propose_skill and stores a pending proposal", async () => {
    await store.save("project", skillInput("review"), projectDir);
    const { models, model } = modelsFor([
      { name: "list_skills", args: {} },
      { name: "load_skill", args: { name: "review" } },
      { name: "propose_skill", args: skillInput("new-skill", { scope: "project", default: true }) },
    ]);
    const graphName = "skills-graph";
    mkdirSync(join(projectDir, ".graph", graphName), { recursive: true });
    engine = await createEngine({
      projectDir, models, skills: store,
      onPropose: async () => ({ ok: true, text: "stub" }),
      onProposeSkill: createProposeSkillHandler(projectDir, store),
      graphOfConversation: async () => graphName,
    });
    const id = await engine.createArchitect({ graphName, model });
    await writeArchitect(projectDir, graphName, { conversationId: id, goal: "skills", model: `${model.provider}/${model.modelId}` });
    await engine.sendMessage(id, "list and load skills");
    let all: any[] = [];
    for (let i = 0; i < 400; i++) {
      all = (await engine.items(id)).items as any[];
      if (all.filter((x) => x.name === "propose_skill" && x.status === "done").length) break;
      await sleep(50);
    }
    const byName = (n: string) => all.find((x) => x.kind === "tool" && x.name === n);
    expect(byName("list_skills")?.result).toContain("review");
    expect(byName("load_skill")?.result).toContain("Full review instructions.");
    expect(byName("propose_skill")?.result).toContain("saved only if they approve");
    const proposals = await store.listSkillProposals(projectDir, graphName);
    expect(proposals).toHaveLength(1);
    expect(proposals[0].skill.name).toBe("new-skill");
    expect(proposals[0].scope).toBe("project");
    // The Architect never writes the skill itself.
    expect(await store.get("new-skill", projectDir)).toBeUndefined();
  }, 60_000);

  it("the propose handler rejects graphs whose node.skills name unknown skills", async () => {
    await store.save("project", skillInput("known"), projectDir);
    const graphName = "skills-graph";
    const handler = createProposeHandler(projectDir, () => {}, { skills: store });
    const { models, model } = modelsFor([]);
    const e = await createEngine({ projectDir, models, onPropose: handler });
    engine = e;
    const id = await e.createArchitect({ graphName, model });
    await writeArchitect(projectDir, graphName, { conversationId: id, goal: "skills", model: `${model.provider}/${model.modelId}` });
    const base = {
      name: graphName, goal: "g", version: 1, 
      nodes: [{ id: "a", title: "A", prompt: "p", input: { files: [] }, output: { files: ["a.txt"], summary: true }, skills: ["nosuch"] }],
      edges: [],
    };
    const bad = await handler(id, base);
    expect(bad.ok).toBe(false);
    expect(bad.text).toMatch(/unknown skill "nosuch"/);
    expect(bad.text).toMatch(/Available skills: known/);
    const good = await handler(id, { ...base, nodes: [{ ...base.nodes[0], skills: ["known"] }] });
    expect(good.ok).toBe(true);
  }, 60_000);

  it("adds a note for an @mentioned skill before the user message", async () => {
    await store.save("project", skillInput("review"), projectDir);
    const { models, model } = modelsFor([]);
    const graphName = "skills-graph";
    engine = await createEngine({
      projectDir, models, skills: store,
      onPropose: async () => ({ ok: true, text: "stub" }),
      graphOfConversation: async () => graphName,
    });
    const id = await engine.createArchitect({ graphName, model });
    await writeArchitect(projectDir, graphName, { conversationId: id, goal: "skills", model: `${model.provider}/${model.modelId}` });
    await engine.sendMessage(id, "Please use @review here");
    let all: any[] = [];
    for (let i = 0; i < 200; i++) {
      all = (await engine.items(id)).items as any[];
      if (all.some((x) => x.kind === "sys" && String(x.text).includes("the user referenced skill @review"))) break;
      await sleep(50);
    }
    const note = all.find((x) => x.kind === "sys" && String(x.text).includes("the user referenced skill @review"));
    expect(note?.text).toContain("(project)");
    expect(note?.text).toContain("Full review instructions.");
    const userIdx = all.findIndex((x) => x.kind === "user" && String(x.text).includes("@review"));
    expect(userIdx).toBeGreaterThan(all.findIndex((x) => x === note));
  }, 60_000);
});

describe("project knowledge in conversations", () => {
  it("puts approved rules and facts in the Architect prompt and in agent and condition node instructions", async () => {
    const knowledge = new KnowledgeStore({ dir: dataDir });
    await knowledge.save({ kind: "fact", title: "Test runner", body: "Tests run with vitest." });
    await knowledge.save({ kind: "constitution", title: "No emojis", body: "Never use emojis in code." });
    const { models, model } = modelsFor([{ name: "propose_knowledge", args: { kind: "constitution", title: "Use tabs", body: "Indent with tabs." } }]);
    const ref = `${model.provider}/${model.modelId}`;
    const graphName = "knowledge-graph";
    const g = graph(ref, [
      // FINISH_AFTER_ROUTE is the faux model's cue to actually write its output file (final.txt).
      node("agent", "PLAIN_NODE FINISH_AFTER_ROUTE", { output: { files: ["final.txt"], summary: true } }),
      node("route", "ROUTE_WITHOUT_SKILLS KNOWLEDGE_CONDITION", {
        kind: "condition", output: { files: [], summary: true },
        condition: { routes: [{ name: "done", description: "work is complete" }, { name: "repeat", description: "work is incomplete" }] },
      }),
      node("finish", "FINISH_AFTER_ROUTE", { output: { files: ["final.txt"], summary: true } }),
    ]);
    g.edges = [
      { from: "agent", to: "route", label: "final.txt" },
      { from: "route", to: "finish", label: "continue", route: "done" },
    ];
    g.name = graphName;
    execFileSync("git", ["init", "-q"], { cwd: projectDir });
    mkdirSync(join(projectDir, ".graph", graphName), { recursive: true });
    writeFileSync(join(projectDir, ".graph", graphName, "graph.json"), JSON.stringify(g));
    engine = await createEngine({
      projectDir, models, knowledge, skills: store, onPropose: async () => ({ ok: true, text: "stub" }),
      onProposeKnowledge: createProposeKnowledgeHandler(projectDir, knowledge),
      graphOfConversation: async () => graphName,
    });
    const architectId = await engine.createArchitect({ graphName, model });
    await writeArchitect(projectDir, graphName, { conversationId: architectId, goal: "knowledge", model: ref });
    await engine.sendMessage(architectId, "propose a rule");
    let proposals: KnowledgeProposal[] = [];
    for (let i = 0; i < 400; i++) {
      proposals = await knowledge.listProposals(projectDir, graphName);
      if (proposals.length) break;
      await sleep(50);
    }
    // The Architect proposed, the entry is not saved without approval.
    expect(proposals.map((p) => p.entry.title)).toEqual(["Use tabs"]);
    expect(await knowledge.get("use-tabs")).toBeUndefined();
    const archSystem = capturedSystems.find((s) => s.includes("You are the Architect")) ?? "";
    expect(archSystem).toContain("# Project knowledge (approved by the user)");
    expect(archSystem).toContain("Rule: No emojis");
    expect(archSystem).toContain("Fact: Test runner");
    expect(archSystem.indexOf("Rule: No emojis")).toBeLessThan(archSystem.indexOf("Fact: Test runner"));

    expect(await engine.run.startRun(graphName)).toEqual({ ok: true });
    for (let i = 0; i < 400; i++) {
      const v = await engine.run.runView(graphName);
      if (v?.status === "done" || v?.status === "attention") break;
      await sleep(50);
    }
    const nodeSystem = capturedSystems.find((s) => s.includes("PLAIN_NODE")) ?? "";
    expect(nodeSystem).toContain("# Project knowledge (approved by the user)");
    expect(nodeSystem).toContain("Never use emojis in code.");
    expect(nodeSystem).toContain("Tests run with vitest.");
    // The condition branch (knowledge without skills, run.ts withSkills) gets the same knowledge.
    const conditionSystem = capturedSystems.find((s) => s.includes("KNOWLEDGE_CONDITION")) ?? "";
    expect(conditionSystem).toContain("# Project knowledge (approved by the user)");
    expect(conditionSystem).toContain("Never use emojis in code.");
    expect(conditionSystem).toContain("Tests run with vitest.");
    expect(conditionSystem).not.toContain("# Skills");
  }, 90_000);
});
