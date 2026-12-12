import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./server/testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const workflow = new URL("../../.github/workflows/ci.yml", import.meta.url);
const guardScript = new URL("../../.github/scripts/reject-swarm-coauthor.sh", import.meta.url);

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function checksJobLines(): string[] {
  const lines = readFileSync(workflow, "utf8").split("\n");
  const start = lines.findIndex((line) => /^  checks:$/.test(line));
  expect(start).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, index) => index > start && /^  \S/.test(line));
  return lines.slice(start, end === -1 ? undefined : end);
}

function steps(lines: string[]): string[][] {
  const result: string[][] = [];
  for (const line of lines) {
    if (/^\s*-\s/.test(line)) result.push([line]);
    else result.at(-1)?.push(line);
  }
  return result;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function commit(cwd: string, file: string, message: string): string {
  writeFileSync(join(cwd, file), file);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD").trim();
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "swarm-trailer-"));
  tempDirs.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  return dir;
}

function runGuard(cwd: string, base: string) {
  return spawnSync("bash", [guardScript.pathname, base], { cwd, encoding: "utf8" });
}

describe("CI swarm trailer guard", () => {
  it("runs the guard in the checks job on pull requests with full history", () => {
    const jobSteps = steps(checksJobLines());
    const checkout = jobSteps.find((step) => step.some((line) => line.includes("name: Checkout")));
    expect(checkout).toBeDefined();
    // A shallow checkout leaves HEAD as a parentless merge commit, so base..HEAD would
    // contain none of the PR's real commits.
    expect(checkout!.join("\n")).toContain("fetch-depth: 0");

    const guard = jobSteps.find((step) =>
      step.some((line) => line.includes("name: Reject Graphview Swarm co-author trailer")),
    );
    expect(guard).toBeDefined();
    const text = guard!.join("\n");
    expect(text).toContain("if: github.event_name == 'pull_request'");
    expect(text).toContain(".github/scripts/reject-swarm-coauthor.sh");
  });

  it("rejects the trailer in the commit range and accepts a clean range", () => {
    const dir = repo();
    commit(dir, "a.txt", "base");
    const cleanBase = git(dir, "rev-parse", "HEAD").trim();
    commit(dir, "b.txt", "feat: clean\n\nCo-authored-by: Someone <someone@example.com>");
    expect(runGuard(dir, cleanBase).status).toBe(0);
    const trailerBase = git(dir, "rev-parse", "HEAD").trim();
    commit(
      dir,
      "c.txt",
      "feat: swarm\n\nCo-Authored-By: Graphview Swarm <swarm@users.noreply.github.com>",
    );
    expect(runGuard(dir, trailerBase).status).toBe(1);
  });

  it("matches the exact swarm email, not a suffix", () => {
    const dir = repo();
    commit(dir, "a.txt", "base");
    const base = git(dir, "rev-parse", "HEAD").trim();
    commit(dir, "b.txt", "feat\n\nCo-authored-by: Someone <12345+swarm@users.noreply.github.com>");
    expect(runGuard(dir, base).status).toBe(0);
  });

  it("fails closed when the base commit is unavailable", () => {
    const dir = repo();
    commit(dir, "a.txt", "base");
    const result = runGuard(dir, "0000000000000000000000000000000000000000");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is not available");
  });
});
