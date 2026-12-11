import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StewardService } from "./steward.ts";
import { healthScan } from "./healthscan.ts";
import { projectId } from "./engine/paths.ts";
import { createApp } from "./app.ts";

let configDir: string; let projectDir: string; let service: StewardService;
const config = (projectId: string) => ({ id: "steward", projectId, enabled: false, schedule: { type: "interval" as const, everyMinutes: 360 }, checks: ["git-dirty" as const, "todo-density" as const], threshold: 1 });
beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "gv-steward-config-")); projectDir = mkdtempSync(join(tmpdir(), "gv-steward-project-"));
  execFileSync("git", ["init", "-q"], { cwd: projectDir }); execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost.invalid", "commit", "--allow-empty", "-qm", "initial"], { cwd: projectDir });
  service = new StewardService({ dir: configDir, engineFor: async () => ({ projectDir }) });
});
afterEach(() => { service.close(); rmSync(configDir, { recursive: true, force: true }); rmSync(projectDir, { recursive: true, force: true }); });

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

describe("healthScan", () => {
  it("reports no TODO finding on a clean repo", async () => {
    const result = await healthScan(projectDir, ["todo-density"]);
    expect(result.findings).toEqual([]);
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

describe("StewardService scheduling", () => {
  it("does not scan early when the interval exceeds the timer cap", async () => {
    const cap = 2_147_483_647;
    const intervalMs = 43200 * 60_000;
    const t0 = new Date("2026-01-01T00:00:00Z");
    let now = t0; let engineCalls = 0;
    const timers: Array<{ cb: () => void; ms: number }> = [];
    service = new StewardService({
      dir: configDir,
      engineFor: async () => { engineCalls++; return { projectDir }; },
      now: () => now,
      setTimer: (cb, ms) => { const t = { cb, ms }; timers.push(t); return t; },
      clearTimer: () => {},
    });
    const pid = "project-long";
    await service.set(pid, { ...config(pid), enabled: true, schedule: { type: "interval", everyMinutes: 43200 } });
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(cap);

    now = new Date(now.getTime() + cap);
    timers[0]!.cb();
    expect(engineCalls).toBe(0);
    expect(await service.scans(pid)).toEqual([]);
    expect(timers).toHaveLength(2);
    expect(timers[1]!.ms).toBe(intervalMs - cap);

    now = new Date(t0.getTime() + intervalMs);
    timers[1]!.cb();
    await waitFor(async () => (await service.scans(pid)).length === 1);
    expect(engineCalls).toBe(1);
  });
});

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}
