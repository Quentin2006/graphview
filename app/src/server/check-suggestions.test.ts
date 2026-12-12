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
  it("uses package scripts and honors the detected lockfile", async () => {
    const dir = await fixture({ "package.json": JSON.stringify({ scripts: { test: "vitest", typecheck: "tsc", lint: "eslint .", build: "vite build" } }), "pnpm-lock.yaml": "" });
    expect(await suggestCheckCommands(dir)).toEqual(["pnpm run test", "pnpm run typecheck", "pnpm run lint", "pnpm run build"]);
  });
  it("detects common Make, Rust, Go, Python, Gradle and Maven checks", async () => {
    const cases: Array<[Record<string, string>, string[]]> = [
      [{ Makefile: "test:\n\ttrue\ncheck:\n\ttrue\n" }, ["make test", "make check"]],
      [{ "Cargo.toml": "" }, ["cargo test", "cargo clippy -- -D warnings"]],
      [{ "go.mod": "module example.invalid/x" }, ["go test ./...", "go vet ./..."]],
      [{ "pyproject.toml": "[tool.pytest]\n[tool.ruff]\n[tool.mypy]" }, ["pytest", "ruff check .", "mypy ."]],
      [{ "build.gradle.kts": "" }, ["./gradlew test"]],
      [{ "pom.xml": "" }, ["./mvnw test"]],
    ];
    for (const [files, expected] of cases) expect(await suggestCheckCommands(await fixture(files))).toEqual(expected);
  });
  it("never executes detected commands", async () => {
    const dir = await fixture({ "package.json": JSON.stringify({ scripts: { test: "touch SHOULD_NOT_EXIST" } }) });
    expect(await suggestCheckCommands(dir)).toEqual(["npm run test"]);
    expect(await import("node:fs/promises").then((fs) => fs.access(join(dir, "SHOULD_NOT_EXIST")).then(() => true, () => false))).toBe(false);
  });
});
