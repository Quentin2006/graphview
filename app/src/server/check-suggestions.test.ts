import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { suggestCheckCommands } from "./check-suggestions.ts";

const roots: string[] = [];
async function fixture(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), "graphview-checks-")); roots.push(dir);
  for (const [name, text] of Object.entries(files)) { await mkdir(join(dir, name, ".."), { recursive: true }); await writeFile(join(dir, name), text); }
  return dir;
}
afterEach(async () => { await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });

describe("suggestCheckCommands", () => {
  it("selects npm, yarn, bun, and pnpm from their lockfiles", async () => {
    const pkg = JSON.stringify({ scripts: { test: "vitest" } });
    for (const [lock, manager] of [["package-lock.json", "npm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["pnpm-lock.yaml", "pnpm"]]) {
      const dir = await fixture({ "package.json": pkg, [lock]: "" });
      expect(await suggestCheckCommands(dir), lock).toEqual([`${manager} run test`]);
    }
  });
  it("ignores malformed package metadata and empty projects", async () => {
    expect(await suggestCheckCommands(await fixture({ "package.json": "{" }))).toEqual([]);
    expect(await suggestCheckCommands(await fixture({}))).toEqual([]);
  });
  it("detects common Make, Rust, Go, Python, Gradle and Maven checks", async () => {
    const cases: Array<[Record<string, string>, string[]]> = [
      [{ Makefile: "test:\n\ttrue\ncheck:\n\ttrue\n" }, ["make test", "make check"]],
      [{ "Cargo.toml": "" }, ["cargo test", "cargo clippy -- -D warnings"]],
      [{ "go.mod": "module example.invalid/x" }, ["go test ./...", "go vet ./..."]],
      [{ "pyproject.toml": "[tool.pytest]\n[tool.ruff]\n[tool.mypy]" }, ["pytest", "ruff check .", "mypy ."]],
      [{ "pytest.ini": "[pytest]" }, ["pytest"]],
      [{ "mypy.ini": "[mypy]" }, ["mypy ."]],
      [{ ".ruff.toml": "" }, ["ruff check ."]],
      [{ "ruff.toml": "" }, ["ruff check ."]],
      [{ "setup.py": "" }, ["pytest"]],
      [{ "requirements.txt": "" }, ["pytest"]],
      [{ "tox.ini": "" }, ["pytest"]],
      [{ "build.gradle.kts": "" }, ["gradle test"]],
      [{ "gradlew": "", "build.gradle": "" }, ["./gradlew test"]],
      [{ "pom.xml": "" }, ["mvn test"]],
      [{ "mvnw": "", "pom.xml": "" }, ["./mvnw test"]],
    ];
    for (const [files, expected] of cases) expect(await suggestCheckCommands(await fixture(files))).toEqual(expected);
  });
  it("never executes detected commands", async () => {
    const dir = await fixture({ "package.json": JSON.stringify({ scripts: { test: "touch SHOULD_NOT_EXIST" } }) });
    expect(await suggestCheckCommands(dir)).toEqual(["npm run test"]);
    expect(await import("node:fs/promises").then((fs) => fs.access(join(dir, "SHOULD_NOT_EXIST")).then(() => true, () => false))).toBe(false);
  });
});
