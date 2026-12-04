import { afterEach, expect, it, vi } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, deliveryFixture, edge, graphOf, milestone } from "../testing/delivery.ts";
import { setRunSettings } from "./settings.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); });

const withReview = (review = milestone("m")) => graphOf([agent("a", "WRITE a.txt|visible diff; SUBMIT", ["a.txt"]), review], [edge("a", "m")]);

it("shows the full graph diff in its visible review conversation, then waits for Allow", async () => {
  fixture = deliveryFixture(withReview());
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  const run = await fixture.view();
  expect(held.conversationId).toBe(run.nodes.m.conversationId);
  expect(run.nodes.a.status).toBe("done");
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
  const items = (await fixture.engine.items(held.conversationId)).items;
  const first = items.find((i) => i.kind === "user");
  expect(first && "text" in first && first.text).toContain("+visible diff");
  expect(first && "text" in first && first.text).toContain("# Upstream handoffs");
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  expect((await fixture.done()).status).toBe("done");
  expect(fixture.git(["show", "main:a.txt"])).toBe("visible diff");
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(true);
});

it("checks the reviewed tree and re-prompts the milestone before raising at the check limit", async () => {
  setRunSettings({ raiseAfter: 2, mergeNeedsApproval: false });
  const m = milestone("m");
  m.prompt = "DIRECTIVE: VERDICT approve|First review; VERDICT approve|Second review";
  m.output.check = `grep -qx 'visible diff' a.txt && { echo 'checked the candidate'; false; }`;
  fixture = deliveryFixture(withReview(m));
  await fixture.open();
  await fixture.start();
  const v = await fixture.done();
  expect(v.nodes.m).toMatchObject({ status: "held", attempt: 1, checkFailures: 2 });
  expect(v.inbox).toMatchObject([{ kind: "raise", reason: "check-failed", text: expect.stringContaining("checked the candidate") }]);
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
  const items = (await fixture.engine.items(v.nodes.m.conversationId!)).items;
  expect(items.some((i) => i.kind === "user" && i.text.includes("The output check failed") && i.text.includes("checked the candidate"))).toBe(true);
});

it("raises a changes verdict once and rejects retry or Start fresh against an unchanged diff", async () => {
  fixture = deliveryFixture(withReview(milestone("m", "changes", "Add the missing tests")));
  await fixture.open();
  await fixture.start();
  const raised = await fixture.inbox("m", "raise");
  expect(raised).toMatchObject({ reason: "changes-requested", text: "Add the missing tests" });
  expect((await fixture.done()).nodes.m.status).toBe("held");
  for (const fresh of [false, true, false]) expect((await fixture.post("/nodes/m/retry", { fresh })).status).toBe(409);
  await fixture.close();
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.m.conversationId).toBe(raised.conversationId);
  expect(run.inbox.filter((i) => i.kind === "raise")).toEqual([raised]);
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
});

it("pausing a milestone with a parked approval cannot leave a dead verdict or approval wait", async () => {
  fixture = deliveryFixture(withReview());
  await fixture.open();
  await fixture.start();
  const first = await fixture.inbox("m", "held");
  expect(await fixture.engine.run.pauseRun("delivery")).toEqual({ ok: true });
  expect(await fixture.engine.run.decideHeld("delivery", "m", first.taskId!, true)).toBe(false);
  await fixture.start();
  const second = await fixture.inbox("m", "held", first.id);
  await fixture.engine.run.decideHeld("delivery", "m", second.taskId!, true);
  expect((await fixture.done()).nodes.m.status).toBe("done");
});

it("raises if the base moves while awaiting approval and leaves the checkout untouched", async () => {
  fixture = deliveryFixture(withReview());
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  writeFileSync(join(fixture.repo, "tracked.txt"), "user advanced base");
  fixture.git(["commit", "-qam", "User commit"]);
  const base = fixture.git(["rev-parse", "main"]);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  expect(await fixture.inbox("m", "raise")).toMatchObject({ reason: "base-moved", text: expect.stringContaining("Base main moved ahead") });
  expect(fixture.git(["rev-parse", "main"])).toBe(base);
  expect(existsSync(join(fixture.repo, "a.txt"))).toBe(false);
});

it("delivers each stage of a graph at its milestone without an inbox gate when disabled", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]), milestone("m"), agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]), milestone("n"),
  ], [edge("a", "m"), edge("m", "b"), edge("b", "n")]));
  await fixture.open();
  await fixture.start();
  const run = await fixture.done();
  expect(run.status, JSON.stringify(run.inbox)).toBe("done");
  expect(run.inbox).toEqual([]);
  expect(fixture.git(["show", "main:a.txt"])).toBe("A");
  expect(fixture.git(["show", "main:b.txt"])).toBe("B");
  const first = (await fixture.engine.items(run.nodes.n.conversationId!)).items.find((i) => i.kind === "user");
  expect(first && "text" in first && first.text).toContain("+B");
  expect(first && "text" in first && first.text).not.toContain("diff --git a/a.txt");
});

it("waits for unrelated ungated work and reviews it in the same graph diff", async () => {
  const graph = withReview();
  graph.nodes.push(agent("parallel", "ASK ready?; WRITE side.txt|parallel contribution; SUBMIT", ["side.txt"]));
  fixture = deliveryFixture(graph);
  await fixture.open();
  await fixture.start();
  const question = await fixture.inbox("parallel", "question");
  expect((await fixture.view()).nodes.m.status).toBe("waiting");
  await fixture.engine.run.answerQuestion("delivery", "parallel", question.taskId!, "ready");
  const held = await fixture.inbox("m", "held");
  expect((await fixture.view()).graphPr).toMatchObject({ state: "open", backend: "local", head: fixture.branch });
  const user = (await fixture.engine.items(held.conversationId)).items.find((i) => i.kind === "user");
  expect(user && "text" in user && user.text).toContain("+parallel contribution");
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  expect((await fixture.done()).graphPr?.state).toBe("merged");
});

it("re-reviews only after a repaired upstream lane changes the patch", async () => {
  fixture = deliveryFixture(withReview(milestone("m", "changes", "Add the missing tests")));
  await fixture.open(); await fixture.start();
  const first = await fixture.inbox("m", "raise");
  const done = await fixture.done();
  const lane = done.nodes.a.workspaceDir!;
  writeFileSync(join(lane, "test.txt"), "added tests");
  fixture.git(["add", "test.txt"], lane);
  fixture.git(["commit", "-qm", "Add tests"], lane);
  const branch = "refs/heads/gv/delivery/l/a";
  fixture.git(["fetch", lane, `${branch}:${branch}`]);
  expect((await fixture.post("/nodes/m/retry")).status).toBe(200);
  const second = await fixture.inbox("m", "raise", first.id);
  expect(second.conversationId).not.toBe(first.conversationId);
  const items = (await fixture.engine.items(second.conversationId)).items;
  const user = items.find((i) => i.kind === "user");
  expect(user && "text" in user && user.text).toContain("+added tests");
});
