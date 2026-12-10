import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const workflow = new URL("../../.github/workflows/ci.yml", import.meta.url);
const guardScript = new URL("../../.github/scripts/reject-swarm-coauthor.sh", import.meta.url);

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

function runGuard(cwd: string, base: string) {
  return spawnSync("bash", [guardScript.pathname, base], { cwd, encoding: "utf8" });
}

describe("CI swarm trailer guard", () => {
  it("runs the guard in the checks job on pull requests", () => {
    const guard = steps(checksJobLines()).find((step) =>
      step.some((line) => line.includes("name: Reject Graphview Swarm co-author trailer")),
    );
    expect(guard).toBeDefined();
    const text = guard!.join("\n");
    expect(text).toContain("if: github.event_name == 'pull_request'");
    expect(text).toContain(".github/scripts/reject-swarm-coauthor.sh");
  });

  it("rejects the trailer in the commit range and accepts a clean range", () => {
    const repo = mkdtempSync(join(tmpdir(), "swarm-trailer-"));
    git(repo, "init", "-q");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    commit(repo, "a.txt", "base");
    const cleanBase = git(repo, "rev-parse", "HEAD").trim();
    commit(repo, "b.txt", "feat: clean\n\nCo-authored-by: Someone <someone@example.com>");
    expect(runGuard(repo, cleanBase).status).toBe(0);
    const trailerBase = git(repo, "rev-parse", "HEAD").trim();
    commit(
      repo,
      "c.txt",
      "feat: swarm\n\nCo-Authored-By: Graphview Swarm <swarm@users.noreply.github.com>",
    );
    expect(runGuard(repo, trailerBase).status).toBe(1);
  });
});
