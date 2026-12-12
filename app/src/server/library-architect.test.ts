// Library slice 2: the Architect prompt catalog, read-only library tools, and template-at-creation.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LibraryStore } from "./library.ts";
import { createApp } from "./app.ts";
import { writeArchitect } from "./architect.ts";
import { createEngine, type Engine } from "./engine/engine.ts";
import { architectPrompt } from "./engine/prompt.ts";
import type { LibrarySummary } from "../shared/library.ts";
import type { GraphNode } from "../shared/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const agentNode = (id: string, output: string[], input: string[] = []): GraphNode => ({
  id, title: id, prompt: `Do ${id}.`, input: { files: input }, output: { files: output, summary: true },
});

let projectDir: string;
let configDir: string;
let dataDir: string;
let store: LibraryStore;
let engine: Engine | undefined;

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "graphview-library-arch-project-"));
  configDir = mkdtempSync(join(tmpdir(), "graphview-library-arch-config-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-library-arch-data-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GRAPHVIEW_BUILTIN_LIBRARY_DIR = "";
  store = new LibraryStore();
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  for (const k of ["GRAPHVIEW_CONFIG_DIR", "GRAPHVIEW_DATA_DIR", "GRAPHVIEW_BUILTIN_LIBRARY_DIR"]) delete process.env[k];
  for (const d of [projectDir, configDir, dataDir]) rmSync(d, { recursive: true, force: true });
});

const seed = async () => {
  await store.save("template", {
    kind: "template", name: "linear", title: "Linear", description: "A linear handoff", version: 1,
    graph: {
      name: "placeholder", goal: "g", version: 1,
      nodes: [agentNode("a", ["a.md"]), agentNode("b", ["b.md"], ["a.md"])],
      edges: [{ from: "a", to: "b", label: "a.md" }],
    },
  }, { scope: "global" });
  await store.save("part", {
    kind: "part", name: "step", title: "Step", description: "One step", version: 1,
    nodes: [agentNode("a", ["a.md"])], edges: [], entries: ["a"], exits: [{ node: "a" }],
  }, { scope: "global" });
};

describe("library in the Architect prompt", () => {
  it("lists summaries capped at 40 with a pointer to list_library", () => {
    const library: LibrarySummary[] = Array.from({ length: 45 }, (_, i) => ({
      kind: "template", name: `t-${i}`, id: `template:t-${i}`, title: `T${i}`, description: `D${i}`,
      version: 1, scope: "global", source: "graphview",
    }));
    const prompt = architectPrompt("g", [], [], [], library);
    expect(prompt).toContain("# Library");
    expect(prompt).toContain("- template:t-0 — T0 — D0");
    expect(prompt).not.toContain("template:t-44");
    expect(prompt).toContain("(5 more; use list_library for the rest)");
    expect(architectPrompt("g")).toContain("No templates or parts are configured");
  });
});

describe("template at creation", () => {
  it("rejects an unknown template with 400 and notes a known one before the goal", async () => {
    await seed();
    const calls: string[] = [];
    let noteText = "";
    const stub = {
      createArchitect: async () => 42,
      note: async (_id: number, text: string) => { calls.push("note"); noteText = text; },
      sendMessage: async () => { calls.push("sendMessage"); },
    };
    const app = createApp({
      projectDir, library: store, engine: stub as any,
      defaultModel: { provider: "faux", modelId: "faux-1" } as any,
    });
    const post = (body: unknown) => app.request("/api/graphs", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });

    const bad = await post({ name: "g-bad", goal: "do it", template: "nope" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).errors.join(" ")).toMatch(/no template named "nope"/);
    expect(calls).toEqual([]);

    const good = await post({ name: "g-good", goal: "do it", template: "linear" });
    expect(good.status).toBe(201);
    expect(calls).toEqual(["note", "sendMessage"]); // the template note goes BEFORE the goal message
    expect(noteText).toContain('library template "linear"');
    expect(noteText).toContain("load_template");
    expect(noteText).toContain("then propose_graph");
  });
});

describe("Architect library tools", () => {
  it("list_library shows parts with entries/exits and load_part returns the full entry", async () => {
    await seed();
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const calls = [
      { name: "list_library", args: {} },
      { name: "load_part", args: { name: "step" } },
      { name: "load_template", args: { name: "linear" } },
    ];
    faux.appendResponses(Array.from({ length: 300 }, () => (ctx: { messages: Message[] }) => {
      const system = ctx.messages.find((m) => m.role === "system");
      const sys = system ? getSystemMessageText(system as any) : "";
      if (!sys.includes("You are the Architect")) return fauxAssistantMessage("node.");
      const results = ctx.messages.filter((m) => m.role === "toolResult").length;
      const call = calls[results];
      return call
        ? fauxAssistantMessage(fauxToolCall(call.name, call.args as any), { stopReason: "toolUse" })
        : fauxAssistantMessage("Done.");
    }) as any);
    const m = faux.getModel();
    const graphName = "lib-graph";
    engine = await createEngine({
      projectDir, models, library: store, onPropose: async () => ({ ok: true, text: "stub" }),
    });
    const id = await engine.createArchitect({ graphName, model: { provider: m.provider, modelId: m.id } });
    await writeArchitect(projectDir, graphName, { conversationId: id, goal: "g", model: `${m.provider}/${m.id}` });
    await engine.sendMessage(id, "show me the library");
    let all: any[] = [];
    for (let i = 0; i < 400; i++) {
      all = (await engine.items(id)).items as any[];
      if (all.some((x) => x.name === "load_template" && x.status === "done")) break;
      await sleep(50);
    }
    const byName = (n: string) => all.find((x) => x.kind === "tool" && x.name === n);
    expect(byName("list_library")?.summary).toBe("list_library");
    expect(byName("list_library")?.result).toContain("part:step — Step — One step [entries: a; exits: a]");
    expect(byName("list_library")?.result).toContain("template:linear — Linear — A linear handoff");
    expect(byName("load_part")?.summary).toBe("load_part step");
    expect(byName("load_part")?.result).toContain('"entries"');
    expect(byName("load_template")?.summary).toBe("load_template linear");
    expect(byName("load_template")?.result).toContain('"graph"');
  }, 60_000);
});
