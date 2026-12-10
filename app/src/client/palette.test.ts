import { describe, expect, it } from "vitest";
import type { GraphNode } from "../shared/types.ts";
import type { GraphSummary, ProjectSummary } from "./api.ts";
import {
  buildPaletteSections, graphStatusMeta, highlightSegments, paletteNextIndex, parsePaletteQuery,
  rankGraphs, stripPaletteActionPrefix, type PaletteAction, type PaletteBuildInput,
} from "./Palette.tsx";

describe("parsePaletteQuery", () => {
  it("treats a leading > as actions mode, after trimming", () => {
    expect(parsePaletteQuery(">run")).toEqual({ actionMode: true, needle: "run" });
    expect(parsePaletteQuery(" >Run ")).toEqual({ actionMode: true, needle: "run" });
    expect(parsePaletteQuery(">")).toEqual({ actionMode: true, needle: "" });
  });

  it("escapes >> to a literal > search", () => {
    expect(parsePaletteQuery(">>run")).toEqual({ actionMode: false, needle: ">run" });
    expect(parsePaletteQuery(" >> ")).toEqual({ actionMode: false, needle: ">" });
  });

  it("leaves plain queries as trimmed lowercase search", () => {
    expect(parsePaletteQuery("  Foo ")).toEqual({ actionMode: false, needle: "foo" });
    expect(parsePaletteQuery("")).toEqual({ actionMode: false, needle: "" });
  });

  it("chip presentation strips only the mode > and keeps >> literal", () => {
    expect(stripPaletteActionPrefix(">run")).toBe("run");
    expect(stripPaletteActionPrefix(" > Run ")).toBe("Run ");
    expect(stripPaletteActionPrefix(">>run")).toBe(">>run");
    expect(stripPaletteActionPrefix("run")).toBe("run");
  });
});

const proj = (id: string, name = id): ProjectSummary => ({ id, name, path: `/tmp/${id}`, isDefault: false, missing: false });
const graph = (name: string, title: string, extra: Partial<GraphSummary> = {}): GraphSummary => ({
  name, title, goal: "", version: 1, status: "paused", counts: {}, needYou: 0, ...extra,
});
const node = (id: string, title: string): GraphNode =>
  ({ id, title, prompt: "", input: {}, output: {} }) as unknown as GraphNode;
const action = (id: string, label: string, extra: Partial<PaletteAction> = {}): PaletteAction =>
  ({ id, label, run: () => {}, ...extra });
const entry = (g: GraphSummary, p: ProjectSummary = proj("p1")) => ({ project: p, graph: g });
const build = (over: Partial<PaletteBuildInput> = {}): PaletteBuildInput => ({
  projects: [proj("p1")], graphsByProject: { p1: [] }, nodes: [], actions: [],
  query: "", actionMode: false, ...over,
});
const section = (secs: ReturnType<typeof buildPaletteSections>, id: string) => secs.find((s) => s.id === id);

describe("palette ranking", () => {
  it("exact title first, then starts-with, word-boundary, substring — bucket beats status tier", () => {
    const ranked = rankGraphs([
      entry(graph("sub", "Researching stuff", { needYou: 3, counts: { failed: 1 } })),
      entry(graph("word", "Deep Search dive")),
      entry(graph("exact", "Search")),
      entry(graph("starts", "Searchlight")),
    ], "search");
    expect(ranked.map((r) => r.graph.name)).toEqual(["exact", "starts", "word", "sub"]);
    expect(ranked.map((r) => r.bucket)).toEqual([1, 2, 3, 6]);
  });

  it("within a bucket: status tier > current graph > alpha", () => {
    const ranked = rankGraphs([
      entry(graph("one", "Alpha One")),
      entry(graph("three", "Alpha Three")),
      entry(graph("two", "Alpha Two", { needYou: 1 })),
    ], "alpha", "p1/three");
    expect(ranked.map((r) => r.graph.name)).toEqual(["two", "three", "one"]);
  });

  it("multi-token AND is order-free; goal-only matches rank at bucket 4 with a snippet", () => {
    const ranked = rankGraphs([
      entry(graph("goal", "Unrelated", { goal: "build a parser for logs daily" })),
      entry(graph("partial", "Unrelated two", { goal: "a parser only" })),
      entry(graph("title", "Parser of Logs")),
    ], "logs parser");
    expect(ranked.map((r) => r.graph.name)).toEqual(["title", "goal"]);
    expect(ranked[1]!.bucket).toBe(4);
    expect(ranked[1]!.goalOnly).toBe(true);
    expect(ranked[1]!.goalSnippet).toContain("parser");
    expect(ranked[1]!.goalSnippet).toContain("logs");
  });

  it("matches query-without-spaces inside title-without-spaces", () => {
    const ranked = rankGraphs([entry(graph("ng", "New Graph"))], "newgraph");
    expect(ranked).toHaveLength(1);
    expect(ranked[0]!.bucket).toBe(6);
  });

  it("empty query preserves tier order (needs-you first)", () => {
    const ranked = rankGraphs([
      entry(graph("calm", "Calm")),
      entry(graph("urgent", "Urgent", { needYou: 2 })),
    ], "");
    expect(ranked.map((r) => r.graph.name)).toEqual(["urgent", "calm"]);
  });
});

describe("buildPaletteSections", () => {
  it("caps graphs at 8 and nodes at 5 with overflow counts", () => {
    const graphs = Array.from({ length: 10 }, (_, i) => graph(`g${i}`, `Alpha ${i}`));
    const secs = buildPaletteSections(build({
      query: "alpha",
      graphsByProject: { p1: graphs },
      nodes: Array.from({ length: 7 }, (_, i) => node(`n${i}`, `Alpha node ${i}`)),
      currentGraphTitle: "Current graph",
    }));
    expect(section(secs, "graphs")!.label).toBe("Graphs");
    expect(section(secs, "graphs")!.items).toHaveLength(8);
    expect(section(secs, "graphs")!.overflow).toBe(2);
    expect(section(secs, "nodes")!.label).toBe("Nodes in Current graph");
    expect(section(secs, "nodes")!.items).toHaveLength(5);
    expect(section(secs, "nodes")!.overflow).toBe(2);
  });

  it("hides Settings deep links on keyword-only matches in plain mode", () => {
    const actions = [
      action("set-containers", "Settings · Runtime & Git", {
        group: "settings", plainOnly: true, hint: "Containers, Podman and Git settings", keywords: "podman containers git",
      }),
    ];
    const secs = buildPaletteSections(build({ query: "podman", actions }));
    expect(section(secs, "settings")).toBeUndefined();
  });

  it("shows keyword-only Settings entries (bucket 5, capped) once a title match opens the group; meta is purpose text", () => {
    const actions = [
      action("set-a", "Settings · Alpha", { group: "settings", plainOnly: true, hint: "Alpha purpose", keywords: "podman" }),
      action("set-b", "Settings · Other", { group: "settings", plainOnly: true, hint: "Other purpose", keywords: "alpha podman" }),
      action("set-c", "Settings · Alpha three", { group: "settings", plainOnly: true, hint: "Third purpose", keywords: "alpha" }),
      action("set-d", "Settings · Alpha four", { group: "settings", plainOnly: true, hint: "Fourth purpose", keywords: "alpha" }),
    ];
    const secs = buildPaletteSections(build({ query: "alpha", actions }));
    const settings = section(secs, "settings")!;
    expect(settings.items.map((i) => i.action!.id)).toEqual(["set-a", "set-c", "set-d"]);
    expect(settings.overflow).toBe(1);
    expect(settings.items[0]!.meta).toBe("Alpha purpose");
    // podman matches keywords only -> no Settings group at all.
    expect(section(buildPaletteSections(build({ query: "podman", actions })), "settings")).toBeUndefined();
  });

  it("empty query: actions are only New graph / Run graph / Settings; current graph is flagged", () => {
    const secs = buildPaletteSections(build({
      query: "",
      graphsByProject: { p1: [graph("calm", "Calm"), graph("cur", "Current one", { needYou: 1, status: "attention" })] },
      nodes: [node("n1", "Some node")],
      actions: [
        action("library", "Open library"),
        action("settings", "Settings"),
        action("run-toggle", "Resume run"),
        action("new-graph", "New graph"),
      ],
      currentGraphKey: "p1/cur",
      currentGraphTitle: "Current one",
      nodeStatuses: { n1: "running" },
    }));
    expect(section(secs, "actions")!.items.map((i) => i.title)).toEqual(["New graph", "Resume run", "Settings"]);
    const cur = section(secs, "graphs")!.items.find((i) => i.current)!;
    expect(cur.meta).toContain("current");
    expect(cur.meta).toContain("● needs you");
    expect(section(secs, "nodes")!.items[0]!.meta).toBe("Current one · Running");
  });

  it("meta: single-project results drop the project name; multi-project keep it; goal-only uses a snippet", () => {
    const single = buildPaletteSections(build({
      query: "alpha",
      graphsByProject: { p1: [graph("d", "Alpha draft", { status: "draft", draft: true })] },
    }));
    expect(section(single, "graphs")!.items[0]!.meta).toBe("○ not run yet");

    const pA = proj("pa", "ProjA");
    const pB = proj("pb", "ProjB");
    const multi = buildPaletteSections(build({
      projects: [pA, pB],
      graphsByProject: {
        pa: [graph("a", "Alpha A", { needYou: 1 })],
        pb: [graph("b", "Beta", { goal: "nothing here, just alpha in goal" })],
      },
      query: "alpha",
    }));
    const metas = section(multi, "graphs")!.items.map((i) => i.meta);
    expect(metas[0]).toBe("ProjA · ● needs you");
    expect(metas[1]).toContain("alpha in goal");

    const goalSecs = buildPaletteSections(build({
      query: "xylophone",
      graphsByProject: { p1: [graph("g", "Plain title", { goal: `prefix ${"word ".repeat(20)}xylophone suffix` })] },
    }));
    const meta = section(goalSecs, "graphs")!.items[0]!.meta;
    expect(meta.startsWith("…")).toBe(true);
    expect(meta).toContain("xylophone");
    expect(meta).not.toContain("Plain");
  });

  it("> mode: actions only (plainOnly hidden), exact label first, capped at 12", () => {
    const actions = [
      ...Array.from({ length: 15 }, (_, i) => action(`run-${i}`, `Run thing ${i}`)),
      action("exact", "Run"),
      action("set-x", "Settings · Run", { group: "settings", plainOnly: true }),
    ];
    const secs = buildPaletteSections(build({
      query: "run", actionMode: true, actions,
      graphsByProject: { p1: [graph("g", "Run graph")] },
    }));
    expect(secs).toHaveLength(1);
    expect(secs[0]!.id).toBe("actions");
    expect(secs[0]!.items[0]!.title).toBe("Run");
    expect(secs[0]!.items).toHaveLength(12);
    expect(secs[0]!.overflow).toBe(4);
    expect(secs[0]!.items.some((i) => i.action!.id === "set-x")).toBe(false);
  });

  it("run-lifecycle synonyms: resume / rewind / fresh find the App-supplied verbs in > mode", () => {
    const lifecycle = [
      action("run-toggle", "Resume run", { keywords: "run resume restart pause" }),
      action("reopen", "Reopen run", { hint: "back to paused/attention", keywords: "reopen rewind restart resume" }),
      action("retry-node", "Retry node Build the parser", { keywords: "retry fresh restart node rewind" }),
    ];
    const titles = (q: string) =>
      buildPaletteSections(build({ query: q, actionMode: true, actions: lifecycle }))[0]!.items.map((i) => i.title);
    expect(titles("resume")).toContain("Resume run");
    expect(titles("rewind")).toContain("Reopen run");
    expect(titles("fresh")).toContain("Retry node Build the parser");
    expect(titles("retry")).toContain("Retry node Build the parser");
  });

  it("empty query keeps only New graph / run-toggle / Settings (Reopen/Retry stay out)", () => {
    const secs = buildPaletteSections(build({
      query: "",
      actions: [
        action("new-graph", "New graph"),
        action("run-toggle", "Resume run", { keywords: "run resume restart pause" }),
        action("reopen", "Reopen run", { hint: "back to paused/attention", keywords: "reopen rewind restart resume" }),
        action("retry-node", "Retry node Build the parser", { keywords: "retry fresh restart node rewind" }),
        action("settings", "Settings"),
      ],
    }));
    expect(section(secs, "actions")!.items.map((i) => i.title)).toEqual(["New graph", "Resume run", "Settings"]);
  });

  it("plain actions are capped at 3; graph status meta uses dot-words", () => {
    const secs = buildPaletteSections(build({
      query: "alpha",
      actions: Array.from({ length: 5 }, (_, i) => action(`a${i}`, `Alpha action ${i}`)),
    }));
    expect(section(secs, "actions")!.items).toHaveLength(3);
    expect(section(secs, "actions")!.overflow).toBe(2);
    expect(graphStatusMeta(graph("x", "X", { needYou: 1 }))).toBe("● needs you");
    expect(graphStatusMeta(graph("y", "Y", { status: "draft", draft: true }))).toBe("○ not run yet");
  });
});

describe("paletteNextIndex", () => {
  it("Home/End jump to first/last; arrows and Tab cycle with wrap", () => {
    expect(paletteNextIndex("Home", 3, 5)).toBe(0);
    expect(paletteNextIndex("End", 0, 5)).toBe(4);
    expect(paletteNextIndex("ArrowDown", 4, 5)).toBe(0);
    expect(paletteNextIndex("ArrowUp", 0, 5)).toBe(4);
    expect(paletteNextIndex("Tab", 2, 5)).toBe(3);
    expect(paletteNextIndex("Tab", 2, 5, true)).toBe(1);
    expect(paletteNextIndex("Tab", 0, 5, true)).toBe(4);
  });

  it("returns null for non-navigation keys and empty lists", () => {
    expect(paletteNextIndex("Enter", 0, 5)).toBeNull();
    expect(paletteNextIndex("Home", 0, 0)).toBeNull();
    expect(paletteNextIndex("ArrowDown", 0, 0)).toBeNull();
  });
});

describe("highlightSegments", () => {
  it("marks the first hit per token, case-insensitively, and reconstructs the title", () => {
    const segs = highlightSegments("Deep Search deep dive", ["search", "deep"]);
    expect(segs.filter((s) => s.match).map((s) => s.text)).toEqual(["Deep", "Search"]);
    expect(segs.map((s) => s.text).join("")).toBe("Deep Search deep dive");
    expect(highlightSegments("Nothing", ["zzz"])).toEqual([{ text: "Nothing", match: false }]);
    expect(highlightSegments("Nothing", [])).toEqual([{ text: "Nothing", match: false }]);
  });
});
