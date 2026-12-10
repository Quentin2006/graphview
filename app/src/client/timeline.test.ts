import { describe, expect, it } from "vitest";
import type { ArchItem } from "../shared/arch.ts";
import type { ArchitectAction, LiveInboxItem } from "../shared/runstate.ts";
import { actionDiffLines, actionIcon, formatDuration, groupItems, hasFailed, isFinished, raisedMarkers, reasoningLabel, splitPath, statusNote, summaryLabel, weaveActions, type ActionBlock, type StepsBlock } from "./timeline.ts";
import { heldByArchitect, statusShort } from "./status.ts";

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

const action = (id: string, tool: string, time: string, title = tool): ArchitectAction => ({ id, tool, time, title, reasoning: "because", details: "" });
const kinds = (blocks: ReturnType<typeof weaveActions>) => blocks.map((b) => b.kind === "action" ? `action:${b.action.id}` : b.kind);

describe("weaveActions", () => {
  it("is groupItems when there are no actions", () => {
    const items = [user("u1"), tool("t1", "bash"), ai("a1")];
    expect(weaveActions(items, [])).toEqual(groupItems(items));
    expect(weaveActions(items, undefined)).toEqual(groupItems(items));
  });

  it("replaces the matching control tool call with a card in place and splits the tool run around it", () => {
    const items = [user("u1"), tool("t1", "bash"), tool("t2", "pause_run"), tool("t3", "bash"), ai("a1")];
    const out = weaveActions(items, [action("x1", "pause_run", "2026-01-01T10:00:00Z", "Paused run")]);
    expect(kinds(out)).toEqual(["user", "steps", "action:x1", "steps", "ai"]);
    expect(steps(out[1]).steps.map((s) => s.id)).toEqual(["t1"]);
    expect(steps(out[3]).steps.map((s) => s.id)).toEqual(["t3"]);
    expect((out[2] as ActionBlock).action.title).toBe("Paused run");
  });

  it("matches per tool from the newest and leaves failed calls as steps", () => {
    const items = [tool("e1", "edit_graph", "error"), tool("e2", "edit_graph"), tool("r1", "restart_node"), tool("e3", "edit_graph")];
    const acts = [action("A", "edit_graph", "2026-01-01T10:00:00Z"), action("B", "restart_node", "2026-01-01T10:01:00Z"), action("C", "edit_graph", "2026-01-01T10:02:00Z")];
    expect(kinds(weaveActions(items, acts))).toEqual(["steps", "action:A", "action:B", "action:C"]);
  });

  it("puts an action without a tool call (a hand-back) after the last action that is not newer, or at the end", () => {
    const items = [tool("t1", "pause_run"), ai("a1"), tool("t2", "resume_run"), ai("a2")];
    const acts = [
      action("p", "pause_run", "2026-01-01T10:00:00Z"),
      action("n", "notify_user", "2026-01-01T10:00:30Z"),
      action("r", "resume_run", "2026-01-01T10:01:00Z"),
      action("late", "notify_user", "2026-01-01T10:05:00Z"),
    ];
    expect(kinds(weaveActions(items, acts))).toEqual(["action:p", "action:n", "ai", "action:r", "ai", "action:late"]);
  });

  it("puts an action older than every matched one (compacted away) first", () => {
    const items = [ai("a1"), tool("t1", "pause_run")];
    const acts = [action("old", "restart_node", "2026-01-01T09:00:00Z"), action("p", "pause_run", "2026-01-01T10:00:00Z")];
    expect(kinds(weaveActions(items, acts))).toEqual(["action:old", "ai", "action:p"]);
  });

  it("never turns an action into a user block", () => {
    const out = weaveActions([user("u1")], [action("x", "message_node", "2026-01-01T10:00:00Z", "Messaged node build")]);
    expect(out.filter((b) => b.kind === "user")).toHaveLength(1);
    expect(out.find((b) => b.kind === "action")).toBeDefined();
  });
});

describe("raised markers and action helpers", () => {
  const raise = (o: Partial<LiveInboxItem>): LiveInboxItem => ({ id: "r1", kind: "raise", node: "build", conversationId: 1, taskId: null, text: "check failed\nmore", ...o });

  it("shows one muted line per raise the Architect is handling, nothing for user raises or resolved ones", () => {
    const out = raisedMarkers([
      raise({ to: "architect", reason: "check-failed" }),
      raise({ id: "r2", to: "architect", reason: undefined, node: "lint" }),
      raise({ id: "r3", to: "user" }),
      raise({ id: "r4", to: "architect", resolved: true }),
      raise({ id: "r5", kind: "question", to: "architect" }),
    ]);
    expect(out.map((m) => m.text)).toEqual(["Raised: build - check-failed", "Raised: lint - check failed"]);
    expect(raisedMarkers(undefined)).toEqual([]);
  });

  it("maps tools to icons and parses graph-edit lines", () => {
    expect(actionIcon("pause_run")).toBe("pause");
    expect(actionIcon("edit_graph")).toBe("graph");
    expect(actionIcon("something_new")).toBe("dot");
    expect(actionDiffLines('+ node "d" — Docs\n- edge a→b: x\n~ node "c" (prompt)\n')).toEqual([
      { op: "add", text: 'node "d" — Docs' }, { op: "del", text: "edge a→b: x" }, { op: "mod", text: 'node "c" (prompt)' },
    ]);
  });
});

describe("held by the Architect", () => {
  it("labels a held node while the Architect handles its raise", () => {
    const held = heldByArchitect([{ node: "build", kind: "raise", to: "architect" }, { node: "lint", kind: "raise", to: "user" }, { node: "x", kind: "raise", to: "architect", resolved: true }]);
    expect([...held]).toEqual(["build"]);
    expect(statusShort("held", true)).toBe("held · Architect");
    expect(statusShort("needs-user", true)).toBe("held · Architect");
    expect(statusShort("needs-user", false)).toBe("Needs you");
    expect(statusShort("running", true)).toBe("Running");
  });
});
