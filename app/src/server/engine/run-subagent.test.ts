// Bounded in-node subagents: spawn_subagent on agent nodes only (stub seam + one real faux child
// for the step cap), timeout/partial notes never fail the parent, condition nodes never see the tool.
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { agent, deliveryFixture, edge, graphOf, until } from "../testing/delivery.ts";
import {
  SUBAGENT_STEP_BUDGET_ERROR, clampSubagentSteps, createSubagentStepBudget,
  setSubagentSpawnerForTests, type SubagentRequest,
} from "./run.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => {
  setSubagentSpawnerForTests(undefined);
  await fixture?.dispose();
  fixture = undefined!;
  vi.unstubAllEnvs();
});

/** Faux models: parent agents follow a DIRECTIVE plan (SPAWN kind|task|steps; WRITE path|text; SUBMIT),
 *  a child subagent (its instructions carry the marker) reads tracked.txt until the budget error then
 *  submits, and a condition tries spawn_subagent once then routes. */
function subagentModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const textOf = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c)
    ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const outputs = (first: string) => (/^# Your output contract([\s\S]*?)(?=\n\n|$)/m.exec(first)?.[1] ?? "")
    .split("\n").map((s) => s.trim().replace(/^- /, "")).filter((s) => s && !s.startsWith("Plus a written"));
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const sys = msgs.find((m) => m.role === "system");
    const sysText = sys ? getSystemMessageText(sys as any) : "";
    const toolResults = msgs.filter((m) => m.role === "toolResult");
    const resultsText = toolResults.map((m) => textOf((m as any).content));
    // Child subagent conversation.
    if (sysText.includes("your only tools are read")) {
      if (resultsText.some((t) => t.includes("Summary recorded"))) return fauxAssistantMessage("summary submitted.");
      if (resultsText.some((t) => t.includes(SUBAGENT_STEP_BUDGET_ERROR)))
        return fauxAssistantMessage(fauxToolCall("submit_summary", { text: `budget-hit after ${toolResults.length} read attempts` }), { stopReason: "toolUse" });
      if (toolResults.length >= 6)
        return fauxAssistantMessage(fauxToolCall("submit_summary", { text: "loop gave up" }), { stopReason: "toolUse" });
      return fauxAssistantMessage(fauxToolCall("read", { path: "tracked.txt" }), { stopReason: "toolUse" });
    }
    // Condition conversation: try the (absent) tool once, then route.
    if (sysText.includes("# Routing decision")) {
      if (resultsText.some((t) => t.includes("Stop here."))) return fauxAssistantMessage("Route recorded.");
      if (toolResults.length === 0)
        return fauxAssistantMessage(fauxToolCall("spawn_subagent", { kind: "explore", task: "TRY_SPAWN" }), { stopReason: "toolUse" });
      return fauxAssistantMessage(fauxToolCall("submit_route", { route: "pass", reason: "faux condition decision" }), { stopReason: "toolUse" });
    }
    // Parent agent conversation.
    const plan = (/DIRECTIVE: (.*)/.exec(sysText)?.[1] ?? "");
    const actions = plan.split(";").map((s) => s.trim()).filter(Boolean);
    const action = actions[toolResults.length];
    if (!action) return fauxAssistantMessage("node finished.");
    if (action.startsWith("SPAWN ")) {
      const [kind, task, steps] = action.slice(6).split("|");
      return fauxAssistantMessage(fauxToolCall("spawn_subagent", { kind, task, steps: Number(steps) }), { stopReason: "toolUse" });
    }
    if (action.startsWith("WRITE ")) {
      const rest = action.slice(6);
      const i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action === "SUBMIT") {
      const first = textOf(msgs.find((m) => m.role === "user")?.content);
      return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs(first), summary: "done" }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 3000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

const spawnItem = async (conversationId: number) => {
  const items = (await fixture.engine.items(conversationId)).items as any[];
  return items.find((i) => i.kind === "tool" && i.name === "spawn_subagent");
};

describe("subagent step budget helpers", () => {
  it("clamps steps to 1..20 with default 8", () => {
    expect(clampSubagentSteps(undefined)).toBe(8);
    expect(clampSubagentSteps("x")).toBe(8);
    expect(clampSubagentSteps(Number.NaN)).toBe(8);
    expect(clampSubagentSteps(0)).toBe(1);
    expect(clampSubagentSteps(-3)).toBe(1);
    expect(clampSubagentSteps(3.9)).toBe(3);
    expect(clampSubagentSteps(99)).toBe(20);
  });

  it("budget allows exactly cap calls, then refuses", () => {
    const budget = createSubagentStepBudget(2);
    expect(budget.take()).toBe(true);
    expect(budget.take()).toBe(true);
    expect(budget.take()).toBe(false);
    expect(budget.used).toBe(2);
    expect(SUBAGENT_STEP_BUDGET_ERROR).toBe("step budget exhausted — submit your summary now");
  });
});

it("parent agent receives the stubbed subagent summary and keeps working", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "SPAWN explore|map the repo|3; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]), subagentModels());
  await fixture.open();
  const calls: SubagentRequest[] = [];
  setSubagentSpawnerForTests(async (req) => {
    calls.push(req);
    return { summary: "stub summary: tracked.txt is the only input" };
  });
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ graph: "delivery", node: "a", kind: "explore", task: "map the repo", steps: 3 });
  expect(calls[0]!.cwd.length).toBeGreaterThan(0);
  const item = await spawnItem(run.nodes.a.conversationId!);
  expect(item?.status).toBe("done");
  expect(item?.result).toContain("[subagent explore summary]\nstub summary: tracked.txt is the only input");
});

it("a hanging subagent times out with the partial note and never fails the parent", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "SPAWN review|check the work|2; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]), subagentModels());
  await fixture.open();
  vi.stubEnv("GV_SUBAGENT_TIMEOUT_MS", "50");
  setSubagentSpawnerForTests(() => new Promise(() => {}));
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  const item = await spawnItem(run.nodes.a.conversationId!);
  expect(item?.result).toContain("(subagent timed out after 0.05s; no summary submitted)");
});

it("a timed-out subagent that submitted first returns its text with the timeout note", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "SPAWN explore|partial work|2; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]), subagentModels());
  await fixture.open();
  setSubagentSpawnerForTests(async () => ({ summary: "partial findings", timedOut: true }));
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  const item = await spawnItem(run.nodes.a.conversationId!);
  expect(item?.result).toContain("subagent timed out after 120s");
  expect(item?.result).toContain("partial findings");
});

it("real spawn path: the child step cap blocks reads past the budget, then the child submits", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "SPAWN explore|READLOOP|2; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]), subagentModels());
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  const item = await spawnItem(run.nodes.a.conversationId!);
  // steps=2: two reads ran, the third was blocked by the budget hook, and the child then submitted.
  expect(item?.result).toContain("[subagent explore summary]");
  expect(item?.result).toContain("budget-hit after 3 read attempts");
  expect(fixture.git(["show", `${fixture.branch}:tracked.txt`])).toBe("initial");
}, 60_000);

it("pausing the parent aborts the child: the spawner observes the parent signal", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "SPAWN explore|slow map|3; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]), subagentModels());
  await fixture.open();
  let captured: SubagentRequest | undefined;
  let sawAbort = false;
  setSubagentSpawnerForTests((req) => {
    captured = req;
    return new Promise((resolve) => {
      req.signal?.addEventListener("abort", () => { sawAbort = true; resolve({ summary: null, error: "aborted" }); }, { once: true });
    });
  });
  await fixture.start();
  await until("spawner called", async () => captured);
  expect(captured!.parentConversationId).toBeTypeOf("number");
  expect(await fixture.engine.run.pauseRun("delivery")).toEqual({ ok: true });
  expect(sawAbort).toBe(true);
  expect(captured!.signal?.aborted).toBe(true);
  expect((await fixture.view()).nodes.a.status).toBe("waiting");
}, 60_000);

it("real child usage folds into the parent record (graph total beats the no-spawn control)", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]), subagentModels());
  await fixture.open();
  await fixture.start();
  const control = (await fixture.done()).usage!.totalTokens;
  await fixture.dispose();
  fixture = deliveryFixture(graphOf([
    agent("a", "SPAWN explore|READLOOP|2; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]), subagentModels());
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  expect(run.usage!.totalTokens).toBeGreaterThan(control + 100);
}, 60_000);

it("condition nodes never see spawn_subagent (attempt errors, spawner uncalled, route still lands)", async () => {
  const spec = { routes: [{ name: "pass", description: "ok" }, { name: "fail", description: "bad" }], default: "fail" };
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE a.txt|ok; SUBMIT", ["a.txt"]),
    agent("c", "TRY_SPAWN", [], { kind: "condition", condition: spec }),
    agent("b", "WRITE b.txt|ok; SUBMIT", ["b.txt"], { input: { files: ["a.txt"] } }),
    agent("d", "WRITE d.txt|ok; SUBMIT", ["d.txt"], { input: { files: ["a.txt"] } }),
  ], [
    edge("a", "c"),
    { from: "c", to: "b", label: "pass", route: "pass" },
    { from: "c", to: "d", label: "fail", route: "fail" },
  ]), subagentModels());
  await fixture.open();
  const calls: SubagentRequest[] = [];
  setSubagentSpawnerForTests(async (req) => { calls.push(req); return { summary: "must not happen" }; });
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.c.status).toBe("done");
  expect(run.nodes.c.route).toBe("pass");
  expect(calls).toHaveLength(0);
  const item = await spawnItem(run.nodes.c.conversationId!);
  expect(item?.status).toBe("error");
  expect(item?.result ?? "").not.toContain("must not happen");
});
