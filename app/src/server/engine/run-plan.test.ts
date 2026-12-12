// B6: plan-first phase per node (submit_plan -> approve -> same session edits).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, deliveryFixture, graphOf } from "../testing/delivery.ts";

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

  it("refuses submit_plan on a node that is not plan-first", async () => {
    const f = await setup([agent("a", "PLAN ignored; SUBMIT")], false);
    await f.start();
    await f.done();
    const view = await f.view();
    expect(view?.nodes.a?.status).toBe("done");
    expect(view?.inbox.some((i) => i.node === "a" && !i.resolved)).toBe(false);
  }, 60_000);
});
