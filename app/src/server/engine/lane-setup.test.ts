import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { laneSeedPath, loadLaneConfig, parseLaneConfig, seedLaneFiles, setupLane, teardownLane } from "./lane-setup.ts";

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" });

function repo(): string {
  const dir = temp("gv-lane-setup-");
  git(["init", "-b", "main", "-q"], dir);
  git(["config", "user.name", "Graphview Test"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  writeFileSync(join(dir, ".gitignore"), ".env.local\nignored/\n");
  writeFileSync(join(dir, "tracked.txt"), "tracked\n");
  git(["add", "-A"], dir);
  git(["commit", "-qm", "initial"], dir);
  return dir;
}

function lane(): string {
  const dir = temp("gv-lane-clone-");
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  return dir;
}

function writeConfig(projectDir: string, value: unknown): void {
  mkdirSync(join(projectDir, ".graph"), { recursive: true });
  writeFileSync(join(projectDir, ".graph", "lanes.json"), JSON.stringify(value));
}

describe("lane setup config", () => {
  it("keeps safe seed paths and drops absolute, escaping or .git paths", () => {
    expect(laneSeedPath(".env.local")).toBe(".env.local");
    expect(laneSeedPath("config/local.json")).toBe("config/local.json");
    for (const bad of ["/etc/passwd", "../secret", "a/../../b", ".git/config", "", 42]) expect(laneSeedPath(bad)).toBeNull();
    // gitignore cannot represent these: trailing whitespace is stripped and a newline splits the line.
    for (const bad of ["config/x ", "config/x\t", "config/x\n", "config/\nx", "x\u0000y"]) expect(laneSeedPath(bad)).toBeNull();
    const config = parseLaneConfig({ setup: "echo hi", seed: [".env.local", "/etc/passwd", ".env.local", "config/x\n"], timeoutMs: 10 ** 9 });
    expect(config).toMatchObject({ setup: "echo hi", seed: [".env.local"], timeoutMs: 600_000 });
  });

  it("a malformed file means no lane setup", async () => {
    const project = temp("gv-lane-bad-");
    mkdirSync(join(project, ".graph"), { recursive: true });
    writeFileSync(join(project, ".graph", "lanes.json"), "{not json");
    await expect(loadLaneConfig(project)).resolves.toEqual({ seed: [], timeoutMs: 120_000 });
  });
});

describe("lane seeding", () => {
  it("copies only existing, gitignored, missing files and excludes them from lane commits", async () => {
    const project = repo();
    const dir = lane();
    writeFileSync(join(project, ".env.local"), "SECRET=1\n");
    writeFileSync(join(project, "untracked.txt"), "not ignored\n");
    writeFileSync(join(dir, ".env.local"), "KEEP=1\n");
    mkdirSync(join(dir, "ignored"), { recursive: true });
    writeFileSync(join(dir, "ignored", "present.txt"), "keep\n");
    mkdirSync(join(project, "ignored"), { recursive: true });
    writeFileSync(join(project, "ignored", "present.txt"), "new\n");
    writeFileSync(join(project, "ignored", "fresh.txt"), "fresh\n");

    const seeded = await seedLaneFiles({ projectDir: project, laneDir: dir, files: [".env.local", "untracked.txt", "ignored/present.txt", "ignored/fresh.txt", "missing.txt"] });

    expect(seeded).toEqual(["ignored/fresh.txt"]);
    expect(readFileSync(join(dir, ".env.local"), "utf8")).toBe("KEEP=1\n");
    expect(readFileSync(join(dir, "ignored", "present.txt"), "utf8")).toBe("keep\n");
    expect(readFileSync(join(dir, "ignored", "fresh.txt"), "utf8")).toBe("fresh\n");
    expect(existsSync(join(dir, "untracked.txt"))).toBe(false);
    const exclude = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("/ignored/fresh.txt");
  });

  it("excludes a seeded path before the file appears in the lane", async () => {
    const project = repo();
    const dir = lane();
    writeFileSync(join(project, ".env.local"), "SECRET=1\n");
    // Make the exclude write fail: the copy must not happen first, or the secret would sit
    // untracked and unignored in the lane after the failure.
    mkdirSync(join(dir, ".git", "info", "exclude"), { recursive: true });
    await expect(seedLaneFiles({ projectDir: project, laneDir: dir, files: [".env.local"] })).rejects.toThrow();
    expect(existsSync(join(dir, ".env.local"))).toBe(false);
  });
});

describe("lane scripts", () => {
  it("runs setup once with lane env and fails the lane on a non-zero exit", async () => {
    const project = temp("gv-lane-script-");
    const dir = lane();
    writeConfig(project, { setup: "printf '%s|%s|%s' \"$GRAPHVIEW_GRAPH\" \"$GRAPHVIEW_LANE\" \"$GRAPHVIEW_LANE_DIR\" > setup.txt" });
    const first = await setupLane({ projectDir: project, laneDir: dir, graph: "g", lane: "l1" });
    expect(first).toMatchObject({ ok: true, ran: true });
    expect(readFileSync(join(dir, "setup.txt"), "utf8")).toBe(`g|l1|${dir}`);
    expect(await setupLane({ projectDir: project, laneDir: dir, graph: "g", lane: "l1" })).toMatchObject({ ok: true, ran: false });

    writeConfig(project, { setup: "echo boom >&2; exit 3" });
    const dir2 = lane();
    const failed = await setupLane({ projectDir: project, laneDir: dir2, graph: "g", lane: "l2" });
    expect(failed).toMatchObject({ ok: false });
    expect((failed as { error: string }).error).toContain("boom");
  });

  it("runs teardown once before deletion and never throws on failure", async () => {
    const project = temp("gv-lane-teardown-");
    const dir = lane();
    const log = join(project, "teardown.log");
    writeConfig(project, { teardown: `printf 'down' >> '${log}'` });
    await teardownLane({ projectDir: project, laneDir: dir, graph: "g", lane: "l1" });
    await teardownLane({ projectDir: project, laneDir: dir, graph: "g", lane: "l1" });
    expect(readFileSync(log, "utf8")).toBe("down");

    writeConfig(project, { teardown: "exit 4" });
    const dir2 = lane();
    await expect(teardownLane({ projectDir: project, laneDir: dir2, graph: "g", lane: "l2" })).resolves.toBeUndefined();
  });
});
