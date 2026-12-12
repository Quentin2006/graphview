import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import type { PreflightResult } from "../shared/preflight.ts";

let dir: string;
let started: string[];
let preflightResult: PreflightResult;
let viewStatus: string;
let preflightCalls: number;

const passItem = { id: "container", label: "Container runtime", status: "pass" as const, detail: "podman available" };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "graphview-preflight-"));
  mkdirSync(join(dir, ".graph", "g1"), { recursive: true });
  writeFileSync(join(dir, ".graph", "g1", "graph.json"), JSON.stringify({ name: "g1", goal: "g", version: 1, nodes: [], edges: [] }));
  started = [];
  preflightResult = { ok: true, items: [passItem] };
  viewStatus = "draft";
  preflightCalls = 0;
});

afterEach(() => {});

function makeApp() {
  const engine = {
    run: {
      runView: async () => ({ status: viewStatus, nodes: {}, inbox: [] }),
      startRun: async (name: string) => { started.push(name); return { ok: true as const }; },
    },
  };
  return createApp({
    projectDir: dir,
    engine: engine as never,
    preflight: async () => { preflightCalls++; return preflightResult; },
  });
}

const postRun = (app: ReturnType<typeof makeApp>, body?: unknown) =>
  app.request("/api/graphs/g1/run", body === undefined
    ? { method: "POST" }
    : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

describe("run preflight API (A4)", () => {
  it("GET preflight returns the sheet; 404 for a missing graph", async () => {
    const app = makeApp();
    const res = await app.request("/api/graphs/g1/run/preflight");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(preflightResult);
    expect((await app.request("/api/graphs/nope/run/preflight")).status).toBe(404);
  });

  it("blocks the start on warnings without force, allows it with force", async () => {
    preflightResult = {
      ok: true,
      items: [passItem, { id: "git-dirty", label: "Working tree", status: "warn", detail: "dirty", fix: "Commit or stash them" }],
    };
    const app = makeApp();

    const refused = await postRun(app);
    expect(refused.status).toBe(409);
    const body = await refused.json() as { preflight: PreflightResult };
    expect(body.preflight.ok).toBe(true);
    expect(started).toEqual([]);

    const forced = await postRun(app, { force: true });
    expect(forced.status).toBe(200);
    expect(started).toEqual(["g1"]);
  });

  it("blocks the start on failures even with force", async () => {
    preflightResult = {
      ok: false,
      items: [{ id: "git-merge", label: "Merge state", status: "fail", detail: "a merge is in progress", fix: "git merge --abort" }],
    };
    const app = makeApp();
    const refused = await postRun(app, { force: true });
    expect(refused.status).toBe(409);
    const body = await refused.json() as { errors: string[]; preflight: PreflightResult };
    expect(body.errors[0]).toContain("Merge state");
    expect(body.preflight.ok).toBe(false);
    expect(started).toEqual([]);
  });

  it("does not gate a plain resume on warnings, but still blocks it on failures", async () => {
    viewStatus = "paused";
    preflightResult = {
      ok: true,
      items: [passItem, { id: "git-dirty", label: "Working tree", status: "warn", detail: "dirty" }],
    };
    const app = makeApp();
    expect((await postRun(app)).status).toBe(200);
    expect(started).toEqual(["g1"]);

    preflightResult = {
      ok: false,
      items: [{ id: "models", label: "Models", status: "fail", detail: "no model connected" }],
    };
    expect((await postRun(app)).status).toBe(409);
    expect(started).toEqual(["g1"]);
  });

  it("attach to a running run skips preflight entirely", async () => {
    viewStatus = "running";
    preflightResult = {
      ok: false,
      items: [{ id: "models", label: "Models", status: "fail", detail: "no model connected" }],
    };
    const app = makeApp();
    expect((await postRun(app)).status).toBe(200);
    expect(started).toEqual(["g1"]);
    expect(preflightCalls).toBe(0);
  });

  it("starts immediately when everything passes, and rejects a non-boolean force", async () => {
    const app = makeApp();
    expect((await postRun(app)).status).toBe(200);
    expect(started).toEqual(["g1"]);
    expect((await postRun(app, { force: "yes" })).status).toBe(400);
    expect(started).toEqual(["g1"]);
  });
});
