import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "./diffComment.ts";

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,3 +10,4 @@ function f()",
  " context",
  "-old line",
  "+new line",
  "+another",
  " tail",
  "diff --git a/src/b.ts b/src/b.ts",
  "+++ b/src/b.ts",
  "@@ -1,1 +1,1 @@",
  "-x",
  "+y",
].join("\n");

describe("parseUnifiedDiff", () => {
  it("gives each body line its file, new/old line numbers and hunk", () => {
    const infos = parseUnifiedDiff(DIFF);
    expect(infos).toHaveLength(15);
    const byText = (i: number) => infos[i];
    // context line 10, removed old 11, added new 11/12, context 12/13
    expect(byText(5)).toMatchObject({ file: "src/a.ts", newLine: 10, oldLine: 10 });
    expect(byText(6)).toMatchObject({ file: "src/a.ts", newLine: null, oldLine: 11 });
    expect(byText(7)).toMatchObject({ file: "src/a.ts", newLine: 11, oldLine: null });
    expect(byText(8)).toMatchObject({ file: "src/a.ts", newLine: 12 });
    expect(byText(9)).toMatchObject({ file: "src/a.ts", newLine: 13, oldLine: 12 });
    expect(byText(7).hunk).toContain("@@ -10,3 +10,4 @@");
    expect(byText(7).hunk).toContain("+new line");
    expect(byText(7).hunk).toContain(" tail");
  });

  it("switches file at the next diff header and resets counters", () => {
    const infos = parseUnifiedDiff(DIFF);
    expect(infos[14]).toMatchObject({ file: "src/b.ts", newLine: 1, oldLine: null });
    expect(infos[13]).toMatchObject({ file: "src/b.ts", oldLine: 1 });
    expect(infos[14].hunk).toContain("+y");
    expect(infos[14].hunk).not.toContain("new line");
  });

  it("treats added/removed lines whose content starts with ++/-- as body, not file headers", () => {
    const infos = parseUnifiedDiff([
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      " one",
      "+++ other.ts",
      "--- gone",
      "+two",
    ].join("\n"));
    // Raw "+++ other.ts" is an added line (content "++ other.ts"), not a header for other.ts.
    expect(infos[5]).toMatchObject({ file: "src/a.ts", newLine: 2, oldLine: null });
    expect(infos[6]).toMatchObject({ file: "src/a.ts", newLine: null, oldLine: 2 });
    expect(infos[7]).toMatchObject({ file: "src/a.ts", newLine: 3, oldLine: null });
  });

  it("handles a trailing newline and an empty diff", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff(DIFF + "\n")).toHaveLength(15);
  });
});
