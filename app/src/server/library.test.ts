import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLibraryEntry, type LibraryEntry, type PartEntry, type TemplateEntry } from "../shared/library.ts";
import { checkShape, validateGraph, validatePart } from "../shared/validate.ts";
import type { GraphNode } from "../shared/types.ts";
import { LibraryError, LibraryStore } from "./library.ts";
import { createApp } from "./app.ts";

let configDir: string;
let dataDir: string;
let projectDir: string;
let builtinDir: string;
let store: LibraryStore;

const agentNode = (id: string, output: string[], input: string[] = []): GraphNode => ({
  id, title: id, prompt: `Do ${id}.`, input: { files: input }, output: { files: output, summary: true },
});

const templateEntry = (name: string, over: Partial<TemplateEntry> = {}): TemplateEntry => ({
  kind: "template", name, title: `Template ${name}`, description: `Use ${name} for work`, version: 1,
  graph: {
    name: "placeholder-name", goal: "g", version: 1,
    nodes: [agentNode("a", ["a.md"]), agentNode("b", ["b.md"], ["a.md"])],
    edges: [{ from: "a", to: "b", label: "a.md" }],
  },
  ...over,
});

const partEntry = (name: string, over: Partial<PartEntry> = {}): PartEntry => ({
  kind: "part", name, title: `Part ${name}`, description: `Use ${name} for work`, version: 1,
  nodes: [agentNode("a", ["a.md"])], edges: [], entries: ["a"], exits: [{ node: "a" }],
  ...over,
});

const writeBuiltin = (kind: "template" | "part", entry: LibraryEntry): void => {
  const dir = join(builtinDir, kind === "template" ? "templates" : "parts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${entry.name}.json`), `${JSON.stringify(entry, null, 2)}\n`);
};

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "graphview-library-config-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-library-data-"));
  projectDir = mkdtempSync(join(tmpdir(), "graphview-library-project-"));
  builtinDir = mkdtempSync(join(tmpdir(), "graphview-library-builtin-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GRAPHVIEW_BUILTIN_LIBRARY_DIR = builtinDir;
  store = new LibraryStore();
});
afterEach(() => {
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.GRAPHVIEW_BUILTIN_LIBRARY_DIR;
  rmSync(configDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(builtinDir, { recursive: true, force: true });
});

const call = async (app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (() => { try { return JSON.parse(text); } catch { return text; } })() };
};

describe("shared library validation", () => {
  it("rejects bad names, long titles/descriptions, multiline descriptions and oversized entries", () => {
    for (const name of ["Bad", "a_b", "", "-x", "x".repeat(65)]) {
      const r = checkLibraryEntry(templateEntry(name));
      expect(r.ok, name).toBe(false);
    }
    expect(checkLibraryEntry(templateEntry("ok-1")).ok).toBe(true);
    expect(checkLibraryEntry({ ...templateEntry("a"), title: "x".repeat(121) }).ok).toBe(false);
    expect(checkLibraryEntry({ ...templateEntry("a"), description: "x".repeat(301) }).ok).toBe(false);
    expect(checkLibraryEntry({ ...templateEntry("a"), description: "two\nlines" }).ok).toBe(false);
    const many = partEntry("a", { nodes: Array.from({ length: 51 }, (_, i) => agentNode(`n${i}`, [`n${i}.md`])) });
    expect(checkLibraryEntry(many).ok).toBe(false);
    const big = templateEntry("a");
    big.graph.nodes[0]!.prompt = "x".repeat(300 * 1024);
    const r = checkLibraryEntry(big);
    expect(r.ok ? "" : r.errors.join(" ")).toMatch(/262144 bytes/);
  });
});

describe("built-in seeds", () => {
  const shippedDir = fileURLToPath(new URL("../../library/", import.meta.url));

  it("all shipped seeds validate (templates as full graphs, parts as parts)", () => {
    const templates = readdirSync(join(shippedDir, "templates")).filter((f) => f.endsWith(".json")).sort();
    const parts = readdirSync(join(shippedDir, "parts")).filter((f) => f.endsWith(".json")).sort();
    expect(templates).toEqual(["fork-join.json", "linear-handoff.json"]);
    expect(parts).toEqual(["approval-gate.json", "fork-join-closed.json", "loop-gate.json"]);
    for (const f of templates) {
      const raw = JSON.parse(readFileSync(join(shippedDir, "templates", f), "utf8"));
      const checked = checkLibraryEntry(raw);
      expect(checked.ok, f).toBe(true);
      if (!checked.ok || checked.value.kind !== "template") continue;
      const result = validateGraph({ ...checked.value.graph, name: checked.value.name });
      expect(result.ok ? [] : result.errors, f).toEqual([]);
    }
    for (const f of parts) {
      const raw = JSON.parse(readFileSync(join(shippedDir, "parts", f), "utf8"));
      const checked = checkLibraryEntry(raw);
      expect(checked.ok, f).toBe(true);
      if (!checked.ok || checked.value.kind !== "part") continue;
      const errors: string[] = [];
      expect(checkShape({ name: checked.value.name, goal: "", version: 1, nodes: checked.value.nodes, edges: checked.value.edges }, errors), f).toBe(true);
      expect(errors, f).toEqual([]);
      const result = validatePart(checked.value.nodes, checked.value.edges, checked.value.entries, checked.value.exits);
      expect(result.ok ? [] : result.errors, f).toEqual([]);
    }
  });

  it("lists the shipped seeds with source builtin through the store", async () => {
    const shipped = new LibraryStore({ globalDir: join(configDir, "library"), builtinDir: shippedDir });
    const list = await shipped.list();
    expect(list.map((s) => s.id)).toEqual([
      "part:approval-gate", "part:fork-join-closed", "part:loop-gate", "template:fork-join", "template:linear-handoff",
    ]);
    expect(list.every((s) => s.source === "builtin" && s.scope === "global")).toBe(true);
  });
});

describe("LibraryStore", () => {
  it("saves, reads and removes global and project entries on disk", async () => {
    await store.save("template", templateEntry("greet"), { scope: "global" });
    const file = join(configDir, "library", "templates", "greet.json");
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).title).toBe("Template greet");
    expect(await store.get("template", "greet")).toMatchObject({ id: "template:greet", title: "Template greet", scope: "global", source: "graphview" });

    await store.save("part", partEntry("step"), { scope: "project", projectDir });
    expect(existsSync(join(projectDir, ".graph", "library", "parts", "step.json"))).toBe(true);
    expect(await store.get("part", "step", projectDir)).toMatchObject({ id: "part:step", scope: "project", entries: ["a"] });
    expect(await store.get("part", "step")).toBeUndefined();

    await store.remove("part", "step", { scope: "project", projectDir });
    expect(await store.get("part", "step", projectDir)).toBeUndefined();
    await expect(store.remove("part", "step", { scope: "project", projectDir })).rejects.toMatchObject({ status: 404 });
    await store.remove("template", "greet", { scope: "global" });
    expect(await store.get("template", "greet")).toBeUndefined();
  });

  it("project overrides global overrides builtin, first-wins per kind by name", async () => {
    writeBuiltin("template", templateEntry("shared", { title: "Builtin shared" }));
    writeBuiltin("part", partEntry("shared", { title: "Builtin part" }));
    await store.save("template", templateEntry("shared", { title: "Global shared" }), { scope: "global" });
    await store.save("template", templateEntry("shared", { title: "Project shared" }), { scope: "project", projectDir });

    const merged = await store.list(projectDir);
    expect(merged.find((s) => s.id === "template:shared")).toMatchObject({
      title: "Project shared", scope: "project", overridesGlobal: true, overridesBuiltin: true,
    });
    // Same name in the other kind is a different entry and still shows the built-in.
    expect(merged.find((s) => s.id === "part:shared")).toMatchObject({ title: "Builtin part", source: "builtin", scope: "global" });
    expect((await store.get("template", "shared", projectDir))?.title).toBe("Project shared");

    await store.remove("template", "shared", { scope: "project", projectDir });
    expect(await store.get("template", "shared", projectDir)).toMatchObject({ title: "Global shared", scope: "global", overridesBuiltin: true });
    await store.remove("template", "shared", { scope: "global" });
    expect(await store.get("template", "shared", projectDir)).toMatchObject({ title: "Builtin shared", source: "builtin" });
    await expect(store.remove("template", "shared", { scope: "global" })).rejects.toMatchObject({ status: 409 });
  });

  it("resetToBuiltin removes managed copies so the built-in shows again", async () => {
    writeBuiltin("part", partEntry("guide"));
    await store.save("part", partEntry("guide", { title: "Copy" }), { scope: "global" });
    await store.save("part", partEntry("guide", { title: "Local copy" }), { scope: "project", projectDir });
    await store.resetToBuiltin("part", "guide", { scope: "project", projectDir });
    expect(await store.get("part", "guide", projectDir)).toMatchObject({ title: "Part guide", source: "builtin" });
    await expect(store.resetToBuiltin("part", "nope", { scope: "global" })).rejects.toMatchObject({ status: 404 });
  });

  it("strips model and defaultModel on save", async () => {
    const t = templateEntry("m");
    t.graph.defaultModel = "provider/model";
    t.graph.nodes[0]!.model = "provider/model";
    await store.save("template", t, { scope: "global" });
    const stored = JSON.parse(readFileSync(join(configDir, "library", "templates", "m.json"), "utf8"));
    expect(stored.graph.defaultModel).toBeUndefined();
    expect(stored.graph.nodes.map((n: GraphNode) => n.model)).toEqual([undefined, undefined]);
    const p = partEntry("mp", { nodes: [{ ...agentNode("a", ["a.md"]), model: "provider/model" }] });
    await store.save("part", p, { scope: "global" });
    expect((await store.get("part", "mp"))).toMatchObject({ nodes: [{ id: "a" }] });
    const got = await store.get("part", "mp");
    expect(got && got.kind === "part" ? got.nodes[0]!.model : "x").toBeUndefined();
  });

  it("rejects invalid entries: bad name, milestone in a part, dangling edge, fork spanning the boundary", async () => {
    await expect(store.save("template", templateEntry("Bad"), { scope: "global" })).rejects.toMatchObject({ status: 400 });
    const milestone = partEntry("ms", {
      nodes: [{ ...agentNode("m", []), kind: "milestone" }], entries: ["m"], exits: [{ node: "m" }],
    });
    await expect(store.save("part", milestone, { scope: "global" })).rejects.toMatchObject({ status: 400 });
    const dangling = partEntry("dangle", {
      nodes: [agentNode("a", ["a.md"]), agentNode("b", ["b.md"])],
      edges: [{ from: "a", to: "ghost", label: "x" }], entries: ["a"], exits: [{ node: "b" }],
    });
    await expect(store.save("part", dangling, { scope: "global" })).rejects.toMatchObject({ status: 400 });
    const spanning = partEntry("span", {
      nodes: [agentNode("seed", ["seed.md"]), agentNode("left", ["left.md"], ["seed.md"]), agentNode("right", ["right.md"], ["seed.md"])],
      edges: [
        { from: "seed", to: "left", label: "seed.md", fork: true },
        { from: "seed", to: "right", label: "seed.md", fork: true },
      ],
      entries: ["seed"], exits: [{ node: "left" }, { node: "right" }],
    });
    const err = await store.save("part", spanning, { scope: "global" }).catch((e) => e);
    expect(err).toBeInstanceOf(LibraryError);
    expect((err as LibraryError).errors.join(" ")).toMatch(/no join inside the part|inside a fork branch/);
    const stray = partEntry("stray", {
      nodes: [agentNode("a", ["a.md"]), agentNode("b", ["b.md"], ["a.md"]), agentNode("c", ["c.md"])],
      edges: [{ from: "a", to: "b", label: "a.md" }], entries: ["a"], exits: [{ node: "b" }],
    });
    await expect(store.save("part", stray, { scope: "global" })).rejects.toMatchObject({ status: 400 });
    // Nothing invalid was written.
    expect(await store.list()).toEqual([]);
  });

  it("never follows a symlink out of the library folder", async () => {
    const outside = mkdtempSync(join(tmpdir(), "graphview-library-outside-"));
    try {
      writeFileSync(join(outside, "evil.json"), `${JSON.stringify(templateEntry("evil"))}\n`);
      mkdirSync(join(configDir, "library", "templates"), { recursive: true });
      symlinkSync(join(outside, "evil.json"), join(configDir, "library", "templates", "evil.json"));
      await expect(store.get("template", "evil")).rejects.toMatchObject({ status: 409 });
      await expect(store.save("template", templateEntry("evil"), { scope: "global" })).rejects.toMatchObject({ status: 409 });
      await expect(store.remove("template", "evil", { scope: "global" })).rejects.toMatchObject({ status: 409 });
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it("refuses an ancestor symlink directory on read and save (project and global)", async () => {
    const outside = mkdtempSync(join(tmpdir(), "graphview-library-outside-"));
    try {
      writeFileSync(join(outside, "evil.json"), `${JSON.stringify(templateEntry("evil"))}\n`);
      // Project: .graph/library/templates is a symlink to the outside folder.
      const libDir = join(projectDir, ".graph", "library");
      mkdirSync(libDir, { recursive: true });
      symlinkSync(outside, join(libDir, "templates"));
      // A valid global entry of the same name must not silently show through.
      await store.save("template", templateEntry("evil", { title: "Global evil" }), { scope: "global" });
      await expect(store.get("template", "evil", projectDir)).rejects.toMatchObject({ status: 409 });
      await expect(store.save("template", templateEntry("evil"), { scope: "project", projectDir })).rejects.toMatchObject({ status: 409 });
      await expect(store.remove("template", "evil", { scope: "project", projectDir })).rejects.toMatchObject({ status: 409 });
      // List skips the poisoned root without following it (and does not throw).
      expect((await store.list(projectDir)).find((s) => s.id === "template:evil")?.scope).toBe("global");

      // Global: <config>/library is itself a symlink below the anchor... the kind dir is.
      const globalLib = join(configDir, "library");
      rmSync(join(globalLib, "templates"), { recursive: true, force: true });
      symlinkSync(outside, join(globalLib, "templates"));
      await expect(store.get("template", "evil")).rejects.toMatchObject({ status: 409 });
      await expect(store.save("template", templateEntry("evil"), { scope: "global" })).rejects.toMatchObject({ status: 409 });
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it("malformed project entry makes get throw instead of falling back to global; list omits the id", async () => {
    await store.save("part", partEntry("step", { title: "Global step" }), { scope: "global" });
    const dir = join(projectDir, ".graph", "library", "parts");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "step.json"), "{not json\n");
    const err = await store.get("part", "step", projectDir).catch((e) => e);
    expect(err).toBeInstanceOf(LibraryError);
    expect((err as LibraryError).status).toBe(409);
    expect((err as LibraryError).errors.join(" ")).toMatch(/invalid JSON/);
    // List skips the corrupt entry and does not surface the global one through it.
    expect((await store.list(projectDir)).map((s) => s.id)).not.toContain("part:step");
    // The global entry itself is fine when read without the project scope.
    expect((await store.get("part", "step"))?.title).toBe("Global step");
  });

  it("blocks an id whose entry path is a directory, matching get", async () => {
    await store.save("template", templateEntry("shadow", { title: "Global shadow" }), { scope: "global" });
    // A directory squatting on the entry file name: neither a file nor a symlink.
    mkdirSync(join(projectDir, ".graph", "library", "templates", "shadow.json"), { recursive: true });
    const listed = await store.listWithBlocked(projectDir);
    // The global entry must not show through, and the id is reported blocked rather than absent.
    expect(listed.items.map((s) => s.id)).not.toContain("template:shadow");
    expect(listed.blocked).toContain("template:shadow");
    await expect(store.get("template", "shadow", projectDir)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses an oversize entry file before parsing it", async () => {
    await store.save("template", templateEntry("big", { title: "Global big" }), { scope: "global" });
    // Invalid JSON too: the size refusal must win, proving the file was never parsed.
    const dir = join(projectDir, ".graph", "library", "templates");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "big.json"), "x".repeat(300 * 1024));
    const err = await store.get("template", "big", projectDir).catch((e) => e);
    expect(err).toBeInstanceOf(LibraryError);
    expect((err as LibraryError).errors.join(" ")).toMatch(/262144 byte/);
    expect((err as LibraryError).errors.join(" ")).not.toMatch(/invalid JSON/);
    expect((await store.list(projectDir)).map((s) => s.id)).not.toContain("template:big");
  });

  it("store.save rejects secrets and home paths (incl. in keys), but allows ro mount paths", async () => {
    const secretNode = (prompt: string): GraphNode => ({ ...agentNode("a", ["a.md"]), prompt });
    await expect(store.save("part", partEntry("leak1", { nodes: [secretNode("token is github_pat_exampleToken123")] }), { scope: "global" }))
      .rejects.toMatchObject({ status: 400 });
    await expect(store.save("part", partEntry("leak2", { nodes: [secretNode("see /home/alice")] }), { scope: "global" }))
      .rejects.toMatchObject({ status: 400 });
    await expect(store.save("part", partEntry("leak3", { nodes: [secretNode("notes in ~alice/notes.md")] }), { scope: "global" }))
      .rejects.toMatchObject({ status: 400 });
    await expect(store.save("part", partEntry("leak4", { nodes: [secretNode("look under $HOME/notes")] }), { scope: "global" }))
      .rejects.toMatchObject({ status: 400 });
    // A secret hiding in a key (extra node field) is caught by the serialized scan.
    const keyed = { ...secretNode("plain prompt"), "ghp_exampleKey123": true } as unknown as GraphNode;
    await expect(store.save("part", partEntry("leak5", { nodes: [keyed] }), { scope: "global" }))
      .rejects.toMatchObject({ status: 400 });
    expect(await store.list()).toEqual([]);

    const mounted: GraphNode = {
      ...agentNode("a", ["a.md"]),
      mounts: [{ path: "/home/alice/shared-data", mode: "ro", why: "shared reference data lives here" }],
    };
    await store.save("part", partEntry("mounted", { nodes: [mounted] }), { scope: "global" });
    expect((await store.get("part", "mounted"))?.name).toBe("mounted");
  });
});

describe("validatePart", () => {
  it("rejects a plain cycle, an uncovered condition route, and an entry that is a fork target", () => {
    const cyclic = validatePart(
      [agentNode("a", ["a.md"]), agentNode("b", ["b.md"])],
      [{ from: "a", to: "b", label: "x" }, { from: "b", to: "a", label: "x" }],
      ["a"], [{ node: "a" }],
    );
    expect(cyclic.ok).toBe(false);
    expect(cyclic.errors.join(" ")).toMatch(/cycle detected/);

    const gate: GraphNode = {
      id: "gate", title: "gate", prompt: "decide", input: { files: [] }, output: { files: [], summary: true },
      kind: "condition", condition: { routes: [{ name: "pass", description: "ok" }, { name: "fail", description: "bad" }] },
    };
    const uncovered = validatePart(
      [agentNode("in", ["in.md"]), gate, agentNode("done", ["done.md"])],
      [{ from: "in", to: "gate", label: "x" }, { from: "gate", to: "done", label: "x", route: "pass" }],
      ["in"], [{ node: "done" }],
    );
    expect(uncovered.errors.join(" ")).toMatch(/route "fail" has no edge inside the part and is not a declared exit/);

    const join: GraphNode = {
      id: "merge", title: "merge", prompt: "", input: { files: ["left.md", "right.md"] }, output: { files: ["merged.md"], summary: true },
      kind: "join", join: { mode: "merge-all" },
    };
    const forkEntry = validatePart(
      [agentNode("seed", ["seed.md"]), agentNode("left", ["left.md"], ["seed.md"]), agentNode("right", ["right.md"], ["seed.md"]), join],
      [
        { from: "seed", to: "left", label: "s", fork: true }, { from: "seed", to: "right", label: "s", fork: true },
        { from: "left", to: "merge", label: "l" }, { from: "right", to: "merge", label: "r" },
      ],
      ["left"], [{ node: "merge" }],
    );
    expect(forkEntry.errors.join(" ")).toMatch(/entry "left" is the target of a fork edge/);
  });

  it("requires a route on condition exits, and a route is internal-edge XOR exit", () => {
    const gate: GraphNode = {
      id: "gate", title: "gate", prompt: "decide", input: { files: [] }, output: { files: [], summary: true },
      kind: "condition", condition: { routes: [{ name: "pass", description: "ok" }, { name: "fail", description: "bad" }] },
    };
    const nodes = [agentNode("in", ["in.md"]), gate, agentNode("done", ["done.md"])];
    const edges = [
      { from: "in", to: "gate", label: "x" },
      { from: "gate", to: "done", label: "x", route: "pass" },
    ];
    const noRoute = validatePart(nodes, edges, ["in"], [{ node: "gate" }, { node: "done" }]);
    expect(noRoute.errors.join(" ")).toMatch(/exit "gate" is a condition node; an exit from a condition must name its route/);

    const both = validatePart(nodes, edges, ["in"], [{ node: "gate", route: "pass" }, { node: "gate", route: "fail" }, { node: "done" }]);
    expect(both.errors.join(" ")).toMatch(/route "pass" has both an internal edge and a declared exit/);

    const clean = validatePart(nodes, edges, ["in"], [{ node: "gate", route: "fail" }, { node: "done" }]);
    expect(clean.ok).toBe(true);
  });

  it("rejects an entry inside a fork branch (not just a fork target)", () => {
    const join: GraphNode = {
      id: "merge", title: "merge", prompt: "", input: { files: ["mid.md", "right.md"] }, output: { files: ["merged.md"], summary: true },
      kind: "join", join: { mode: "merge-all" },
    };
    const branchEntry = validatePart(
      [
        agentNode("seed", ["seed.md"]),
        agentNode("left", ["left.md"], ["seed.md"]),
        agentNode("mid", ["mid.md"], ["left.md"]),
        agentNode("right", ["right.md"], ["seed.md"]),
        join,
      ],
      [
        { from: "seed", to: "left", label: "s", fork: true },
        { from: "seed", to: "right", label: "s", fork: true },
        { from: "left", to: "mid", label: "l" },
        { from: "mid", to: "merge", label: "m" },
        { from: "right", to: "merge", label: "r" },
      ],
      ["mid"], [{ node: "merge" }],
    );
    expect(branchEntry.errors.join(" ")).toMatch(/entry "mid" is inside a fork branch.*main workspace/);
  });
});

describe("library API", () => {
  it("serves global CRUD, project overrides and the reserved graph name through Hono", async () => {
    const app = createApp({ projectDir, library: store });
    expect(await call(app, "GET", "/global/library")).toEqual({ status: 200, body: { items: [], blocked: [] } });
    const put = await call(app, "PUT", "/global/library/templates/http-one", {
      title: "HTTP one", description: "Saved over HTTP", version: 1, graph: templateEntry("http-one").graph,
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ kind: "template", name: "http-one", id: "template:http-one", scope: "global", source: "graphview" });
    expect((await call(app, "GET", "/global/library/templates/http-one")).body).toMatchObject({ title: "HTTP one" });
    expect((await call(app, "GET", "/global/library?kind=part")).body).toEqual({ items: [], blocked: [] });
    expect((await call(app, "PUT", "/global/library/widgets/x", templateEntry("x"))).status).toBe(400);
    expect((await call(app, "PUT", "/global/library/templates/Bad", templateEntry("Bad"))).status).toBe(400);

    const pid = (await (await app.request("/api/projects")).json())[0].id;
    const base = `/projects/${pid}`;
    const local = await call(app, "PUT", `${base}/library/templates/http-one`, {
      title: "Local one", description: "Project copy", version: 1, graph: templateEntry("http-one").graph,
    });
    expect(local.body).toMatchObject({ scope: "project", overridesGlobal: true });
    expect((await call(app, "GET", `${base}/library/templates/http-one`)).body).toMatchObject({ title: "Local one" });
    expect((await call(app, "GET", `${base}/library`)).body.items.map((s: any) => s.id)).toEqual(["template:http-one"]);

    expect((await call(app, "DELETE", `${base}/library/templates/http-one`)).status).toBe(200);
    expect((await call(app, "GET", `${base}/library/templates/http-one`)).body).toMatchObject({ title: "HTTP one" });
    expect((await call(app, "DELETE", "/global/library/templates/http-one")).status).toBe(200);
    expect((await call(app, "GET", "/global/library/templates/http-one")).status).toBe(404);
    // The legacy mount is the default project: it must not see the deleted global entry as a project one.
    expect((await call(app, "GET", "/library/templates/http-one")).status).toBe(404);

    const reserved = await call(app, "POST", "/graphs", { name: "library", goal: "x" });
    expect(reserved.status).toBe(400);
    expect(reserved.body.errors.join(" ")).toMatch(/reserved/);
  });

  it("legacy /api/library is the default project, not the global store (Q-117)", async () => {
    const app = createApp({ projectDir, library: store });
    await store.save("template", templateEntry("shared-one", { title: "Global shared" }), { scope: "global", origin: { by: "user", at: "2026-01-01T00:00:00.000Z" } });
    await store.save("template", templateEntry("proj-only", { title: "Project only" }), { scope: "project", projectDir, origin: { by: "user", at: "2026-01-01T00:00:00.000Z" } });
    // Legacy mount = default project: merged project > global, project entry present.
    const legacyList = (await call(app, "GET", "/library?kind=template")).body;
    expect(legacyList.items.map((s: any) => s.id)).toEqual(expect.arrayContaining(["template:shared-one", "template:proj-only"]));
    expect((await call(app, "GET", "/library/templates/proj-only")).body).toMatchObject({ title: "Project only", scope: "project" });
    expect((await call(app, "GET", "/global/library/templates/proj-only")).status).toBe(404);
    // Writes on the legacy mount save to the project, not to global.
    const put = await call(app, "PUT", "/library/templates/legacy-proj", {
      title: "Legacy proj", description: "Saved via legacy mount", version: 1, graph: templateEntry("legacy-proj").graph,
    });
    expect(put.body).toMatchObject({ scope: "project" });
    expect((await call(app, "GET", "/global/library/templates/legacy-proj")).status).toBe(404);
    expect((await call(app, "DELETE", "/library/templates/legacy-proj")).status).toBe(200);
    expect((await call(app, "GET", "/library/templates/legacy-proj")).status).toBe(404);
  });

  it("exposes blocked ids on the global and project list routes", async () => {
    const app = createApp({ projectDir, library: store });
    const gdir = join(configDir, "library", "templates");
    mkdirSync(gdir, { recursive: true });
    writeFileSync(join(gdir, "gtbad.json"), "{not json\n");
    writeFileSync(join(gdir, "shadowed.json"), "{not json\n");
    const pdir = join(projectDir, ".graph", "library", "templates");
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, "ptbad.json"), "{not json\n");
    await store.save("template", templateEntry("shadowed", { title: "Project shadowed" }), { scope: "project", projectDir });

    const globalList = await call(app, "GET", "/global/library?kind=template");
    expect(globalList.status).toBe(200);
    expect(globalList.body.items).toEqual([]);
    expect(globalList.body.blocked).toEqual(["template:gtbad", "template:shadowed"]);

    const pid = (await (await app.request("/api/projects")).json())[0].id;
    const base = `/projects/${pid}`;
    const projectList = await call(app, "GET", `${base}/library?kind=template`);
    expect(projectList.body.items.map((s: any) => s.id)).toEqual(["template:shadowed"]);
    // The valid project entry wins over the bad global one, so "shadowed" is not blocked here.
    expect(projectList.body.blocked).toEqual(["template:gtbad", "template:ptbad"]);
    expect((await call(app, "GET", `${base}/library?kind=part`)).body).toEqual({ items: [], blocked: [] });
  });

  it("answers 400 (not 500) when creating a graph from a malformed template", async () => {
    const app = createApp({ projectDir, library: store });
    const dir = join(projectDir, ".graph", "library", "templates");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "broken.json"), "{not json\n");
    const res = await call(app, "POST", "/graphs", { goal: "x", template: "broken" });
    expect(res.status).toBe(400);
    expect(res.body.errors.join(" ")).toMatch(/template "broken" is unreadable:/);
    expect(res.body.errors.join(" ")).toMatch(/invalid JSON/);
    const missing = await call(app, "POST", "/graphs", { goal: "x", template: "no-such" });
    expect(missing.status).toBe(400);
    expect(missing.body.errors.join(" ")).toMatch(/no template named "no-such"/);
  });

  it("stamps a user origin on HTTP PUTs, ignoring a forged client origin", async () => {
    const app = createApp({ projectDir, library: store });
    const forged = { by: "architect", graph: "g1", at: "2020-01-01T00:00:00.000Z", reasoning: "trust me" };
    const put = await call(app, "PUT", "/global/library/templates/forged", {
      title: "Forged", description: "Saved over HTTP", version: 1, origin: forged, graph: templateEntry("forged").graph,
    });
    expect(put.status).toBe(200);
    expect(put.body.origin.by).toBe("user");
    expect(put.body.origin.graph).toBeUndefined();
    expect(put.body.origin.reasoning).toBeUndefined();
    expect(typeof put.body.origin.at).toBe("string");
    expect(put.body.origin.at).not.toBe(forged.at);
    const got = (await call(app, "GET", "/global/library/templates/forged")).body;
    expect(got.origin.by).toBe("user");

    const pid = (await (await app.request("/api/projects")).json())[0].id;
    const local = await call(app, "PUT", `/projects/${pid}/library/templates/forged`, {
      title: "Forged local", description: "Project copy", version: 1, origin: forged, graph: templateEntry("forged").graph,
    });
    expect(local.body.origin.by).toBe("user");
  });
});
