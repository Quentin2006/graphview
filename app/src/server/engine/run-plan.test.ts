// B6: plan-first phase per node (submit_plan -> approve -> same session edits).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, deliveryFixture, graphOf } from "../testing/delivery.ts";
import { NodeToolService } from "./tools-core.ts";

let fixture: ReturnType<typeof deliveryFixture> | undefined;
afterEach(async () => { await fixture?.dispose(); fixture = undefined; vi.unstubAllEnvs(); });

const setup = async (nodes: ReturnType<typeof agent>[], planFirst = true) => {
  const f = fixture = deliveryFixture(graphOf(nodes.map((n) => ({ ...n, planFirst }))));
  await f.open();
  return f;
};

describe("plan-first nodes", () => {
  it("locks edits and submit_output until the plan is approved", async () => {
    const f = await setup([agent("a", "WRITE early.txt|early; PLAN ship the change; WRITE late.txt|late; SUBMIT")]);
    await f.start();
    const plan = await f.inbox("a", "question");
    expect(plan.text).toContain("ship the change");
    expect((plan.options ?? []).map((o) => typeof o === "string" ? o : o.id)).toEqual(["approve", "revise"]);
    const ws = (await f.view())?.nodes.a?.workspaceDir ?? f.repo;
    // The first WRITE was blocked, so nothing was written before approval.
    expect(existsSync(join(ws, "early.txt"))).toBe(false);
    expect((await f.view())?.nodes.a?.status).not.toBe("done");

    expect(await f.engine.run.answerQuestion("delivery", "a", plan.taskId!, "approve")).toBe(true);
    await f.done();
    expect(existsSync(join(ws, "late.txt"))).toBe(true);
    expect(existsSync(join(ws, "early.txt"))).toBe(false);
    expect((await f.view())?.nodes.a?.status).toBe("done");
  }, 60_000);

  it("keeps the same conversation after approval", async () => {
    const f = await setup([agent("a", "PLAN do it; SUBMIT")]);
    await f.start();
    const plan = await f.inbox("a", "question");
    const before = (await f.view())?.nodes.a?.conversationId;
    expect(await f.engine.run.answerQuestion("delivery", "a", plan.taskId!, "approve")).toBe(true);
    await f.done();
    expect((await f.view())?.nodes.a?.conversationId).toBe(before);
  }, 60_000);

  it("sends a requested-changes answer back to revise the plan", async () => {
    const f = await setup([agent("a", "PLAN first version; PLAN second version; SUBMIT")]);
    await f.start();
    const first = await f.inbox("a", "question");
    expect(first.text).toContain("first version");
    expect(await f.engine.run.answerQuestion("delivery", "a", first.taskId!, "revise")).toBe(true);
    const second = await f.inbox("a", "question", first.id);
    expect(second.text).toContain("second version");
    expect(await f.engine.run.answerQuestion("delivery", "a", second.taskId!, "approve")).toBe(true);
    await f.done();
    expect((await f.view())?.nodes.a?.status).toBe("done");
  }, 60_000);

  it("does not let a plan-first node finish before its plan is approved", async () => {
    const f = await setup([agent("a", "SUBMIT; PLAN later; SUBMIT")]);
    await f.start();
    const plan = await f.inbox("a", "question");
    expect((await f.view())?.nodes.a?.status).not.toBe("done");
    expect(await f.engine.run.answerQuestion("delivery", "a", plan.taskId!, "approve")).toBe(true);
    await f.done();
    expect((await f.view())?.nodes.a?.status).toBe("done");
  }, 60_000);

  it("clears plan approval when a model change discards the conversation", async () => {
    const f = await setup([agent("a", "PLAN ship it; ASKOPT waiting|ok; SUBMIT")]);
    await f.start();
    const plan = await f.inbox("a", "question");
    expect(await f.engine.run.answerQuestion("delivery", "a", plan.taskId!, "approve")).toBe(true);
    await f.inbox("a", "question", plan.id);
    expect((await f.view())?.nodes.a?.planApproved).toBe(true);

    expect((await f.post("/run/pause")).status).toBe(200);
    // A second valid model on the same provider: the node's resolved model changes, so the
    // conversation is discarded for a model change (not because the model is unavailable).
    const provider = f.models.getProvider("faux")!;
    const base = provider.getModels()[0]!;
    const twoModels = () => [base, { ...base, id: "faux-2" }];
    f.models.setProvider({ ...provider, getModels: twoModels, getAllModels: twoModels } as typeof provider);
    const path = join(f.repo, ".graph", "delivery", "graph.json");
    const graph = JSON.parse(readFileSync(path, "utf8"));
    graph.nodes[0].model = "faux/faux-2";
    writeFileSync(path, JSON.stringify(graph));
    expect((await f.post("/run")).status).toBe(200);

    // The fresh conversation replays the plan directive: a new question proves the node is alive
    // on the new model, and the old approval is gone.
    const replanned = await f.inbox("a", "question", plan.id);
    expect((await f.view())?.nodes.a?.planApproved).toBeFalsy();
    expect(replanned.text).toContain("ship it");
  }, 60_000);

  it("submit_plan trusts the run record when the graph no longer says plan-first", async () => {
    // The edit gate reads rec.planFirst; submit_plan must read the same record or the node deadlocks.
    const rec: any = { conversationId: 7, status: "running", seq: 1, planFirst: true, planApproved: false, plan: null };
    const doc: any = { nodes: { a: rec }, inbox: [] };
    const graph: any = { nodes: [{ id: "a", planFirst: false, kind: "agent" }] };
    const host: any = {
      readGraph: async () => graph,
      readRun: async () => doc,
      runDoc: async () => doc,
      nodeOf: (g: any, id: string) => g.nodes.find((n: any) => n.id === id),
      isSuperseded: () => false,
      pushInbox: (d: any, item: any) => d.inbox.push(item),
      fireQuestion: () => {},
      signals: { AskAnswer: { key: (k: string) => k } },
    };
    const call = {
      api: { conversationId: 7, taskId: 11, readSignal: async () => undefined, commit: async (fn: any) => fn({}) },
      context: {},
    };
    const result = await new NodeToolService(host).submitPlan(
      { graph: "g", node: "a", seq: 1, workspaceDir: "/tmp", kind: "agent" }, { plan: "do it" }, call as any,
    );
    expect(result).toEqual({ park: ["ask.11"] });
    expect(doc.inbox).toHaveLength(1);
    expect(doc.inbox[0].text).toContain("do it");
  });

  it("refuses submit_plan on a node that is not plan-first", async () => {
    const f = await setup([agent("a", "PLAN ignored; SUBMIT")], false);
    await f.start();
    await f.done();
    const view = await f.view();
    expect(view?.nodes.a?.status).toBe("done");
    expect(view?.inbox.some((i) => i.node === "a" && !i.resolved)).toBe(false);
  }, 60_000);
});
