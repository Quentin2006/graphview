import { describe, expect, it } from "vitest";
import type { Graph, GraphNode } from "../shared/types.ts";
import { LOOP_LABEL_MAX_WIDTH, edgeShape, edgeShapeStyle, loopChannelX, loopEdgePath, nodeShape, pathCapAngles, shapeHalfWidth, shapePath, shapeTextInset, type EdgeShape, type NodeShape } from "./shapes.ts";

const n = (extra: Partial<GraphNode> = {}): GraphNode => ({
  id: "x", title: "X", prompt: "", input: { files: [] }, output: { files: [], summary: true }, ...extra,
});

const W = 240, H = 60;

describe("node shapes", () => {
  it("assigns a distinct shape to each kind (agent is the rounded baseline)", () => {
    expect(nodeShape(n())).toBe("rounded");
    expect(nodeShape(n({ kind: "agent" }))).toBe("rounded");
    expect(nodeShape({ ...n(), kind: "command" } as unknown as GraphNode)).toBe("square"); // a legacy graph keeps drawing
    expect(nodeShape(n({ kind: "condition" }))).toBe("hexagon");
    expect(nodeShape(n({ kind: "join" }))).toBe("funnel");
    expect(nodeShape(n({ kind: "milestone" }))).toBe("flag");
    expect(nodeShape("condition")).toBe("hexagon");
    expect(new Set(["agent", "condition", "join", "milestone"].map((k) => nodeShape(k as NonNullable<GraphNode["kind"]>))).size).toBe(4);
  });

  it("every path is a closed outline with a top and bottom handle edge", () => {
    const shapes: NodeShape[] = ["rounded", "square", "hexagon", "funnel", "flag"];
    for (const shape of shapes) {
      const d = shapePath(shape, W, H);
      expect(d.startsWith("M")).toBe(true);
      expect(d.trim().endsWith("Z")).toBe(true);
      expect(d).not.toMatch(/NaN|undefined/);
      // Handles sit at (W/2, 0) and (W/2, H). Each shape's top and bottom
      // are straight horizontal spans; check their x range covers the centre.
      const top = d.match(/M([\d.]+),0 H([\d.]+)/)!;
      expect(Number(top[1])).toBeLessThan(W / 2);
      expect(Number(top[2])).toBeGreaterThan(W / 2);
      const bottom = d.match(/(?:V|([\d.]+),)60 H([\d.]+)/)!;
      // The bottom edge spans across the centre, in either direction.
      expect(bottom[2]).toBeDefined();
      const from = bottom[1] === undefined ? W : Number(bottom[1]);
      expect(Math.min(from, Number(bottom[2]))).toBeLessThan(W / 2);
      expect(Math.max(from, Number(bottom[2]))).toBeGreaterThan(W / 2);
    }
  });

  it("legacy kinds keep a sharp rectangle", () => {
    const d = shapePath("square", W, H);
    expect(d).toMatch(/^M2,0 H238 Q240,0 240,2 /);
    expect(d).not.toContain("M10,0");
    expect(shapePath("rounded", W, H)).toMatch(/^M10,0 /);
  });

  it("condition is a horizontally pointed hexagon with side padding", () => {
    const d = shapePath("hexagon", W, H);
    expect(d).toContain("L240,"); // right point
    expect(d).toContain("L0,"); // left point
    expect(d).toContain(" V"); // short vertical wall at each point
    // Widest at mid-height, tapered at top/bottom; text needs more inset than a plain card.
    expect(shapeHalfWidth("hexagon", W, H, H / 2)).toBeGreaterThan(shapeHalfWidth("hexagon", W, H, 0));
    expect(shapeHalfWidth("hexagon", W, H, 0)).toBeGreaterThan(60);
    expect(shapeTextInset("hexagon")).toBeGreaterThanOrEqual(24);
  });

  it("join narrows toward the bottom and still has a flat bottom edge", () => {
    const top = shapeHalfWidth("funnel", W, H, 0);
    const bottom = shapeHalfWidth("funnel", W, H, H);
    expect(top).toBe(120);
    expect(bottom).toBeLessThan(top);
    expect(bottom).toBeGreaterThan(60); // title still fits inside the narrower bottom edge
    const d = shapePath("funnel", W, H);
    expect(d).toBe("M0,0 H240 L211.2,60 H28.8 Z"); // edges meet the top and bottom centres
    expect(shapeTextInset("funnel")).toBeGreaterThan(0);
  });

  it("milestone has a swallowtail notch cut into its right edge", () => {
    const d = shapePath("flag", W, H);
    expect(d).toContain("V9.6 L219.6,30 L240,50.4"); // V cut at the right
    expect(d.match(/M/g)).toHaveLength(1); // a single closed path, not a stray line
    expect(shapeTextInset("flag")).toBeGreaterThan(0);
    expect(shapeHalfWidth("flag", W, H, H / 2)).toBeLessThan(W / 2);
    expect(shapeHalfWidth("flag", W, H, 0)).toBe(W / 2);
  });

  it("text insets clear the narrowest point of every shaped outline", () => {
    // The canvas uses these exact numbers for --card-inset; the layout uses
    // them to reserve wrap lines. Both must stay inside the drawn outline.
    for (const shape of ["hexagon", "funnel", "flag"] as NodeShape[]) {
      for (const y of [0, H / 4, H / 2, (3 * H) / 4, H]) {
        expect(W / 2 - shapeTextInset(shape)).toBeLessThan(shapeHalfWidth(shape, W, H, y));
      }
    }
    expect(shapeTextInset("funnel")).toBeGreaterThanOrEqual(W * 0.12);
    expect(shapeTextInset("flag")).toBeGreaterThanOrEqual(Math.min(W * 0.16, 100 * 0.34));
  });

  it("requires no extra inset for the two rectangular kinds", () => {
    expect(shapeTextInset("rounded")).toBe(0);
    expect(shapeTextInset("square")).toBe(0);
    expect(shapeHalfWidth("square", W, H, H / 2)).toBe(120);
  });
});

const graph: Graph = {
  name: "edges", goal: "", version: 1, 
  nodes: [
    n({ id: "a" }), n({ id: "j", kind: "join", join: { mode: "merge-all" } }),
    n({ id: "m", kind: "milestone" }), n({ id: "c", kind: "condition", condition: { routes: [{ name: "ok", description: "fine" }] } }),
  ],
  edges: [],
};

describe("edge shapes", () => {
  it("classifies edge types from the graph with fork > route > join > milestone > plain priority", () => {
    expect(edgeShape({ from: "a", to: "a", label: "" }, graph)).toBe("plain");
    expect(edgeShape({ from: "a", to: "j", label: "" }, graph)).toBe("join");
    expect(edgeShape({ from: "a", to: "m", label: "" }, graph)).toBe("milestone");
    expect(edgeShape({ from: "c", to: "j", label: "", route: "ok" }, graph)).toBe("route");
    expect(edgeShape({ from: "c", to: "m", label: "", route: "ok", fork: true }, graph)).toBe("fork");
    expect(edgeShape({ from: "a", to: "j", label: "", fork: true }, graph)).toBe("fork");
    expect(edgeShape({ from: "a", to: "missing", label: "" }, graph)).toBe("plain");
    expect(edgeShape({ from: "a", to: "m", label: "", fork: false }, graph)).toBe("milestone");
  });

  it("routes a loop out the source right side, up the channel, into the target right side", () => {
    const edge = { from: "c", to: "a", label: "", route: "retry" };
    expect(edgeShape(edge, graph)).toBe("route");
    expect(edgeShape(edge, graph, true)).toBe("loop");
    expect(edgeShapeStyle("loop").endCap).toBe("arrow");
    // Right-side points: source (240,270), target (240,130), channel x=320.
    const [path, x, y] = loopEdgePath(240, 270, 240, 130, 320);
    expect(path).toMatch(/^M 240,270 H 306 Q 320,270 320,256 V 144 Q 320,130 306,130 L 240,130$/);
    expect([x, y]).toEqual([320, 200]); // label at channel midpoint
    // Channel sits clear of the rightmost card and steps per loop.
    expect(loopChannelX(500, 0)).toBe(500 + LOOP_LABEL_MAX_WIDTH / 2 + 12);
    expect(loopChannelX(500, 2)).toBe(500 + LOOP_LABEL_MAX_WIDTH / 2 + 12 + 2 * (LOOP_LABEL_MAX_WIDTH + 12));
    // Entry is horizontal from the right, never the target's top handle.
    expect(path.endsWith("L 240,130")).toBe(true);
    expect(path).not.toContain("V 130");
  });

  it("steps loop channels by the widest label so same-y loop labels never overlap", () => {
    // .elabel is 11px monospace (~6.6px/char) capped at LOOP_LABEL_MAX_WIDTH;
    // labels are centred on their channel, so intervals must be disjoint.
    const widthOf = (label: string) => Math.min(LOOP_LABEL_MAX_WIDTH, label.length * 6.6 + 12);
    const labels = ["↶ ok · 0 passes", "↶ again · 0 passes", "↶ a-very-long-route-name · 12 passes"];
    const spans = labels.map((label, i) => {
      const cx = loopChannelX(500, i), half = widthOf(label) / 2;
      return [cx - half, cx + half] as const;
    });
    for (let i = 1; i < spans.length; i++) expect(spans[i]![0]).toBeGreaterThan(spans[i - 1]![1]);
    // Even two widest-possible (clamped) labels clear each other and the card edge.
    expect(loopChannelX(500, 1) - LOOP_LABEL_MAX_WIDTH / 2).toBeGreaterThan(loopChannelX(500, 0) + LOOP_LABEL_MAX_WIDTH / 2);
    expect(loopChannelX(500, 0) - LOOP_LABEL_MAX_WIDTH / 2).toBeGreaterThan(500);
  });

  it("derives cap angles from the path tangents, not the straight source-to-target line", () => {
    // Route-edge bezier from a bottom handle: leaves straight down and enters
    // straight down, even though the handles sit diagonally (straight line: 45°).
    const right = pathCapAngles("M100,100 C100,200 300,200 300,300", 100, 100, 300, 300);
    expect(right.startAngle).toBeCloseTo(90);
    expect(right.endAngle).toBeCloseTo(90);
    const left = pathCapAngles("M300,100 C300,200 100,200 100,300", 300, 100, 100, 300);
    expect(left.startAngle).toBeCloseTo(90);
    expect(left.endAngle).toBeCloseTo(90);
    // Unparseable or degenerate paths fall back to the straight line (45° here).
    expect(pathCapAngles("", 100, 100, 300, 300)).toEqual({ startAngle: 45, endAngle: 45 });
    expect(pathCapAngles("M100,100 C100,100 300,200 300,300", 100, 100, 300, 300).startAngle).toBe(45);
  });

  it("assigns distinct path geometry and caps to every shape", () => {
    const styles = (["plain", "fork", "route", "join", "milestone"] as EdgeShape[]).map(edgeShapeStyle);
    expect(styles.map((s) => s.path)).toEqual(["bezier", "smooth-step", "bezier", "bezier", "bezier"]);
    expect(styles.map((s) => [s.startCap, s.endCap])).toEqual([
      ["none", "arrow"],
      ["fork", "arrow"],
      ["diamond", "open-chevron"],
      ["none", "merge-dot"],
      ["none", "tick"],
    ]);
    expect(new Set(styles.map((s) => s.endCap)).size).toBe(4);
  });
});
