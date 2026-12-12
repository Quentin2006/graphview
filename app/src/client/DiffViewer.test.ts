// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiffViewer } from "./DiffViewer.tsx";
import { LARGE_FILE_LINES } from "./fileDiff.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts",
  "@@ -1,2 +1,2 @@", " keep", "-old", "+new",
  "diff --git a/src/b.ts b/src/b.ts", "--- a/src/b.ts", "+++ b/src/b.ts",
  "@@ -5 +5 @@", "-bye", "+hi",
  "diff --git a/img.png b/img.png", "Binary files a/img.png and b/img.png differ",
].join("\n") + "\n";

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null; container?.remove(); container = null;
  vi.unstubAllGlobals();
});

const render = async (el: React.ReactElement) => { await act(async () => { root!.render(el); }); };
const buttons = (label?: string) => [...container!.querySelectorAll("button")].filter((b) => !label || b.textContent?.includes(label));
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); };

describe("DiffViewer", () => {
  it("shows the file tree with counts, unified lines, and the binary placeholder", async () => {
    await render(createElement(DiffViewer, { diff: DIFF, truncated: true }));
    expect(container!.textContent).toContain("src/a.ts");
    expect(container!.textContent).toContain("+1");
    expect(container!.textContent).toContain("Binary file — no preview available.");
    expect(container!.textContent).toContain("Full diff truncated");
    expect(container!.querySelector(".dv-row2")).toBeNull();
  });

  it("toggles to side-by-side and collapses a file", async () => {
    await render(createElement(DiffViewer, { diff: DIFF }));
    await click(buttons("Side-by-side")[0]);
    expect(container!.querySelectorAll(".dv-row2").length).toBeGreaterThan(0);
    await click(buttons("src/a.ts")[0]);
    expect(container!.textContent).not.toContain("keep");
    expect(container!.textContent).toContain("src/b.ts");
  });

  it("calls back with the raw line index and anchor in both modes (D4 compatibility)", async () => {
    const onLineComment = vi.fn();
    await render(createElement(DiffViewer, { diff: DIFF, onLineComment }));
    await click(container!.querySelectorAll(".dv-cell.commentable")[1]); // "-old" row
    expect(onLineComment).toHaveBeenCalledWith(5, expect.objectContaining({ file: "src/a.ts", oldLine: 2, newLine: null }));
    await click(buttons("Side-by-side")[0]);
    onLineComment.mockClear();
    const cells = [...container!.querySelectorAll(".dv-cell.commentable")];
    await click(cells.find((c) => c.textContent?.includes("new"))!);
    expect(onLineComment).toHaveBeenCalledWith(6, expect.objectContaining({ file: "src/a.ts", newLine: 2, oldLine: null }));
  });

  it("guards large files behind load-anyway", async () => {
    const body = Array.from({ length: LARGE_FILE_LINES + 1 }, (_, i) => `+l${i}`).join("\n");
    const big = `diff --git a/big.ts b/big.ts\n--- a/big.ts\n+++ b/big.ts\n@@ -0,0 +1,${LARGE_FILE_LINES + 1} @@\n${body}`;
    await render(createElement(DiffViewer, { diff: big }));
    expect(container!.textContent).toContain("Load anyway");
    expect(container!.textContent).not.toContain("l500");
    await click(buttons("Load anyway")[0]);
    expect(container!.textContent).toContain("l500");
  });

  it("navigates files with j and hunks with n from the keyboard", async () => {
    await render(createElement(DiffViewer, { diff: DIFF }));
    const viewer = container!.querySelector(".dv")!;
    await act(async () => { viewer.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })); });
    expect(document.activeElement?.textContent).toContain("src/b.ts");
    await act(async () => { viewer.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(document.activeElement?.className).toContain("dv-hunkhead");
  });

  it("forces unified mode and disables side-by-side on mobile widths", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: true, media: q, addEventListener() {}, removeEventListener() {} }));
    await render(createElement(DiffViewer, { diff: DIFF }));
    const split = buttons("Side-by-side")[0] as HTMLButtonElement;
    expect(split.disabled).toBe(true);
    expect(container!.querySelector(".dv-row2")).toBeNull();
  });
});
