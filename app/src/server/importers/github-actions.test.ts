import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateGraph } from "../../shared/validate.ts";
import { SOURCE_CAPS } from "./common.ts";
import { convertGithubActions } from "./github-actions.ts";

const fixture = (s: string) => readFileSync(new URL("../../../fixtures/importers/github/" + s, import.meta.url), "utf8");
const codes = (r: ReturnType<typeof convertGithubActions>) => r.report.entries.map(e => e.code);

describe("GitHub Actions importer", () => {
  it("collapses jobs and steps, keeps needs and redacts secrets", () => {
    const r = convertGithubActions(fixture("needs-secrets.yml"));
    expect(r.errors).toEqual([]);
    expect(r.graph).not.toBeNull();
    expect(validateGraph(r.graph!).ok).toBe(true);
    expect(r.graph!.nodes.map(n => n.id)).toEqual(["build", "publish"]);
    expect(r.graph!.edges).toEqual([{ from: "build", to: "publish", label: "handoff from build" }]);
    expect(r.graph!.nodes[1]!.input.files).toEqual(["handoffs/build.md"]);
    expect(r.graph!.goal).toContain("triggers: push");
    expect(JSON.stringify(r.graph)).toContain("[configure secret PUBLISH_TOKEN in Graphview]");
    expect(JSON.stringify(r.graph)).not.toContain("${{ secrets.");
    expect(codes(r)).toEqual(expect.arrayContaining(["collapsed-steps", "checkout-not-needed", "setup-action-not-imported", "job-if-note"]));
    expect(convertGithubActions(fixture("needs-secrets.yml"))).toEqual(r);
  });

  it("keeps the accounting invariant and only relative handoff paths", () => {
    const r = convertGithubActions(fixture("needs-secrets.yml"));
    expect(r.report.counts.source).toBe(2);
    expect(r.report.counts.mapped + r.report.counts.dropped).toBe(r.report.counts.source);
    const paths = r.graph!.nodes.flatMap(n => [...n.input.files, ...n.output.files]);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) {
      expect(p).not.toMatch(/^(?:~|\/|\.\.?\/)/);
      expect(p).not.toContain("..");
    }
  });

  it("accepts both on and YAML 1.1 true as the trigger key", () => {
    const on = convertGithubActions("on: [push]\njobs:\n  test:\n    steps: []\n");
    expect(on.errors).toEqual([]);
    expect(on.graph!.goal).toContain("triggers: push");
    // yaml v2 is YAML 1.2, so only a literal `true:` key exercises the wf["true"] fallback.
    const bool = convertGithubActions("true: [push]\njobs:\n  test:\n    steps: []\n");
    expect(bool.errors).toEqual([]);
    expect(bool.graph!.goal).toContain("triggers: push");
  });

  it("collapses a matrix job into one node with a warning", () => {
    const r = convertGithubActions("jobs:\n  test:\n    strategy:\n      matrix:\n        node: [18, 20]\n    steps: []\n");
    expect(r.errors).toEqual([]);
    expect(r.graph!.nodes).toHaveLength(1);
    expect(codes(r)).toContain("matrix-not-expanded");
    expect(r.graph!.nodes[0]!.prompt).toContain("node");
    expect(r.graph!.nodes[0]!.prompt).toContain("18");
  });

  it("represents a reusable workflow job as a never-fetched stub agent", () => {
    const r = convertGithubActions("jobs:\n  call:\n    uses: org/repo/.github/workflows/build.yml@main\n");
    expect(r.errors).toEqual([]);
    expect(r.graph!.nodes).toHaveLength(1);
    expect(codes(r)).toContain("reusable-workflow-not-fetched");
    expect(r.graph!.nodes[0]!.prompt).toContain("org/repo/.github/workflows/build.yml@main");
    expect(r.graph!.nodes[0]!.prompt).toContain("not fetched");
  });

  it("maps a step working-directory into the prompt", () => {
    const r = convertGithubActions("jobs:\n  build:\n    steps:\n      - name: Build\n        working-directory: app\n        run: npm run build\n");
    expect(r.errors).toEqual([]);
    expect(r.graph!.nodes[0]!.prompt).toContain("working-directory: app");
  });

  it("collapses duplicate needs into one edge", () => {
    const r = convertGithubActions("jobs:\n  build:\n    steps: []\n  publish:\n    needs: [build, build]\n    steps: []\n");
    expect(r.errors).toEqual([]);
    expect(r.graph!.edges).toEqual([{ from: "build", to: "publish", label: "handoff from build" }]);
    expect(validateGraph(r.graph!).ok).toBe(true);
  });

  it("rejects alias bombs but allows ordinary anchor reuse", () => {
    const bomb = [
      "a: &a [x, x, x, x, x, x, x, x, x, x]",
      "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
      "c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]",
      "d: [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]",
      "jobs: {}",
    ].join("\n");
    const blocked = convertGithubActions(bomb);
    expect(blocked.graph).toBeNull();
    expect(blocked.errors[0]).toContain("expanded safely");

    const reused = "jobs:\n  a:\n    steps:\n      - &s {run: echo hi}\n" + "      - *s\n".repeat(30);
    const ok = convertGithubActions(reused);
    expect(ok.errors).toEqual([]);
    expect(ok.graph).not.toBeNull();
  });

  it("rejects malformed and multi-document YAML", () => {
    expect(convertGithubActions("jobs: [").errors[0]).toContain("not valid YAML");
    expect(convertGithubActions("jobs: {}\n---\njobs: {}").errors[0]).toContain("exactly one");
  });

  it("rejects needs cycles and duplicate YAML keys", () => {
    const cycle = "jobs:\n  a:\n    needs: b\n  b:\n    needs: a\n";
    expect(codes(convertGithubActions(cycle))).toContain("needs-cycle");
    const dup = convertGithubActions("jobs: {}\njobs: {}");
    expect(dup.graph).toBeNull();
    expect(dup.errors[0]).toContain('duplicate key "jobs"');
  });

  it("checks large key maps in linear time", () => {
    // A map near the 20k parsed-value cap: yaml's own uniqueKeys check takes seconds here.
    const many = "jobs:\n  test:\n    steps: []\nmeta:\n" + Array.from({ length: 19_000 }, (_, i) => "  k" + i + ": " + i).join("\n");
    const start = performance.now();
    const r = convertGithubActions(many);
    const elapsed = performance.now() - start;
    expect(r.errors).toEqual([]);
    expect(elapsed).toBeLessThan(1500);
  });

  it("enforces byte and parsed-source caps", () => {
    expect(convertGithubActions("x".repeat(2 * 1024 * 1024 + 1)).errors[0]).toContain("2 MiB");
    const many = "jobs:\n" + Array.from({ length: SOURCE_CAPS.maxNodes + 1 }, (_, i) => "  j" + i + ": {}").join("\n");
    expect(convertGithubActions(many).errors[0]).toContain("200 job limit");
  });
});
