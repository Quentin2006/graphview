import { describe, expect, it } from "vitest";
import type { Graph } from "../shared/types.ts";
import { diffGraph, lineDiff, type EdgeDiff } from "../shared/graphdiff.ts";
import { accessFlags, collapseUnchanged, compactValue, diffBackEdges, diffCountsText, diffLegend, edgeDiffStatus, expandFieldChanges, fieldLabel, graphAccessFlags, isPromptField, listItems, mergeForDiff, mountSeverity, mountText, nodeDecoration, serviceFlags } from "./proposalDiff.ts";

const node = (id: string, title = id, extra: Record<string, unknown> = {}) => ({
  id, title, prompt: `prompt for ${id}`, input: { files: [] }, output: { files: [], summary: true as const }, ...extra,
});
const graph = (nodes: Graph["nodes"], edges: Graph["edges"] = []): Graph => ({
  name: "g", goal: "goal", version: 1,  nodes, edges,
});

describe("mergeForDiff", () => {
  const current = graph([node("a"), node("b"), node("c")], [{ from: "a", to: "b", label: "x" }, { from: "b", to: "c", label: "y" }]);
  const proposed = graph([node("a"), node("b", "B2"), node("d")], [{ from: "a", to: "d", label: "z" }]);

  it("lays out proposed plus removed nodes together", () => {
    const d = diffGraph(current, proposed);
    const m = mergeForDiff(current, proposed, d);
    expect(m.nodes.map((n) => n.id)).toEqual(["a", "b", "d", "c"]);
    expect(m.edges).toEqual([{ from: "a", to: "d", label: "z" }, { from: "a", to: "b", label: "x" }, { from: "b", to: "c", label: "y" }]);
    expect(m.goal).toBe("goal");
  });

  it("keeps removed node details from the current graph", () => {
    const d = diffGraph(current, proposed);
    expect(mergeForDiff(current, proposed, d).nodes.find((n) => n.id === "c")?.title).toBe("c");
  });

  it("preserves the loop classification for a removed route from a former condition", () => {
    const back = { from: "c", to: "a", label: "", route: "again" };
    const forward = { from: "a", to: "c", label: "" };
    const before = graph([node("a"), node("c", "Gate", { kind: "condition" })], [forward, back]);
    const after = graph([node("a"), node("c")], [forward]);
    expect(diffBackEdges(before, after, mergeForDiff(before, after, diffGraph(before, after)))).toEqual([back]);
  });

  it("works with an empty current graph", () => {
    const empty = graph([]);
    expect(mergeForDiff(empty, proposed, diffGraph(empty, proposed)).nodes).toHaveLength(3);
  });

  it("keeps removed edges of unchanged nodes", () => {
    const d = diffGraph(current, graph([node("a"), node("b"), node("c")], []));
    const m = mergeForDiff(current, graph([node("a"), node("b"), node("c")], []), d);
    expect(m.edges).toHaveLength(2);
  });
});

describe("decorations", () => {
  const before = graph([node("a"), node("b"), node("c")]);
  const after = graph([node("a", "A"), node("b", "b", { skills: ["s"] }), node("d")]);

  it("tags added, removed, changed and unchanged nodes", () => {
    const ds = diffGraph(before, after).nodes;
    const index = new Map(ds.map((d) => [d.id, d]));
    expect(nodeDecoration(index.get("d")!)).toEqual({ status: "added", tag: "+ new", detail: "" });
    expect(nodeDecoration(index.get("c")!)).toEqual({ status: "removed", tag: "removed", detail: "" });
    expect(nodeDecoration(index.get("b")!)).toEqual({ status: "changed", tag: "changed", detail: "skills" });
    expect(nodeDecoration(index.get("a")!).status).toBe("changed");
    const un = diffGraph(before, before).nodes;
    expect(nodeDecoration(un[0]!)).toEqual({ status: "unchanged", tag: "", detail: "" });
  });

  it("reads edge statuses and formats counts", () => {
    const d = diffGraph(graph([node("a"), node("b")], [{ from: "a", to: "b", label: "old" }]),
      graph([node("a"), node("b"), node("c")], [{ from: "a", to: "b", label: "new" }, { from: "b", to: "c", label: "z" }]));
    const edges: EdgeDiff[] = d.edges;
    expect(edgeDiffStatus("a→b", edges)).toBe("changed");
    expect(edgeDiffStatus("b→c", edges)).toBe("added");
    expect(edgeDiffStatus("c→a", edges)).toBe("unchanged");
    expect(diffLegend(d)).toBe("+1 · 2 edges changed");
    expect(diffCountsText(d)).toBe("1 added · 2 edges changed");
    expect(diffCountsText(diffGraph(graph([node("a")], [{ from: "a", to: "a", label: "x" }]),
      graph([node("a", "A")], [{ from: "a", to: "a", label: "y" }])))).toBe("1 changed · 1 edge changed");
    const changed = diffGraph(graph([node("a")]), graph([node("a", "A")]));
    expect(diffCountsText(changed)).toBe("1 changed");
    expect(diffCountsText(diffGraph(graph([node("a")]), graph([])))).toBe("1 removed");
    expect(diffLegend(diffGraph(null, graph([node("a"), node("b")])))).toBe("+2");
    expect(diffCountsText(diffGraph(null, graph([node("a"), node("b")])))).toBe("new graph · 2 nodes");
    const routeOnly = diffGraph(graph([node("a"), node("b")], [{ from: "a", to: "b", label: "x", route: "pass" }]),
      graph([node("a"), node("b")], [{ from: "a", to: "b", label: "x", route: "fail" }]));
    expect(diffCountsText(routeOnly)).toBe("1 edge changed");
    expect(diffLegend(routeOnly)).toBe("1 edge changed");
    expect(diffLegend(diffGraph(before, before))).toBe("");
  });
});

describe("expandFieldChanges", () => {
  it("expands a check-only output change into a check subfield", () => {
    const before = { files: ["a.md"], summary: true };
    const out = expandFieldChanges([{ field: "output", before, after: { ...before, check: "echo ok" } }]);
    expect(out).toEqual([{ field: "check", before: undefined, after: "echo ok" }]);
    expect(fieldLabel("check")).toBe("Output check");
  });

  it("expands files/summary and keeps added-node output check", () => {
    const out = expandFieldChanges([{ field: "output", before: undefined, after: { files: ["b.md"], summary: false, check: "make test" } }]);
    expect(out.map((c) => c.field)).toEqual(["output", "check", "summary"]);
    expect(out.find((c) => c.field === "check")?.after).toBe("make test");
  });

  it("leaves non-io fields and already-expanded files changes alone", () => {
    expect(expandFieldChanges([{ field: "title", before: "a", after: "b" }])).toEqual([{ field: "title", before: "a", after: "b" }]);
    expect(expandFieldChanges([{ field: "output", before: ["a.md"], after: ["b.md"] }])).toEqual([{ field: "output", before: ["a.md"], after: ["b.md"] }]);
  });
});

describe("collapseUnchanged", () => {
  it("keeps short runs and folds long ones with context", () => {
    const lines = [
      { op: "same" as const, text: "a" }, { op: "del" as const, text: "old" }, { op: "add" as const, text: "new" },
      ...Array.from({ length: 8 }, (_, i) => ({ op: "same" as const, text: `s${i}` })),
      { op: "add" as const, text: "last" },
    ];
    const out = collapseUnchanged(lines, 2);
    expect(out[5]).toEqual({ op: "fold", text: "… 4 unchanged lines", count: 4 });
    expect(out.filter((l) => l.op === "same")).toHaveLength(5);
    expect(out.at(-1)).toEqual({ op: "add", text: "last" });
    expect(collapseUnchanged(lines, 4).some((l) => l.op === "fold")).toBe(false);
  });

  it("collapses a line diff of prompts", () => {
    const a = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
    const b = a.replace("line 5", "changed 5");
    expect(collapseUnchanged(lineDiff(a, b)).some((l) => l.op === "fold")).toBe(true);
  });
});

describe("value helpers", () => {
  it("compacts values and list items", () => {
    expect(compactValue(undefined)).toBe("—");
    expect(compactValue(["a", "b"])).toBe("a, b");
    expect(compactValue({ files: ["x"] })).toBe("x");
    expect(compactValue({})).toBe("(none)");
    expect(listItems({ files: ["a.md", "b.md"] })).toEqual(["a.md", "b.md"]);
    expect(listItems(undefined)).toEqual([]);
    expect(listItems(["s1", "s2"])).toEqual(["s1", "s2"]);
  });

  it("detects prompt fields", () => {
    expect(isPromptField({ field: "prompt", before: "a", after: "b" })).toBe(true);
    expect(isPromptField({ field: "route", before: "accept", after: "retry" })).toBe(false);
    expect(fieldLabel("condition")).toBe("Condition routes");
    expect(isPromptField({ field: "skills", before: [], after: ["s"] })).toBe(false);
    expect(fieldLabel("mounts")).toBe("Host mounts");
    expect(fieldLabel("isolation")).toBe("Isolation");
  });
});

describe("proposal access changes", () => {
  it("shows a new host-isolation change as a warning", () => {
    const d = diffGraph(graph([node("a")]), graph([node("a", "a", { isolation: "host" })]));
    const flags = graphAccessFlags(d);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ id: "a:isolation", kind: "isolation", severity: "warning" });
    expect(flags[0]!.text).toContain("host");
  });

  it("treats returning to container isolation as quiet", () => {
    const d = diffGraph(graph([node("a", "a", { isolation: "host" })]), graph([node("a")]));
    expect(graphAccessFlags(d)[0]!.severity).toBe("quiet");
  });

  it("shows mounts with path, mode and why, warning on rw", () => {
    const ro = { path: "~/docs", mode: "ro" as const, why: "needs docs for the answer" };
    const rw = { path: "/tmp/cache", mode: "rw" as const, why: "writes a build cache there" };
    const d = diffGraph(graph([node("a")]), graph([node("a", "a", { mounts: [ro, rw] })]));
    const flags = graphAccessFlags(d);
    expect(flags.map((f) => f.severity)).toEqual(["quiet", "warning"]);
    expect(flags[0]!.text).toContain("~/docs (ro)");
    expect(flags[0]!.text).toContain(ro.why);
    expect(flags[1]!.text).toContain("/tmp/cache (rw)");
    expect(flags[1]!.text).toContain(rw.why);
  });

  it("summarises removed/changed mounts", () => {
    const d = diffGraph(
      graph([node("a", "a", { mounts: [{ path: "/x", mode: "ro", why: "old reason text" }] })]),
      graph([node("a", "a", { mounts: [{ path: "/x", mode: "rw", why: "new reason text" }] })]),
    );
    const flags = graphAccessFlags(d);
    expect(flags.map((f) => f.id)).toEqual(["a:mount:0"]);
    expect(flags[0]!.severity).toBe("warning");
    expect(flags[0]!.text).toContain("new reason text");
    const removed = diffGraph(graph([node("a", "a", { mounts: [{ path: "/gone", mode: "rw", why: "old thing" }] })]), graph([node("a")]));
    expect(graphAccessFlags(removed)[0]!.severity).toBe("warning");
    expect(accessFlags({ id: "x", mounts: [] })).toEqual([]);
  });

  it("words added mounts for host nodes vs container nodes", () => {
    const mount = { path: "/srv/data", mode: "rw" as const, why: "writes there" };
    const hostDiff = diffGraph(
      graph([node("a", "a", { isolation: "host" })]),
      graph([node("a", "a", { isolation: "host", mounts: [mount] })]),
    );
    expect(graphAccessFlags(hostDiff)[0]!.detail).toContain("mounted on this machine for this node");
    const containerDiff = diffGraph(graph([node("a")]), graph([node("a", "a", { mounts: [mount] })]));
    expect(graphAccessFlags(containerDiff)[0]!.detail).toContain("mounted into this node's container");
    const newlyHost = diffGraph(
      graph([node("a")]),
      graph([node("a", "a", { isolation: "host", mounts: [mount] })]),
    );
    const mountFlag = graphAccessFlags(newlyHost).find((f) => f.kind === "mount");
    expect(mountFlag!.detail).toContain("on this machine");
  });

  it("formats mount text and severity", () => {
    expect(mountSeverity({ status: "added", path: "/a", after: { mode: "ro", why: "x" } })).toBe("quiet");
    expect(mountSeverity({ status: "removed", path: "/a", before: { mode: "rw", why: "x" } })).toBe("warning");
    expect(mountText({ status: "added", path: "/a", after: { mode: "ro", why: "x" } })).toBe("+ /a (ro) — x");
  });
});

describe("service flags", () => {
  it("words added, changed and removed services with their seed file", () => {
    expect(serviceFlags(undefined, [{ kind: "postgres", seed: "db/seed.sql" }])[0]).toMatchObject({
      id: "service:postgres", kind: "service", severity: "warning", text: "+ postgres service (seed: db/seed.sql)",
    });
    expect(serviceFlags([{ kind: "redis" }], [])[0]!.text).toBe("− redis service");
    expect(serviceFlags([{ kind: "postgres", seed: "a.sql" }], [{ kind: "postgres", seed: "b.sql" }])[0]!.text)
      .toBe("~ postgres service (seed: b.sql)");
    expect(serviceFlags([{ kind: "redis" }], [{ kind: "redis" }])).toEqual([]);
  });

  it("includes service flags in the graph's access flags", () => {
    const before = graph([node("a")]);
    const after: Graph = { ...graph([node("a")]), services: [{ kind: "redis" }] };
    expect(graphAccessFlags(diffGraph(before, after))).toEqual([
      expect.objectContaining({ id: "service:redis", kind: "service", severity: "warning" }),
    ]);
  });
});
