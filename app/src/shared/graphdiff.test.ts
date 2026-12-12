import { describe, expect, it } from "vitest";
import { diffGraph, diffGraphAccess, diffNodes, diffServices, diffSummaryLines, lineDiff, stableStringify, type GraphDiff } from "./graphdiff.ts";
import type { Graph, GraphEdge, GraphNode } from "./types.ts";

const node = (id: string, title: string, extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title, prompt: `prompt for ${id}`,
  input: { files: [] },
  output: { files: [`${id}.md`], summary: true },
  ...extra,
});
const edge = (from: string, to: string, label = "x", fork?: boolean, route?: string): GraphEdge => ({ from, to, label, ...(fork === undefined ? {} : { fork }), ...(route === undefined ? {} : { route }) });
const graph = (nodes: GraphNode[], edges: GraphEdge[], extra: Partial<Graph> = {}): Graph => ({
  name: "t", goal: "goal", version: 1,  nodes, edges, ...extra,
});

describe("stableStringify", () => {
  it("sorts object keys recursively and preserves arrays", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(stableStringify({ b: [{ y: 1, x: 2 }], a: null })).toBe('{"a":null,"b":[{"x":2,"y":1}]}');
  });

  it("is stable across insertion order and distinguishes missing from undefined-valued fields", () => {
    expect(stableStringify({ a: 1, b: 2 })).toBe(stableStringify({ b: 2, a: 1 }));
    expect(stableStringify({ a: undefined })).not.toBe(stableStringify({}));
    expect(stableStringify(undefined)).toBe("undefined");
  });
});

describe("diffGraph nodes", () => {
  it("reports added, removed, changed and unchanged nodes in proposed order then removed", () => {
    const a = node("a", "A", { prompt: "old" });
    const b = node("b", "B");
    const c = node("c", "C");
    const d = node("d", "D");
    const before = graph([a, b, d], []);
    const after = graph([
      node("c", "C"), // added
      node("a", "A", { prompt: "new" }), // changed
      node("b", "B"), // unchanged
    ], []);
    const diff = diffGraph(before, after);
    expect(diff.nodes.map((n) => [n.id, n.status])).toEqual([
      ["c", "added"], ["a", "changed"], ["b", "unchanged"], ["d", "removed"],
    ]);
    expect(diff.counts).toEqual({ added: 1, removed: 1, changed: 1, unchanged: 1 });
    expect(diff.nodes[0].after?.id).toBe("c");
    expect(diff.nodes[0].before).toBeUndefined();
    expect(diff.nodes[3].before).toBe(d);
    expect(diff.nodes[3].after).toBeUndefined();
    expect(diff.isNew).toBe(false);
  });

  it("compares all top-level fields, including nested input/output and the new skills field", () => {
    const before = graph([node("a", "A", { input: { files: ["x.md"] }, output: { files: ["y.md"], summary: true }, model: "old", kind: "agent" })], []);
    const after = graph([node("a", "A", {
      input: { files: ["z.md"] },
      output: { files: ["y.md"], summary: true, check: "echo ok" },
      model: "new", kind: "condition",
      skills: ["one"],
    })], []);
    const diff = diffGraph(before, after);
    const changed = diff.nodes[0];
    expect(changed.status).toBe("changed");
    expect(changed.changes.map((c) => c.field)).toEqual(["input", "kind", "model", "output", "skills"]);
    expect(changed.changes.find((c) => c.field === "input")?.before).toEqual({ files: ["x.md"] });
    expect(changed.changes.find((c) => c.field === "output")?.after).toEqual({ files: ["y.md"], summary: true, check: "echo ok" });
    expect(changed.changes.find((c) => c.field === "skills")?.after).toEqual(["one"]);
  });

  it("treats a missing field on one side as undefined and ignores key insertion order", () => {
    const before = graph([node("a", "A", { model: "m" })], []);
    const after = graph([node("a", "A")], []);
    const diff = diffGraph(before, after);
    expect(diff.nodes[0].changes).toEqual([{ field: "model", before: "m", after: undefined }]);
    const reordered = graph([{ output: { summary: true, files: ["a.md"] }, id: "a", title: "A", prompt: "prompt for a", input: { files: [] } }], []);
    expect(diffGraph(before, graph([node("a", "A", { model: "m" })], [])).nodes[0].changes).toEqual([]);
    expect(diffGraph(reordered, graph([node("a", "A")], [])).nodes[0].status).toBe("unchanged");
  });

  it("diffNodes excludes id", () => {
    const n = node("a", "A");
    expect(diffNodes(n, { ...n })).toEqual([]);
    expect(diffNodes(n, { ...n, id: "different" })).toEqual([]);
  });

  it("handles join and milestone spec changes", () => {
    const before = graph([node("j", "J", { join: { mode: "merge-all" } })], []);
    const after = graph([node("j", "J", { join: { mode: "pick-one", pickBy: "agent", criteria: "best" } })], []);
    expect(diffGraph(before, after).nodes[0].changes.map((c) => c.field)).toEqual(["join"]);
    const c1 = graph([node("c", "C", { kind: "condition", condition: { routes: [{ name: "a", description: "x" }, { name: "b", description: "y" }] } })], []);
    const c2 = graph([node("c", "C", { kind: "condition", condition: { routes: [{ name: "a", description: "x" }, { name: "b", description: "y" }], default: "b" } })], []);
    expect(diffGraph(c1, c2).nodes[0].changes.map((c) => c.field)).toEqual(["condition"]);
  });
});

describe("diffGraph edges", () => {
  it("keys edges by from→to and detects label/fork changes", () => {
    const before = graph([], [edge("a", "b", "old"), edge("c", "d", "same"), edge("e", "f", "gone"), edge("g", "h", "no-fork")]);
    const after = graph([], [edge("a", "b", "new"), edge("c", "d", "same"), edge("g", "h", "no-fork", true), edge("x", "y", "new edge")]);
    const diff = diffGraph(before, after);
    expect(diff.edges.map((e) => [e.key, e.status])).toEqual([
      ["a→b", "changed"], ["c→d", "unchanged"], ["g→h", "changed"], ["x→y", "added"], ["e→f", "removed"],
    ]);
    expect(diff.edges[0].before?.label).toBe("old");
    expect(diff.edges[0].after?.label).toBe("new");
    expect(diff.edges[2].before?.fork).toBeUndefined();
    expect(diff.edges[2].after?.fork).toBe(true);
  });

  it("detects route-only changes (same label/fork), including gaining or keeping a route", () => {
    const before = graph([], [edge("a", "b", "same", undefined, "pass"), edge("c", "d", "same"), edge("e", "f", "same", undefined, "go")]);
    const after = graph([], [edge("a", "b", "same", undefined, "fail"), edge("c", "d", "same", undefined, "now"), edge("e", "f", "same", undefined, "go")]);
    const diff = diffGraph(before, after);
    expect(diff.edges.map((e) => [e.key, e.status])).toEqual([
      ["a→b", "changed"], ["c→d", "changed"], ["e→f", "unchanged"],
    ]);
    expect(diff.edges[0].before?.route).toBe("pass");
    expect(diff.edges[0].after?.route).toBe("fail");
    expect(diff.edges[1].before?.route).toBeUndefined();
    expect(diff.edges[1].after?.route).toBe("now");
    expect(diffSummaryLines(diff)).toEqual([
      "+ edge a→b: same (route: fail)",
      "+ edge c→d: same (route: now)",
      "- edge a→b: same (route: pass)",
      "- edge c→d: same",
    ]);
  });
});

describe("diffGraph new graph / graph-level changes", () => {
  it("treats a null or empty previous graph as all added and sets isNew", () => {
    const after = graph([node("a", "A"), node("b", "B")], [edge("a", "b", "e")]);
    for (const before of [null, graph([], [])]) {
      const diff = diffGraph(before, after);
      expect(diff.isNew).toBe(true);
      expect(diff.counts).toEqual({ added: 2, removed: 0, changed: 0, unchanged: 0 });
      expect(diff.nodes.map((n) => n.status)).toEqual(["added", "added"]);
      expect(diff.edges.map((e) => e.status)).toEqual(["added"]);
    }
  });

  it("reports goal and version changes only", () => {
    const before = graph([node("a", "A")], [], { goal: "old goal", defaultModel: "m", version: 1 });
    const after = graph([node("a", "A")], [], { goal: "new goal",  defaultModel: "m", version: 2 });
    const diff = diffGraph(before, after);
    expect(diff.graph.map((c) => c.field)).toEqual(["goal"]);
    expect(diff.graph).toEqual([{ field: "goal", before: "old goal", after: "new goal" }]);
    expect(diff.counts).toEqual({ added: 0, removed: 0, changed: 0, unchanged: 1 });
  });

  it("reports a params-only change", () => {
    const before = graph([node("a", "A")], [], { params: [{ name: "target", default: "src" }] });
    const after = graph([node("a", "A")], [], { params: [{ name: "target", default: "lib" }] });
    expect(diffGraph(before, after).graph.map((c) => c.field)).toEqual(["params"]);
  });
});

describe("lineDiff", () => {
  it("handles identical text and empty input", () => {
    expect(lineDiff("a\nb\n", "a\nb\n")).toEqual([{ op: "same", text: "a" }, { op: "same", text: "b" }]);
    expect(lineDiff("", "")).toEqual([]);
    expect(lineDiff("x\n", "")).toEqual([{ op: "del", text: "x" }]);
    expect(lineDiff("", "x\n")).toEqual([{ op: "add", text: "x" }]);
  });

  it("finds a common subsequence around an inserted and deleted line", () => {
    expect(lineDiff("a\nb\nc\nd", "a\nx\nc\nd")).toEqual([
      { op: "same", text: "a" }, { op: "del", text: "b" }, { op: "add", text: "x" },
      { op: "same", text: "c" }, { op: "same", text: "d" },
    ]);
  });

  it("reconstructs both inputs exactly", () => {
    const a = "one\ntwo\nthree\nfour\nfive";
    const b = "one\nTWO\nthree\nfour\nsix\nseven";
    const ops = lineDiff(a, b);
    expect(ops.filter((o) => o.op !== "add").map((o) => o.text).join("\n")).toBe(a);
    expect(ops.filter((o) => o.op !== "del").map((o) => o.text).join("\n")).toBe(b);
  });

  it("falls back to whole-block del/add for very large inputs", () => {
    const bigA = Array.from({ length: 2001 }, (_, i) => `a${i}`).join("\n");
    const bigB = Array.from({ length: 2001 }, (_, i) => `b${i}`).join("\n");
    const ops = lineDiff(bigA, bigB);
    expect(ops.length).toBe(4002);
    expect(ops[0]).toEqual({ op: "del", text: "a0" });
    expect(ops[2001]).toEqual({ op: "add", text: "b0" });
  });
});

describe("diffSummaryLines", () => {
  it("matches the server's flat diffGraphs format exactly", () => {
    const before = graph(
      [node("a", "A", { prompt: "old" }), node("gone", "Gone")],
      [edge("a", "gone", "old label"), edge("gone", "a", "stay")],
    );
    const after = graph(
      [node("a", "A", { prompt: "new" }), node("new", "New")],
      [edge("a", "gone", "new label"), edge("gone", "a", "stay"), edge("new", "a", "fresh")],
    );
    expect(diffSummaryLines(diffGraph(before, after))).toEqual([
      '~ node "a" (prompt)',
      '+ node "new" — New',
      '- node "gone" — Gone',
      '+ edge a→gone: new label',
      '+ edge new→a: fresh',
      '- edge a→gone: old label',
    ]);
  });

  it("uses (no changes) when nothing changed", () => {
    const g = graph([node("a", "A")], [edge("a", "a", "self")]);
    expect(diffSummaryLines(diffGraph(g, g))).toEqual(["(no changes)"]);
    expect(diffSummaryLines(diffGraph(null, graph([], [])))).toEqual(["(no changes)"]);
  });

  it("prints multiple changed fields in sorted order", () => {
    const before = graph([node("a", "Old title", { prompt: "p1", model: "m1" })], []);
    const after = graph([node("a", "New title", { prompt: "p2", model: "m2" })], []);
    expect(diffSummaryLines(diffGraph(before, after))).toEqual(['~ node "a" (model, prompt, title)']);
  });
});

describe("isolation, review and mount diff", () => {
  it("reports added mounts with path, mode and why on new and changed nodes", () => {
    const before = graph([node("a", "A")], []);
    const after = graph([node("a", "A", { mounts: [{ path: "/home/me/notes", mode: "rw", why: "needs to edit notes daily" }] })], []);
    const access = diffGraphAccess(diffGraph(before, after));
    expect(access).toEqual([{
      id: "a", mounts: [{ status: "added", path: "/home/me/notes", after: { mode: "rw", why: "needs to edit notes daily" } }],
    }]);
    expect(diffGraph(before, after).nodes[0]!.changes.map((c) => c.field)).toEqual(["mounts"]);
  });

  it("reports removed and changed mounts, including mode and why", () => {
    const before = graph([node("a", "A", { mounts: [
      { path: "/tmp/old", mode: "ro", why: "needs the old file for reading" },
      { path: "/tmp/keep", mode: "ro", why: "needs the kept file for reading" },
    ] })], []);
    const after = graph([node("a", "A", { mounts: [
      { path: "/tmp/keep", mode: "rw", why: "needs the kept file for writing" },
    ] })], []);
    expect(diffGraphAccess(diffGraph(before, after))).toEqual([{
      id: "a",
      mounts: [
        { status: "changed", path: "/tmp/keep", before: { mode: "ro", why: "needs the kept file for reading" }, after: { mode: "rw", why: "needs the kept file for writing" } },
        { status: "removed", path: "/tmp/old", before: { mode: "ro", why: "needs the old file for reading" } },
      ],
    }]);
  });

  it("reports isolation changes per node and ignores the removed review/maxAttempts fields", () => {
    const old = (n: GraphNode, extra: object): GraphNode => ({ ...n, ...extra } as GraphNode);
    const before = graph([old(node("a", "A"), { review: true, maxAttempts: 2 }), node("b", "B", { isolation: "container" })], []);
    const after = graph([node("a", "A", { isolation: "host" }), node("b", "B", { isolation: undefined })], []);
    expect(diffGraphAccess(diffGraph(before, after))).toEqual([
      { id: "a", isolation: { after: "host" }, mounts: [] },
      { id: "b", isolation: { before: "container" }, mounts: [] },
    ]);
    expect(diffGraph(before, after).nodes[0]!.changes.map((c) => c.field)).toEqual(["isolation"]);
  });

  it("marks new host isolation and mounts prominently on added nodes; ignores unchanged nodes", () => {
    const before = graph([node("keep", "K")], []);
    const after = graph([
      node("keep", "K"),
      node("new", "N", { isolation: "host", mounts: [{ path: "~/.config/hypr", mode: "ro", why: "needs to check hyprland keybindings" }] }),
    ], []);
    const d = diffGraph(before, after);
    expect(d.nodes[1]!.changes.map((c) => c.field)).toEqual([]); // added nodes carry full after objects
    expect(diffGraphAccess(d)).toEqual([{
      id: "new",
      isolation: { after: "host" },
      mounts: [{ status: "added", path: "~/.config/hypr", after: { mode: "ro", why: "needs to check hyprland keybindings" } }],
    }]);
    expect(diffGraphAccess(diffGraph(after, after))).toEqual([]);
  });

  it("reports access changes on old graphs without any new fields", () => {
    const g = graph([node("a", "A")], []);
    expect(diffGraphAccess(diffGraph(null, g))).toEqual([]);
  });
});

describe("diffServices", () => {
  it("reports added, removed and seed changes by kind", () => {
    expect(diffServices(undefined, [{ kind: "postgres", seed: "a.sql" }]))
      .toEqual([{ status: "added", kind: "postgres", after: { kind: "postgres", seed: "a.sql" } }]);
    expect(diffServices([{ kind: "redis" }], undefined))
      .toEqual([{ status: "removed", kind: "redis", before: { kind: "redis" } }]);
    expect(diffServices([{ kind: "postgres", seed: "a.sql" }], [{ kind: "postgres", seed: "b.sql" }]))
      .toEqual([{ status: "changed", kind: "postgres", before: { kind: "postgres", seed: "a.sql" }, after: { kind: "postgres", seed: "b.sql" } }]);
    expect(diffServices([{ kind: "postgres" }], [{ kind: "postgres" }])).toEqual([]);
  });
});
