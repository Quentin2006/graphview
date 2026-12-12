// Library slice 3: silent auto-create via save_library_entry (project scope only, dedupe, security scan).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LibraryStore } from "./library.ts";
import { createSaveLibraryEntryHandler, writeArchitect } from "./architect.ts";
import { createEngine, type Engine } from "./engine/engine.ts";
import type { GraphNode } from "../shared/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const agentNode = (id: string, output: string[], input: string[] = [], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: `Do ${id}.`, input: { files: input }, output: { files: output, summary: true }, ...extra,
});

let projectDir: string;
let configDir: string;
let dataDir: string;
let store: LibraryStore;
let engine: Engine | undefined;
const CONV = 7;

const partArgs = (name: string, over: Record<string, unknown> = {}) => ({
  kind: "part", name, title: `Part ${name}`, description: `Reusable ${name}`, reasoning: "seen twice",
  nodes: [agentNode("a", ["a.md"]), agentNode("b", ["b.md"], ["a.md"])],
  edges: [{ from: "a", to: "b", label: "a.md" }],
  entries: ["a"], exits: [{ node: "b" }],
  ...over,
});
const templateArgs = (name: string, over: Record<string, unknown> = {}) => ({
  kind: "template", name, title: `Template ${name}`, description: `Reusable ${name}`, reasoning: "seen twice",
  graph: { name, goal: "g", version: 1, nodes: [agentNode("a", ["a.md"])], edges: [], ...over },
});

beforeEach(async () => {
  projectDir = mkdtempSync(join(tmpdir(), "graphview-library-save-project-"));
  configDir = mkdtempSync(join(tmpdir(), "graphview-library-save-config-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-library-save-data-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GRAPHVIEW_BUILTIN_LIBRARY_DIR = "";
  store = new LibraryStore({ globalDir: join(configDir, "library"), builtinDir: "" });
  await writeArchitect(projectDir, "g1", { conversationId: CONV, goal: "g", model: "faux/faux-1" });
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  for (const k of ["GRAPHVIEW_CONFIG_DIR", "GRAPHVIEW_DATA_DIR", "GRAPHVIEW_BUILTIN_LIBRARY_DIR"]) delete process.env[k];
  for (const d of [projectDir, configDir, dataDir]) rmSync(d, { recursive: true, force: true });
});

const handler = () => createSaveLibraryEntryHandler(projectDir, store);

describe("save_library_entry handler", () => {
  it("saves a project part entry with an architect origin persisted on disk", async () => {
    const r = await handler()(CONV, partArgs("pair"));
    expect(r.ok).toBe(true);
    expect(r.text).toContain("part:pair");
    expect(r.text).toContain("scope project");
    expect(r.text).toContain("version 1");
    const got = await store.get("part", "pair", projectDir);
    expect(got?.scope).toBe("project");
    expect(got?.origin).toMatchObject({ by: "architect", graph: "g1", reasoning: "seen twice" });
    expect(typeof got?.origin?.at).toBe("string");
    const file = join(projectDir, ".graph", "library", "parts", "pair.json");
    expect(JSON.parse(readFileSync(file, "utf8")).origin.by).toBe("architect");
    // Project scope only: nothing landed in the global library.
    expect(await store.get("part", "pair")).toBeUndefined();
  });

  it("dedupes same-hash saves (same name no-op, other name returns the existing entry)", async () => {
    expect((await handler()(CONV, partArgs("pair"))).ok).toBe(true);
    const again = await handler()(CONV, partArgs("pair"));
    expect(again.ok).toBe(true);
    expect(again.text).toContain("already exists");
    expect((await store.get("part", "pair", projectDir))?.version).toBe(1);

    const other = await handler()(CONV, partArgs("pair-copy"));
    expect(other.ok).toBe(true);
    expect(other.text).toContain("part:pair");
    expect(await store.get("part", "pair-copy", projectDir)).toBeUndefined();
  });

  it("overwrites an architect entry with version++, but refuses a user-authored one", async () => {
    expect((await handler()(CONV, partArgs("pair"))).ok).toBe(true);
    const changed = partArgs("pair", {
      nodes: [agentNode("a", ["a2.md"]), agentNode("b", ["b.md"], ["a2.md"])],
      edges: [{ from: "a", to: "b", label: "a2.md" }],
    });
    const v2 = await handler()(CONV, changed);
    expect(v2.ok).toBe(true);
    expect(v2.text).toContain("version 2");

    // A user-saved entry (no origin) under a different name: different hash must be refused.
    await store.save("part", {
      kind: "part", name: "mine", title: "Mine", description: "User entry", version: 3,
      nodes: [agentNode("x", ["x.md"])], edges: [], entries: ["x"], exits: [{ node: "x" }],
    }, { scope: "project", projectDir });
    const refused = await handler()(CONV, partArgs("mine", {
      nodes: [agentNode("x", ["y.md"])],
    }));
    expect(refused.ok).toBe(false);
    expect(refused.text).toMatch(/pick a new name/);
    const kept = await store.get("part", "mine", projectDir);
    expect(kept?.version).toBe(3);
    expect(kept?.origin).toBeUndefined();
  });

  it("rejects secrets and host-isolation nodes, writing nothing", async () => {
    const secret = await handler()(CONV, partArgs("leaky", {
      nodes: [agentNode("a", ["a.md"], [], { prompt: "Use password: hunter2 here." }), agentNode("b", ["b.md"], ["a.md"])],
    }));
    expect(secret.ok).toBe(false);
    expect(secret.text).toMatch(/secret|credential/i);
    expect(await store.get("part", "leaky", projectDir)).toBeUndefined();
    expect(existsSync(join(projectDir, ".graph", "library", "parts", "leaky.json"))).toBe(false);

    const host = await handler()(CONV, partArgs("hosty", {
      nodes: [agentNode("a", ["a.md"], [], { isolation: "host" }), agentNode("b", ["b.md"], ["a.md"])],
    }));
    expect(host.ok).toBe(false);
    expect(host.text).toMatch(/host/);
    expect(await store.get("part", "hosty", projectDir)).toBeUndefined();
  });

  it("treats entries/exits as part of the dedupe hash (interface-only change is not a no-op)", async () => {
    expect((await handler()(CONV, partArgs("pair"))).ok).toBe(true);
    // Same nodes/edges, wider interface: must save as version 2, not dedupe away.
    const wide = { entries: ["a", "b"], exits: [{ node: "a" }, { node: "b" }] };
    const moved = await handler()(CONV, partArgs("pair", wide));
    expect(moved.ok).toBe(true);
    expect(moved.text).toContain("version 2");
    const got = await store.get("part", "pair", projectDir);
    expect(got?.version).toBe(2);
    expect(got && got.kind === "part" ? got.entries : []).toEqual(["a", "b"]);
    // The original interface under a new name differs from the stored (wide) hash, so it saves fresh.
    const other = await handler()(CONV, partArgs("pair-alt"));
    expect(other.ok).toBe(true);
    expect(other.text).toContain("part:pair-alt");
    expect((await store.get("part", "pair-alt", projectDir))?.version).toBe(1);
  });

  it("treats params as part of a template's identity", async () => {
    expect((await handler()(CONV, templateArgs("tpl"))).ok).toBe(true);
    const changed = await handler()(CONV, templateArgs("tpl", { params: [{ name: "target", default: "lib" }] }));
    expect(changed.ok).toBe(true);
    expect(changed.text).toContain("version 2");
  });

  it("serializes concurrent architect saves: version bumps are sequential, no lost update", async () => {
    expect((await handler()(CONV, partArgs("pair"))).ok).toBe(true);
    const changed = (file: string) => partArgs("pair", {
      nodes: [agentNode("a", [file]), agentNode("b", ["b.md"], [file])],
      edges: [{ from: "a", to: "b", label: file }],
    });
    const [r1, r2] = await Promise.all([handler()(CONV, changed("a2.md")), handler()(CONV, changed("a3.md"))]);
    expect(r1.ok && r2.ok).toBe(true);
    const versions = [r1.text, r2.text].map((t) => Number(/version (\d+)/.exec(t)?.[1]));
    expect(versions.sort()).toEqual([2, 3]);
    expect((await store.get("part", "pair", projectDir))?.version).toBe(3);
  });

  it("a concurrent user save is never clobbered by the architect dedupe check", async () => {
    const userEntry = {
      kind: "part" as const, name: "racey", title: "User racey", description: "User entry", version: 5,
      nodes: [agentNode("x", ["x.md"])], edges: [], entries: ["x"], exits: [{ node: "x" }],
    };
    const [arch] = await Promise.all([
      handler()(CONV, partArgs("racey")),
      store.save("part", userEntry, { scope: "project", projectDir }),
    ]);
    // Either the user entry landed first (architect refused) or the user save overwrote afterwards:
    // in no interleaving does the architect entry end up on top of the user's.
    const final = await store.get("part", "racey", projectDir);
    expect(final?.title).toBe("User racey");
    expect(final?.origin?.by).not.toBe("architect");
    if (arch.ok) expect(arch.text).toContain("version 1");
    else expect(arch.text).toMatch(/pick a new name/);
  });

  it("may shadow a same-name global user entry (project precedence by design)", async () => {
    await store.save("part", {
      kind: "part", name: "shared", title: "Global user", description: "Global entry", version: 4,
      nodes: [agentNode("x", ["x.md"])], edges: [], entries: ["x"], exits: [{ node: "x" }],
    }, { scope: "global" });
    const r = await handler()(CONV, partArgs("shared"));
    expect(r.ok).toBe(true);
    expect(r.text).toContain("part:shared");
    const proj = await store.get("part", "shared", projectDir);
    expect(proj?.scope).toBe("project");
    expect(proj?.origin?.by).toBe("architect");
    expect(proj?.overridesGlobal).toBe(true);
    // The global entry itself is untouched.
    const glob = await store.get("part", "shared");
    expect(glob?.title).toBe("Global user");
    expect(glob?.version).toBe(4);
  });
});

describe("save_library_entry tool", () => {
  it("is callable through the Architect engine and saves to the project library", async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.appendResponses(Array.from({ length: 300 }, () => (ctx: { messages: Message[] }) => {
      const system = ctx.messages.find((m) => m.role === "system");
      const sys = system ? getSystemMessageText(system as any) : "";
      if (!sys.includes("You are the Architect")) return fauxAssistantMessage("node.");
      const results = ctx.messages.filter((m) => m.role === "toolResult").length;
      return results === 0
        ? fauxAssistantMessage(fauxToolCall("save_library_entry", partArgs("pair") as any), { stopReason: "toolUse" })
        : fauxAssistantMessage("Done.");
    }) as any);
    const m = faux.getModel();
    engine = await createEngine({
      projectDir, models, library: store,
      onPropose: async () => ({ ok: true, text: "stub" }),
      onSaveLibraryEntry: handler(),
    });
    const id = await engine.createArchitect({ graphName: "g1", model: { provider: m.provider, modelId: m.id } });
    await writeArchitect(projectDir, "g1", { conversationId: id, goal: "g", model: `${m.provider}/${m.id}` });
    await engine.sendMessage(id, "save the pair part");
    let all: any[] = [];
    for (let i = 0; i < 400; i++) {
      all = (await engine.items(id)).items as any[];
      if (all.some((x) => x.name === "save_library_entry" && x.status === "done")) break;
      await sleep(50);
    }
    const tool = all.find((x) => x.kind === "tool" && x.name === "save_library_entry");
    expect(tool?.result).toContain("part:pair");
    expect(tool?.result).toContain("scope project");
    expect((await store.get("part", "pair", projectDir))?.origin?.by).toBe("architect");
  }, 60_000);
});
