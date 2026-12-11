import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StewardService } from "./steward.ts";
import { healthScan } from "./healthscan.ts";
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
