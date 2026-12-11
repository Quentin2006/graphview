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

  it("accepts YAML 1.1 true as the on trigger key", () => {
    const r = convertGithubActions("on: [push]\njobs:\n  test:\n    steps: []\n");
    expect(r.errors).toEqual([]);
    expect(r.graph!.goal).toContain("triggers: push");
  });

  it("rejects malformed and multi-document YAML", () => {
    expect(convertGithubActions("jobs: [").errors[0]).toContain("not valid YAML");
    expect(convertGithubActions("jobs: {}\n---\njobs: {}").errors[0]).toContain("exactly one");
  });

  it("rejects needs cycles and duplicate YAML keys", () => {
    const cycle = "jobs:\n  a:\n    needs: b\n  b:\n    needs: a\n";
    expect(codes(convertGithubActions(cycle))).toContain("needs-cycle");
    expect(convertGithubActions("jobs: {}\njobs: {}").graph).toBeNull();
  });

  it("enforces byte and parsed-source caps", () => {
    expect(convertGithubActions("x".repeat(2 * 1024 * 1024 + 1)).errors[0]).toContain("2 MiB");
    const many = "jobs:\n" + Array.from({ length: SOURCE_CAPS.maxNodes + 1 }, (_, i) => "  j" + i + ": {}").join("\n");
    expect(convertGithubActions(many).errors[0]).toContain("200 job limit");
  });
});
