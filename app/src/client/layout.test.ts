import { describe, expect, it } from "vitest";
import type { Graph } from "../shared/types.ts";
import { NODE_GAP_X, NODE_H, NODE_W, ROW_GAP, edgeLabelAnchor, estimateNodeHeight, laneRootIds, layoutGraph, makeRectIndex, stableLayout } from "./layout.ts";
import { LOOP_LABEL_MAX_WIDTH, loopChannelX } from "./shapes.ts";

const node = (id: string, title: string) => ({
  id, title, prompt: "", input: { files: [] }, output: { files: [], summary: true as const },
});

describe("layout", () => {
  it("long titles are clamped to the card's two title lines", () => {
    expect(estimateNodeHeight("Short")).toBe(NODE_H);
    const twoLines = estimateNodeHeight("first line\nsecond line");
    expect(twoLines).toBeGreaterThan(NODE_H);
    expect(estimateNodeHeight("A very long node title that needs to wrap over several lines of the card".repeat(2)))
      .toBe(twoLines);
    expect(estimateNodeHeight("x".repeat(400))).toBe(twoLines);
  });

  it("cards with a detail line reserve room for it", () => {
    expect(estimateNodeHeight("Test", true)).toBe(estimateNodeHeight("Test") + 15);
    const graph: Graph = {
      name: "single", goal: "", version: 1,
      nodes: [node("a", "Test")],
      edges: [],
    };
    const pos = layoutGraph(graph);
    expect(pos.a!.y).toBe(20);
  });

  it("shaped cards wrap sooner because their text column is narrower", () => {
    // 22 chars fits the rounded card's column but not the hexagon's 32px inset.
    const title = "abcdefghijklmnopqrstuv";
    const shaped = { ...node("c", title), kind: "condition" as const, condition: { routes: [] } };
    expect(estimateNodeHeight(title)).toBe(NODE_H);
    expect(estimateNodeHeight(title, false, shaped)).toBeGreaterThan(NODE_H);
    // 20 chars fits the hexagon's 32px inset (17 chars would if 12px were added too).
    expect(estimateNodeHeight("x".repeat(20), false, shaped)).toBe(NODE_H);
    expect(estimateNodeHeight("Short", false, shaped)).toBe(NODE_H);
  });

  it("condition cards reserve a line for route names without changing width", () => {
    const graph: Graph = {
      name: "cond", goal: "", version: 1, 
      nodes: [node("check", "Check")].map((n) => ({ ...n, kind: "condition" as const,
        condition: { routes: [{ name: "pass", description: "p" }, { name: "fail", description: "f" }] } })),
      edges: [],
    };
    expect(estimateNodeHeight("Check", true)).toBe(estimateNodeHeight("Check") + 15);
    const pos = layoutGraph(graph);
    expect(pos.check!.y).toBe(20);
    expect(NODE_W).toBe(240); // card width never changes for conditions
  });

  it("reserves detail rows that the canvas adds for branches and diff fields", () => {
    const title = "A card title long enough that the extra detail row pushes it into the next row";
    const graph: Graph = {
      name: "details", goal: "", version: 1, 
      nodes: [node("a", title), node("b", "B")],
      edges: [{ from: "a", to: "b", label: "x" }],
    };
    const plain = layoutGraph(graph);
    const withDetail = layoutGraph(graph, new Map([["a", 2]]));
    expect(withDetail.b!.y).toBeGreaterThanOrEqual(
      plain.a!.y + estimateNodeHeight(title, 2));
  });

  it("ignores a route back-edge for row depth and horizontal ordering", () => {
    const graph: Graph = {
      name: "loop", goal: "", version: 1,
      nodes: [node("draft", "Draft"), { ...node("gate", "Route"), kind: "condition",
        condition: { routes: [{ name: "retry", description: "Iterate" }, { name: "ok", description: "Exit" }] } }, node("done", "Finish")],
      edges: [{ from: "draft", to: "gate", label: "" }, { from: "gate", to: "done", label: "", route: "ok" }],
    };
    const withBackEdge = { ...graph, edges: [...graph.edges, { from: "gate", to: "draft", label: "", route: "retry" }] };
    const pos = layoutGraph(withBackEdge);
    expect(pos).toEqual(layoutGraph(graph));
    expect(pos.draft!.y).toBeLessThan(pos.gate!.y);
    expect(pos.gate!.y).toBeLessThan(pos.done!.y);
  });

  it("prefers proposed edges when a removed edge would make an overlay cyclic", () => {
    const union: Graph = { name: "overlay", goal: "", version: 1, nodes: [node("a", "A"), node("b", "B")],
      edges: [{ from: "b", to: "a", label: "" }, { from: "a", to: "b", label: "" }] };
    const pos = layoutGraph(union);
    expect(pos.b!.y).toBeLessThan(pos.a!.y);
  });

  it("rows do not overlap vertically", () => {
    const long = "Implement the whole authentication flow including sessions, refresh tokens and logout";
    const graph: Graph = {
      name: "t", goal: "", version: 1, 
      nodes: [node("a", long), node("b", "B"), node("c", long), node("d", "D")],
      edges: [
        { from: "a", to: "c", label: "x" }, { from: "b", to: "c", label: "y" }, { from: "c", to: "d", label: "z" },
      ],
    };
    const pos = layoutGraph(graph);
    const h = (id: string) => estimateNodeHeight(graph.nodes.find((n) => n.id === id)!.title);
    expect(pos.c!.y).toBeGreaterThanOrEqual(pos.a!.y + h("a"));
    expect(pos.d!.y).toBeGreaterThanOrEqual(pos.c!.y + h("c"));
    expect(Math.abs(pos.a!.x - pos.b!.x)).toBeGreaterThanOrEqual(NODE_W);
  });

  it("loop channels sit beyond the right edge, stepping by the widest label per extra loop", () => {
    expect(loopChannelX(1000, 0)).toBeGreaterThan(1000);
    expect(loopChannelX(1000, 1) - loopChannelX(1000, 0)).toBeGreaterThanOrEqual(LOOP_LABEL_MAX_WIDTH);
  });

  it("label anchor samples t=0.35/0.5/0.65 and dodges a blocking card", () => {
    // Vertical corridor x=120 from y=56 to y=200 with a card across the middle.
    const rects = [
      { x: 0, y: 0, w: 240, h: 56 },
      { x: 0, y: 92, w: 240, h: 48 },
      { x: 0, y: 200, w: 240, h: 56 },
    ];
    const anchor = edgeLabelAnchor(120, 56, 120, 200, rects);
    // Midpoint (t=0.5, y=128) is inside the blocking card; t=0.65 clears below it.
    expect(anchor.x).toBe(120);
    expect(anchor.y).toBeGreaterThan(128);
    expect(anchor.y).toBeLessThan(200);
    // Without the blocker the midpoint wins (ties prefer t=0.5).
    const clear = edgeLabelAnchor(120, 56, 120, 200, [rects[0]!, rects[2]!]);
    expect(clear).toEqual({ x: 120, y: 128 });
  });

  it("lane roots are the first node per workspace in topo order, cycle fallback included", () => {
    const nodes = [node("a", "A"), node("b", "B"), node("c", "C"), node("d", "D")];
    const edges = [
      { from: "a", to: "b", label: "" }, { from: "b", to: "c", label: "" }, { from: "a", to: "d", label: "" },
    ];
    expect([...laneRootIds(nodes, edges, new Set(), { b: "x", c: "x", d: "y" })].sort()).toEqual(["b", "d"]);
    // A loop edge does not demote b from its lane root.
    const loop = { from: "c", to: "b", label: "", route: "retry" };
    expect([...laneRootIds(nodes, [...edges, loop], new Set([loop]), { b: "x", c: "x", d: "y" })].sort()).toEqual(["b", "d"]);
    // Fully cyclic overlay: declaration order is the fallback topo order.
    const cyc = [node("p", "P"), node("q", "Q")];
    const cycEdges = [{ from: "p", to: "q", label: "" }, { from: "q", to: "p", label: "" }];
    expect([...laneRootIds(cyc, cycEdges, new Set(), { p: "wp", q: "wq" })].sort()).toEqual(["p", "q"]);
  });

  it("grid-indexed label anchors match the brute-force scan exactly", () => {
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const rects = Array.from({ length: 300 }, () => ({
      x: Math.floor(rand() * 2000 - 500), y: Math.floor(rand() * 2000 - 500),
      w: 40 + Math.floor(rand() * 260), h: 20 + Math.floor(rand() * 100),
    }));
    const index = makeRectIndex(rects);
    for (let i = 0; i < 200; i++) {
      const sx = rand() * 1600 - 300, sy = rand() * 1600 - 300, tx = rand() * 1600 - 300, ty = rand() * 1600 - 300;
      expect(edgeLabelAnchor(sx, sy, tx, ty, index)).toEqual(edgeLabelAnchor(sx, sy, tx, ty, rects));
    }
    expect(edgeLabelAnchor(0, 0, 100, 200, makeRectIndex([]))).toEqual({ x: 50, y: 100 });
  });

  it("orders a row by parent centroid, not declaration order", () => {
    const graph: Graph = {
      name: "cross", goal: "", version: 1,
      nodes: [node("a", "A"), node("b", "B"), node("c", "C"), node("d", "D")],
      edges: [
        { from: "b", to: "c", label: "" }, { from: "a", to: "d", label: "" },
      ],
    };
    const pos = layoutGraph(graph);
    // c hangs off b, d off a (dagre's root order is its own): the row follows
    // its parents, whichever root dagre placed on the left.
    expect(pos.d!.x < pos.c!.x).toBe(pos.a!.x < pos.b!.x);
    expect(Math.abs(pos.c!.x - pos.d!.x)).toBeGreaterThanOrEqual(NODE_W);
    expect(pos.c!.y).toBe(pos.d!.y);
  });

  it("lays out a 6000-node chain without overflowing the stack", () => {
    const n = 6000;
    const graph: Graph = {
      name: "chain", goal: "", version: 1,
      nodes: Array.from({ length: n }, (_, i) => node(`n${i}`, `Node ${i}`)),
      edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}`, label: "" })),
    };
    const pos = layoutGraph(graph);
    expect(Object.keys(pos)).toHaveLength(n);
    expect(pos.n0!.y).toBeLessThan(pos[`n${n - 1}`]!.y);
    expect(pos[`n${n - 1}`]!.y - pos.n0!.y).toBeGreaterThanOrEqual((n - 1) * (NODE_H + ROW_GAP));
  });

  it("lays out several nodes in one row past the dagre cap", () => {
    const n = 1501; // just past MAX_DAGRE_NODES
    const graph: Graph = {
      name: "wide", goal: "", version: 1,
      nodes: Array.from({ length: n }, (_, i) => node(`n${i}`, `Node ${i}`)),
      // n0..n1498 form a chain; n1499 and n1500 are extra roots in the first row.
      edges: Array.from({ length: n - 3 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}`, label: "" })),
    };
    const pos = layoutGraph(graph);
    expect(pos.n1499!.y).toBe(pos.n0!.y);
    expect(pos.n1500!.y).toBe(pos.n0!.y);
    expect(Math.abs(pos.n1499!.x - pos.n0!.x)).toBeGreaterThanOrEqual(NODE_W + NODE_GAP_X);
    expect(Math.abs(pos.n1500!.x - pos.n1499!.x)).toBeGreaterThanOrEqual(NODE_W + NODE_GAP_X);
  });

  it("longest-path lower bound: a prep node never rises beside its own parent", () => {
    // prep-sauce has two parents (plan rank 0, chop rank 1), so its rank is
    // forced to 2 — a full row below prep-dough (rank 1). Pulling it to rank 1
    // would seat it beside chop, its parent. Ordering fixes crossings, not this.
    const graph: Graph = {
      name: "recipe", goal: "", version: 1,
      nodes: [node("plan", "Plan"), node("chop", "Chop"), node("prep-dough", "Prep dough"), node("prep-sauce", "Prep sauce"), node("cook", "Cook")],
      edges: [
        { from: "plan", to: "chop", label: "" },
        { from: "plan", to: "prep-dough", label: "" },
        { from: "plan", to: "prep-sauce", label: "" },
        { from: "chop", to: "prep-sauce", label: "" },
        { from: "prep-dough", to: "cook", label: "" },
        { from: "prep-sauce", to: "cook", label: "" },
      ],
    };
    const pos = layoutGraph(graph);
    expect(pos["prep-dough"]!.y).toBeLessThan(pos["prep-sauce"]!.y);
    expect(pos["prep-sauce"]!.y).toBeGreaterThan(pos.chop!.y);
    expect(pos.cook!.y).toBeGreaterThan(pos["prep-sauce"]!.y);
  });

  describe("stableLayout", () => {
    const graph = (ids: string[], edges: Graph["edges"]): Graph => ({
      name: "stable", goal: "", version: 1, nodes: ids.map((id) => node(id, id)), edges,
    });

    it("keeps existing positions when a node is added", () => {
      const before = graph(["a", "b"], [{ from: "a", to: "b", label: "" }]);
      const previous = layoutGraph(before);
      const after = graph(["a", "b", "c"], [{ from: "a", to: "b", label: "" }, { from: "b", to: "c", label: "" }]);
      const stable = stableLayout(layoutGraph(after), previous, after);
      expect(stable.a).toEqual(previous.a);
      expect(stable.b).toEqual(previous.b);
      expect(stable.c!.y).toBeGreaterThan(stable.b!.y);
      expect(stable.c!.x).toBe(stable.b!.x);
    });

    it("keeps remaining positions when a node is removed", () => {
      const before = graph(["a", "b", "c"], [{ from: "a", to: "b", label: "" }, { from: "b", to: "c", label: "" }]);
      const previous = layoutGraph(before);
      const after = graph(["a", "b"], [{ from: "a", to: "b", label: "" }]);
      const stable = stableLayout(layoutGraph(after), previous, after);
      expect(stable).toEqual({ a: previous.a, b: previous.b });
    });

    it("slots a new child below its parent's dragged position, not its layout position", () => {
      const before = graph(["a", "b"], [{ from: "a", to: "b", label: "" }]);
      const previous = layoutGraph(before);
      const draggedB = { x: previous.b!.x + 1000, y: previous.b!.y + 500 };
      const after = graph(["a", "b", "c"], [{ from: "a", to: "b", label: "" }, { from: "b", to: "c", label: "" }]);
      const stable = stableLayout(layoutGraph(after), { ...previous, b: draggedB }, after);
      expect(stable.c!.x).toBe(draggedB.x);
      expect(stable.c!.y).toBe(draggedB.y + estimateNodeHeight("b") + ROW_GAP);
    });

    it("slides a new node clear of a dragged card sitting at its candidate spot", () => {
      const before = graph(["a", "b", "d"], [{ from: "a", to: "b", label: "" }]);
      const previous = layoutGraph(before);
      const draggedB = { x: previous.b!.x, y: previous.b!.y + 500 };
      const draggedD = { x: draggedB.x, y: draggedB.y + estimateNodeHeight("b") + ROW_GAP };
      const after = graph(["a", "b", "c", "d"], [{ from: "a", to: "b", label: "" }, { from: "b", to: "c", label: "" }]);
      const stable = stableLayout(layoutGraph(after), { ...previous, b: draggedB, d: draggedD }, after);
      expect(stable.d).toEqual(draggedD);
      expect(stable.c!.x).toBe(draggedB.x);
      expect(stable.c!.y).toBeGreaterThanOrEqual(draggedD.y + estimateNodeHeight("d"));
    });

    it("slides a colliding new node clear of an existing card", () => {
      const before = graph(["a"], []);
      const previous = layoutGraph(before);
      const after = graph(["a", "b"], []);
      const stable = stableLayout({ a: previous.a!, b: { ...previous.a! } }, previous, after);
      expect(stable.b!.y).toBeGreaterThanOrEqual(stable.a!.y + estimateNodeHeight("a"));
    });
  });
});
