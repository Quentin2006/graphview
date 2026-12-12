import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

/** Read-only, non-executing suggestions inferred from conventional project metadata. */
export async function suggestCheckCommands(root: string): Promise<string[]> {
  const names = new Set(await readdir(root).catch(() => [] as string[]));
  const suggestions: string[] = [];
  const read = async (name: string) => readFile(join(root, name), "utf8").catch(() => "");
  const add = (command: string) => { if (!suggestions.includes(command)) suggestions.push(command); };
  const pkgText = names.has("package.json") ? await read("package.json") : "";
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText) as { scripts?: Record<string, string> };
      const manager = names.has("pnpm-lock.yaml") ? "pnpm" : names.has("yarn.lock") ? "yarn" : names.has("bun.lockb") || names.has("bun.lock") ? "bun" : "npm";
      for (const task of ["test", "typecheck", "lint", "build"]) if (typeof pkg.scripts?.[task] === "string") add(`${manager} run ${task}`);
    } catch { /* malformed package metadata is ignored */ }
  }
  if (names.has("Makefile") || names.has("makefile")) {
    const make = await read(names.has("Makefile") ? "Makefile" : "makefile");
    for (const task of ["test", "check", "typecheck", "lint", "build"]) if (new RegExp(`^${task}:`, "m").test(make)) add(`make ${task}`);
  }
  if (names.has("Cargo.toml")) { add("cargo test"); add("cargo clippy -- -D warnings"); }
  if (names.has("go.mod")) { add("go test ./..."); add("go vet ./..."); }
  const pythonMetadata = ["pyproject.toml", "setup.cfg", "setup.py", "requirements.txt", "tox.ini", "pytest.ini", "mypy.ini", ".ruff.toml", "ruff.toml"];
  if (pythonMetadata.some((n) => names.has(n))) {
    const py = ["pyproject.toml", "setup.cfg", "tox.ini", "pytest.ini", "mypy.ini", ".ruff.toml", "ruff.toml"].filter((n) => names.has(n));
    const text = (await Promise.all(py.map(read))).join("\n");
    if (/pytest|\[tool\.pytest|\[pytest\]/i.test(text) || ["tox.ini", "pytest.ini", "setup.py", "requirements.txt"].some((n) => names.has(n))) add("pytest");
    if (/ruff/i.test(text) || names.has(".ruff.toml") || names.has("ruff.toml")) add("ruff check .");
    if (/mypy/i.test(text) || names.has("mypy.ini")) add("mypy .");
  }
  if (names.has("gradlew")) add("./gradlew test");
  else if (names.has("build.gradle") || names.has("build.gradle.kts")) add("gradle test");
  if (names.has("mvnw")) add("./mvnw test");
  else if (names.has("pom.xml")) add("mvn test");
  return suggestions;
}
