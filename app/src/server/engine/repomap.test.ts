import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRepoMap, nodeRepoMap, repoMapSection } from "./repomap.ts";
import { architectPrompt } from "./prompt.ts";

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "graphview-repomap-"));
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  mkdirSync(join(repo, "src"));
  mkdirSync(join(repo, "node_modules/pkg"), { recursive: true });
  mkdirSync(join(repo, ".graph"), { recursive: true });
  mkdirSync(join(repo, "dist"));
  writeFileSync(join(repo, ".gitignore"), "ignored.log\n");
  writeFileSync(join(repo, "src/a.ts"), "export function alpha() {}\n");
  writeFileSync(join(repo, "src/b.ts"), 'import { alpha } from "./a";\nexport class Beta {}\n');
  writeFileSync(join(repo, "README.md"), "# demo\n");
  writeFileSync(join(repo, "node_modules/pkg/index.js"), "export const dep = 1;\n");
  writeFileSync(join(repo, ".graph/graph.json"), '{ "name": "g" }\n');
  writeFileSync(join(repo, "dist/out.js"), "export const built = 1;\n");
  writeFileSync(join(repo, "ignored.log"), "noise\n");
  writeFileSync(join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  symlinkSync("/etc/passwd", join(repo, "escape.ts"));
  git("add", "-A");
  git("commit", "-qm", "init");
});

describe("repo map", () => {
  it("indexes code files with symbols and skips ignored, generated and escaping paths", async () => {
    const map = await buildRepoMap(repo);
    expect(map).toContain("src/a.ts");
    expect(map).toContain("alpha");
    expect(map).toContain("src/b.ts");
    expect(map).toContain("Beta");
    expect(map).toContain("README.md");
    expect(map).not.toContain("node_modules");
    expect(map).not.toContain(".graph");
    expect(map).not.toContain("dist/out.js");
    expect(map).not.toContain("ignored.log");
    expect(map).not.toContain("escape.ts");
    expect(map).not.toContain("root:");
  });

  it("respects the character budget", async () => {
    const map = await buildRepoMap(repo, { budget: 120 });
    expect(map.length).toBeLessThanOrEqual(120);
  });

  it("caches by HEAD sha", async () => {
    const first = await buildRepoMap(repo);
    appendFileSync(join(repo, "src/a.ts"), "export function gamma() {}\n");
    // Same HEAD: the cached map is returned even though the working tree changed.
    expect(await buildRepoMap(repo)).toBe(first);
    git("add", "-A");
    git("commit", "-qm", "add gamma");
    expect(await buildRepoMap(repo)).toContain("gamma");
  });

  it("only indexes the repo map for agent and condition nodes of an opted-in graph", () => {
    expect(nodeRepoMap({ repoMap: true }, {})).toBe(true);
    expect(nodeRepoMap({ repoMap: true }, { kind: "condition" })).toBe(true);
    expect(nodeRepoMap({ repoMap: true }, { kind: "join" })).toBe(false);
    expect(nodeRepoMap({ repoMap: true }, { kind: "milestone" })).toBe(false);
    expect(nodeRepoMap({}, {})).toBe(false);
  });

  it("feeds the Architect prompt", async () => {
    const prompt = architectPrompt("g", [], [], [], [], undefined, await buildRepoMap(repo));
    expect(prompt).toContain("# Repo map");
    expect(prompt).toContain("src/a.ts");
    expect(repoMapSection("")).toContain("(no indexable files)");
  });
});
