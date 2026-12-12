// The packaged build stages only the paths listed in its `cp -a` line. The server
// resolves built-in skills, library entries and the bundled Dockerfile relative to
// its own modules, so every one of those directories must be staged — otherwise a
// missing directory is silently read as "empty" and the packaged app loses them.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const appRoot = join(repoRoot, "app");
const stagedPaths = ["app/skills", "app/library", "app/docker"];

/** The `app/…` tokens on the `cp -a … "$stage/app/"` line of a workflow/doc. */
function stagedTokens(path: string): string[] {
  const line = readFileSync(path, "utf8").split("\n").find((l) => l.includes("cp -a app/"));
  expect(line, `${path} has a cp -a line`).toBeDefined();
  return line!.split(/\s+/).filter((t) => t.startsWith("app/"));
}

describe("packaged build staging", () => {
  it("stages the runtime assets the server resolves next to its modules", () => {
    for (const file of [join(repoRoot, ".github/workflows/package.yml"), join(repoRoot, "docs/package-validation.md")]) {
      expect(stagedTokens(file), file).toEqual(expect.arrayContaining(stagedPaths));
    }
    // Stage exactly what the workflow copies (skipping paths not built here,
    // e.g. dist) and resolve the asset URLs the way the server modules do.
    const stage = mkdtempSync(join(tmpdir(), "graphview-package-"));
    stageDirs.push(stage);
    for (const token of stagedTokens(join(repoRoot, ".github/workflows/package.yml"))) {
      const src = join(repoRoot, token);
      if (existsSync(src)) cpSync(src, join(stage, token), { recursive: true });
    }
    const stagedApp = join(stage, "app");
    const fromModule = (rel: string, mod: string) => fileURLToPath(new URL(rel, `file://${join(stagedApp, mod)}`));
    expect(existsSync(join(fromModule("../../skills/", "src/server/skills.ts"), "graphview-architect/SKILL.md"))).toBe(true);
    expect(readdirSync(join(fromModule("../../library/", "src/server/library.ts"), "templates")).length).toBeGreaterThan(0);
    expect(readFileSync(fromModule("../../../docker/Dockerfile", "src/server/engine/run.ts"), "utf8")).toContain("FROM");
  });
});

const stageDirs: string[] = [];
afterAll(() => { for (const d of stageDirs) rmSync(d, { recursive: true, force: true }); });
