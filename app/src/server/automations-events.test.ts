// Event triggers on automations: webhook auth, graph-finished chaining, git ref polling,
// overlap policies and debounce. Fake engine/library, a temp config dir, an injected clock
// and an injected git ref reader (no real timers fire).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutomationService, type AutomationEngineHandle } from "./automations.ts";
import { AUTOMATION_WEBHOOK_MAX_BYTES, type AutomationEvent, type AutomationRecord } from "../shared/automations.ts";
import type { LiveRunState } from "../shared/runstate.ts";

const MON = (h = 9, m = 0, s = 0) => new Date(2026, 0, 5, h, m, s); // Monday 2026-01-05, server-local

let now: Date;
let configDir: string;
let projectDir: string;
let services: AutomationService[] = [];

beforeEach(() => {
  now = MON();
  configDir = mkdtempSync(join(tmpdir(), "gv-auto-events-"));
  projectDir = mkdtempSync(join(tmpdir(), "gv-auto-events-project-"));
  services = [];
});
afterEach(() => { for (const s of services) s.close(); });

interface FakeProject {
  /** Per-graph status, so the watched graph and the target can differ. */
  statuses: Record<string, LiveRunState["status"]>;
  started: string[];
  paused: string[];
}

const fakeProjects = new Map<string, FakeProject>();
const engineFor = async (projectId: string): Promise<AutomationEngineHandle | null> => {
  const fake = fakeProjects.get(projectId);
  if (!fake) return null;
  return {
    projectDir,
    run: {
      startRun: async (name) => { fake.started.push(name); return { ok: true as const }; },
      runView: async (name) => (fake.statuses[name] ? ({ status: fake.statuses[name] } as LiveRunState) : null),
      pauseRun: async (name) => { fake.paused.push(name); fake.statuses[name] = "paused"; return { ok: true as const }; },
    },
  };
};
const fakeFor = (projectId = "p1"): FakeProject => {
  const fake: FakeProject = { statuses: {}, started: [], paused: [] };
  fakeProjects.set(projectId, fake);
  return fake;
};

const makeService = (over: { readGitRef?: (dir: string, branch: string) => Promise<string | null> } = {}) => {
  const svc = new AutomationService({
    dir: configDir,
    engineFor,
    library: { get: async () => undefined } as never,
    now: () => now,
    maxRunsPerDay: () => 20,
    log: () => {},
    ...(over.readGitRef ? { readGitRef: over.readGitRef } : {}),
  });
  services.push(svc);
  return svc;
};

const graph = (over: Record<string, unknown> = {}) => ({
  name: "event run", projectId: "p1", target: { kind: "graph", name: "b" }, ...over,
});
const webhookToken = (rec: AutomationRecord): string => {
  const event = rec.event as Extract<AutomationEvent, { type: "webhook" }>;
  if (!event.token) throw new Error("webhook record has no token");
  return event.token;
};

describe("webhook triggers", () => {
  it("rejects a bad token (404), a missing or wrong HMAC signature (401) and accepts a good one", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const rec = await svc.create(graph({ event: { type: "webhook", hmacSecret: "shared-secret" } }));
    const token = webhookToken(rec);
    expect(token).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    const body = JSON.stringify({ hello: "world" });

    await expect(svc.handleWebhook("not-the-token", body)).rejects.toMatchObject({ status: 404 });
    await expect(svc.handleWebhook(token, body)).rejects.toMatchObject({ status: 401 }); // HMAC configured: required
    const tampered = createHmac("sha256", "shared-secret").update("tampered").digest("hex");
    await expect(svc.handleWebhook(token, body, `sha256=${tampered}`)).rejects.toMatchObject({ status: 401 });

    const good = createHmac("sha256", "shared-secret").update(body).digest("hex");
    const outcome = await svc.handleWebhook(token, body, `sha256=${good}`);
    expect(outcome).toMatchObject({ kind: "started", trigger: "webhook", graphName: "b" });
    expect(fake.started).toEqual(["b"]);
  });

  it("without an HMAC secret the URL token alone authenticates, and the body size is capped", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const rec = await svc.create(graph({ event: { type: "webhook" } }));
    const token = webhookToken(rec);
    await expect(svc.handleWebhook(token, "x".repeat(AUTOMATION_WEBHOOK_MAX_BYTES + 1))).rejects.toMatchObject({ status: 413 });
    expect(await svc.handleWebhook(token, "{}")).toMatchObject({ kind: "started", trigger: "webhook" });
    expect(fake.started).toEqual(["b"]);
  });
});

describe("graph-finished chaining", () => {
  it("fires once per transition into the chosen status, never on the first poll", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const rec = await svc.create(graph({ event: { type: "graph-finished", graphName: "a", status: "done" } }));

    fake.statuses.a = "running";
    await svc.pollEvent(rec.id); // baseline: no fire
    expect(fake.started).toEqual([]);

    fake.statuses.a = "done";
    await svc.pollEvent(rec.id);
    expect(fake.started).toEqual(["b"]);
    await svc.pollEvent(rec.id); // still done: no second fire
    expect(fake.started).toEqual(["b"]);

    fake.statuses.a = "running";
    await svc.pollEvent(rec.id);
    fake.statuses.a = "done";
    await svc.pollEvent(rec.id);
    expect(fake.started).toEqual(["b", "b"]);
  });

  it("status \"any\" matches any terminal status but not running", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const rec = await svc.create(graph({ event: { type: "graph-finished", graphName: "a", status: "any" } }));
    fake.statuses.a = "running";
    await svc.pollEvent(rec.id);
    fake.statuses.a = "attention";
    await svc.pollEvent(rec.id);
    expect(fake.started).toEqual(["b"]);
  });
});

describe("git ref triggers", () => {
  it("fires only when the branch ref moves", async () => {
    const fake = fakeFor();
    let sha = "1111111";
    const svc = makeService({ readGitRef: async () => sha });
    const rec = await svc.create(graph({ event: { type: "git-ref", branch: "main", everyMinutes: 5 } }));

    await svc.pollEvent(rec.id); // baseline
    expect(fake.started).toEqual([]);
    await svc.pollEvent(rec.id); // unchanged
    expect(fake.started).toEqual([]);

    sha = "2222222";
    await svc.pollEvent(rec.id);
    expect(fake.started).toEqual(["b"]);
    await svc.pollEvent(rec.id);
    expect(fake.started).toEqual(["b"]);
  });
});

describe("overlap and debounce", () => {
  it("overlap: skip refuses, queue-one queues exactly one, cancel-running pauses first", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const skip = await svc.create(graph({ name: "skip", event: { type: "webhook" } }));
    const queue = await svc.create(graph({ name: "queue", event: { type: "webhook", overlap: "queue-one" } }));
    const cancel = await svc.create(graph({ name: "cancel", event: { type: "webhook", overlap: "cancel-running" } }));
    fake.statuses.b = "running";

    expect((await svc.handleWebhook(webhookToken(skip), "{}")).kind).toBe("skipped-running");
    expect((await svc.handleWebhook(webhookToken(queue), "{}")).kind).toBe("queued");
    expect((await svc.handleWebhook(webhookToken(queue), "{}")).kind).toBe("skipped-running"); // one queued only
    expect(svc.get(queue.id)?.eventState?.pending).toMatchObject({ trigger: "webhook" });
    expect(fake.started).toEqual([]);

    fake.statuses.b = "paused";
    await svc.drainQueue(queue.id);
    expect(fake.started).toEqual(["b"]);
    expect(svc.get(queue.id)?.eventState?.pending).toBeUndefined();

    fake.statuses.b = "running";
    expect((await svc.handleWebhook(webhookToken(cancel), "{}")).kind).toBe("started");
    expect(fake.paused).toEqual(["b"]);
    expect(fake.started).toEqual(["b", "b"]);
  });

  it("debounce: a burst inside the window collapses to one fire", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const rec = await svc.create(graph({ event: { type: "webhook", debounceSeconds: 60 } }));
    const token = webhookToken(rec);

    expect((await svc.handleWebhook(token, "{}")).kind).toBe("started");
    expect((await svc.handleWebhook(token, "{}")).kind).toBe("debounced");
    expect(fake.started).toEqual(["b"]);

    now = new Date(now.getTime() + 61_000);
    expect((await svc.handleWebhook(token, "{}")).kind).toBe("started");
    expect(fake.started).toEqual(["b", "b"]);
  });
});

describe("event-only records", () => {
  it("persist with nextRunAt null and reload with their event trigger", async () => {
    fakeFor();
    const svc = makeService({ readGitRef: async () => "abc" });
    const rec = await svc.create(graph({ event: { type: "git-ref", branch: "main", everyMinutes: 5 } }));
    expect(rec.schedule).toBeUndefined();
    expect(rec.nextRunAt).toBeNull();

    const second = makeService({ readGitRef: async () => "abc" });
    await second.load();
    expect(second.get(rec.id)).toMatchObject({
      nextRunAt: null,
      event: { type: "git-ref", branch: "main", everyMinutes: 5 },
    });
  });
});
