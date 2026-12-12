import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { createEngine } from "./engine.ts";
import { writeArchitect } from "../architect.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { ArchItem } from "./items.ts";
import type { LiveRunState } from "../../shared/runstate.ts";
import {
  capReport, formatNodeDetail, formatRunOverview, formatUnknownNode,
} from "./inspect.ts";
import { runSettings } from "./settings.ts";

const node = (id: string, kind?: GraphNode["kind"]): GraphNode => ({
  id, title: `Title of ${id}`, prompt: "", input: { files: [] }, output: { files: [], summary: true },
  ...(kind ? { kind } : {}),
});
const graph = (nodes: GraphNode[]): Graph => ({
  name: "g", goal: "test", version: 1,  nodes, edges: [],
});
const run = (partial: Partial<LiveRunState>): LiveRunState => ({
  status: "attention", nodes: {}, inbox: [], ...partial,
});

describe("formatRunOverview", () => {
  it("handles a graph that has not run yet, marking every node as waiting", () => {
    const out = formatRunOverview(graph([node("a"), node("b")]), null);
    expect(out).toContain("This graph has not run yet");
    expect(out).toContain("## a — Title of a [agent]");
    expect(out).toContain("status: waiting (not started)");
    expect(out).toContain("status: waiting (not started)");
    expect(out).toContain("inbox: (none)");
  });

  it("shows done/failed/waiting, exit status and milestone details, and only unresolved inbox items", () => {
    const g = graph([node("build"), node("test"), node("ship", "milestone"), node("wait")]);
    const r = run({
      status: "attention",
      nodes: {
        build: { status: "done", conversationId: 1, attempt: 2, maxAttempts: 3, summary: "wrote a.ts", outputFiles: ["src/a.ts", "src/b.ts"] },
        test: { status: "failed", conversationId: null, exitCode: 2, failure: "npm test failed", outputFiles: [] },
        ship: { status: "running", conversationId: 3, kind: "milestone", outputFiles: [] },
      },
      inbox: [
        { id: "i1", kind: "question", node: "build", conversationId: 1, taskId: 7, text: "Which approach?" },
        { id: "i2", kind: "failed", node: "ship", conversationId: 3, taskId: null, text: "check failed", resolved: true },
        { id: "i3", kind: "held", node: "test", conversationId: 3, taskId: 9, text: "bash rm -rf", reason: "destructive" },
      ],
    });
    const out = formatRunOverview(g, r);
    expect(out).toContain("run: attention");
    expect(out.match(/^## /gm)).toHaveLength(4);
    expect(out).toContain("status: done attempt=2/3 conversation=1");
    expect(out).toContain("outputFiles: 2: src/a.ts, src/b.ts");
    expect(out).toContain("status: failed exitCode=2");
    expect(out).toContain("status: running conversation=3");
    expect(out).toContain("Title of wait [agent]\nstatus: waiting (not started)");
    expect(out).toContain("question node=build");
    expect(out).toContain("held node=test reason=destructive");
    expect(out).not.toContain("Old question"); // resolved inbox items are not in the overview
    expect(out).not.toContain("check failed");
    expect(out.indexOf("## build")).toBeLessThan(out.indexOf("## test"));
  });

  it("shows resume metadata and truncates long failure/summary in the overview", () => {
    const out = formatRunOverview(graph([node("a")]), run({
      status: "attention",
      nodes: { a: {
        status: "failed", conversationId: 4, resumes: 2, maxResumes: 5,
        resumeAt: "2026-01-01T00:00:00Z", lastModelError: "rate limited",
        failure: "F".repeat(3000), summary: "S".repeat(2000),
      } },
    }));
    for (const frag of ["resumes=2/5", "lastModelError=rate limited", "resumeAt=2026-01-01T00:00:00Z"]) expect(out).toContain(frag);
    expect(out).toContain(`F`.repeat(1499) + "…");
    expect(out).not.toContain("F".repeat(1500));
    expect(out).toContain("S".repeat(799) + "…");
  });

  it("shows skipped nodes and chosen routes without treating skips as failures", () => {
    const g = graph([node("test"), node("check", "condition"), node("docs")]);
    const r = run({ status: "done", nodes: {
      test: { status: "done", conversationId: null, exitCode: 0, summary: "exit 0" },
      check: { status: "done", conversationId: null, kind: "condition", route: "pass", summary: "route: pass (exit 0)" },
      docs: { status: "skipped", conversationId: null },
    } });
    const out = formatRunOverview(g, r);
    expect(out).toContain("status: done exitCode=0");
    expect(out).toContain("status: done route=pass");
    expect(out).toContain("status: skipped (dead route; no attention needed)");
    expect(out).toContain("run: done");
  });

  it("shows a node's token usage and finish time, marks unknown usage, and omits the line when neither exists", () => {
    const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, costTotal: 0, byModel: {}, known: true };
    const g = graph([node("with"), node("unknown"), node("none")]);
    const r = run({ status: "done", nodes: {
      with: { status: "done", conversationId: 1, finishedAt: "2026-01-01T00:00:00Z", usage },
      unknown: { status: "done", conversationId: 2, usage: { ...usage, known: false } },
      none: { status: "done", conversationId: 3 },
    } });
    const out = formatRunOverview(g, r);
    expect(out).toContain("usage: 15 tokens (in 10, out 5, cacheRead 0, cacheWrite 0) finishedAt: 2026-01-01T00:00:00Z");
    expect(out).toContain("usage: unknown");
    // A node with neither usage nor finishedAt keeps its old block shape.
    expect(out).toMatch(/## none[^]*?outputFiles: 0\n\n/);
    // The detail view carries the same line.
    expect(formatNodeDetail(g, r, "with", [], 10)).toContain("usage: 15 tokens");
  });

  it("caps the whole report", () => {
    // Many nodes, each already clipped: the combined report still crosses the global cap.
    const nodes = Array.from({ length: 300 }, (_, i) => node(`n${i}`));
    const live = Object.fromEntries(nodes.map((n) => [n.id, { status: "done" as const, conversationId: 1, summary: "x".repeat(500) }]));
    const out = formatRunOverview(graph(nodes), run({ status: "done", nodes: live }));
    expect(out.length).toBeLessThanOrEqual(runSettings().reportMaxChars);
    expect(out).toContain("report truncated");
  });
});

describe("formatNodeDetail", () => {
  const items: ArchItem[] = [
    { id: "u1", kind: "user", text: "Build the feature" },
    { id: "r1", kind: "reasoning", text: "thinking one\nthinking two", status: "done" },
    { id: "e2", kind: "ai", text: "I will inspect the code" },
    { id: "t3", kind: "tool", name: "bash", summary: "bash npm test", tool: "shell", status: "error", exitCode: 1, output: "failed badly" },
    { id: "e4", kind: "sys", text: "Model error: too many tokens" },
    { id: "u5", kind: "user", text: "Second message" },
    { id: "e6", kind: "ai", text: "Done" },
  ];

  it("renders a node block, all its inbox items and the last transcript items", () => {
    const out = formatNodeDetail(graph([node("a")]), run({
      status: "attention",
      nodes: { a: { status: "failed", conversationId: 12, failure: "boom", outputFiles: ["a.ts"] } },
      inbox: [
        { id: "i1", kind: "question", node: "a", conversationId: 12, taskId: 1, text: "Which way?" },
        { id: "i2", kind: "question", node: "a", conversationId: 12, taskId: 2, text: "Old question", resolved: true },
        { id: "i3", kind: "question", node: "b", conversationId: 13, taskId: 3, text: "Not this node" },
      ],
    }), "a", items, 6);
    expect(out).toContain("conversation=12");
    expect(out).toContain("failure:\nboom");
    expect(out).toContain("(resolved)");
    expect(out).not.toContain("Not this node");
    expect(out).toContain("[tool bash] bash npm test -> status: error (exit 1)\nfailed badly");
    expect(out).toContain("reasoning: thinking one");
    expect(out).not.toContain("thinking two");
    expect(out).toContain("ai: I will inspect the code");
    expect(out).toContain("sys: Model error");
    expect(out).not.toContain("earlier items omitted"); // the first user message is kept explicitly
    expect(out.indexOf("user: Build the feature")).toBeLessThan(out.indexOf("ai: Done"));
  });

  it("always keeps the first user message even when it is outside the requested window", () => {
    const out = formatNodeDetail(graph([node("a")]), run({
      status: "running", nodes: { a: { status: "running", conversationId: 12 } },
    }), "a", items, 2);
    expect(out).toContain("user: Build the feature");
    expect(out).toContain("ai: Done");
    expect(out).not.toContain("ai: I will inspect the code");
  });

  it("truncates user/ai/sys and tool result text and untruncates failure/summary up to 8000", () => {
    const longItems: ArchItem[] = [
      { id: "u1", kind: "user", text: "U".repeat(3000) },
      { id: "t2", kind: "tool", name: "read", summary: "read src/a.ts", tool: "read", status: "done", output: "O".repeat(3000) },
    ];
    const out = formatNodeDetail(graph([node("a")]), run({
      status: "done", nodes: { a: { status: "done", conversationId: 1, failure: "F".repeat(9000), summary: "S".repeat(9000) } },
    }), "a", longItems, 10);
    expect(out).toContain("U".repeat(1499) + "…");
    expect(out).toContain("O".repeat(1499) + "…");
    expect(out).toContain("F".repeat(7999) + "…");
    expect(out).not.toContain("F".repeat(8000));
    expect(out).toContain("S".repeat(7999) + "…");
  });

  it("shows a plan-first node's plan and whether it is approved", () => {
    const pending = formatNodeDetail(graph([node("a")]), run({
      status: "running", nodes: { a: { status: "running", conversationId: 1, plan: "Change a.ts", planApproved: false } },
    }), "a", [], 10);
    expect(pending).toContain("plan (awaiting approval):\nChange a.ts");
    const approved = formatNodeDetail(graph([node("a")]), run({
      status: "running", nodes: { a: { status: "running", conversationId: 1, plan: "Change a.ts", planApproved: true } },
    }), "a", [], 10);
    expect(approved).toContain("plan (approved):\nChange a.ts");
    // The overview stays short: the plan is detail-only.
    expect(formatRunOverview(graph([node("a")]), run({
      nodes: { a: { status: "running", conversationId: 1, plan: "Change a.ts", planApproved: true } },
    }))).not.toContain("Change a.ts");
  });

  it("says when a node has no conversation yet", () => {
    const out = formatNodeDetail(graph([node("cmd")]), run({
      status: "done", nodes: { cmd: { status: "done", conversationId: null, exitCode: 0, summary: "all tests passed" } },
    }), "cmd", items, 40);
    expect(out).toContain("no conversation for this node");
    expect(out).toContain("all tests passed");
    expect(out).not.toContain("Build the feature");
  });

  it("shows all output files up to 200 in detail view", () => {
    const files = Array.from({ length: 250 }, (_, i) => `f${i}.ts`);
    const out = formatNodeDetail(graph([node("a")]), run({
      status: "done", nodes: { a: { status: "done", conversationId: null, outputFiles: files } },
    }), "a", [], 40);
    expect(out).toContain("outputFiles: 250 (first 200)");
    expect(out).toContain("f199.ts");
    expect(out).not.toContain("f200.ts");
  });

  it("returns an error listing valid ids for an unknown node", () => {
    const out = formatNodeDetail(graph([node("a"), node("b")]), null, "nope", [], 40);
    expect(out).toContain('Unknown node "nope"');
    expect(out).toContain("Valid ids: a, b");
    expect(formatUnknownNode(graph([]), "nope")).toContain("(the graph has no nodes)");
  });

  it("respects the global cap", () => {
    const out = formatNodeDetail(graph([node("a")]), run({
      status: "done", nodes: { a: { status: "done", conversationId: 1, summary: "z".repeat(100_000) } },
    }), "a", [], 40);
    expect(out.length).toBeLessThan(runSettings().reportMaxChars);
    expect(capReport("x".repeat(runSettings().reportMaxChars))).toHaveLength(runSettings().reportMaxChars);
  });
});

// ---- wiring through a real engine -----------------------------------------------------
// The pure formatters are the substance; this proves the tool is registered for the Architect only and that
// the engine can gather the graph, run state and node transcript and return them through the tool-result shape.
const textOf = (c: unknown): string => typeof c === "string" ? c
  : Array.isArray(c) ? c.map((p: any) => p?.type === "text" ? p.text : "").join("") : "";

describe("inspect_run wiring", () => {
  it("is offered only to the Architect and returns real run info", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "graphview-inspect-"));
    process.env.GRAPHVIEW_DATA_DIR = mkdtempSync(join(tmpdir(), "graphview-inspect-data-"));
    const g: Graph = {
      name: "g", goal: "test", version: 1, 
      nodes: [{ id: "a", title: "A", prompt: "DIRECTIVE: SUBMIT", input: { files: [] }, output: { files: ["out.txt"], summary: true } }],
      edges: [],
    };
    mkdirSync(join(projectDir, ".graph/g"), { recursive: true });
    writeFileSync(join(projectDir, ".graph/g/graph.json"), JSON.stringify(g));

    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
    g.defaultModel = `${model.provider}/${model.modelId}`;
    writeFileSync(join(projectDir, ".graph/g/graph.json"), JSON.stringify(g));

    const reply = (ctx: any) => {
      const msgs = ctx.messages;
      const last = msgs[msgs.length - 1];
      const system = msgs.find((m: any) => m.role === "system");
      const sys = system ? getSystemMessageText(system) : "";
      const lastUser = textOf([...msgs].reverse().find((m: any) => m.role === "user")?.content);
      if (sys.includes("You are the Architect")) {
        if (last?.role === "toolResult") return fauxAssistantMessage("Here is what happened.");
        if (lastUser.includes("inspect")) return fauxAssistantMessage(fauxToolCall("inspect_run", {}), { stopReason: "toolUse" });
        return fauxAssistantMessage("What do you want?");
      }
      // Node: submit immediately so the run finishes with real state in SQLite.
      const results = msgs.filter((m: any) => m.role === "toolResult").length;
      if (results === 0) return fauxAssistantMessage(fauxToolCall("submit_output", { files: ["out.txt"], summary: "wrote out.txt" }), { stopReason: "toolUse" });
      return fauxAssistantMessage("node finished.");
    };
    faux.appendResponses(Array.from({ length: 100 }, () => reply as any));

    const architects: Array<[string, { conversationId: number }]> = [];
    const graphOfConversation = async (id: number) => architects.find(([, m]) => m.conversationId === id)?.[0] ?? null;

    const engine = await createEngine({
      projectDir, models, onPropose: async () => ({ ok: true, text: "stub" }),
      graphOfConversation,
    });
    try {
      const id = await engine.createArchitect({ graphName: "g", model });
      architects.push(["g", { conversationId: id }]);
      await writeArchitect(projectDir, "g", { conversationId: id, goal: "test", model: `${model.provider}/${model.modelId}` });

      expect((await engine.run.startRun("g"))).toEqual({ ok: true });
      for (let i = 0; i < 200; i++) {
        const v = await engine.run.runView("g");
        if (v?.status === "done" || v?.status === "attention") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const state = await engine.run.runView("g");
      expect(state && ["done", "attention"].includes(state.status)).toBe(true);
      expect(state?.nodes.a).toBeTruthy();

      await engine.sendMessage(id, "inspect the run");
      for (let i = 0; i < 200; i++) {
        const items = (await engine.items(id)).items;
        const call = items.find((it: any) => it.kind === "tool" && it.name === "inspect_run" && it.status === "done") as any;
        if (call) {
          expect(call.result).toContain(`run: ${state!.status}`);
          expect(call.result).toContain("## a — A");
          expect(call.result).toContain("status: held");
          expect(call.result).toContain("Declared output");
          expect(call.result).toContain("inbox (1):");
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      const allItems = (await engine.items(id)).items;
      const call = allItems.find((it) => it.kind === "tool" && it.name === "inspect_run") as any;
      expect(call?.result).toContain(`run: ${state!.status}`);
      // Node conversations never get the Architect extension: no inspect_run tool is registered for them.
      const nodeId = await engine.run.nodeConversation("g", "a");
      expect(nodeId).not.toBeNull();
      const nodeItems = (await engine.items(nodeId!)).items.filter((it) => it.kind === "tool").map((it: any) => it.name);
      expect(nodeItems).not.toContain("inspect_run");
    } finally {
      await engine.close();
      delete process.env.GRAPHVIEW_DATA_DIR;
    }
  }, 60_000);
});
