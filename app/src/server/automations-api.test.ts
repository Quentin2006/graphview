// Automations HTTP wiring: a real AutomationService (temp dir, fake engine) behind createApp.
// Asserts the create -> list -> run-now -> delete flow and that records of another project are
// invisible (and untouchable) through this project's routes.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { AutomationService } from "./automations.ts";

let configDir: string;
let dataDir: string;
let projectDir: string;
let service: AutomationService;
let app: ReturnType<typeof createApp>;
let started: string[];

const json = (method: string, body?: unknown): RequestInit => ({
  method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

beforeEach(async () => {
  configDir = mkdtempSync(join(tmpdir(), "graphview-autocfg-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-autodata-"));
  projectDir = mkdtempSync(join(tmpdir(), "graphview-autoproj-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  started = [];
  service = new AutomationService({
    dir: configDir,
    engineFor: async () => ({
      projectDir,
      run: {
        startRun: async (name: string) => { started.push(name); return { ok: true as const }; },
        runView: async () => null,
      },
    }),
    library: { get: async () => undefined } as never,
    log: () => {},
  });
  app = createApp({ projectDir, automations: service });
});

afterEach(() => {
  service.close();
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  delete process.env.GRAPHVIEW_DATA_DIR;
  for (const d of [configDir, dataDir, projectDir]) rmSync(d, { recursive: true, force: true });
});

describe("automations API", () => {
  it("creates, lists, runs, updates and deletes in the route's project only", async () => {
    const pid = (await (await app.request("/api/projects")).json())[0].id as string;
    const scoped = `/api/projects/${pid}/automations`;

    const created = await app.request("/api/automations", json("POST", {
      name: "nightly", target: { kind: "graph", name: "g1" }, schedule: { type: "interval", everyMinutes: 60 },
    }));
    expect(created.status).toBe(201);
    const rec = await created.json();
    expect(rec).toMatchObject({ name: "nightly", projectId: pid, enabled: true, target: { kind: "graph", name: "g1" } });
    expect(Date.parse(rec.nextRunAt)).toBeGreaterThan(Date.now());

    // A body projectId may only repeat the route's; invalid schedules surface the core's errors.
    const mismatch = await app.request("/api/automations", json("POST", {
      name: "x", projectId: "other", target: { kind: "graph", name: "g1" }, schedule: { type: "interval", everyMinutes: 60 },
    }));
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json()).errors.join(" ")).toMatch(/projectId/);
    const invalid = await app.request("/api/automations", json("POST", {
      name: "x", target: { kind: "graph", name: "g1" }, schedule: { type: "interval", everyMinutes: 5 },
    }));
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).errors.join(" ")).toMatch(/everyMinutes/);

    // Another project's record (created straight through the service) is not listed or touchable here.
    const other = await service.create({
      name: "theirs", projectId: "other-project", target: { kind: "graph", name: "g2" },
      schedule: { type: "interval", everyMinutes: 60 },
    });
    expect((await (await app.request(scoped)).json()).map((r: { id: string }) => r.id)).toEqual([rec.id]);
    expect((await app.request(`${scoped}/${other.id}/run-now`, json("POST"))).status).toBe(404);
    expect((await app.request(`${scoped}/${other.id}`, json("PUT", { name: "hijack" }))).status).toBe(404);
    expect((await app.request(`${scoped}/${other.id}`, json("DELETE"))).status).toBe(404);
    expect(service.get(other.id)?.name).toBe("theirs");
    expect(started).toEqual([]);

    const ran = await app.request(`${scoped}/${rec.id}/run-now`, json("POST"));
    expect(ran.status).toBe(200);
    expect(await ran.json()).toMatchObject({ id: rec.id, lastOutcome: { kind: "started", trigger: "manual", graphName: "g1" } });
    expect(started).toEqual(["g1"]);

    const updated = await app.request(scoped + `/${rec.id}`, json("PUT", { name: "renamed", enabled: false }));
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ name: "renamed", enabled: false });

    const missing = await app.request(`${scoped}/no-such-id`, json("PUT", { name: "x" }));
    expect(missing.status).toBe(404);
    expect((await missing.json()).errors.join(" ")).toMatch(/no such automation/);

    const del = await app.request(`${scoped}/${rec.id}`, json("DELETE"));
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true });
    expect(await (await app.request(scoped)).json()).toEqual([]);
    expect((await app.request(`${scoped}/${rec.id}`, json("DELETE"))).status).toBe(404);
  });

  it("authenticates a webhook by its URL token and fires the automation", async () => {
    const pid = (await (await app.request("/api/projects")).json())[0].id as string;
    const created = await app.request(`/api/projects/${pid}/automations`, json("POST", {
      name: "hook", target: { kind: "graph", name: "g1" }, event: { type: "webhook" },
    }));
    expect(created.status).toBe(201);
    const rec = await created.json();
    expect(rec.schedule).toBeUndefined();
    expect(rec.nextRunAt).toBeNull();
    const token = rec.event.token as string;
    expect(token).toBeTruthy();

    const bad = await app.request("/api/automations/webhook/nope", { method: "POST", body: "{}" });
    expect(bad.status).toBe(404);
    const ok = await app.request(`/api/automations/webhook/${token}`, { method: "POST", body: "{}" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, outcome: { kind: "started", trigger: "webhook", graphName: "g1" } });
    expect(started).toEqual(["g1"]);
  });

  it("answers 503 when no automation service was given to the server", async () => {
    const bare = createApp({ projectDir });
    const res = await bare.request("/api/automations");
    expect(res.status).toBe(503);
    expect((await res.json()).errors.join(" ")).toMatch(/not available/);
    expect((await bare.request("/api/automations", json("POST", {}))).status).toBe(503);
  });
});
