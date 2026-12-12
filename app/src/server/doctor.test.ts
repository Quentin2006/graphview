import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { runDoctor, type DoctorExec, type DoctorSeams } from "./doctor.ts";
import type { PodmanDetection } from "./engine/podman.ts";

let projectDir: string;
let configDir: string;
let dataDir: string;

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "graphview-doctor-proj-"));
  configDir = mkdtempSync(join(tmpdir(), "graphview-doctor-config-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-doctor-data-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(() => {
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  delete process.env.GRAPHVIEW_DATA_DIR;
  for (const d of [projectDir, configDir, dataDir]) rmSync(d, { recursive: true, force: true });
});

/** A fake CLI: keys are "<command> <args joined by spaces>", values decide the result. */
function fakeExec(answers: Record<string, { ok: boolean; stdout?: string; stderr?: string }>): DoctorExec {
  return async (command, args) => {
    const key = [command, ...args].join(" ");
    const hit = answers[key];
    if (!hit) return { ok: false, stdout: "", stderr: `unexpected command: ${key}` };
    return { ok: hit.ok, stdout: hit.stdout ?? "", stderr: hit.stderr ?? "" };
  };
}

const healthyExec = () => fakeExec({
  "git --version": { ok: true, stdout: "git version 2.45.2\n" },
  [`git -C ${projectDir} rev-parse --is-inside-work-tree`]: { ok: true, stdout: "true\n" },
  [`git -C ${projectDir} remote get-url origin`]: { ok: true, stdout: "git@github.com:example/repo.git\n" },
  "podman info --format {{.Host.Security.Rootless}}": { ok: true, stdout: "true\n" },
});
const availablePodman = async (): Promise<PodmanDetection> => ({ available: true, version: "5.3.1" });

describe("environment doctor", () => {
  it("reports every check ok in a healthy environment", async () => {
    const report = await runDoctor({
      projectDir, port: 4317, host: "127.0.0.1:4317", nodeVersion: "v22.19.0",
      exec: healthyExec(), podman: availablePodman,
      tailscale: async () => ({ host: "machine.tailnet.ts.net", userLogin: "me@example.com" }),
    });
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => [c.id, c.status])).toEqual([
      ["node", "ok"], ["git", "ok"], ["podman", "ok"], ["port", "ok"],
      ["dirs", "ok"], ["project", "ok"], ["tailscale", "ok"],
    ]);
    expect(report.checks.find((c) => c.id === "podman")?.detail).toContain("rootless");
  });

  it("fails on an old Node and a missing git, and warns about the rest", async () => {
    const report = await runDoctor({
      projectDir, port: 4317, nodeVersion: "v20.11.0",
      exec: fakeExec({ "git --version": { ok: false, stderr: "git: command not found" } }),
      podman: async () => ({ available: false, error: "podman: command not found" }),
      tailscale: async () => { throw new Error("tailscale: command not found"); },
    });
    const by = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(report.ok).toBe(false);
    expect(by.node).toMatchObject({ status: "fail" });
    expect(by.git).toMatchObject({ status: "fail" });
    expect(by.podman).toMatchObject({ status: "warn" });
    expect(by.project).toMatchObject({ status: "warn" });
    expect(by.tailscale).toMatchObject({ status: "warn" });
    expect(by.port).toMatchObject({ status: "ok" });
    expect(by.dirs).toMatchObject({ status: "ok" });
  });

  it("warns about rootful Podman and a project without an origin remote", async () => {
    const report = await runDoctor({
      projectDir, port: 4317, nodeVersion: "v22.19.0",
      exec: fakeExec({
        "git --version": { ok: true, stdout: "git version 2.45.2\n" },
        [`git -C ${projectDir} rev-parse --is-inside-work-tree`]: { ok: true, stdout: "true\n" },
        [`git -C ${projectDir} remote get-url origin`]: { ok: false, stderr: "no such remote" },
        "podman info --format {{.Host.Security.Rootless}}": { ok: true, stdout: "false\n" },
      }),
      podman: availablePodman,
      tailscale: async () => ({}),
    });
    const by = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(report.ok).toBe(true); // warnings only
    expect(by.podman).toMatchObject({ status: "warn" });
    expect(by.podman.hint).toBeTruthy();
    expect(by.project).toMatchObject({ status: "warn" });
    expect(by.tailscale).toMatchObject({ status: "warn" });
  });

  it("serves the report from GET /api/doctor", async () => {
    const seams: DoctorSeams = {
      nodeVersion: "v22.19.0", exec: healthyExec(), podman: availablePodman,
      tailscale: async () => ({ host: "machine.tailnet.ts.net" }),
    };
    const app = createApp({ projectDir, doctor: seams });
    const res = await app.request("/api/doctor");
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; checks: Array<{ id: string; status: string }> };
    expect(body.ok).toBe(true);
    expect(body.checks.find((c) => c.id === "project")?.status).toBe("ok");
    await app.close();
  });

  it.each([
    { label: "user:pass", remote: "https://user:ghp_supersecret@github.com/example/repo.git" },
    { label: "token-only", remote: "https://ghp_supersecret@github.com/example/repo.git" },
  ])("redacts $label credentials embedded in the origin remote URL", async ({ remote }) => {
    const report = await runDoctor({
      projectDir, port: 4317, nodeVersion: "v22.19.0",
      exec: fakeExec({
        "git --version": { ok: true, stdout: "git version 2.45.2\n" },
        [`git -C ${projectDir} rev-parse --is-inside-work-tree`]: { ok: true, stdout: "true\n" },
        [`git -C ${projectDir} remote get-url origin`]: { ok: true, stdout: `${remote}\n` },
        "podman info --format {{.Host.Security.Rootless}}": { ok: true, stdout: "true\n" },
      }),
      podman: availablePodman,
      tailscale: async () => ({}),
    });
    const project = report.checks.find((c) => c.id === "project");
    expect(project?.detail).toContain("github.com/example/repo.git");
    expect(project?.detail).not.toContain("ghp_supersecret");
    expect(project?.detail).not.toContain("user:");
  });

  it("forwards ?refresh=1 to the Podman probe", async () => {
    const refreshes: boolean[] = [];
    const seams: DoctorSeams = {
      nodeVersion: "v22.19.0", exec: healthyExec(),
      podman: async (refresh) => { refreshes.push(refresh); return { available: true, version: "5.3.1" }; },
      tailscale: async () => ({ host: "machine.tailnet.ts.net" }),
    };
    const app = createApp({ projectDir, doctor: seams });
    await app.request("/api/doctor");
    await app.request("/api/doctor?refresh=1");
    expect(refreshes).toEqual([false, true]);
    await app.close();
  });
});
