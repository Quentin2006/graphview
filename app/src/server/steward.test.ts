import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StewardError, StewardService } from "./steward.ts";
import { healthScan } from "./healthscan.ts";
import { projectId } from "./engine/paths.ts";
import { resetRunSettings, setRunSettings } from "./engine/settings.ts";
import { requiredScope } from "./api-tokens.ts";
import { createApp } from "./app.ts";

let configDir: string; let projectDir: string; let service: StewardService;
const config = (projectId: string) => ({ id: "steward", projectId, enabled: false, schedule: { type: "interval" as const, everyMinutes: 360 }, checks: ["git-dirty" as const, "todo-density" as const], threshold: 1 });
beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "gv-steward-config-")); projectDir = mkdtempSync(join(tmpdir(), "gv-steward-project-"));
  execFileSync("git", ["init", "-q"], { cwd: projectDir }); execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost.invalid", "commit", "--allow-empty", "-qm", "initial"], { cwd: projectDir });
  service = new StewardService({ dir: configDir, engineFor: async () => ({ projectDir }) });
});
afterEach(() => { service.close(); resetRunSettings(); rmSync(configDir, { recursive: true, force: true }); rmSync(projectDir, { recursive: true, force: true }); });

/** Injected clock and timers: nothing here waits on real time. */
const fakeClock = (start = new Date("2026-01-01T00:00:00Z")) => {
  let now = start;
  const timers: Array<{ cb: () => void; ms: number; cleared: boolean; unref: () => void }> = [];
  return {
    timers,
    active: () => timers.filter((t) => !t.cleared),
    now: () => now,
    advance: (ms: number) => { now = new Date(now.getTime() + ms); },
    set: (date: Date) => { now = date; },
    setTimer: (cb: () => void, ms: number) => {
      const t = { ms, cleared: false, unref: () => {}, cb: () => { t.cleared = true; cb(); } };
      timers.push(t); return t;
    },
    clearTimer: (h: unknown) => { (h as { cleared: boolean }).cleared = true; },
  };
};
type Clock = ReturnType<typeof fakeClock>;
const makeService = (clock: Clock, engineFor: ConstructorParameters<typeof StewardService>[0]["engineFor"] = async () => ({ projectDir })) => {
  const svc = new StewardService({ dir: configDir, engineFor, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  service = svc;
  return svc;
};
const until = async (cond: () => boolean | Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 200; i++) { if (await cond()) return; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error("until: condition never met");
};
/** A scan record is written at claim time; its head is filled in only when the scan finishes. */
const scanDone = async (svc: StewardService, pid: string, clock?: Clock): Promise<void> =>
  until(async () => (await svc.scans(pid)).some((r) => r.headSha !== "") && (!clock || clock.active().length === 1));

describe("StewardService report-only scans", () => {
  it("scans dirty paths and counts TODO markers without retaining source lines", async () => {
    writeFileSync(join(projectDir, "work.txt"), "TODO: private body\nFIXME: another body\n");
    const result = await healthScan(projectDir, ["git-dirty", "todo-density"]);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "git-dirty", count: 1 }),
      expect.objectContaining({ id: "todo-density", count: 2 }),
    ]));
    expect(JSON.stringify(result.findings)).not.toContain("private body");
  });

  it("persists project-scoped config and a manual report-only scan", async () => {
    const pid = "project-a";
    await service.set(pid, config(pid));
    const rec = await service.runNow(pid);
    expect(rec).toMatchObject({ projectId: pid, trigger: "manual" });
    expect(["clean", "below-threshold", "no-proposal"]).toContain(rec.outcome);
    expect((await service.scans(pid)).map((r) => r.id)).toContain(rec.id);
    expect(await service.get("project-b")).toBeNull();
  });

  it("rejects a second scan of the same project while one runs, without queueing it", async () => {
    let release!: () => void; const gate = new Promise<void>((r) => (release = r)); let engineCalls = 0;
    makeService(fakeClock(), async () => { engineCalls++; await gate; return { projectDir }; });
    const pid = "project-a";
    await service.set(pid, config(pid));
    const first = service.runNow(pid);
    await until(() => engineCalls === 1);
    await expect(service.runNow(pid)).rejects.toBeInstanceOf(StewardError);
    release();
    await first;
    expect(engineCalls).toBe(1);
  });

  it("does not block reads and writes of other projects behind a running scan", async () => {
    let release!: () => void; const gate = new Promise<void>((r) => (release = r));
    makeService(fakeClock(), async () => { await gate; return { projectDir }; });
    await service.set("project-a", config("project-a"));
    const scan = service.runNow("project-a");
    await until(async () => (await service.scans("project-a")).some((r) => r.startedAt !== "")); // claim written before the scan
    // These would hang behind the scan if it held the shared chain.
    await service.get("project-b");
    await service.set("project-b", config("project-b"));
    expect((await service.scans("project-b"))).toEqual([]);
    release();
    await scan;
  });

  it("forces project scope in API writes and returns 503 when disabled", async () => {
    const app = createApp({ projectDir, steward: service });
    const pid = (await (await app.request("/api/projects")).json())[0].id as string;
    const mismatch = await app.request("/api/steward", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...config(pid), projectId: "other" }) });
    expect(mismatch.status).toBe(400);
    const disabled = await app.request("/api/steward");
    expect(disabled.status).toBe(200);
    const old = process.env.GRAPHVIEW_STEWARD; process.env.GRAPHVIEW_STEWARD = "0";
    try { expect((await app.request("/api/steward")).status).toBe(503); }
    finally { if (old === undefined) delete process.env.GRAPHVIEW_STEWARD; else process.env.GRAPHVIEW_STEWARD = old; }
    await app.close();
  });
});

describe("steward token scope", () => {
  it("requires admin for steward writes and run-now, read for GETs", () => {
    for (const [method, path, scope] of [
      ["GET", "/api/v1/projects/0123456789abcdef/steward", "read"],
      ["GET", "/api/v1/projects/0123456789abcdef/steward/scans", "read"],
      ["PUT", "/api/v1/projects/0123456789abcdef/steward", "admin"],
      ["DELETE", "/api/v1/projects/0123456789abcdef/steward", "admin"],
      ["POST", "/api/v1/projects/0123456789abcdef/steward/run-now", "admin"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe(scope);
  });
});

describe("healthScan", () => {
  it("reports no TODO finding on a clean repo", async () => {
    const result = await healthScan(projectDir, ["todo-density"]);
    expect(result.findings).toEqual([]);
  });

  it("marks the TODO count as a floor when the search limit is reached", async () => {
    writeFileSync(join(projectDir, "many.txt"), Array.from({ length: 50 }, (_, i) => `TODO ${i}`).join("\n"));
    setRunSettings({ searchMaxMatches: 5 });
    const result = await healthScan(projectDir, ["todo-density"]);
    expect(result.findings).toEqual([expect.objectContaining({ id: "todo-density", count: 5 })]);
    expect(result.findings[0]!.detail).toMatch(/^5\+ .*search limit reached/);
    resetRunSettings();
    const full = await healthScan(projectDir, ["todo-density"]);
    expect(full.findings[0]!.detail).not.toMatch(/\+|search limit/);
    expect(full.findings[0]!.count).toBe(50);
  });

  it("marks the TODO count as a floor when the file limit is reached", async () => {
    for (const name of Array.from({ length: 12 }, (_, i) => `${String(i).padStart(2, "0")}.txt`)) writeFileSync(join(projectDir, name), "TODO one\n");
    setRunSettings({ searchMaxFiles: 10 });
    const result = await healthScan(projectDir, ["todo-density"]);
    expect(result.findings).toEqual([expect.objectContaining({ id: "todo-density", count: 10 })]);
    expect(result.findings[0]!.detail).toMatch(/^10\+ .*search limit reached/);
  });

  it("counts a rename once, by its new path", async () => {
    const git = (args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost.invalid", ...args], { cwd: projectDir });
    writeFileSync(join(projectDir, "old-name.txt"), "content\n");
    git(["add", "old-name.txt"]); git(["commit", "-qm", "add"]);
    git(["mv", "old-name.txt", "new-name.txt"]);
    const result = await healthScan(projectDir, ["git-dirty"]);
    expect(result.dirtyPaths).toEqual(["new-name.txt"]);
    expect(result.findings).toEqual([expect.objectContaining({ id: "git-dirty", count: 1 })]);
  });

  it("still runs the non-git checks when the project is not a git repo", async () => {
    const plain = mkdtempSync(join(tmpdir(), "gv-steward-plain-"));
    try {
      writeFileSync(join(plain, "notes.txt"), "TODO: one\n");
      const result = await healthScan(plain, ["git-dirty", "todo-density"]);
      expect(result.gaps).toEqual(expect.arrayContaining(["head", "branch", "working tree"]));
      expect(result.dirtyPaths).toEqual([]);
      expect(result.findings).toEqual([expect.objectContaining({ id: "todo-density", count: 1 })]);
    } finally { rmSync(plain, { recursive: true, force: true }); }
  });

  it("reports an old pending proposal, not an empty state dir", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "gv-steward-data-"));
    const old = process.env.GRAPHVIEW_DATA_DIR; process.env.GRAPHVIEW_DATA_DIR = dataDir;
    try {
      const graphs = join(dataDir, projectId(projectDir), "graphs");
      const pending = join(graphs, "pending-graph"); mkdirSync(pending, { recursive: true });
      writeFileSync(join(pending, "proposal.json"), "{}");
      const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
      utimesSync(join(pending, "proposal.json"), tenDaysAgo, tenDaysAgo);
      mkdirSync(join(graphs, "empty-graph"), { recursive: true });

      const result = await healthScan(projectDir, ["stale-drafts"]);
      expect(result.findings).toEqual([expect.objectContaining({ id: "stale-drafts", path: "pending-graph", count: 10 })]);

      utimesSync(join(pending, "proposal.json"), new Date(), new Date());
      expect((await healthScan(projectDir, ["stale-drafts"])).findings).toEqual([]);
    } finally {
      if (old === undefined) delete process.env.GRAPHVIEW_DATA_DIR; else process.env.GRAPHVIEW_DATA_DIR = old;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("StewardService storage", () => {
  it("quarantines a partially corrupt file before overwriting it, keeping the valid subset", async () => {
    writeFileSync(join(configDir, "steward.json"), JSON.stringify({
      version: 1,
      projects: { "project-a": config("project-a"), "project-b": { ...config("project-b"), threshold: "bad" } },
      scans: [], dismissed: [],
    }));
    expect(await service.get("project-a")).toMatchObject({ projectId: "project-a" });
    expect(await service.get("project-b")).toBeNull();
    const copies = readdirSync(configDir).filter((f) => f.startsWith("steward.json.corrupt-"));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(configDir, copies[0]!), "utf8")).toContain("project-b");
    await service.set("project-a", config("project-a")); // first overwrite
    expect(await service.get("project-a")).toMatchObject({ projectId: "project-a" });
  });

  it("quarantines an unparseable file and starts empty", async () => {
    writeFileSync(join(configDir, "steward.json"), "{not json");
    expect(await service.get("project-a")).toBeNull();
    expect(readdirSync(configDir).filter((f) => f.startsWith("steward.json.corrupt-"))).toHaveLength(1);
  });

  it("does not quarantine a valid file that is merely over the history caps", async () => {
    const scans = Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, projectId: "project-a", trigger: "manual", startedAt: new Date(i * 1000).toISOString(), headSha: "", fingerprint: "", findings: [], outcome: "clean" }));
    writeFileSync(join(configDir, "steward.json"), JSON.stringify({ version: 1, projects: { "project-a": config("project-a") }, scans, dismissed: [] }));
    expect(await service.scans("project-a")).toHaveLength(50);
    expect(readdirSync(configDir).filter((f) => f.startsWith("steward.json.corrupt-"))).toHaveLength(0);
  });
});

describe("StewardService scheduling", () => {
  it("does not scan early when the interval exceeds the timer cap", async () => {
    const cap = 2_147_483_647;
    const intervalMs = 43200 * 60_000;
    const clock = fakeClock(); let engineCalls = 0;
    const svc = makeService(clock, async () => { engineCalls++; return { projectDir }; });
    const pid = "project-long";
    await svc.set(pid, { ...config(pid), enabled: true, schedule: { type: "interval", everyMinutes: 43200 } });
    expect(clock.active()).toHaveLength(1);
    expect(clock.active()[0]!.ms).toBe(cap);

    clock.advance(cap);
    clock.active()[0]!.cb();
    expect(engineCalls).toBe(0);
    expect(await svc.scans(pid)).toEqual([]);
    expect(clock.active()).toHaveLength(1);
    expect(clock.active()[0]!.ms).toBe(intervalMs - cap);

    clock.advance(intervalMs - cap);
    clock.active()[0]!.cb();
    await scanDone(svc, pid);
    expect(engineCalls).toBe(1);
  });

  it("keeps the interval phase across a restart instead of restarting the countdown", async () => {
    const clock = fakeClock();
    const svc = makeService(clock);
    const pid = "project-a";
    await svc.set(pid, { ...config(pid), enabled: true, schedule: { type: "interval", everyMinutes: 360 } });
    expect(clock.active()[0]!.ms).toBe(360 * 60_000);
    clock.advance(360 * 60_000);
    clock.active()[0]!.cb();
    await scanDone(svc, pid, clock); // one completed scan anchors the phase
    expect(clock.active()[0]!.ms).toBe(360 * 60_000);
    svc.close();

    clock.advance(2 * 3_600_000);
    const restarted = makeService(clock);
    await restarted.start();
    expect(clock.active()).toHaveLength(1);
    expect(clock.active()[0]!.ms).toBe(4 * 3_600_000);
  });

  it("arms no timer when disabled and scans once per wake", async () => {
    const clock = fakeClock(); let engineCalls = 0;
    const svc = makeService(clock, async () => { engineCalls++; return { projectDir }; });
    await svc.set("project-a", config("project-a"));
    expect(clock.active()).toHaveLength(0);
    await svc.set("project-a", { ...config("project-a"), enabled: true });
    expect(clock.active()).toHaveLength(1);
    clock.advance(360 * 60_000);
    clock.active()[0]!.cb();
    await scanDone(svc, "project-a", clock);
    expect(engineCalls).toBe(1);
    expect(clock.active()).toHaveLength(1); // re-armed from the scan's start
  });
});
