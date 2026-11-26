import { beforeEach, describe, expect, it } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import type { Graph } from "../shared/types.ts";

let app: ReturnType<typeof createApp>;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "graphview-test-"));
  cpSync(new URL("../../fixtures/recipe-app", import.meta.url), dir, { recursive: true });
  app = createApp({ projectDir: dir });
});

const get = async (p: string) => app.request(p);
const put = (name: string, body: unknown) =>
  app.request(`/api/graphs/${name}`, { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

describe("API", () => {
  it("lists graphs with status and counts", async () => {
    const list = await (await get("/api/graphs")).json();
    expect(list.map((g: any) => g.name)).toEqual(["add-dark-mode", "recipe-app-v1"]);
    const recipe = list.find((g: any) => g.name === "recipe-app-v1");
    expect(recipe.status).toBe("running");
    expect(recipe.counts).toMatchObject({ done: 2, "needs-you": 2, checkpoint: 1, failed: 1, waiting: 3 });
    expect(recipe.needYou).toBe(5);
  });

  it("round-trips an edit to a waiting node", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    graph.nodes.find((n: any) => n.id === "apitest").prompt = "EDITED prompt";
    graph.nodes.find((n: any) => n.id === "apitest").checkpoint = true;
    const res = await put("recipe-app-v1", graph);
    expect(res.status).toBe(200);
    const again = await (await get("/api/graphs/recipe-app-v1")).json();
    const n = again.graph.nodes.find((n: any) => n.id === "apitest");
    expect(n.prompt).toBe("EDITED prompt");
    expect(n.checkpoint).toBe(true);
    expect(again.runstate.nodes.apitest.status).toBe("waiting");
    expect(readdirSync(join(dir, ".graph/recipe-app-v1")).sort()).toEqual(["graph.json", "runstate.json"]); // no temp files left
  });

  it("rejects an invalid graph with errors and leaves the file unchanged", async () => {
    const before = await (await get("/api/graphs/recipe-app-v1")).json();
    const bad: Graph = structuredClone(before.graph);
    bad.edges.push({ from: "integ", to: "schema", label: "loop" });
    bad.nodes.find((n) => n.id === "apitest")!.input.files = ["nothing.md"];
    const res = await put("recipe-app-v1", bad);
    expect(res.status).toBe(400);
    const { errors } = await res.json();
    expect(errors.join("\n")).toMatch(/cycle/);
    const after = await (await get("/api/graphs/recipe-app-v1")).json();
    expect(after.graph).toEqual(before.graph);
  });

  it("reports an unproduced input", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    graph.nodes.find((n: any) => n.id === "apitest").input.files = ["nothing.md"];
    const res = await put("recipe-app-v1", graph);
    expect(res.status).toBe(400);
    expect((await res.json()).errors).toEqual(['node "apitest": input "nothing.md" is not produced by any upstream node']);
  });

  it("refuses to edit a node that has already started", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    graph.nodes.find((n: any) => n.id === "schema").prompt = "changed";
    const res = await put("recipe-app-v1", graph);
    expect(res.status).toBe(409);
  });

  it("rejects bad names, unknown graphs, bad JSON and foreign hosts", async () => {
    expect((await get("/api/graphs/..%2Fetc")).status).toBe(400);
    expect((await get("/api/graphs/nope")).status).toBe(404);
    const res = await app.request("/api/graphs/recipe-app-v1", { method: "PUT", body: "{nope" });
    expect(res.status).toBe(400);
    expect((await app.request("/api/graphs", { headers: { host: "evil.example" } })).status).toBe(403);
  });

  it("locks the incoming edges of started nodes (P1.3)", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    // started node 'api' (needs-you) gains an incoming edge
    const g1 = structuredClone(graph);
    g1.edges.push({ from: "seed", to: "api", label: "extra" });
    expect(await (await put("recipe-app-v1", g1)).json()).toEqual({ errors: ['node "api" has started and its incoming edges cannot change'] });
    // started node 'auth' has its incoming edge relabelled (still a valid graph)
    const g2 = structuredClone(graph);
    g2.edges.find((e: any) => e.to === "auth").label = "something-else";
    expect((await put("recipe-app-v1", g2)).status).toBe(409);
    // removing a started node
    const g3 = structuredClone(graph);
    g3.nodes = g3.nodes.filter((n: any) => n.id !== "seed");
    g3.edges = g3.edges.filter((e: any) => e.from !== "seed" && e.to !== "seed");
    g3.nodes.find((n: any) => n.id === "integ").input.files = ["tests/api/**", "tests/e2e/**", "src/auth/**"];
    expect((await put("recipe-app-v1", g3)).status).toBe(409);
  });

  it("compares canonically: key order alone is not a change (P1.3)", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    const reordered = structuredClone(graph);
    reordered.nodes = reordered.nodes.map((n: any) => ({
      checkpoint: n.checkpoint, output: { check: n.output.check, summary: true, files: n.output.files },
      input: n.input, prompt: n.prompt, title: n.title, id: n.id,
    }));
    reordered.edges = [...reordered.edges].reverse();
    expect((await put("recipe-app-v1", reordered)).status).toBe(200);
  });

  it("rejects unsafe output paths over the API (P1.4)", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    graph.nodes.find((n: any) => n.id === "apitest").output.files = ["../escape/**"];
    const res = await put("recipe-app-v1", graph);
    expect(res.status).toBe(400);
    expect((await res.json()).errors.join()).toMatch(/\.\./);
  });

  it("requires a same-origin Origin on PUT (P2)", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    const send = (origin?: string) =>
      app.request("/api/graphs/recipe-app-v1", {
        method: "PUT", body: JSON.stringify(graph),
        headers: { "content-type": "application/json", host: "127.0.0.1:4317", ...(origin ? { origin } : {}) },
      });
    expect((await send("http://evil.example")).status).toBe(403);
    expect((await send("http://127.0.0.1:4317")).status).toBe(200);
    expect((await send()).status).toBe(200);
  });

  it("caps the request body at 1 MB (P2)", async () => {
    const { graph } = await (await get("/api/graphs/recipe-app-v1")).json();
    graph.goal = "x".repeat(1_100_000);
    expect((await put("recipe-app-v1", graph)).status).toBe(413);
  });

  it("one corrupt graph.json does not break the list (P2)", async () => {
    writeFileSync(join(dir, ".graph/add-dark-mode/graph.json"), "{ not json");
    const res = await get("/api/graphs");
    expect(res.status).toBe(200);
    const list = await res.json();
    const bad = list.find((g: any) => g.name === "add-dark-mode");
    expect(bad.invalid).toBe(true);
    expect(bad.error).toMatch(/JSON/i);
    expect(list.find((g: any) => g.name === "recipe-app-v1").invalid).toBeUndefined();
  });

  it("lists odd directories and non-object graph.json as invalid, not hidden (P2)", async () => {
    writeFileSync(join(dir, ".graph/add-dark-mode/graph.json"), "null");
    mkdirSync(join(dir, ".graph/bad name"));
    writeFileSync(join(dir, ".graph/bad name/graph.json"), "{}");
    const list = await (await get("/api/graphs")).json();
    expect(list.find((g: any) => g.name === "add-dark-mode")).toMatchObject({ invalid: true });
    expect(list.find((g: any) => g.name === "bad name")).toMatchObject({ invalid: true });
    expect((await get("/api/graphs/add-dark-mode")).status).toBe(422);
  });
});
