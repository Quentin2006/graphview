import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Edge labels live inside the zoomed viewport, so their CSS px are flow px. Evaluate the
// .elabel font-size at a given zoom to check the size the user actually sees.
function evalFontSize(expr: string, zoom: number): number {
  const s = expr.trim();
  if (/^var\(--rf-zoom(?:,\s*[\d.]+)?\)$/.test(s)) return zoom;
  const px = s.match(/^([\d.]+)px$/);
  if (px) return Number(px[1]);
  const slash = topLevelIndex(s, "/");
  if (slash >= 0) return evalFontSize(s.slice(0, slash), zoom) / evalFontSize(s.slice(slash + 1), zoom);
  const fn = s.match(/^(clamp|calc)\(/);
  if (fn && s.endsWith(")")) {
    const inner = s.slice(fn[0].length, -1);
    if (fn[1] === "calc") return evalFontSize(inner, zoom);
    const args = splitArgs(inner).map((a) => evalFontSize(a, zoom));
    return Math.min(Math.max(args[0]!, args[1]!), args[2]!);
  }
  throw new Error(`unsupported CSS value: ${s}`);
}

function topLevelIndex(s: string, char: string): number {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth--;
    else if (s[i] === char && depth === 0) return i;
  }
  return -1;
}

function splitArgs(s: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth--;
    else if (s[i] === "," && depth === 0) {
      args.push(s.slice(start, i));
      start = i + 1;
    }
  }
  args.push(s.slice(start));
  return args;
}

describe("Q-29 canvas render cost", () => {
  const canvas = readFileSync(new URL("./Canvas.tsx", import.meta.url), "utf8");
  it("lane roots come from the memoized Set-backed helper, not an includes scan", () => {
    expect(canvas).toContain("laneRootIds(shown.nodes, shown.edges, loopIndices");
    expect(canvas).not.toContain("topo.includes");
  });
  it("dagre layout keys on structural detail rows, not the live status word", () => {
    expect(canvas).toContain("const layoutDetailRows");
    expect(canvas).toContain("[shown, layoutDetailKey, loopIndices, layoutKey, inDiff]");
    expect(canvas).not.toContain("[shown, detailKey, loopIndices]");
  });
  it("edge anchors are computed from a memoized rect index, not rescanned per render", () => {
    expect(canvas).toContain("makeRectIndex(rects)");
    expect(canvas).toContain("labelAnchors");
    expect(canvas).not.toContain("rects);"); // no edgeLabelAnchor(..., all rects) call site left in Canvas
  });
  it("labels node budget tags by level, since cost limits can drive them too", () => {
    expect(canvas).toContain('budget === "warn" ? "budget" : "budget stop"');
    expect(canvas).not.toContain('"token budget"');
    expect(canvas).not.toContain('"token stop"');
  });
});

describe("canvas find review fixes", () => {
  const canvas = readFileSync(new URL("./Canvas.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./canvas.css", import.meta.url), "utf8");
  const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

  it("find box drops below the diff-mode toggle instead of covering it", () => {
    expect(canvas).toContain('diff && onModeChange ? " below-diff-bar" : ""');
    const top = Number(css.match(/\.canvas-find\.below-diff-bar\s*\{\s*top:\s*(\d+)px/)?.[1]);
    const diffTop = Number(css.match(/\.diff-bar\s*\{[^}]*?top:\s*(\d+)px/)?.[1]);
    expect(top).toBeGreaterThan(diffTop + 40); // clear of the toggle row (incl. tall mobile buttons)
  });

  it("incremental layout places new nodes against drag overrides, keeping pure positions for reset", () => {
    expect(canvas).toContain("stableLayout(next, { ...prev.positions, ...effectiveOverrides }, shown, layoutDetailRows)");
    expect(canvas).toContain("settled[id] = { ...prev.positions[id]! }");
  });

  it("shortcuts reference lists Cmd/Ctrl+F find in the Canvas group", () => {
    expect(app).toContain('["⌘/Ctrl+F", "Find node (canvas focused); Esc closes"]');
  });
});

describe("edge label sizing", () => {
  it("keeps the screen-space font size within 9-13px at every zoom", () => {
    const css = readFileSync(new URL("./canvas.css", import.meta.url), "utf8");
    const decl = css.match(/\.elabel\s*\{[^}]*?font-size:\s*([^;]+);/)?.[1];
    expect(decl).toBeDefined();
    const sizes = [0.1, 0.5, 0.85, 1, 1.5, 2].map((zoom) => zoom * evalFontSize(decl!, zoom));
    for (const size of sizes) {
      expect(size).toBeGreaterThanOrEqual(9);
      expect(size).toBeLessThanOrEqual(13);
    }
    // Constant across zoom, not just inside the clamp range.
    for (const size of sizes) expect(size).toBeCloseTo(sizes[3]!, 5);
  });
});
