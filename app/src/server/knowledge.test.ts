import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkKnowledgeFile, checkKnowledgeInput, knowledgeId, knowledgeSection,
  KNOWLEDGE_MAX_ENTRIES, KNOWLEDGE_PROMPT_MAX_CHARS, type KnowledgeEntry,
} from "../shared/knowledge.ts";
import { KnowledgeStore, knowledgeProposalsPath, sharedKnowledgeStore } from "./knowledge.ts";
import { createApp } from "./app.ts";
import { writeArchitect } from "./architect.ts";

let configDir: string;
let dataDir: string;
let projectDir: string;
let store: KnowledgeStore;

const entry = (over: Record<string, unknown> = {}) => ({ kind: "constitution", title: "No emojis", body: "Never use emojis in code.", ...over });

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "graphview-knowledge-config-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-knowledge-data-"));
  projectDir = mkdtempSync(join(tmpdir(), "graphview-knowledge-project-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  store = new KnowledgeStore({ projectDir });
});
afterEach(() => {
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  delete process.env.GRAPHVIEW_DATA_DIR;
  for (const d of [configDir, dataDir, projectDir]) rmSync(d, { recursive: true, force: true });
});

const call = async (app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (() => { try { return JSON.parse(text); } catch { return text; } })() };
};

describe("shared knowledge helpers", () => {
  it("slugs titles into ids", () => {
    expect(knowledgeId("No emojis")).toBe("no-emojis");
    expect(knowledgeId("  Use tabs: 2 spaces → tabs ")).toBe("use-tabs-2-spaces-tabs");
    expect(knowledgeId("!!!")).toBe("");
    expect(knowledgeId("x".repeat(100))).toHaveLength(64);
  });

  it("validates kind, title and body", () => {
    expect(checkKnowledgeInput(entry())).toMatchObject({ ok: true, value: { kind: "constitution", title: "No emojis" } });
    for (const bad of [{ ...entry(), kind: "rule" }, { ...entry(), title: "" }, { ...entry(), title: " two " },
      { ...entry(), title: "!!!" }, { ...entry(), body: "" }, { ...entry(), body: "x".repeat(16 * 1024 + 1) }, "nope"]) {
      expect(checkKnowledgeInput(bad).ok).toBe(false);
    }
  });

  it("reads a versioned file and rejects a malformed entry", () => {
    const e: KnowledgeEntry = { id: "a", kind: "fact", title: "A", body: "b", origin: "user", createdAt: "x", updatedAt: "x" };
    expect(checkKnowledgeFile({ version: 1, entries: [e] })).toEqual({ ok: true, entries: [e] });
    expect(checkKnowledgeFile({ version: 2, entries: [] }).ok).toBe(false);
    expect(checkKnowledgeFile({ version: 1, entries: [{ ...e, kind: "rule" }] }).ok).toBe(false);
  });

  it("builds a capped prompt section, rules first", () => {
    expect(knowledgeSection([])).toBe("");
    const entries: KnowledgeEntry[] = [
      { id: "f", kind: "fact", title: "Fact", body: "f", origin: "user", createdAt: "x", updatedAt: "x" },
      { id: "r", kind: "constitution", title: "Rule", body: "r", origin: "user", createdAt: "x", updatedAt: "x" },
    ];
    // The store sorts, so pass already sorted: constitution first.
    const section = knowledgeSection([entries[1]!, entries[0]!]);
    expect(section).toContain("# Project knowledge (approved by the user)");
    expect(section.indexOf("Rule: Rule")).toBeLessThan(section.indexOf("Fact: Fact"));
    expect(knowledgeSection([entries[0]!], ["constitution"])).toBe("");
    const many = Array.from({ length: 40 }, (_, i) => ({ ...entries[1]!, id: `r${i}`, title: `r${i}`, body: "x".repeat(1000) }));
    expect(knowledgeSection(many).length).toBeLessThan(KNOWLEDGE_PROMPT_MAX_CHARS + 500);
  });

  it("skips only an oversized entry, keeps later ones, and says so", () => {
    const big: KnowledgeEntry = { id: "big", kind: "constitution", title: "Big rule", body: "x".repeat(KNOWLEDGE_PROMPT_MAX_CHARS + 1), origin: "user", createdAt: "x", updatedAt: "x" };
    const small: KnowledgeEntry = { id: "small", kind: "fact", title: "Small fact", body: "still here", origin: "user", createdAt: "x", updatedAt: "x" };
    const section = knowledgeSection([big, small]);
    expect(section).toContain("Fact: Small fact");
    expect(section).not.toContain("Big rule");
    expect(section).toContain("1 knowledge entry omitted");
    // Nothing fits: no bare section header.
    expect(knowledgeSection([big])).toBe("");
  });
});

describe("KnowledgeStore", () => {
  it("saves, replaces by title, lists rules first and removes", async () => {
    await store.save(entry({ title: "Zeta fact", kind: "fact" }));
    const saved = await store.save(entry());
    expect(saved).toMatchObject({ id: "no-emojis", kind: "constitution", origin: "user" });
    await store.save(entry({ body: "Changed." }));
    expect((await store.list()).map((e) => [e.id, e.body])).toEqual([["no-emojis", "Changed."], ["zeta-fact", "Never use emojis in code."]]);
    expect(await store.get("no-emojis")).toMatchObject({ body: "Changed." });
    await expect(store.remove("missing")).rejects.toMatchObject({ status: 404 });
    expect(await store.remove("no-emojis")).toBe(true);
    expect((await store.list()).map((e) => e.id)).toEqual(["zeta-fact"]);
  });

  it("rejects invalid input and enforces the cap", async () => {
    await expect(store.save({ kind: "rule" })).rejects.toMatchObject({ status: 400 });
    for (let i = 0; i < KNOWLEDGE_MAX_ENTRIES; i++) await store.save(entry({ title: `rule ${i}` }));
    await expect(store.save(entry({ title: "one more" }))).rejects.toMatchObject({ status: 409 });
    // Replacing an existing title is allowed at the cap.
    expect((await store.save(entry({ title: "rule 1", body: "updated" }))).body).toBe("updated");
  });

  it("keeps proposals per graph and approves or rejects them", async () => {
    mkdirSync(join(projectDir, ".graph", "g"), { recursive: true });
    const p = await store.propose(projectDir, "g", entry());
    expect(existsSync(knowledgeProposalsPath(projectDir, "g"))).toBe(true);
    expect((await store.listProposals(projectDir, "g")).map((x) => x.id)).toEqual([p.id]);
    expect(p.previous).toBeUndefined();
    // A newer proposal for the same title replaces the older one.
    const p2 = await store.propose(projectDir, "g", entry({ body: "Second." }));
    expect((await store.listProposals(projectDir, "g")).map((x) => x.id)).toEqual([p2.id]);

    await store.save(entry());
    const p3 = await store.propose(projectDir, "g", entry({ body: "Improved." }));
    expect(p3.previous).toMatchObject({ id: "no-emojis", body: "Never use emojis in code." });
    expect(await store.approveProposal(projectDir, "g", p3.id)).toMatchObject({ id: p3.id });
    expect((await store.get("no-emojis"))?.body).toBe("Improved.");
    expect(await store.listProposals(projectDir, "g")).toEqual([]);

    const p4 = await store.propose(projectDir, "g", entry({ title: "Other" }));
    expect(await store.rejectProposal(projectDir, "g", p4.id)).toBe(true);
    expect((await store.list()).map((e) => e.id)).toEqual(["no-emojis"]);
  });

  it("shares one store per project and serializes concurrent proposal mutations", async () => {
    mkdirSync(join(projectDir, ".graph", "g"), { recursive: true });
    const a = sharedKnowledgeStore({ projectDir });
    const b = sharedKnowledgeStore({ projectDir });
    expect(b).toBe(a);
    // Racing proposes of different titles must all survive (unserialized read-modify-write dropped some).
    const proposed = await Promise.all([1, 2, 3, 4, 5].map((i) => a.propose(projectDir, "g", entry({ title: `Rule ${i}` }))));
    expect((await a.listProposals(projectDir, "g")).map((p) => p.id).sort()).toEqual(proposed.map((p) => p.id).sort());
    // Racing approve + reject of different proposals must lose neither decision.
    const [approved, rejected] = await Promise.all([
      b.approveProposal(projectDir, "g", proposed[0]!.id),
      a.rejectProposal(projectDir, "g", proposed[1]!.id),
    ]);
    expect(approved?.id).toBe(proposed[0]!.id);
    expect(rejected).toBe(true);
    expect((await a.listProposals(projectDir, "g")).map((p) => p.id).sort()).toEqual(proposed.slice(2).map((p) => p.id).sort());
    expect((await a.list()).map((e) => e.id)).toEqual(["rule-1"]);
    // A decided proposal cannot be decided again.
    expect(await a.approveProposal(projectDir, "g", proposed[0]!.id)).toBeUndefined();
    expect(await a.rejectProposal(projectDir, "g", proposed[1]!.id)).toBe(false);
  });

  it("reads AGENTS.md and CLAUDE.md when present", async () => {
    expect(await store.importSources(projectDir)).toEqual([]);
    writeFileSync(join(projectDir, "AGENTS.md"), "# Rules\nBe nice.\n");
    writeFileSync(join(projectDir, "CLAUDE.md"), "Use tabs.\n");
    expect(await store.importSources(projectDir)).toEqual([
      { file: "AGENTS.md", text: "# Rules\nBe nice.\n" }, { file: "CLAUDE.md", text: "Use tabs.\n" },
    ]);
  });
});

describe("knowledge API", () => {
  it("serves CRUD on the project routes", async () => {
    const app = createApp({ projectDir });
    const pid = (await (await app.request("/api/projects")).json())[0].id;
    const base = `/projects/${pid}`;
    expect((await call(app, "GET", `${base}/knowledge`)).body).toEqual([]);
    expect((await call(app, "PUT", `${base}/knowledge/no-emojis`, entry())).body).toMatchObject({ id: "no-emojis" });
    expect((await call(app, "GET", `${base}/knowledge`)).body.map((e: any) => e.id)).toEqual(["no-emojis"]);
    // The id in the URL must be the title's slug.
    expect((await call(app, "PUT", `${base}/knowledge/other`, entry())).status).toBe(400);
    expect((await call(app, "PUT", `${base}/knowledge/no-emojis`, entry({ kind: "rule" }))).status).toBe(400);
    expect((await call(app, "DELETE", `${base}/knowledge/no-emojis`)).status).toBe(200);
    expect((await call(app, "DELETE", `${base}/knowledge/no-emojis`)).status).toBe(404);
  });

  it("rejects a mismatched id on the global PUT without saving anything", async () => {
    const app = createApp({ projectDir });
    expect((await call(app, "PUT", "/global/knowledge/not-the-slug", entry())).status).toBe(400);
    expect((await call(app, "GET", "/global/knowledge")).body).toEqual([]);
    expect((await call(app, "PUT", "/global/knowledge/no-emojis", entry())).body).toMatchObject({ id: "no-emojis" });
    expect((await call(app, "GET", "/global/knowledge")).body.map((e: any) => e.id)).toEqual(["no-emojis"]);
  });

  it("answers 404 (and does not notify) when a proposal vanishes between the read and the decide", async () => {
    const proposal = { id: "123e4567-e89b-42d3-a456-426614174000", entry: { kind: "constitution", title: "No emojis", body: "Never." }, graph: "g", createdAt: "x" };
    const notified: string[] = [];
    const stub = {
      list: async () => [], listProposals: async () => [proposal],
      approveProposal: async () => undefined, rejectProposal: async () => false,
    };
    const engine = { notify: async (_id: number, text: string) => { notified.push(text); }, run: { runView: async () => null } };
    const app = createApp({ projectDir, engine: engine as any, knowledge: (() => stub) as any });
    const pid = (await (await app.request("/api/projects")).json())[0].id;
    expect((await call(app, "POST", `/projects/${pid}/graphs/g/knowledge-proposals/${proposal.id}/approve`)).status).toBe(404);
    expect((await call(app, "POST", `/projects/${pid}/graphs/g/knowledge-proposals/${proposal.id}/reject`)).status).toBe(404);
    expect(notified).toEqual([]);
  });

  it("includes knowledge proposals in graph views and notifies the Architect", async () => {
    mkdirSync(join(projectDir, ".graph", "g"), { recursive: true });
    writeFileSync(join(projectDir, ".graph", "g", "graph.json"), JSON.stringify({ name: "g", goal: "g", version: 1, nodes: [], edges: [] }));
    const notified: string[] = [];
    const engine = { notify: async (_id: number, text: string) => { notified.push(text); }, run: { runView: async () => null } };
    await writeArchitect(projectDir, "g", { conversationId: 7, goal: "g", model: "faux/m" });
    const proposal = await store.propose(projectDir, "g", entry());
    const app = createApp({ projectDir, engine: engine as any });
    expect((await call(app, "GET", "/graphs/g")).body.knowledgeProposals).toEqual([proposal]);
    expect((await call(app, "GET", "/graphs")).body[0].needYou).toBe(1);
    const pid = (await (await app.request("/api/projects")).json())[0].id;
    expect((await call(app, "POST", `/projects/${pid}/graphs/g/knowledge-proposals/${proposal.id}/approve`)).body).toMatchObject({ ok: true });
    expect(notified).toEqual(['The user approved your knowledge entry "No emojis" (constitution); it is saved and applies to every Architect prompt and node now.']);
    expect((await call(app, "GET", `/projects/${pid}/knowledge`)).body.map((e: any) => e.id)).toEqual(["no-emojis"]);

    const second = await store.propose(projectDir, "g", entry({ title: "Do the thing" }));
    expect((await call(app, "POST", `/projects/${pid}/graphs/g/knowledge-proposals/${second.id}/reject`)).status).toBe(200);
    expect(notified[1]).toBe('The user rejected your proposed knowledge entry "Do the thing". Ask what to change.');
    expect((await call(app, "POST", `/projects/${pid}/graphs/g/knowledge-proposals/${second.id}/approve`)).status).toBe(404);
  });

  it("imports AGENTS.md into the graph's Architect as a note, still unapproved", async () => {
    mkdirSync(join(projectDir, ".graph", "g"), { recursive: true });
    const notes: Array<[number, string]> = [];
    const engine = { note: async (id: number, text: string) => { notes.push([id, text]); }, run: { runView: async () => null } };
    await writeArchitect(projectDir, "g", { conversationId: 7, goal: "g", model: "faux/m" });
    const app = createApp({ projectDir, engine: engine as any });
    expect((await call(app, "POST", "/knowledge/import", { graph: "g" })).status).toBe(404); // no AGENTS.md yet
    writeFileSync(join(projectDir, "AGENTS.md"), "Always run the tests.\n");
    expect((await call(app, "POST", "/knowledge/import", { graph: "g" })).body).toEqual({ ok: true, files: ["AGENTS.md"] });
    expect(notes).toHaveLength(1);
    expect(notes[0]![0]).toBe(7);
    expect(notes[0]![1]).toContain("## AGENTS.md\nAlways run the tests.");
    expect(notes[0]![1]).toContain("propose_knowledge");
    // The import itself saves nothing.
    expect(await store.list()).toEqual([]);
    expect((await call(app, "POST", "/knowledge/import", { graph: "missing" })).status).toBe(404);
  });
});
