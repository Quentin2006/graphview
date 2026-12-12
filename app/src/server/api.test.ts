import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, resetSidebarBuildsForTests, sidebarBuildsForTests } from "./app.ts";
import { sendArchitectMessage, writeArchitect } from "./architect.ts";
import { projectId } from "./engine/paths.ts";
import { createStorageMaintenanceGate } from "./engine/sqlite-housekeeping.ts";
import type { Graph } from "../shared/types.ts";

let app: ReturnType<typeof createApp>;
let dir: string;
let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-test-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  dir = mkdtempSync(join(tmpdir(), "graphview-test-"));
  cpSync(new URL("../../fixtures/recipe-app", import.meta.url), dir, { recursive: true });
  app = createApp({ projectDir: dir });
});

afterEach(() => { delete process.env.GRAPHVIEW_DATA_DIR; });

const get = async (p: string) => app.request(p);
const put = (name: string, body: unknown) =>
  app.request(`/api/graphs/${name}`, { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

describe("API", () => {
  it("runs database housekeeping for the selected project", async () => {
    const fake = {
      run: { runView: async () => null },
      maintainStorage: async () => ({ optimized: true, vacuumed: true, bytesBefore: 100, bytesAfter: 40 }),
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const response = await app.request("/api/storage/housekeeping", { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ optimized: true, vacuumed: true, bytesBefore: 100, bytesAfter: 40 });
  });

  it("does not let a run start overlap the housekeeping endpoint", async () => {
    const gate = createStorageMaintenanceGate();
    const order: string[] = [];
    let finishMaintenance!: () => void;
    const maintenanceDone = new Promise<void>((resolve) => { finishMaintenance = resolve; });
    const fake = {
      run: {
        runView: async () => null,
        startRun: async () => {
          const release = await gate.acquireStart();
          order.push("started");
          release();
          return { ok: true };
        },
      },
      acquireStorageMaintenance: () => gate.acquireMaintenance(),
      maintainStorage: async () => {
        order.push("maintaining");
        await maintenanceDone;
        return { optimized: true, vacuumed: false, bytesBefore: 100, bytesAfter: 100 };
      },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const responsePromise = app.request("/api/storage/housekeeping", { method: "POST" });
    await vi.waitFor(() => expect(order).toContain("maintaining"));
    const startPromise = fake.run.startRun();
    await new Promise((r) => setTimeout(r, 20));
    expect(order).not.toContain("started");
    finishMaintenance();
    expect((await responsePromise).status).toBe(200);
    await startPromise;
    expect(order).toEqual(["maintaining", "started"]);
  });

  it("returns 503 when storage maintenance has no engine", async () => {
    const response = await app.request("/api/storage/housekeeping", { method: "POST" });
    expect(response.status).toBe(503);
  });

  it("returns 409 while any project graph is running or paused", async () => {
    const fake = {
      run: { runView: async (name: string) => name === "recipe-app-v1" ? { status: "paused", nodes: {}, inbox: [] } : null },
      maintainStorage: vi.fn(async () => ({ optimized: true, vacuumed: false, bytesBefore: 100, bytesAfter: 100 })),
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const response = await app.request("/api/storage/housekeeping", { method: "POST" });
    expect(response.status).toBe(409);
    expect(fake.maintainStorage).not.toHaveBeenCalled();
  });

  it("returns 500 when storage maintenance fails", async () => {
    const fake = {
      run: { runView: async () => null },
      maintainStorage: async () => { throw new Error("disk failure"); },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const response = await app.request("/api/storage/housekeeping", { method: "POST" });
    expect(response.status).toBe(500);
  });

  it("lists the project's graphs in a simple switcher", async () => {
    const list = await (await get("/api/graphs")).json();
    expect(list.map((g: any) => g.name)).toEqual(["add-dark-mode", "recipe-app-v1"]);
    expect(list.every((g: any) => !g.archived && g.status === "draft")).toBe(true);
  });

  it("sidebar counts skip subgraph rollup entries so children are not counted twice", async () => {
    const fake = { run: { runView: async () => ({
      status: "attention", inbox: [],
      nodes: {
        "sub--leaf": { status: "failed", conversationId: 1 },
        sub: { status: "failed", conversationId: null, subgraph: { depth: 1, counts: { failed: 1 } } },
      },
    }) } };
    app = createApp({ projectDir: dir, engine: fake as any });
    const entry = (await (await get("/api/graphs")).json()).find((g: any) => g.name === "recipe-app-v1");
    expect(entry.counts).toEqual({ failed: 1 });
  });

  it("serves the sidebar from a cache: a poll with unchanged files rebuilds nothing", async () => {
    const list = async () => (await get("/api/graphs")).json();
    resetSidebarBuildsForTests();
    await list();
    expect(sidebarBuildsForTests()).toBe(2); // both fixture graphs, once
    await list();
    expect(sidebarBuildsForTests()).toBe(2); // unchanged: the poll only stats the sources
    writeFileSync(join(dir, ".graph/recipe-app-v1/meta.json"), JSON.stringify({ title: "Changed title" }) + "\n");
    expect((await list()).find((g: any) => g.name === "recipe-app-v1").title).toBe("Changed title");
    expect(sidebarBuildsForTests()).toBe(3); // only the changed graph is rebuilt
  });

  it("invalidates the sidebar cache for every source of a graph's entry", async () => {
    const list = async () => (await get("/api/graphs")).json();
    resetSidebarBuildsForTests();
    await list();
    expect(sidebarBuildsForTests()).toBe(2); // both fixture graphs, once
    const graphDir = join(dir, ".graph/recipe-app-v1");
    const stateDir = join(dataDir, projectId(dir), "graphs/recipe-app-v1");
    mkdirSync(stateDir, { recursive: true });
    const sources: Array<[string, () => void]> = [
      ["meta.json", () => writeFileSync(join(graphDir, "meta.json"), JSON.stringify({ title: "Changed" }) + "\n")],
      ["graph.json", () => appendFileSync(join(graphDir, "graph.json"), "\n")],
      ["architect.json", () => writeFileSync(join(stateDir, "architect.json"), JSON.stringify({ conversationId: 1 }) + "\n")],
      ["proposal.json", () => writeFileSync(join(stateDir, "proposal.json"), JSON.stringify({ createdAt: "2020-01-01T00:00:00.000Z" }) + "\n")],
      ["skill-proposals.json", () => writeFileSync(join(stateDir, "skill-proposals.json"), "[]\n")],
    ];
    for (const [source, write] of sources) {
      const before = sidebarBuildsForTests();
      write();
      await list();
      expect(sidebarBuildsForTests(), source).toBe(before + 1); // only the changed graph is rebuilt
    }
  });

  it("PUT meta pin/snooze round-trips into the list and preserves other meta fields", async () => {
    writeFileSync(join(dir, ".graph/recipe-app-v1/meta.json"), JSON.stringify({ title: "My Recipe", custom: 1 }) + "\n");
    const putMeta = (body: unknown) => app.request("/api/graphs/recipe-app-v1/meta", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });

    const res = await putMeta({ pin: true, snoozeUntil: "2027-01-02T09:00:00.000Z" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, pin: true, snoozeUntil: "2027-01-02T09:00:00.000Z" });
    const entry = (await (await get("/api/graphs")).json()).find((g: any) => g.name === "recipe-app-v1");
    expect(entry).toMatchObject({ title: "My Recipe", pin: true, snoozeUntil: "2027-01-02T09:00:00.000Z" });
    expect(JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1/meta.json"), "utf8")))
      .toMatchObject({ title: "My Recipe", custom: 1, pin: true, snoozeUntil: "2027-01-02T09:00:00.000Z" });

    // Partial update: clearing the snooze keeps the pin.
    const cleared = await putMeta({ snoozeUntil: null });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ ok: true, pin: true, snoozeUntil: null });
    const after = (await (await get("/api/graphs")).json()).find((g: any) => g.name === "recipe-app-v1");
    expect(after).toMatchObject({ pin: true, snoozeUntil: null });
    expect(JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1/meta.json"), "utf8"))).toMatchObject({ title: "My Recipe" });
  });

  it("PUT meta works when meta.json does not exist yet and defaults are false/null", async () => {
    // Fixture graphs ship without meta.json.
    const before = (await (await get("/api/graphs")).json()).find((g: any) => g.name === "add-dark-mode");
    expect(before).toMatchObject({ pin: false, snoozeUntil: null });
    const res = await app.request("/api/graphs/add-dark-mode/meta", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, pin: true, snoozeUntil: null });
    expect(JSON.parse(readFileSync(join(dir, ".graph/add-dark-mode/meta.json"), "utf8"))).toMatchObject({ pin: true });
  });

  it("PUT meta validates types, bad names and unknown graphs", async () => {
    const putMeta = (name: string, body: unknown) => app.request(`/api/graphs/${name}/meta`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const badPin = await putMeta("recipe-app-v1", { pin: "yes" });
    expect(badPin.status).toBe(400);
    expect((await badPin.json()).errors).toEqual(["pin must be a boolean"]);
    expect((await putMeta("recipe-app-v1", { snoozeUntil: "not-a-date" })).status).toBe(400);
    expect((await putMeta("recipe-app-v1", { snoozeUntil: 42 })).status).toBe(400);
    expect((await putMeta("recipe-app-v1", {})).status).toBe(400);
    expect((await putMeta("nope", { pin: true })).status).toBe(404);
    expect((await putMeta("..%2Fetc", { pin: true })).status).toBe(400);
    // Nothing was written by the refused calls above beyond any pre-existing state.
    const entry = (await (await get("/api/graphs")).json()).find((g: any) => g.name === "recipe-app-v1");
    expect(entry.pin).toBe(false);
  });

  it("PUT title renames via meta.json and preserves pin/snooze/other fields", async () => {
    writeFileSync(join(dir, ".graph/recipe-app-v1/meta.json"),
      JSON.stringify({ title: "Old", pin: true, snoozeUntil: "2027-01-02T09:00:00.000Z", custom: 1 }) + "\n");
    const putTitle = (name: string, body: unknown) => app.request(`/api/graphs/${name}/title`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const res = await putTitle("recipe-app-v1", { title: "  New Name  " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, title: "New Name" });
    const entry = (await (await get("/api/graphs")).json()).find((g: any) => g.name === "recipe-app-v1");
    expect(entry).toMatchObject({ title: "New Name", pin: true, snoozeUntil: "2027-01-02T09:00:00.000Z" });
    expect(JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1/meta.json"), "utf8")))
      .toMatchObject({ title: "New Name", pin: true, snoozeUntil: "2027-01-02T09:00:00.000Z", custom: 1 });
    // Folder name is unchanged.
    expect(existsSync(join(dir, ".graph/recipe-app-v1/graph.json"))).toBe(true);

    expect((await putTitle("recipe-app-v1", { title: "   " })).status).toBe(400);
    expect((await putTitle("recipe-app-v1", {})).status).toBe(400);
    expect((await putTitle("recipe-app-v1", { title: "x".repeat(121) })).status).toBe(400);
    expect((await putTitle("recipe-app-v1", { title: 42 })).status).toBe(400);
    expect((await putTitle("nope", { title: "X" })).status).toBe(404);
    expect((await putTitle("..%2Fetc", { title: "X" })).status).toBe(400);
    // Refused renames wrote nothing.
    expect((await (await get("/api/graphs")).json()).find((g: any) => g.name === "recipe-app-v1")?.title).toBe("New Name");
  });

  it("POST duplicate copies graph.json only, unique-ifies names and suffixes the title", async () => {
    writeFileSync(join(dir, ".graph/recipe-app-v1/meta.json"), JSON.stringify({ title: "My Recipe", pin: true }) + "\n");
    const dup = (name: string, body: unknown = {}) => app.request(`/api/graphs/${name}/duplicate`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const source = JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "utf8"));

    const first = await dup("recipe-app-v1");
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ name: "recipe-app-v1-copy", title: "My Recipe copy", source: "recipe-app-v1" });
    const copyGraph = JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1-copy/graph.json"), "utf8"));
    expect(copyGraph.name).toBe("recipe-app-v1-copy");
    expect(copyGraph.nodes.map((n: any) => n.id)).toEqual(source.nodes.map((n: any) => n.id));
    expect(copyGraph.edges).toEqual(source.edges);
    // Fresh meta: title only (no pin/custom carry-over, no Architect/run state files).
    expect(JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1-copy/meta.json"), "utf8"))).toEqual({ title: "My Recipe copy" });
    expect(readdirSync(join(dir, ".graph/recipe-app-v1-copy")).sort()).toEqual(["graph.json", "meta.json"]);
    expect((await (await get("/api/graphs")).json()).find((g: any) => g.name === "recipe-app-v1-copy"))
      .toMatchObject({ title: "My Recipe copy", pin: false });

    // Second copy: suffix increments.
    const second = await dup("recipe-app-v1");
    expect(second.status).toBe(201);
    expect((await second.json()).name).toBe("recipe-app-v1-copy-2");

    // Explicit newName: title is its humanization; a taken name unique-ifies instead of overwriting.
    const named = await dup("recipe-app-v1", { newName: "my-copy" });
    expect(named.status).toBe(201);
    expect(await named.json()).toMatchObject({ name: "my-copy", title: "My copy" });
    const namedAgain = await dup("recipe-app-v1", { newName: "my-copy" });
    expect(namedAgain.status).toBe(201);
    expect((await namedAgain.json()).name).toBe("my-copy-2");

    expect((await dup("recipe-app-v1", { newName: "bad name!" })).status).toBe(400);
    expect((await dup("recipe-app-v1", { newName: "library" })).status).toBe(400);
    expect((await dup("recipe-app-v1", { newName: 42 })).status).toBe(400);
    expect((await dup("nope")).status).toBe(404);
    expect((await dup("..%2Fetc")).status).toBe(400);
  });

  it("reserved .graph entries (skills, library, Dockerfile) cannot be created, listed or deleted as graphs", async () => {
    const skillFile = join(dir, ".graph/skills/my-skill/SKILL.md");
    mkdirSync(join(dir, ".graph/skills/my-skill"), { recursive: true });
    writeFileSync(skillFile, "---\nname: my-skill\ndescription: Mine\n---\nBody\n");
    const post = (p: string, body: unknown) => app.request(p, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });

    for (const [path, body] of [
      ["/api/graphs/sample", { name: "skills" }],
      ["/api/graphs/sample", { name: "Dockerfile" }],
      ["/api/graphs", { name: "skills", goal: "x" }],
      ["/api/graphs/recipe-app-v1/duplicate", { newName: "skills" }],
    ] as const) {
      const res = await post(path, body);
      expect(res.status).toBe(400);
      expect((await res.json()).errors.join(" ")).toMatch(/reserved/);
    }
    expect(existsSync(join(dir, ".graph/skills/graph.json"))).toBe(false);
    expect(existsSync(skillFile)).toBe(true);

    // Generated names are diverted instead of rejected or colliding.
    const graph = JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "utf8"));
    const imported = await post("/api/graphs/import", { graph: { ...graph, name: "skills" } });
    expect(imported.status).toBe(201);
    expect((await imported.json()).name).toBe("skills-graph");
    expect(existsSync(join(dir, ".graph/skills-graph/graph.json"))).toBe(true);
    expect(existsSync(join(dir, ".graph/skills/graph.json"))).toBe(false);

    // The skills store is not a graph, and deleting it as one must not trash it.
    expect((await (await get("/api/graphs")).json()).map((g: any) => g.name)).not.toContain("skills");
    expect((await app.request("/api/graphs/skills", { method: "DELETE" })).status).toBe(400);
    expect(existsSync(skillFile)).toBe(true);
    expect(existsSync(join(dir, ".graph/.trash"))).toBe(false);
  });

  it("POST duplicate rejects an invalid source graph with 400 and writes nothing", async () => {
    const g = JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "utf8"));
    g.name = "broken-dup";
    g.edges = [{ from: "nope", to: g.nodes[0].id, label: "x" }];
    mkdirSync(join(dir, ".graph/broken-dup"), { recursive: true });
    writeFileSync(join(dir, ".graph/broken-dup/graph.json"), JSON.stringify(g));
    const res = await app.request("/api/graphs/broken-dup/duplicate", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).errors.join()).toMatch(/unknown node/);
    expect(existsSync(join(dir, ".graph/broken-dup-copy"))).toBe(false);
  });

  it("POST /graphs/import validates, unique-ifies the name and writes graph.json + meta title only", async () => {
    const graph = JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "utf8"));
    const postImport = (body: unknown) => app.request("/api/graphs/import", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });

    const first = await postImport({ graph });
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    expect(firstBody.name).toBe("recipe-app-v1-2"); // name taken by the fixture graph
    expect(typeof firstBody.title).toBe("string");
    const stored = JSON.parse(readFileSync(join(dir, `.graph/${firstBody.name}/graph.json`), "utf8"));
    expect(stored.name).toBe(firstBody.name);
    expect(stored.nodes.map((n: any) => n.id)).toEqual(graph.nodes.map((n: any) => n.id));
    expect(JSON.parse(readFileSync(join(dir, `.graph/${firstBody.name}/meta.json`), "utf8"))).toEqual({ title: firstBody.title });
    expect(readdirSync(join(dir, `.graph/${firstBody.name}`)).sort()).toEqual(["graph.json", "meta.json"]);

    // Same bundle again: the name unique-ifies instead of overwriting.
    const second = await postImport({ graph });
    expect(second.status).toBe(201);
    expect((await second.json()).name).toBe("recipe-app-v1-3");

    // Bare graph object is accepted too.
    const bare = await postImport({ ...graph, name: "Bare Import!" });
    expect(bare.status).toBe(201);
    expect((await bare.json()).name).toBe("bare-import");

    // Invalid graph: 400 with the validation errors, nothing written.
    const badGraph = { ...graph, name: "nope-import", edges: [{ from: "nope", to: graph.nodes[0].id, label: "x" }] };
    const bad = await postImport({ graph: badGraph });
    expect(bad.status).toBe(400);
    expect((await bad.json()).errors.join()).toMatch(/unknown node/);
    expect(existsSync(join(dir, ".graph/nope-import"))).toBe(false);

    expect((await postImport({})).status).toBe(400);
    expect((await postImport({ graph: "nope" })).status).toBe(400);
  });

  it("POST duplicate and import tolerate stored graphs that still carry global Run settings", async () => {
    const g = JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "utf8"));
    g.name = "old-graph";
    g.checkTimeoutSec = 30;
    g.nodes[0].raiseAfter = 3;
    mkdirSync(join(dir, ".graph/old-graph"), { recursive: true });
    writeFileSync(join(dir, ".graph/old-graph/graph.json"), JSON.stringify(g));

    const dup = await app.request("/api/graphs/old-graph/duplicate", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(dup.status).toBe(201);
    const copy = JSON.parse(readFileSync(join(dir, ".graph/old-graph-copy/graph.json"), "utf8"));
    expect(copy.checkTimeoutSec).toBeUndefined();
    expect(copy.nodes[0].raiseAfter).toBeUndefined();

    const imp = await app.request("/api/graphs/import", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ graph: g }),
    });
    expect(imp.status).toBe(201);
    const imported = JSON.parse(readFileSync(join(dir, `.graph/${(await imp.json()).name}/graph.json`), "utf8"));
    expect(imported.checkTimeoutSec).toBeUndefined();
    expect(imported.nodes[0].raiseAfter).toBeUndefined();
  });

  it("POST duplicate and import tolerate nested global Run settings but still reject other removed fields", async () => {
    const postImport = (body: unknown) => app.request("/api/graphs/import", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const child = { name: "child", goal: "g", version: 1,
      nodes: [{ id: "leaf", title: "leaf", prompt: "p", input: { files: [] }, output: { files: ["sub.md"], summary: true } }],
      edges: [], raiseAfter: 3 };
    const nested = { name: "nested-graph", goal: "g", version: 1, checkTimeoutSec: 30,
      nodes: [{ id: "sub", title: "sub", prompt: "", input: { files: [] }, output: { files: ["sub.md"], summary: true },
        kind: "subgraph", subgraph: { graph: child, exits: [{ node: "leaf" }] } }],
      edges: [] };

    const imp = await postImport({ graph: nested });
    expect(imp.status).toBe(201);
    const imported = JSON.parse(readFileSync(join(dir, `.graph/${(await imp.json()).name}/graph.json`), "utf8"));
    expect(imported.checkTimeoutSec).toBeUndefined();
    expect(imported.nodes.map((n: any) => n.id)).toContain("sub--leaf");
    expect(imported.nodes.some((n: any) => n.raiseAfter !== undefined)).toBe(false);

    mkdirSync(join(dir, ".graph/nested-graph"), { recursive: true });
    writeFileSync(join(dir, ".graph/nested-graph/graph.json"), JSON.stringify(nested));
    const dup = await app.request("/api/graphs/nested-graph/duplicate", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(dup.status).toBe(201);
    const copy = JSON.parse(readFileSync(join(dir, ".graph/nested-graph-copy/graph.json"), "utf8"));
    expect(copy.checkTimeoutSec).toBeUndefined();
    expect(copy.nodes.some((n: any) => n.raiseAfter !== undefined)).toBe(false);

    // Only Run settings are dropped: review and milestone still fail validation rather than being silently lost.
    const g = JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "utf8"));
    const reviewed = await postImport({ graph: { ...g, name: "reviewed-graph", nodes: [{ ...g.nodes[0], review: true }, ...g.nodes.slice(1)] } });
    expect(reviewed.status).toBe(400);
    expect((await reviewed.json()).errors.join()).toMatch(/"review" was removed/);
    const milestone = await postImport({ graph: { ...g, name: "milestone-graph", nodes: [{ ...g.nodes[0], milestone: { approve: true } }, ...g.nodes.slice(1)] } });
    expect(milestone.status).toBe(400);
    expect((await milestone.json()).errors.join()).toMatch(/"milestone" was removed/);
  });

  it("POST /graphs/import/url fetches, validates and writes only valid graphs", async () => {
    const good = JSON.parse(readFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "utf8"));
    good.name = "from-url-graph";
    const bad = { ...good, name: "bad-url-graph", edges: [{ from: "nope", to: good.nodes[0].id, label: "x" }] };
    const stub = async (input: unknown) => {
      const url = String(input);
      if (url.includes("good")) return new Response(JSON.stringify({ graph: good }), { status: 200, headers: { "content-type": "application/json" } });
      if (url.includes("bad")) return new Response(JSON.stringify(bad), { status: 200 });
      return new Response("nope", { status: 200 });
    };
    const urlApp = createApp({ projectDir: dir, importFetch: stub as typeof fetch });
    const post = (body: unknown) => urlApp.request("/api/graphs/import/url", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });

    const okRes = await post({ url: "https://example.com/good.json" });
    expect(okRes.status).toBe(201);
    expect((await okRes.json()).name).toBe("from-url-graph");
    expect(existsSync(join(dir, ".graph/from-url-graph/graph.json"))).toBe(true);

    const badRes = await post({ url: "https://example.com/bad.json" });
    expect(badRes.status).toBe(400);
    expect((await badRes.json()).errors.join()).toMatch(/unknown node/);
    expect(existsSync(join(dir, ".graph/bad-url-graph"))).toBe(false);

    expect((await post({ url: "https://example.com/other.json" })).status).toBe(502); // non-JSON
    expect((await post({ url: "http://example.com/good.json" })).status).toBe(400); // https only
    expect((await post({ url: "https://127.0.0.1/good.json" })).status).toBe(400); // private literal
    expect((await post({})).status).toBe(400);
    expect((await post({ url: 42 })).status).toBe(400);
  });

  it("concurrent duplicate and import requests allocate distinct names instead of overwriting", async () => {
    const stored = (name: string) => JSON.parse(readFileSync(join(dir, `.graph/${name}/graph.json`), "utf8"));
    const dup = (name: string, newName: string) => app.request(`/api/graphs/${name}/duplicate`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ newName }),
    });

    // Two sources, one explicit destination name: they must not both write the same folder.
    const [a, b] = await Promise.all([dup("add-dark-mode", "collide-0"), dup("recipe-app-v1", "collide-0")]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const names = [(await a.json()).name, (await b.json()).name];
    expect(new Set(names).size).toBe(2);
    const copied = names.map((n) => stored(n).nodes.map((node: any) => node.id).join());
    expect(copied).toEqual(expect.arrayContaining([
      stored("add-dark-mode").nodes.map((node: any) => node.id).join(),
      stored("recipe-app-v1").nodes.map((node: any) => node.id).join(),
    ]));

    // Two imports of the same bundle: same shape, the second must unique-ify, not overwrite.
    const graph = stored("recipe-app-v1");
    const postImport = () => app.request("/api/graphs/import", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ graph }),
    });
    const [i1, i2] = await Promise.all([postImport(), postImport()]);
    expect([i1.status, i2.status]).toEqual([201, 201]);
    const imported = [(await i1.json()).name, (await i2.json()).name];
    expect(new Set(imported).size).toBe(2);
    for (const name of imported) expect(stored(name).nodes.map((node: any) => node.id)).toEqual(graph.nodes.map((node: any) => node.id));
  });

  it("POST /run/stop reuses pauseRun under the keyed lock (503 without engine, 404 unknown, 409 not running)", async () => {
    // No engine on the default test app.
    expect((await app.request("/api/graphs/recipe-app-v1/run/stop", { method: "POST" })).status).toBe(503);
    const calls: string[] = [];
    let running = true;
    const fake = {
      run: {
        pauseRun: async (name: string) => { calls.push(name); return running ? { ok: true } : { ok: false, error: "the graph is not running" }; },
      },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const stopped = await app.request("/api/graphs/recipe-app-v1/run/stop", { method: "POST" });
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toEqual({ ok: true, status: "paused" });
    expect(calls).toEqual(["recipe-app-v1"]);
    expect((await app.request("/api/graphs/nope/run/stop", { method: "POST" })).status).toBe(404);
    expect((await app.request("/api/graphs/..%2Fetc/run/stop", { method: "POST" })).status).toBe(400);
    running = false;
    const refused = await app.request("/api/graphs/recipe-app-v1/run/stop", { method: "POST" });
    expect(refused.status).toBe(409);
    expect((await refused.json()).errors).toEqual(["the graph is not running"]);
  });

  it("run/stream stops its watchActions subscription when watchRun throws", async () => {
    let actionsStopped = false;
    const fake = {
      run: {
        watchActions: () => () => { actionsStopped = true; },
        watchRun: async () => { throw new Error("watchRun blew up"); },
      },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    // The SSE response opens 200; the attach failure surfaces inside the stream, so wait for the cleanup.
    const res = await app.request("/api/graphs/recipe-app-v1/run/stream");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    await vi.waitFor(() => expect(actionsStopped).toBe(true));
    await res.body?.cancel();
  });

  it("POST /graphs/sample writes a sample graph + meta without a model", async () => {
    const res = await app.request("/api/graphs/sample", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ title: "Sample tour", sample: true });
    expect(body.name).toMatch(/^sample-tour/);
    const graph = JSON.parse(readFileSync(join(dir, `.graph/${body.name}/graph.json`), "utf8"));
    expect(graph.name).toBe(body.name);
    expect(graph.nodes.map((n: any) => n.id)).toEqual(["outline", "draft", "review"]);
    expect(JSON.parse(readFileSync(join(dir, `.graph/${body.name}/meta.json`), "utf8")))
      .toEqual({ title: "Sample tour", sample: true });
    const entry = (await (await get("/api/graphs")).json()).find((g: any) => g.name === body.name);
    expect(entry).toMatchObject({ sample: true });
    expect((await (await get(`/api/graphs/${body.name}`)).json()).sample).toBe(true);
    const dupe = await app.request("/api/graphs/sample", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: body.name }),
    });
    expect(dupe.status).toBe(409);
    const bad = await app.request("/api/graphs/sample", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "bad name!" }),
    });
    expect(bad.status).toBe(400);
  });

  it("round-trips an edit to a graph", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    graph.nodes.find((n: any) => n.id === "apitest").prompt = "EDITED prompt";
    const res = await put("recipe-app-v1", graph);
    expect(res.status).toBe(200);
    expect((await res.json()).graph.version).toBe(graph.version + 1);
    const again = await (await get("/api/graphs/recipe-app-v1")).json();
    expect(again.graph.version).toBe(graph.version + 1);
    expect(again.graph.nodes.find((n: any) => n.id === "apitest").prompt).toBe("EDITED prompt");
  });

  it("serializes two concurrent creates of the same graph name", async () => {
    let creates = 0;
    const fake = {
      createArchitect: async () => { creates++; return creates; },
      sendMessage: async () => {},
      hasConversation: async () => true,
    };
    app = createApp({ projectDir: dir, engine: fake as any, defaultModel: { provider: "faux", modelId: "m" } });
    const create = () => app.request("/api/graphs", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "dup", goal: "Build it" }),
    });
    const results = await Promise.all([create(), create()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(creates).toBe(1);
  });

  it("removes the new graph folder and meta.json when the Architect cannot start", async () => {
    const fake = {
      createArchitect: async () => { throw new Error("model offline"); },
      sendMessage: async () => {},
      hasConversation: async () => true,
    };
    app = createApp({ projectDir: dir, engine: fake as any, defaultModel: { provider: "faux", modelId: "m" } });
    const res = await app.request("/api/graphs", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "broken", goal: "Build it" }),
    });
    expect(res.status).toBe(500);
    expect((await res.json()).errors[0]).toMatch(/could not start the Architect: model offline/);
    expect(existsSync(join(dir, ".graph", "broken"))).toBe(false);
    expect((await (await get("/api/graphs")).json()).map((g: any) => g.name)).toEqual(["add-dark-mode", "recipe-app-v1"]);
  });

  it("PUT reads the live run view, not a cache", async () => {
    let reads = 0;
    const fake = { run: { runView: async () => { reads++; return { status: "paused", nodes: {}, inbox: [] }; } } };
    app = createApp({ projectDir: dir, engine: fake as any });
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    reads = 0; // the GET above reads it too; each PUT must re-read
    const first = await put("recipe-app-v1", graph);
    expect(first.status).toBe(200);
    const { graph: bumped } = await first.json(); // CAS: the second PUT must carry the bumped version
    expect((await put("recipe-app-v1", bumped)).status).toBe(200);
    expect(reads).toBe(2);
  });

  it("rejects PUT while the graph is running and syncs the run after an allowed edit", async () => {
    let status = "running";
    let nodeStatus = "waiting";
    const synced: string[] = [];
    const fake = {
      run: {
        runView: async () => ({ status, nodes: { apitest: { status: nodeStatus } }, inbox: [] }),
        syncGraph: async (name: string) => { synced.push(name); return { removed: [], added: [] }; },
      },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    graph.nodes.find((n: any) => n.id === "apitest").prompt = "EDITED prompt";

    const refused = await put("recipe-app-v1", graph);
    expect(refused.status).toBe(409);
    expect((await refused.json()).errors).toEqual(["graph is running — pause it to edit"]);
    expect(synced).toEqual([]);
    const afterRefusal = await (await get("/api/graphs/recipe-app-v1")).json();
    expect(afterRefusal.graph.nodes.find((n: any) => n.id === "apitest").prompt).not.toBe("EDITED prompt");

    status = "paused";
    const allowed = await put("recipe-app-v1", graph);
    expect(allowed.status).toBe(200);
    const { graph: bumped } = await allowed.json();
    expect(synced).toEqual(["recipe-app-v1"]);

    // A node still executing blocks the edit even when the graph status has not caught up.
    nodeStatus = "running";
    expect((await put("recipe-app-v1", bumped)).status).toBe(409);
    expect(synced).toEqual(["recipe-app-v1"]);
  });

  it("rejects a stale-version PUT with 409 and writes nothing", async () => {
    const synced: string[] = [];
    const fake = {
      run: {
        runView: async () => ({ status: "paused", nodes: {}, inbox: [] }),
        syncGraph: async (name: string) => { synced.push(name); return { removed: [], added: [] }; },
      },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    const originalVersion = graph.version;
    graph.nodes.find((n: any) => n.id === "apitest").prompt = "FIRST edit";
    const first = await put("recipe-app-v1", graph);
    expect(first.status).toBe(200);
    expect((await first.json()).graph.version).toBe(originalVersion + 1);
    expect(synced).toEqual(["recipe-app-v1"]);

    // The pre-edit copy is now stale: 409, no write, no sync.
    const stale = structuredClone(graph);
    stale.nodes.find((n: any) => n.id === "apitest").prompt = "STALE edit";
    const res = await put("recipe-app-v1", stale);
    expect(res.status).toBe(409);
    expect((await res.json()).errors).toEqual(["graph changed elsewhere — reopen to edit the latest version"]);
    expect(synced).toEqual(["recipe-app-v1"]);
    const again = await (await get("/api/graphs/recipe-app-v1")).json();
    expect(again.graph.version).toBe(originalVersion + 1);
    expect(again.graph.nodes.find((n: any) => n.id === "apitest").prompt).toBe("FIRST edit");
  });

  it("GET /graphs/:name/architect/state reports the turn and its newest item", async () => {
    await writeArchitect(dir, "recipe-app-v1", { conversationId: 7, goal: "g", model: "faux/m" });
    const fake = {
      hasConversation: async () => true,
      items: async () => ({ items: [{ id: "1", kind: "ai", text: "done" }], busy: false }),
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    expect(await (await app.request("/api/graphs/recipe-app-v1/architect/state")).json()).toEqual({ busy: false, last: "ai" });
    expect((await app.request("/api/graphs/nope/architect/state")).status).toBe(404);
    expect((await app.request("/api/graphs/..%2Fetc/architect/state")).status).toBe(400);
    app = createApp({ projectDir: dir });
    expect((await app.request("/api/graphs/recipe-app-v1/architect/state")).status).toBe(503);
  });

  it("expands referenced nodes into one note before the Architect message", async () => {
    await writeArchitect(dir, "recipe-app-v1", { conversationId: 7, goal: "g", model: "faux/m" });
    const calls: string[] = [];
    const notes: string[] = [];
    const sent: string[] = [];
    const fake = {
      hasConversation: async () => true,
      note: async (_id: number, text: string) => { calls.push("note"); notes.push(text); },
      sendMessage: async (_id: number, text: string) => { calls.push("send"); sent.push(text); },
      run: {
        runView: async () => ({
          status: "paused",
          nodes: {
            schema: { status: "done", conversationId: 1, summary: "designed the schema", outputFiles: ["schema.md"] },
            spec: { status: "waiting", conversationId: null },
          },
          inbox: [],
        }),
      },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const post = (body: unknown) => app.request("/api/graphs/recipe-app-v1/architect/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });

    // No referenced nodes: unchanged behaviour, no note.
    expect((await post({ text: "plain" })).status).toBe(200);
    expect(calls).toEqual(["send"]);

    calls.length = 0;
    expect((await post({ text: "look at these", nodes: ["spec", "schema", "schema"] })).status).toBe(200);
    expect(calls).toEqual(["note", "send"]); // note first, then the user's text untouched
    expect(sent).toEqual(["plain", "look at these"]);
    expect(notes).toHaveLength(1);
    const note = notes[0]!;
    expect(note).toContain("[the user referenced node(s): schema, spec]");
    expect(note).toContain("## schema — Design data schema [agent]");
    expect(note).toContain("status: done");
    expect(note).toContain("inputFiles: (none)");
    expect(note).toContain("declaredOutputFiles: prisma/schema.prisma, schema.md");
    expect(note).toContain("outputFiles: 1: schema.md"); // live resolved files, from formatNode
    expect(note).toContain("summary:\ndesigned the schema");
    expect(note).toContain("## spec — Write API spec [agent]");
    expect(note).toContain("inputFiles: schema.md");
    expect(note).toContain("- schema -> spec: schema.md");
    expect(note).not.toContain("Design the database schema for users"); // no prompts
    expect(note).not.toContain("Write API spec for recipes");
  });

  it("skips the referenced-node note entirely when every referenced node has vanished", async () => {
    const notes: string[] = [];
    const sent: string[] = [];
    const fake = {
      note: async (_id: number, text: string) => { notes.push(text); },
      sendMessage: async (_id: number, text: string) => { sent.push(text); },
    };
    const meta = { conversationId: 7, goal: "g", model: "faux/m" };
    // All vanished: no stub note, message still sent.
    await sendArchitectMessage(dir, "recipe-app-v1", meta, "anyone there?", [], fake as any, undefined, ["vanished", "gone"]);
    expect(notes).toEqual([]);
    expect(sent).toEqual(["anyone there?"]);
    // Partial survival: note names only the survivor.
    await sendArchitectMessage(dir, "recipe-app-v1", meta, "and this?", [], fake as any, undefined, ["schema", "vanished"]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("[the user referenced node(s): schema]");
    expect(sent).toEqual(["anyone there?", "and this?"]);
  });

  it("rejects malformed, unknown or too many referenced nodes without sending", async () => {
    await writeArchitect(dir, "recipe-app-v1", { conversationId: 7, goal: "g", model: "faux/m" });
    const calls: string[] = [];
    const fake = {
      hasConversation: async () => true,
      note: async () => { calls.push("note"); },
      sendMessage: async () => { calls.push("send"); },
      run: { runView: async () => null },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const post = (nodes: unknown) => app.request("/api/graphs/recipe-app-v1/architect/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hi", nodes }),
    });

    const unknown = await post(["nope"]);
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).errors).toEqual(['unknown node "nope"']);
    expect((await post("schema")).status).toBe(400);
    expect((await post([42])).status).toBe(400);
    const tooMany = await post(Array.from({ length: 21 }, (_, i) => `n${i}`));
    expect(tooMany.status).toBe(400);
    expect((await tooMany.json()).errors[0]).toMatch(/at most 20 referenced nodes/);
    expect(calls).toEqual([]);
  });

  it("rejects an invalid graph with errors and leaves the file unchanged", async () => {
    const before = await (await get("/api/graphs/recipe-app-v1")).json();
    const bad: Graph = structuredClone(before.graph);
    bad.edges.push({ from: "integ", to: "schema", label: "loop" });
    bad.nodes.find((n) => n.id === "apitest")!.input.files = ["nothing.md"];
    const res = await put("recipe-app-v1", bad);
    expect(res.status).toBe(400);
    expect((await res.json()).errors.join("\n")).toMatch(/cycle/);
    expect((await (await get("/api/graphs/recipe-app-v1")).json()).graph).toEqual(before.graph);
  });

  it("reports an unproduced input", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    graph.nodes.find((n: any) => n.id === "apitest").input.files = ["nothing.md"];
    const res = await put("recipe-app-v1", graph);
    expect(res.status).toBe(400);
    expect((await res.json()).errors).toEqual(['node "apitest": input "nothing.md" is not produced by any upstream node; remove it if it is an existing repo file (no declaration needed), or add an edge from a node that produces it']);
  });

  it("rejects bad names, unknown graphs, bad JSON and foreign hosts", async () => {
    expect((await get("/api/graphs/..%2Fetc")).status).toBe(400);
    expect((await get("/api/graphs/nope")).status).toBe(404);
    expect((await app.request("/api/graphs/recipe-app-v1", { method: "PUT", body: "{nope" })).status).toBe(400);
    expect((await app.request("/api/graphs", { headers: { host: "evil.example" } })).status).toBe(403);
  });

  it("rejects unsafe output paths over the API", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    graph.nodes.find((n: any) => n.id === "apitest").output.files = ["../escape/**"];
    const res = await put("recipe-app-v1", graph);
    expect(res.status).toBe(400);
    expect((await res.json()).errors.join()).toMatch(/\.\./);
  });

  it("requires a same-origin Origin on PUT", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    const send = (origin?: string, body: unknown = graph) => app.request("/api/graphs/recipe-app-v1", {
      method: "PUT", body: JSON.stringify(body),
      headers: { "content-type": "application/json", host: "127.0.0.1:4317", ...(origin ? { origin } : {}) },
    });
    expect((await send("http://evil.example")).status).toBe(403);
    const ok = await send("http://127.0.0.1:4317");
    expect(ok.status).toBe(200);
    const { graph: bumped } = await ok.json(); // CAS: resend with the bumped version, not the stale copy
    expect((await send(undefined, bumped)).status).toBe(200);
  });

  it("caps the request body at 1 MB", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    graph.goal = "x".repeat(1_100_000);
    expect((await put("recipe-app-v1", graph)).status).toBe(413);
  });

  it("one corrupt graph.json does not break the list", async () => {
    writeFileSync(join(dir, ".graph/add-dark-mode/graph.json"), "{ not json");
    const list = await (await get("/api/graphs")).json();
    expect(list.find((g: any) => g.name === "add-dark-mode")).toMatchObject({ invalid: true });
    expect(list.find((g: any) => g.name === "recipe-app-v1").invalid).toBeUndefined();
  });

  it("lists odd directories as invalid, not hidden", async () => {
    mkdirSync(join(dir, ".graph/bad name"));
    writeFileSync(join(dir, ".graph/bad name/graph.json"), "{}");
    const list = await (await get("/api/graphs")).json();
    expect(list.find((g: any) => g.name === "bad name")).toMatchObject({ invalid: true });
    expect((await get("/api/graphs/add-dark-mode")).status).toBe(200);
  });

  describe("DELETE /graphs/:name", () => {
    const del = (name: string) => app.request(`/api/graphs/${name}`, { method: "DELETE" });
    const names = async () => (await (await get("/api/graphs")).json()).map((g: any) => g.name);

    /** A fake engine with just enough state to prove a deleted name starts clean. */
    function fakeEngine() {
      let nextId = 1;
      const forgotten: Array<[string, number | null]> = [];
      const status: Record<string, string> = {};
      const fake = {
        createArchitect: async () => nextId++,
        sendMessage: async () => {},
        hasConversation: async () => true,
        forgetGraph: async (name: string, id: number | null) => { forgotten.push([name, id]); delete status[name]; },
        run: { runView: async (name: string) => (status[name] ? { status: status[name], nodes: {}, inbox: [] } : null) },
      };
      return { fake, forgotten, status };
    }
    const create = (name: string) => app.request("/api/graphs", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, goal: "Build it" }),
    });

    it("moves a designed graph to the trash (gone from the list, design preserved), and nothing else", async () => {
      const readme = join(dir, "README.md");
      writeFileSync(readme, "keep me\n");
      const other = readFileSync(join(dir, ".graph/add-dark-mode/graph.json"), "utf8");
      const original = readFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "utf8");
      const res = await del("recipe-app-v1");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.trashId).toMatch(/^recipe-app-v1-/);
      expect(await names()).toEqual(["add-dark-mode"]);
      expect(existsSync(join(dir, ".graph/recipe-app-v1"))).toBe(false);
      expect(readFileSync(join(dir, ".graph/.trash", body.trashId, "graph.json"), "utf8")).toBe(original);
      expect((await get("/api/graphs/recipe-app-v1")).status).toBe(404);
      expect(readFileSync(join(dir, ".graph/add-dark-mode/graph.json"), "utf8")).toBe(other);
      expect(readFileSync(readme, "utf8")).toBe("keep me\n");
      expect(readdirSync(join(dir, ".graph")).sort()).toEqual([".trash", "add-dark-mode"]);
    });

    it("returns 400 for a bad name and 404 for an unknown graph", async () => {
      expect((await del("..%2Fetc")).status).toBe(400);
      expect((await del("a.b")).status).toBe(400);
      const res = await del("nope");
      expect(res.status).toBe(404);
      expect((await res.json()).errors).toHaveLength(1);
      expect(await names()).toEqual(["add-dark-mode", "recipe-app-v1"]);
    });

    it("refuses with 409 while the graph is running and deletes nothing", async () => {
      const { fake, forgotten, status } = fakeEngine();
      app = createApp({ projectDir: dir, engine: fake as any });
      status["recipe-app-v1"] = "running";
      const res = await del("recipe-app-v1");
      expect(res.status).toBe(409);
      expect((await res.json()).errors.join()).toMatch(/pause/i);
      expect(forgotten).toEqual([]);
      expect(existsSync(join(dir, ".graph/recipe-app-v1/graph.json"))).toBe(true);
      // paused: allowed
      status["recipe-app-v1"] = "paused";
      expect((await del("recipe-app-v1")).status).toBe(200);
      expect(forgotten).toEqual([["recipe-app-v1", null]]);
    });

    it("deletes a draft (Architect only) graph, and a new graph of the same name starts clean", async () => {
      const { fake, forgotten, status } = fakeEngine();
      app = createApp({ projectDir: dir, engine: fake as any, defaultModel: { provider: "faux", modelId: "m" } });
      expect((await create("fresh")).status).toBe(201);
      status.fresh = "done"; // stale run status that must not survive
      expect(await names()).toContain("fresh");

      expect((await del("fresh")).status).toBe(200);
      expect(forgotten).toEqual([["fresh", 1]]);
      expect(await names()).not.toContain("fresh");
      expect((await get("/api/graphs/fresh")).status).toBe(404);
      expect((await del("fresh")).status).toBe(404);

      expect((await create("fresh")).status).toBe(201);
      const again = await (await get("/api/graphs/fresh")).json();
      expect(again).toMatchObject({ draft: true, live: null });
      expect((await (await get("/api/graphs")).json()).find((g: any) => g.name === "fresh")).toMatchObject({ status: "draft", draft: true });
      expect(await (await app.request("/api/graphs/fresh")).json()).toMatchObject({ architect: true });
    });

    const restore = (name: string, trashId: string) => app.request(`/api/graphs/${name}/restore`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ trashId }),
    });

    it("restore round-trips a deleted graph's design, listed again as a draft", async () => {
      const original = readFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "utf8");
      const { trashId } = await (await del("recipe-app-v1")).json();
      expect(existsSync(join(dir, ".graph/.trash", trashId, "graph.json"))).toBe(true);
      const res = await restore("recipe-app-v1", trashId);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(await names()).toEqual(["add-dark-mode", "recipe-app-v1"]);
      expect(readFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "utf8")).toBe(original);
      expect(existsSync(join(dir, ".graph/.trash", trashId))).toBe(false);
      const entry = (await (await get("/api/graphs")).json()).find((g: any) => g.name === "recipe-app-v1");
      expect(entry).toMatchObject({ status: "draft" });
      expect((await get("/api/graphs/recipe-app-v1")).status).toBe(200);
    });

    it("restore 404s for an absent trash entry, 400s for a bad trashId, and 409s when the name was recreated", async () => {
      expect((await restore("recipe-app-v1", "recipe-app-v1-nope")).status).toBe(400); // not a timestamp we generate
      expect((await restore("recipe-app-v1", "recipe-app-v1-2000-01-01T00-00-00-000Z")).status).toBe(404);
      expect((await restore("recipe-app-v1", "../recipe-app-v1-x")).status).toBe(400);
      const { trashId } = await (await del("recipe-app-v1")).json();
      mkdirSync(join(dir, ".graph/recipe-app-v1"), { recursive: true });
      writeFileSync(join(dir, ".graph/recipe-app-v1/graph.json"), "{}\n");
      expect((await restore("recipe-app-v1", trashId)).status).toBe(409);
      expect(existsSync(join(dir, ".graph/.trash", trashId, "graph.json"))).toBe(true); // trash entry untouched
    });

    it("restore rejects another graph's trash id that shares a prefix (a-b under a)", async () => {
      mkdirSync(join(dir, ".graph/a-b"), { recursive: true });
      writeFileSync(join(dir, ".graph/a-b/graph.json"), JSON.stringify({ name: "a-b" }) + "\n");
      const { trashId } = await (await del("a-b")).json();
      expect(trashId).toMatch(/^a-b-/);

      const res = await restore("a", trashId);
      expect(res.status).toBe(400);
      expect(existsSync(join(dir, ".graph/a"))).toBe(false);
      expect(existsSync(join(dir, ".graph/.trash", trashId, "graph.json"))).toBe(true); // trash entry untouched

      // The real owner can still restore it.
      expect((await restore("a-b", trashId)).status).toBe(200);
      expect(existsSync(join(dir, ".graph/a-b/graph.json"))).toBe(true);
    });

    it("purges trash entries older than 30 days on delete, keeping the fresh one", async () => {
      const oldDir = join(dir, ".graph/.trash/old-graph-2000-01-01T00-00-00-000Z");
      mkdirSync(oldDir, { recursive: true });
      writeFileSync(join(oldDir, "graph.json"), "{}\n");
      const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
      utimesSync(oldDir, old, old);
      expect((await del("recipe-app-v1")).status).toBe(200);
      expect(existsSync(oldDir)).toBe(false);
      expect(readdirSync(join(dir, ".graph/.trash"))).toHaveLength(1);
    });
  });
});


describe("container and finish routes", () => {
  const inspection = (lane: string) => ({
    name: `gv-test-g-${lane}`, status: "running", image: "graphview-test", labels: { "graphview.lane": lane },
    processes: [{ PID: "1", ARGS: "sleep infinity" }],
    listening: [{ port: 3000, address: "0.0.0.0", process: "node", reachable: true }],
    published: [{ containerPort: 3000, hostPort: 49153, hostIp: "127.0.0.1" }],
  });

  function fakeRun() {
    const calls: string[] = [];
    const fake = {
      createArchitect: async () => 1, sendMessage: async () => {}, hasConversation: async () => true,
      run: {
        runView: async () => ({ status: "paused", nodes: {}, inbox: [] }),
        finishGraph: async (name: string) => { calls.push(`finish ${name}`); return { ok: true, previousStatus: "paused" }; },
        reopenGraph: async (name: string) => { calls.push(`reopen ${name}`); return { ok: true, status: "paused" }; },
        containers: async (name: string) => { calls.push(`containers ${name}`); return [inspection("a")]; },
        container: async (name: string, lane: string) => { calls.push(`container ${name} ${lane}`); return lane === "a" ? inspection(lane) : null; },
      },
    };
    return { fake, calls };
  }

  it("finishes, reopens and inspects containers on both route prefixes", async () => {
    const { fake, calls } = fakeRun();
    app = createApp({ projectDir: dir, engine: fake as any });
    for (const base of ["/api/graphs/recipe-app-v1", `/api/projects/${projectId(dir)}/graphs/recipe-app-v1`]) {
      const finish = await app.request(`${base}/finish`, { method: "POST" });
      expect(finish.status).toBe(200);
      expect(await finish.json()).toEqual({ ok: true, previousStatus: "paused" });
      const reopen = await app.request(`${base}/reopen`, { method: "POST" });
      expect(reopen.status).toBe(200);
      expect(await reopen.json()).toEqual({ ok: true, status: "paused" });
      const list = await (await app.request(`${base}/containers`)).json();
      expect(list.containers[0].published[0].hostPort).toBe(49153);
      expect((await app.request(`${base}/containers/a`)).status).toBe(200);
      expect((await app.request(`${base}/containers/nope`)).status).toBe(404);
    }
    expect(calls.filter((c) => c.startsWith("finish"))).toHaveLength(2);
    expect(calls.filter((c) => c.startsWith("reopen"))).toHaveLength(2);
  });

  it("404s for unknown graphs and 400s for bad names", async () => {
    const { fake } = fakeRun();
    app = createApp({ projectDir: dir, engine: fake as any });
    for (const route of ["finish", "reopen", "containers", "run/reset"]) {
      expect((await app.request(`/api/graphs/nope/${route}`, { method: route === "containers" ? "GET" : "POST" })).status).toBe(404);
      expect((await app.request(`/api/graphs/..%2Fetc/${route}`, { method: route === "containers" ? "GET" : "POST" })).status).toBe(400);
    }
  });

  it("lane diff 404s with no lane, and diffs committed + uncommitted lane changes vs the parent branch", async () => {
    const missing = await app.request("/api/graphs/recipe-app-v1/nodes/apitest/diff");
    expect(missing.status).toBe(404);
    expect((await missing.json()).errors).toEqual(['no lane for node "apitest"']);

    const laneDir = mkdtempSync(join(tmpdir(), "graphview-lane-diff-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: laneDir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@t"); git("config", "user.name", "T");
    writeFileSync(join(laneDir, "f.txt"), "a\nb\n");
    git("add", "-A"); git("commit", "-qm", "init");
    git("branch", "gv/recipe-app-v1/main");
    writeFileSync(join(laneDir, "f.txt"), "a\nB\n");
    git("add", "-A"); git("commit", "-qm", "change");
    writeFileSync(join(laneDir, "f.txt"), "a\nB2\n"); // uncommitted tracked change

    const fake = { run: { runView: async () => ({ status: "running", nodes: { apitest: { status: "running", conversationId: 1, workspaceDir: laneDir, lane: "apitest" } }, inbox: [] }) } };
    app = createApp({ projectDir: dir, engine: fake as any });
    const res = await app.request("/api/graphs/recipe-app-v1/nodes/apitest/diff");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ref).toBe("gv/recipe-app-v1/main");
    expect(body.truncated).toBe(false);
    expect(body.diff).toContain("-b\n+B2");
  });

  it("reset run returns previous status", async () => {
    const calls: string[] = [];
    const fake = {
      createArchitect: async () => 1, sendMessage: async () => {}, hasConversation: async () => true,
      run: {
        runView: async () => ({ status: "paused", nodes: {}, inbox: [] }),
        finishGraph: async (name: string) => { calls.push(`finish ${name}`); return { ok: true, previousStatus: "paused" }; },
        resetRun: async (name: string, force?: boolean) => { calls.push(`reset ${name} force=${force}`); return { ok: true, previousStatus: "done" }; },
        reopenGraph: async (name: string) => { calls.push(`reopen ${name}`); return { ok: true, status: "paused" }; },
        containers: async (name: string) => { calls.push(`containers ${name}`); return [inspection("a")]; },
        container: async (name: string, lane: string) => { calls.push(`container ${name} ${lane}`); return lane === "a" ? inspection(lane) : null; },
      },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const reset = await app.request('/api/graphs/recipe-app-v1/run/reset', {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual({ ok: true, previousStatus: "done" });
    expect(calls).toContain("reset recipe-app-v1 force=true");
  });

  it("finish and run/reset reject a non-boolean force without calling the engine", async () => {
    const calls: unknown[] = [];
    const fake = {
      createArchitect: async () => 1, sendMessage: async () => {}, hasConversation: async () => true,
      run: {
        runView: async () => ({ status: "paused", nodes: {}, inbox: [] }),
        finishGraph: async (name: string, force?: boolean) => { calls.push(force); return { ok: true, previousStatus: "paused" }; },
        resetRun: async (name: string, force?: boolean) => { calls.push(force); return { ok: true, previousStatus: "paused" }; },
      },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    const post = (path: string, force: unknown) => app.request(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ force }),
    });
    for (const [path, force] of [
      ["/api/graphs/recipe-app-v1/finish", "false"],
      ["/api/graphs/recipe-app-v1/finish", 1],
      ["/api/graphs/recipe-app-v1/run/reset", "false"],
      ["/api/graphs/recipe-app-v1/run/reset", 1],
    ] as const) {
      const res = await post(path, force);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ errors: ["force must be a boolean"] });
    }
    expect(calls).toEqual([]);
    // A real boolean still reaches the engine (false keeps the unsaved-work guard on).
    expect((await post("/api/graphs/recipe-app-v1/finish", false)).status).toBe(200);
    expect((await post("/api/graphs/recipe-app-v1/run/reset", true)).status).toBe(200);
    expect(calls).toEqual([false, true]);
  });

  it("finish with unsaved work returns 409 with unsaved list", async () => {
    const fake = {
      createArchitect: async () => 1, sendMessage: async () => {}, hasConversation: async () => true,
      run: {
        runView: async () => ({ status: "paused", nodes: {}, inbox: [] }),
        finishGraph: async (name: string, force?: boolean) => {
          if (!force) return { ok: false, error: "cannot finish: there is unsaved work", unsaved: [{ kind: "lane", name: "lane-a", detail: "uncommitted changes" }] };
          return { ok: true, previousStatus: "paused" };
        },
        resetRun: async (name: string, force?: boolean) => { return { ok: true, previousStatus: "paused" }; },
        reopenGraph: async (name: string) => { return { ok: true, status: "paused" }; },
        containers: async (name: string) => { return []; },
        container: async (name: string, lane: string) => { return null; },
      },
    };
    app = createApp({ projectDir: dir, engine: fake as any });
    // Without force should return 409 with unsaved items
    const finish = await app.request('/api/graphs/recipe-app-v1/finish', {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(finish.status).toBe(409);
    const finishBody = await finish.json();
    expect(finishBody.errors?.[0]).toContain("cannot finish");
    expect(finishBody.unsaved).toEqual([{ kind: "lane", name: "lane-a", detail: "uncommitted changes" }]);
    // With force should succeed
    const forceFinish = await app.request('/api/graphs/recipe-app-v1/finish', {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    expect(forceFinish.status).toBe(200);
    expect(await forceFinish.json()).toEqual({ ok: true, previousStatus: "paused" });
  });

  describe("legacy graphs", () => {
    const writeGraph = (name: string, patch: (g: any) => void) => {
      const g = JSON.parse(readFileSync(join(dir, ".graph", "recipe-app-v1", "graph.json"), "utf8"));
      g.name = name;
      patch(g);
      mkdirSync(join(dir, ".graph", name), { recursive: true });
      writeFileSync(join(dir, ".graph", name, "graph.json"), JSON.stringify(g));
    };
    const post = (path: string) => app.request(path, { method: "POST" });

    it("drops parallelCap, maxAttempts, review and milestone options on load without calling the graph legacy", async () => {
      writeGraph("old-but-fine", (g) => {
        g.parallelCap = 4;
        g.nodes[0].maxAttempts = 3;
        g.nodes[0].review = false;
        g.nodes.push({ id: "ms", title: "ms", prompt: "", kind: "milestone", milestone: { approve: true, scope: "graph" }, input: { files: [] }, output: { files: [], summary: true } });
      });
      const body = await (await get("/api/graphs/old-but-fine")).json();
      expect(body.legacy).toBeUndefined();
      expect(body.graph.parallelCap).toBeUndefined();
      expect(body.graph.nodes[0].maxAttempts).toBeUndefined();
      expect(body.graph.nodes[0].review).toBeUndefined();
      expect(body.graph.nodes.find((n: any) => n.id === "ms").milestone).toBeUndefined();
      const entry = (await (await get("/api/graphs")).json()).find((g: any) => g.name === "old-but-fine");
      expect(entry.legacy).toBeUndefined();
    });

    it("reports legacy with a reason for command nodes and refuses to start, retry or reopen them", async () => {
      writeGraph("old-command", (g) => {
        g.nodes[0] = { ...g.nodes[0], kind: "command", command: "npm test", timeoutSec: 30 };
      });
      const body = await (await get("/api/graphs/old-command")).json();
      expect(body.legacy).toMatch(/command node "/);
      expect(body.legacy).toMatch(/timeoutSec/);
      expect(body.graph.nodes[0].command).toBe("npm test"); // still shown, read-only
      const entry = (await (await get("/api/graphs")).json()).find((g: any) => g.name === "old-command");
      expect(entry.legacy).toBe(body.legacy);
      for (const path of ["/api/graphs/old-command/run", "/api/graphs/old-command/reopen", `/api/graphs/old-command/nodes/${body.graph.nodes[0].id}/retry`]) {
        const res = await post(path);
        expect(res.status, path).toBe(409);
        const refused = await res.json();
        expect(refused.legacy).toBe(body.legacy);
        expect(refused.errors[0]).toMatch(/no longer exist/);
      }
    });

    it("flags exitCodes and match on a condition's routes", async () => {
      writeGraph("old-routes", (g) => {
        g.nodes.push({ id: "cond", title: "c", prompt: "", kind: "condition", input: { files: [] }, output: { files: [], summary: true },
          condition: { routes: [{ name: "a", exitCodes: [0] }, { name: "b", match: "x" }] } });
      });
      const body = await (await get("/api/graphs/old-routes")).json();
      expect(body.legacy).toContain('exitCodes on route "a"');
      expect(body.legacy).toContain('match on route "b"');
    });

    it("does not let the engine start a legacy graph either", async () => {
      writeGraph("old-engine", (g) => { g.nodes[0].timeoutSec = 9; });
      const { createEngine } = await import("./engine/engine.ts");
      const { nodeModels } = await import("./testing/nodemodels.ts");
      const { models } = nodeModels();
      const engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
      try {
        const started = await engine.run.startRun("old-engine");
        expect(started).toMatchObject({ ok: false });
        expect((started as { error: string }).error).toMatch(/no longer exist/);
        expect(await engine.run.retryNode("old-engine", "apitest")).toMatchObject({ ok: false });
      } finally { await engine.close(); }
    });
  });
});
