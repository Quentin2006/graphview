import { describe, expect, it } from "vitest";
import { diffLines, editDiff, MAX_DIFF_LINES, splitLines, writeDiff } from "./diff.ts";

const lines = (n: number, prefix = "line") => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);
const text = (xs: string[]) => xs.join("\n") + "\n";

/** Replaying the ops must rebuild both sides. */
function rebuild(a: string[], b: string[]) {
  const ops = diffLines(a, b);
  expect(ops.filter((o) => o.op !== "+").map((o) => o.text)).toEqual(a);
  expect(ops.filter((o) => o.op !== "-").map((o) => o.text)).toEqual(b);
  return ops;
}

describe("splitLines", () => {
  it("counts lines, ignoring the final newline and CR", () => {
    expect(splitLines("")).toEqual([]);
    expect(splitLines("a\nb\n")).toEqual(["a", "b"]);
    expect(splitLines("a\r\nb")).toEqual(["a", "b"]);
    expect(splitLines("\n")).toEqual([""]);
  });
});

describe("diffLines", () => {
  it("is minimal for a single change and insertion", () => {
    const ops = rebuild(["a", "b", "c"], ["a", "x", "c"]);
    expect(ops.filter((o) => o.op !== " ")).toEqual([{ op: "-", text: "b" }, { op: "+", text: "x" }]);
    const ins = rebuild(["a", "c"], ["a", "b", "c"]);
    expect(ins.filter((o) => o.op !== " ")).toEqual([{ op: "+", text: "b" }]);
  });

  it("handles empty sides and identical input", () => {
    expect(rebuild([], ["a"]).map((o) => o.op)).toEqual(["+"]);
    expect(rebuild(["a"], []).map((o) => o.op)).toEqual(["-"]);
    expect(rebuild(["a", "b"], ["a", "b"]).every((o) => o.op === " ")).toBe(true);
  });

  it("finds a small edit distance in the middle of repeated lines", () => {
    const a = ["x", "y", "x", "y", "z", "x", "y"];
    const b = ["y", "x", "y", "z", "x", "y", "x"];
    const ops = rebuild(a, b);
    expect(ops.filter((o) => o.op !== " ").length).toBeLessThanOrEqual(2);
  });

  it("falls back to replacing everything for wildly different big inputs", () => {
    const a = lines(900, "a");
    const b = lines(900, "b");
    const ops = rebuild(a, b);
    expect(ops.filter((o) => o.op === "-")).toHaveLength(900);
    expect(ops.filter((o) => o.op === "+")).toHaveLength(900);
  });
});

describe("editDiff", () => {
  it("counts a replaced line and keeps 2 lines of context", () => {
    const old = text(lines(10));
    const next = text(lines(10).map((l) => (l === "line 5" ? "five" : l)));
    const d = editDiff("src/a.ts", [{ oldText: old, newText: next }]);
    expect(d.added).toBe(1);
    expect(d.removed).toBe(1);
    expect(d.lines).toEqual([" line 3", " line 4", "-line 5", "+five", " line 6", " line 7"]);
    expect(d.truncated).toBeUndefined();
  });

  it("joins several edits with a gap marker", () => {
    const d = editDiff("f", [{ oldText: "a\nb", newText: "a\nB" }, { oldText: "x", newText: "x\ny" }]);
    expect(d.added).toBe(2);
    expect(d.removed).toBe(1);
    expect(d.lines).toEqual([" a", "-b", "+B", " …", " x", "+y"]);
    for (const l of d.lines) expect("+- ").toContain(l[0]);
  });

  it("caps lines at 400 and keeps exact counts", () => {
    const d = editDiff("big", [{ oldText: "", newText: text(lines(1000)) }]);
    expect(d.added).toBe(1000);
    expect(d.lines).toHaveLength(MAX_DIFF_LINES);
    expect(d.truncated).toBe(true);
  });

  it("clips very long lines", () => {
    const d = editDiff("f", [{ oldText: "a", newText: "x".repeat(5000) }]);
    expect(d.lines.every((l) => l.length <= 241)).toBe(true);
  });
});

describe("writeDiff", () => {
  it("shows every line as added", () => {
    const d = writeDiff("new.txt", "one\ntwo\n");
    expect(d).toEqual({ path: "new.txt", added: 2, removed: 0, lines: ["+one", "+two"] });
  });

  it("keeps only counts for a large file", () => {
    const d = writeDiff("big.txt", text(lines(MAX_DIFF_LINES + 1)));
    expect(d).toEqual({ path: "big.txt", added: MAX_DIFF_LINES + 1, removed: 0, lines: [], truncated: true });
  });

  it("an empty file adds nothing", () => {
    expect(writeDiff("e", "")).toEqual({ path: "e", added: 0, removed: 0, lines: [] });
  });
});
