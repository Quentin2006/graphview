// B13 panel: heading renders; pinChanged and the shared-diff lines behave.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { GraphRevisionsPanel, pinChanged, revisionDiffLines } from "./GraphRevisionsPanel.tsx";
import type { Graph } from "../shared/types.ts";

const g = (nodes: Graph["nodes"]): Graph => ({ name: "g1", goal: "x", version: 1, nodes, edges: [] });
const n = (id: string): Graph["nodes"][number] => ({ id, title: id, prompt: "p", input: { files: [] }, output: { files: [], summary: true } });

it("renders the history heading", () => {
  const client = {
    revisions: async () => ({ revisions: [], currentHash: "x", currentVersion: 1 }),
    revision: async () => { throw new Error("unused"); },
    restoreRevision: async () => { throw new Error("unused"); },
  };
  const html = renderToStaticMarkup(createElement(GraphRevisionsPanel, { client, graph: g([]) }));
  expect(html).toContain("Graph revisions");
});

it("pinChanged compares hashes (no pin, no current, stale, fresh)", () => {
  const pin = { hash: "a", revisionId: "a", version: 1, at: "" };
  expect(pinChanged(undefined, "a")).toBe(false);
  expect(pinChanged(pin, undefined)).toBe(false);
  expect(pinChanged(pin, "a")).toBe(false);
  expect(pinChanged(pin, "b")).toBe(true);
});

it("revisionDiffLines uses the shared graph diff", () => {
  const lines = revisionDiffLines(g([n("a")]), g([n("a"), n("b")]));
  expect(lines.some((l) => l.includes('node "b"'))).toBe(true);
  expect(revisionDiffLines(g([n("a")]), g([n("a")]))).toEqual(["(no changes)"]);
});
