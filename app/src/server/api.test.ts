import { beforeEach, describe, expect, it } from "vitest";
import { cpSync, mkdtempSync, readdirSync } from "node:fs";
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
});
