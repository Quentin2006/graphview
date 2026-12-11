import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";

const graph = {
  name: "source", goal: "Build a result", version: 1,
  nodes: [{ id: "a", title: "A", prompt: "work", input: { files: [] }, output: { files: ["out/**"], summary: true } }], edges: [],
};
let dir: string;
let app: ReturnType<typeof createApp>;
let started: string[];

beforeEach(async () => {
  dir = realpathSync(await mkdtemp(join(tmpdir(), "graphview-continue-api-")));
  await mkdir(join(dir, ".graph", "source"), { recursive: true });
  await writeFile(join(dir, ".graph", "source", "graph.json"), JSON.stringify(graph));
  await writeFile(join(dir, ".graph", "source", "meta.json"), JSON.stringify({ title: "Source" }));
  started = [];
  const engine = { run: {
    runView: async () => ({ status: "paused", runId: "run-1", nodes: {}, inbox: [], actions: [] }),
    continueGraph: async () => ({ ok: true, seeded: ["a"], dropped: [] }),
    startRun: async (name: string) => { started.push(name); return { ok: true }; },
  } };
  app = createApp({ projectDir: dir, engine: engine as never });
});

afterEach(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

describe("continue graph API", () => {
  it("creates a child, stores id-only lineage, and returns the seeded set", async () => {
    const response = await app.request("/api/graphs/source/continue", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ newName: "child", fromNode: "a" }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ name: "child", seeded: ["a"], dropped: [], started: false });
    expect(JSON.parse(await readFile(join(dir, ".graph", "child", "meta.json"), "utf8")).lineage).toEqual({ parent: { graph: "source", runId: "run-1", fromNode: "a" } });
    expect((await (await app.request("/api/graphs/child")).json() as any).lineage.parent.graph).toBe("source");
    expect((await (await app.request("/api/graphs")).json() as any[]).find((g) => g.name === "child").continuedFrom.parent.runId).toBe("run-1");
  });

  it("never deletes an existing entry when the child directory cannot be created", async () => {
    // A file (not a graph folder) already holds the child name: mkdir fails, and the catch must not
    // remove what it did not create.
    await writeFile(join(dir, ".graph", "child"), "user work");
    const response = await app.request("/api/graphs/source/continue", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ newName: "child" }),
    });
    expect(response.status).toBe(500);
    expect(await readFile(join(dir, ".graph", "child"), "utf8")).toBe("user work");
  });

  it("starts when requested and validates ids", async () => {
    const response = await app.request("/api/graphs/source/continue", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ start: true }),
    });
    expect(response.status).toBe(201);
    expect(started).toEqual(["source-continued"]);
    const invalid = await app.request("/api/graphs/source/continue", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fromNode: "../bad" }),
    });
    expect(invalid.status).toBe(400);
  });
});
