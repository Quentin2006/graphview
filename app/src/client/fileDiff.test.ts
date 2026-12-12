import { describe, expect, it } from "vitest";
import { diffTargets, diffTotals, isLargeFile, moveTarget, parseUnifiedDiff, sideBySideRows, LARGE_FILE_LINES } from "./fileDiff.ts";

const DIFF = [
  "diff --git a/src/old.ts b/src/new.ts",
  "similarity index 90%",
  "rename from src/old.ts",
  "rename to src/new.ts",
  "--- a/src/old.ts",
  "+++ b/src/new.ts",
  "@@ -10,2 +10,2 @@ ctx",
  " keep",
  "-removed line",
  "+added line",
  "diff --git a/src/gone.ts b/src/gone.ts",
  "deleted file mode 100644",
  "--- a/src/gone.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-bye",
  "diff --git a/src/fresh.ts b/src/fresh.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/fresh.ts",
  "@@ -0,0 +1 @@",
  "+hi",
  "diff --git a/img.png b/img.png",
  "Binary files a/img.png and b/img.png differ",
].join("\n") + "\n";

describe("parseUnifiedDiff", () => {
  it("classifies renamed/deleted/added/binary files with counts and anchors", () => {
    const files = parseUnifiedDiff(DIFF);
    expect(files.map((f) => [f.path, f.status])).toEqual([
      ["src/new.ts", "renamed"],
      ["src/gone.ts", "deleted"],
      ["src/fresh.ts", "added"],
      ["img.png", "modified"],
    ]);
    expect(files[0]).toMatchObject({ oldPath: "src/old.ts", added: 1, removed: 1, binary: false });
    expect(files[3].binary).toBe(true);
    const [ctx, del, add] = files[0].hunks[0].lines;
    expect([ctx.oldLine, ctx.newLine, ctx.kind]).toEqual([10, 10, "ctx"]);
    expect([del.oldLine, del.newLine, del.rawIndex]).toEqual([11, null, 8]);
    expect([add.oldLine, add.newLine, add.rawIndex]).toEqual([null, 11, 9]);
    expect(diffTotals(files)).toEqual({ added: 2, removed: 2, files: 4 });
  });

  it("does not mistake body +++ / --- lines for file headers inside a hunk", () => {
    const files = parseUnifiedDiff([
      "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,2 @@",
      "---not a header", "+++not a header",
    ].join("\n"));
    expect(files).toHaveLength(1);
    expect(files[0].hunks[0].lines.map((l) => l.kind)).toEqual(["del", "add"]);
  });

  it("flags large files for the load-anyway guard", () => {
    const body = Array.from({ length: LARGE_FILE_LINES + 1 }, (_, i) => `+line${i}`).join("\n");
    const [f] = parseUnifiedDiff(`diff --git a/big.ts b/big.ts\n--- a/big.ts\n+++ b/big.ts\n@@ -0,0 +1,${LARGE_FILE_LINES + 1} @@\n${body}`);
    expect(isLargeFile(f)).toBe(true);
    expect(isLargeFile(parseUnifiedDiff(DIFF)[0])).toBe(false);
  });
});

describe("sideBySideRows / navigation", () => {
  it("pairs deletion/addition runs and context with itself", () => {
    const [f] = parseUnifiedDiff(DIFF);
    const rows = sideBySideRows(f.hunks[0]);
    expect(rows.map((r) => [r.oldSide?.text ?? null, r.newSide?.text ?? null])).toEqual([
      ["keep", "keep"], ["removed line", "added line"],
    ]);
  });

  it("builds hunk targets and clamps moves", () => {
    const files = parseUnifiedDiff(DIFF);
    expect(diffTargets(files)).toEqual([
      { fileIndex: 0, hunkIndex: 0 }, { fileIndex: 1, hunkIndex: 0 }, { fileIndex: 2, hunkIndex: 0 },
    ]);
    expect(moveTarget(-1, 1, 3)).toBe(0);
    expect(moveTarget(-1, -1, 3)).toBe(2);
    expect(moveTarget(2, 1, 3)).toBe(2);
    expect(moveTarget(0, -1, 3)).toBe(0);
    expect(moveTarget(0, 1, 0)).toBe(-1);
  });
});
