// A9: the same failing bash command repeated gets a loop hint instead of a silent retry.
import { afterEach, expect, it, vi } from "vitest";
import { agent, deliveryFixture, graphOf } from "../testing/delivery.ts";
import type { ArchItem } from "../../shared/arch.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); });

it("hints after the third identical failing command and not before", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "BASH false; BASH false; BASH false; SUBMIT")]));
  await fixture.open();
  await fixture.start();
  const done = await fixture.done();
  expect(done.nodes.a.status, done.nodes.a.failure).toBe("done");

  const items = (await fixture.engine.items(done.nodes.a.conversationId!)).items as ArchItem[];
  const shells = items.filter((i) => i.kind === "tool" && i.tool === "shell") as Array<Extract<ArchItem, { kind: "tool" }>>;
  expect(shells).toHaveLength(3);
  expect(shells[0]!.result).not.toContain("You have run this exact command");
  expect(shells[1]!.result).not.toContain("You have run this exact command");
  expect(shells[2]!.result).toContain("You have run this exact command 3 times");
}, 60_000);

const shellsOf = async (conversationId: number) =>
  ((await fixture.engine.items(conversationId)).items as ArchItem[])
    .filter((i) => i.kind === "tool" && i.tool === "shell") as Array<Extract<ArchItem, { kind: "tool" }>>;

it("resets the counter on a fresh Retry: no hint for the first two identical failures of the new attempt", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "BASH false; BASH false; ASK wait; BASH false; BASH false; SUBMIT")]));
  await fixture.open();
  await fixture.start();
  const ask = await fixture.inbox("a", "question");

  // Fresh retry starts a new attempt (and conversation) replaying the plan.
  expect((await fixture.post("/nodes/a/retry", { fresh: true })).status).toBe(200);
  const nextAsk = await fixture.inbox("a", "question", ask.id);
  expect(nextAsk.conversationId).not.toBe(ask.conversationId);
  expect(await fixture.engine.run.answerQuestion("delivery", "a", nextAsk.taskId!, "continue")).toBe(true);

  const done = await fixture.done();
  expect(done.nodes.a.status, done.nodes.a.failure).toBe("done");
  const shells = await shellsOf(done.nodes.a.conversationId!);
  expect(shells).toHaveLength(4);
  // Without the reset these would be the 3rd and 4th identical failures and carry the hint.
  expect(shells[0]!.result).not.toContain("You have run this exact command");
  expect(shells[1]!.result).not.toContain("You have run this exact command");
  // The counter still works within the new attempt: its post-answer failure is the 3rd.
  expect(shells[2]!.result).toContain("You have run this exact command 3 times");
}, 60_000);

it("keeps the count across an engine restart (durable node record)", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "BASH false; BASH false; ASK wait; BASH false; SUBMIT")]));
  await fixture.open();
  await fixture.start();
  const ask = await fixture.inbox("a", "question");

  await fixture.close();
  await fixture.open();
  expect((await fixture.view()).nodes.a.conversationId).toBe(ask.conversationId);
  expect(await fixture.engine.run.answerQuestion("delivery", "a", ask.taskId!, "continue")).toBe(true);

  const done = await fixture.done();
  expect(done.nodes.a.status, done.nodes.a.failure).toBe("done");
  const shells = await shellsOf(done.nodes.a.conversationId!);
  expect(shells).toHaveLength(3);
  expect(shells[0]!.result).not.toContain("You have run this exact command");
  expect(shells[1]!.result).not.toContain("You have run this exact command");
  // First identical failure after the restart is the 3rd overall, so it hints.
  expect(shells[2]!.result).toContain("You have run this exact command 3 times");
}, 60_000);
