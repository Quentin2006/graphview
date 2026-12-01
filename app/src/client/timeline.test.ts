import { describe, expect, it } from "vitest";
import type { ArchItem } from "../shared/arch.ts";
import { formatDuration, groupItems, hasFailed, isFinished, reasoningLabel, splitPath, statusNote, summaryLabel, type StepsBlock } from "./timeline.ts";

const user = (id: string, text = "hi"): ArchItem => ({ id, kind: "user", text });
const ai = (id: string, text = "ok"): ArchItem => ({ id, kind: "ai", text });
const reason = (id: string, text = "", status: "running" | "done" = "done", durationMs?: number): ArchItem =>
  ({ id, kind: "reasoning", text, status, ...(durationMs !== undefined ? { durationMs } : {}) });
const tool = (id: string, name: string, status: "running" | "done" | "error" = "done"): ArchItem =>
  ({ id, kind: "tool", name, summary: name, status, tool: name === "bash" ? "shell" : "other" });

const steps = (b: unknown): StepsBlock => b as StepsBlock;

describe("groupItems", () => {
  it("returns nothing for an empty list", () => {
    expect(groupItems([])).toEqual([]);
  });

  it("passes user/ai/sys through unchanged", () => {
    const items: ArchItem[] = [user("u1"), ai("a1"), { id: "s1", kind: "sys", text: "x" }];
    const blocks = groupItems(items);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toBe(items[0]);
    expect(blocks.map((b) => b.kind)).toEqual(["user", "ai", "sys"]);
  });

  it("groups each run of consecutive steps and keeps order", () => {
    const blocks = groupItems([user("u"), reason("r1"), tool("t1", "read"), tool("t2", "bash"), ai("a"), tool("t3", "edit"), user("u2")]);
    expect(blocks.map((b) => b.kind)).toEqual(["user", "steps", "ai", "steps", "user"]);
    expect(steps(blocks[1]).steps.map((s) => s.id)).toEqual(["r1", "t1", "t2"]);
    expect(steps(blocks[3]).steps.map((s) => s.id)).toEqual(["t3"]);
  });

  it("uses the first step's id and counts unique tool names in order", () => {
    const b = steps(groupItems([reason("r1"), tool("t1", "read"), tool("t2", "bash"), tool("t3", "read"), tool("t4", "edit")])[0]);
    expect(b.id).toBe("r1");
    expect(b.toolCount).toBe(4);
    expect(b.toolNames).toEqual(["read", "bash", "edit"]);
    expect(summaryLabel(b)).toBe("4 tools · read, bash, edit");
  });

  it("singular label for one tool", () => {
    expect(summaryLabel(steps(groupItems([tool("t1", "read")])[0]))).toBe("1 tool · read");
  });

  it("reports running and names the current step", () => {
    const b = steps(groupItems([tool("t1", "read"), tool("t2", "bash", "running")])[0]);
    expect(b.running).toBe(true);
    expect(summaryLabel(b)).toBe("Running bash…");
    expect(steps(groupItems([tool("t1", "read")])[0]).running).toBe(false);
    expect(summaryLabel(steps(groupItems([reason("r", "", "running")])[0]))).toBe("Thinking…");
  });

  it("keeps empty reasoning as a step and counts no tools", () => {
    const b = steps(groupItems([reason("r1", "")])[0]);
    expect(b.steps).toHaveLength(1);
    expect(b.toolCount).toBe(0);
    expect(b.toolNames).toEqual([]);
    expect(summaryLabel(b)).toBe("Thinking");
    expect(summaryLabel(steps(groupItems([reason("r1", "", "done", 12400)])[0]))).toBe("Thought for 12s");
  });

  it("flags failed tools", () => {
    expect(hasFailed(steps(groupItems([tool("t1", "bash", "error")])[0]))).toBe(true);
    expect(hasFailed(steps(groupItems([tool("t1", "bash")])[0]))).toBe(false);
  });

  it("keeps the group id stable while items arrive incrementally", () => {
    let items: ArchItem[] = [user("u")];
    const ids: string[] = [];
    const seen = () => ids.push(groupItems(items).filter((b) => b.kind === "steps").map((b) => b.id).join(","));
    items = [...items, reason("r1", "", "running")]; seen();
    items = items.map((i) => (i.id === "r1" ? reason("r1", "thinking...", "done", 3000) : i)); seen();
    items = [...items, tool("t1", "read", "running")]; seen();
    items = items.map((i) => (i.id === "t1" ? tool("t1", "read") : i)); seen();
    items = [...items, tool("t2", "bash", "running")]; seen();
    expect(new Set(ids)).toEqual(new Set(["r1"]));
    const b = steps(groupItems(items)[1]);
    expect(b.steps).toHaveLength(3);
    expect(b.running).toBe(true);
    // assistant text arriving after the steps closes the group but does not change its id
    items = [...items, ai("a1", "")];
    const after = groupItems(items);
    expect(after.map((x) => x.kind)).toEqual(["user", "steps", "ai"]);
    expect(after[1]!.id).toBe("r1");
  });

  it("starts a new group after assistant text, with its own id", () => {
    const blocks = groupItems([tool("t1", "read"), ai("a1"), tool("t2", "bash")]);
    expect(blocks.map((b) => b.id)).toEqual(["t1", "a1", "t2"]);
  });

  it("keeps a queued user message in place", () => {
    const blocks = groupItems([tool("t1", "bash", "running"), { id: "q", kind: "user", text: "wait", queued: true }]);
    expect(blocks.map((b) => b.kind)).toEqual(["steps", "user"]);
  });
});

describe("node status notes", () => {
  it("describes skipped as neutral and finished, never failed", () => {
    expect(statusNote("skipped")).toBe("Skipped — its route was not taken.");
    expect(statusNote("done")).toBe("Done.");
    expect(statusNote("failed")).toBe("Failed.");
    expect(isFinished("skipped")).toBe(true);
    expect(isFinished("done")).toBe(true);
    expect(isFinished("failed")).toBe(false);
  });
});

describe("labels and formatting", () => {
  it("formats durations", () => {
    expect(formatDuration(200)).toBe("1s");
    expect(formatDuration(12400)).toBe("12s");
    expect(formatDuration(65000)).toBe("1m 5s");
  });
  it("labels reasoning", () => {
    expect(reasoningLabel({ id: "r", kind: "reasoning", text: "", status: "running" })).toBe("Thinking");
    expect(reasoningLabel({ id: "r", kind: "reasoning", text: "", status: "done" })).toBe("Thinking");
    expect(reasoningLabel({ id: "r", kind: "reasoning", text: "", status: "done", durationMs: 12000 })).toBe("Thought for 12s");
  });
  it("splits paths", () => {
    expect(splitPath("src/a/b.ts")).toEqual(["src/a/", "b.ts"]);
    expect(splitPath("b.ts")).toEqual(["", "b.ts"]);
  });
});
