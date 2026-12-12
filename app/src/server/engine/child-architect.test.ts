// The subgraph Architect (design _4 PR3): lazy creation, raise routing to the deepest subtree,
// and the prefix scope enforced on its run-control tools.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import type { Graph, GraphEdge, GraphNode } from "../../shared/types.ts";
import { ensureSubgraphArchitect, readChildArchitect, writeChildArchitect } from "../architect.ts";
import { agent, deliveryFixture, graphOf, until } from "../testing/delivery.ts";
import { directiveModels } from "./directive-model.ts";
import { projectDataDir } from "./paths.ts";

let fixture: ReturnType<typeof deliveryFixture> | undefined;
afterEach(async () => {
  await fixture?.dispose();
  fixture = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
});

const subgraphNode = (id: string, child: Graph, exits: string[]): GraphNode => ({
  id, title: id, kind: "subgraph", prompt: "Build the child part", input: { files: [] }, output: { files: [], summary: true },
  subgraph: { graph: child, exits: exits.map((node) => ({ node })) },
});
const childGraph = (nodes: GraphNode[], edges: GraphEdge[] = []): Graph => ({ name: "child", goal: "Child goal", version: 1, nodes, edges });

const textOf = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";

/** A fixture with a scripted Architect; `plan` sets the tool call it makes on its next turn. */
async function setup(graph: Graph, open: (f: ReturnType<typeof deliveryFixture>, built: ReturnType<typeof directiveModels>) => Promise<void> = async () => {}) {
  // Which Architect spoke is only visible in its system prompt: the child's says "You are a subgraph Architect".
  const seen: { parent: string[]; child: string[] } = { parent: [], child: [] };
  let next: { name: string; args: unknown } | null = null;
  const architect = (ctx: { messages: Message[] }) => {
    const last = ctx.messages.at(-1)!;
    if (last.role === "toolResult") return fauxAssistantMessage("Handled.");
    const sys = ctx.messages.find((m) => m.role === "system");
    seen[sys && getSystemMessageText(sys as any).includes("You are a subgraph Architect") ? "child" : "parent"].push(textOf(last.content));
    if (next) {
      const call = next;
      next = null;
      return fauxAssistantMessage(fauxToolCall(call.name, call.args as any), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("Noted.");
  };
  const built = directiveModels(architect);
  const f = deliveryFixture(graph, built);
  fixture = f;
  await open(f, built);
  return {
    fixture: f, built, seen,
    plan: (name: string, args: unknown) => { next = { name, args }; },
    tool: (id: number, name: string) => until(`${name} tool result`, async () => {
      const item = (await f.engine.items(id)).items.filter((i) => i.kind === "tool" && i.name === name && i.status !== "running").at(-1);
      return item?.kind === "tool" ? item : undefined;
    }),
  };
}

it("routes a subtree raise to the deepest child Architect, not the parent", { timeout: 30_000 }, async () => {
  let parentId = -1, childId = -1;
  const graph = graphOf([subgraphNode("sub", childGraph([agent("bad", "SUBMIT", ["missing.txt"])]), ["bad"])]);
  const t = await setup(graph, async (f, built) => {
    await f.open({
      graphOfConversation: async (id) => id === parentId ? graph.name : null,
      conversationOfGraph: async (name) => name === graph.name ? parentId : null,
      subgraphOfConversation: async (id) => id === childId ? { graph: graph.name, node: "sub" } : null,
      conversationOfSubgraph: async () => childId,
    });
    parentId = await f.engine.createArchitect({ graphName: graph.name, model: built.model });
    childId = await f.engine.createArchitect({ graphName: graph.name, model: built.model, subgraph: { node: "sub", goal: "Child goal" } });
  });
  await t.fixture.start();
  await until("the child Architect to be told", () => t.seen.child.find((s) => s.includes("background event")));
  expect(t.seen.parent.some((s) => s.includes("background event"))).toBe(false);
});

it("routes a raise from a parent node that shares the child's prefix to the parent Architect", { timeout: 30_000 }, async () => {
  let parentId = -1, childId = -1;
  const graph = graphOf([subgraphNode("sub", childGraph([agent("leaf", "SUBMIT")]), ["leaf"]), agent("sub--x", "SUBMIT", ["missing.txt"])]);
  const t = await setup(graph, async (f, built) => {
    await f.open({
      graphOfConversation: async (id) => id === parentId ? graph.name : null,
      conversationOfGraph: async (name) => name === graph.name ? parentId : null,
      subgraphOfConversation: async (id) => id === childId ? { graph: graph.name, node: "sub" } : null,
      conversationOfSubgraph: async () => childId,
    });
    parentId = await f.engine.createArchitect({ graphName: graph.name, model: built.model });
    childId = await f.engine.createArchitect({ graphName: graph.name, model: built.model, subgraph: { node: "sub", goal: "Child goal" } });
  });
  await t.fixture.start();
  await until("the parent Architect to be told about sub--x", () => t.seen.parent.find((s) => s.includes("background event")));
  // The child shares the prefix but not the subtree: it must never see this raise.
  expect(t.seen.child.some((s) => s.includes("background event"))).toBe(false);
});

it("falls back to the graph Architect when the subtree has none", { timeout: 30_000 }, async () => {
  let parentId = -1;
  const graph = graphOf([subgraphNode("sub", childGraph([agent("bad", "SUBMIT", ["missing.txt"])]), ["bad"])]);
  const t = await setup(graph, async (f, built) => {
    await f.open({
      graphOfConversation: async (id) => id === parentId ? graph.name : null,
      conversationOfGraph: async (name) => name === graph.name ? parentId : null,
      conversationOfSubgraph: async () => null,
      ensureSubgraphArchitect: async () => null,
    });
    parentId = await f.engine.createArchitect({ graphName: graph.name, model: built.model });
  });
  await t.fixture.start();
  await until("the parent Architect to be told", () => t.seen.parent.find((s) => s.includes("background event")));
});

it("creates the child Architect once and stores its meta under the graph", async () => {
  const graph = graphOf([subgraphNode("sub", childGraph([agent("leaf", "SUBMIT")]), ["leaf"])]);
  const f = deliveryFixture(graph);
  fixture = f;
  await f.open();
  process.env.GRAPHVIEW_DATA_DIR = f.dataDir;
  const spy = vi.spyOn(f.engine, "createArchitect");
  const [a, b] = await Promise.all([
    ensureSubgraphArchitect(f.repo, graph.name, "sub", f.engine),
    ensureSubgraphArchitect(f.repo, graph.name, "sub", f.engine),
  ]);
  expect(a?.conversationId).toBe(b?.conversationId);
  expect(spy).toHaveBeenCalledTimes(1);
  const metaPath = join(projectDataDir(f.repo), "graphs", graph.name, "subgraphs", "sub", "architect.json");
  expect(await readChildArchitect(f.repo, graph.name, "sub")).toMatchObject({ conversationId: a!.conversationId, goal: expect.stringContaining("Child goal") });
  expect((await ensureSubgraphArchitect(f.repo, graph.name, "sub", f.engine))?.conversationId).toBe(a?.conversationId);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(existsSync(metaPath)).toBe(true);
});

it("restricts a child Architect to its exact subtree and to scoped tools", async () => {
  let childId = -1;
  // "sub--x" is a legal parent node id that shares the child's prefix but is not a member of its subtree.
  const graph = graphOf([subgraphNode("sub", childGraph([agent("leaf", "SUBMIT")]), ["leaf"]), agent("outside", "SUBMIT"), agent("sub--x", "SUBMIT")]);
  const t = await setup(graph, async (f, built) => {
    await f.open({ subgraphOfConversation: async (id) => id === childId ? { graph: graph.name, node: "sub" } : null });
    childId = await f.engine.createArchitect({ graphName: graph.name, model: built.model, subgraph: { node: "sub", goal: "Child goal" } });
    await writeChildArchitect(f.repo, graph.name, "sub", { conversationId: childId, goal: "Child goal", model: "faux/faux" });
  });
  t.plan("restart_node", { node: "outside", reasoning: "not mine" });
  await t.fixture.engine.sendMessage(childId, "restart outside");
  const refused = await t.tool(childId, "restart_node");
  expect(refused.status).toBe("error");
  expect(refused.result).toContain("outside this subgraph's scope");

  t.plan("restart_node", { node: "sub--x", reasoning: "shares my prefix, not my subtree" });
  await t.fixture.engine.sendMessage(childId, "restart sub--x");
  const prefixOnly = await t.tool(childId, "restart_node");
  expect(prefixOnly.status).toBe("error");
  expect(prefixOnly.result).toContain("outside this subgraph's scope");

  t.plan("pause_run", { reasoning: "not mine either" });
  await t.fixture.engine.sendMessage(childId, "pause it");
  const parentOnly = await t.tool(childId, "pause_run");
  expect(parentOnly.status).toBe("error");
  expect(parentOnly.result).toContain("only available to the graph Architect");
});

it("scopes a child Architect's inspect_run to its subtree's exact nodes and inbox items", { timeout: 60_000 }, async () => {
  let childId = -1;
  const graph = graphOf([
    subgraphNode("sub", childGraph([agent("bad", "SUBMIT", ["missing.txt"])]), ["bad"]),
    agent("sub--x", "SUBMIT", ["also-missing.txt"]),
  ]);
  const t = await setup(graph, async (f, built) => {
    await f.open({ subgraphOfConversation: async (id) => id === childId ? { graph: graph.name, node: "sub" } : null });
    childId = await f.engine.createArchitect({ graphName: graph.name, model: built.model, subgraph: { node: "sub", goal: "Child goal" } });
    await writeChildArchitect(f.repo, graph.name, "sub", { conversationId: childId, goal: "Child goal", model: "faux/faux" });
  });
  await t.fixture.start();
  await until("both nodes raised", async () => {
    const v = await t.fixture.view();
    const open = v?.inbox.filter((i) => !i.resolved) ?? [];
    return open.some((i) => i.node === "sub--bad") && open.some((i) => i.node === "sub--x") ? v : undefined;
  });
  t.plan("inspect_run", {});
  await t.fixture.engine.sendMessage(childId, "what happened?");
  const result = await t.tool(childId, "inspect_run");
  expect(result.status).toBe("done");
  // The subtree node is visible; the parent node that shares the prefix is not (nodes nor inbox).
  expect(result.result).toContain("## sub--bad");
  expect(result.result).not.toContain("sub--x");
  expect(result.result).toContain("inbox (1):");
});

it("keeps notify_user's default target inside a child Architect's subtree", { timeout: 60_000 }, async () => {
  let childId = -1;
  // "sub--x" is held before the subtree's node, so an unscoped default would pick it.
  const graph = graphOf([
    agent("sub--x", "SUBMIT", ["missing.txt"]),
    subgraphNode("sub", childGraph([agent("bad", "SUBMIT", ["also-missing.txt"])]), ["bad"]),
  ]);
  const t = await setup(graph, async (f, built) => {
    await f.open({ subgraphOfConversation: async (id) => id === childId ? { graph: graph.name, node: "sub" } : null });
    childId = await f.engine.createArchitect({ graphName: graph.name, model: built.model, subgraph: { node: "sub", goal: "Child goal" } });
    await writeChildArchitect(f.repo, graph.name, "sub", { conversationId: childId, goal: "Child goal", model: "faux/faux" });
  });
  await t.fixture.start();
  await until("both nodes held", async () => {
    const v = await t.fixture.view();
    return v?.nodes["sub--x"]?.status === "held" && v?.nodes["sub--bad"]?.status === "held" ? v : undefined;
  });
  t.plan("notify_user", { message: "I cannot fix this", reasoning: "needs a human" });
  await t.fixture.engine.sendMessage(childId, "tell the user");
  const result = await t.tool(childId, "notify_user");
  expect(result.status).toBe("done");
  const notice = (await t.fixture.view()).inbox.find((i) => i.reason === "architect-notice");
  expect(notice?.node).toBe("sub--bad");
});

it("resolves a subgraph node whose id contains -- by exact id, not by splitting", async () => {
  // "sub--inner" is a real subgraph id, and "sub"'s child also has a plain node "inner": splitting would descend
  // into the child and land on a non-subgraph node.
  const graph = graphOf([
    subgraphNode("sub--inner", childGraph([agent("leaf", "SUBMIT")]), ["leaf"]),
    subgraphNode("sub", childGraph([agent("inner", "SUBMIT")]), ["inner"]),
  ]);
  const f = deliveryFixture(graph);
  fixture = f;
  await f.open();
  process.env.GRAPHVIEW_DATA_DIR = f.dataDir;
  const meta = await ensureSubgraphArchitect(f.repo, graph.name, "sub--inner", f.engine);
  expect(meta).not.toBeNull();
  expect(await readChildArchitect(f.repo, graph.name, "sub--inner")).toMatchObject({ conversationId: meta!.conversationId });
});
