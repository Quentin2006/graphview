import { describe, expect, it } from "vitest";
import { parseProtectedPathsConfig, protectedHits, protectedMatcher } from "./protected-paths.ts";

describe("protected paths", () => {
  it("protects hooks, graph config, container config, env files and CI by default", () => {
    const match = protectedMatcher();
    for (const path of [
      ".graph/hooks.json", ".graph/demo/graph.json", ".graph/demo/meta.json",
      ".graph/Dockerfile", ".graph/container.env",
      "Dockerfile", "Containerfile", "docker/Dockerfile",
      ".env", ".env.local", "app/.env",
      ".github/workflows/ci.yml", ".gitlab-ci.yml", ".circleci/config.yml", "Jenkinsfile",
    ]) expect(match(path), path).toBe(true);
  });

  it("leaves ordinary source, docs and the graph JSON schema alone", () => {
    const match = protectedMatcher();
    for (const path of ["src/server/app.ts", "README.md", "docs/schemas/graph.schema.json", "site/index.html"])
      expect(match(path), path).toBe(false);
  });

  it("adds project paths and lets exclude suppress a match", () => {
    const config = parseProtectedPathsConfig({ paths: ["deploy/**"], exclude: [".graph/library/**"] });
    expect(protectedHits(["deploy/key.pem", ".graph/hooks.json", ".graph/library/skill.json", "src/a.ts"], config))
      .toEqual(["deploy/key.pem", ".graph/hooks.json"]);
  });

  it("matches case-insensitively, so a case variant cannot alias a protected path on a case-folding filesystem", () => {
    const match = protectedMatcher();
    for (const path of [".GRAPH/hooks.json", ".Graph/Hooks.JSON", "DOCKERFILE", ".Env.local", ".GITHUB/workflows/ci.yml"])
      expect(match(path), path).toBe(true);
  });

  it("ignores a malformed config instead of dropping the defaults", () => {
    expect(parseProtectedPathsConfig(null)).toEqual({ paths: [], exclude: [] });
    expect(parseProtectedPathsConfig({ paths: ["ok", 3, " "], exclude: "nope" })).toEqual({ paths: ["ok"], exclude: [] });
    expect(protectedMatcher(parseProtectedPathsConfig("garbage"))(".graph/hooks.json")).toBe(true);
  });
});
