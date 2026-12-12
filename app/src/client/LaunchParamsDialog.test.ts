import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LaunchParamsDialog, needsLaunchForm } from "./LaunchParamsDialog.tsx";
import type { Graph } from "../shared/types.ts";

const graph: Graph = {
  name: "param-demo", goal: "Use ${target}", version: 1,
  params: [{ name: "target", label: "Target", default: "src" }, { name: "note", required: true }],
  nodes: [], edges: [],
};

const data = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };

afterEach(() => data.clear());

const render = (props: Partial<Parameters<typeof LaunchParamsDialog>[0]> = {}) => renderToStaticMarkup(createElement(LaunchParamsDialog, {
  graph, storageKey: "profiles", rerun: false, onSubmit: () => {}, onClose: () => {}, ...props,
}));

describe("LaunchParamsDialog", () => {
  it("renders one field per parameter, prefilled from defaults and the last run", () => {
    const html = render({ initial: { note: "old value" } });
    expect(html).toContain("Run parameters");
    expect(html).toContain("Target");
    expect(html).toContain('value="src"');
    expect(html).toContain('value="old value"');
    expect(html).toContain("(required)");
    // note has a value from the last run, so Run is enabled
    expect(html).not.toMatch(/disabled=""[^>]*>Run</);
  });

  it("disables Run while a required value is missing and says Run again on a rerun", () => {
    const empty = render();
    expect(empty).toMatch(/disabled=""[^>]*>Run</);
    expect(render({ rerun: true, initial: { note: "x" } })).toContain("Run again with new values");
  });

  it("lists saved profiles from storage", () => {
    data.set("profiles", JSON.stringify([{ name: "small", values: { target: "tiny" } }]));
    const html = render({ initial: { note: "x" } });
    expect(html).toContain("Load a profile…");
    expect(html).toContain(">small<");
    expect(html).toContain("Delete small");
  });

  it("opens the launch form for a paused run without stored params", () => {
    expect(needsLaunchForm(graph, null)).toBe(true);
    expect(needsLaunchForm(graph, { status: "draft" })).toBe(true);
    expect(needsLaunchForm(graph, { status: "paused" })).toBe(true);
    expect(needsLaunchForm(graph, { status: "paused", params: { target: "src", note: "x" } })).toBe(false);
    expect(needsLaunchForm(graph, { status: "running", params: { target: "src" } })).toBe(false);
    expect(needsLaunchForm({ ...graph, params: [] }, { status: "paused" })).toBe(false);
  });
});
