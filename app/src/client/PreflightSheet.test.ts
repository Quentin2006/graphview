import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PreflightSheet } from "./PreflightSheet.tsx";
import { preflightBlocksStart, type PreflightResult } from "../shared/preflight.ts";

const warnOnly: PreflightResult = {
  ok: true,
  items: [
    { id: "git-dirty", label: "Working tree", status: "warn", detail: "2 uncommitted file(s)", fix: "Commit or stash them first" },
    { id: "container", label: "Container runtime", status: "pass", detail: "podman available" },
  ],
};
const withFail: PreflightResult = {
  ok: false,
  items: [...warnOnly.items, { id: "git-merge", label: "Merge state", status: "fail", detail: "a merge is in progress", fix: "git merge --abort" }],
};

const noop = () => {};

describe("PreflightSheet", () => {
  it("shows each item with its fix and offers Start anyway for warn-only sheets", () => {
    const html = renderToStaticMarkup(createElement(PreflightSheet, { preflight: warnOnly, onClose: noop, onStartAnyway: noop }));
    expect(html).toContain("Before this run starts");
    expect(html).toContain("Warning: Working tree.");
    expect(html).toContain("Fix: Commit or stash them first");
    expect(html).toContain(">Start anyway</button>");
  });

  it("never offers Start anyway when any item failed", () => {
    const html = renderToStaticMarkup(createElement(PreflightSheet, { preflight: withFail, onClose: noop, onStartAnyway: noop }));
    expect(html).toContain("Fail: Merge state.");
    expect(html).not.toContain("Start anyway");
  });

  it("blocks a fresh start on warn/fail, but a plain resume only on fail", () => {
    expect(preflightBlocksStart(warnOnly)).toBe(true);
    expect(preflightBlocksStart(warnOnly, { resuming: true })).toBe(false);
    expect(preflightBlocksStart(withFail)).toBe(true);
    expect(preflightBlocksStart(withFail, { resuming: true })).toBe(true);
    expect(preflightBlocksStart({ ok: true, items: [warnOnly.items[1]] })).toBe(false);
  });
});
