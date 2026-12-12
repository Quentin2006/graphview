// B9: a node can hold before it starts (step mode or a breakpoint) until the user approves it.
import { afterEach, expect, it } from "vitest";
import { agent, deliveryFixture, edge, graphOf, until } from "../testing/delivery.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); });

const slowAgent = (id: string, file: string) =>
  agent(id, `WRITE ${file}|${id}; SUBMIT`, [file], { output: { files: [file], summary: true, check: "sleep 1" } });

it("step mode holds each node before it starts until approved", async () => {
  fixture = deliveryFixture(graphOf([slowAgent("a", "a.txt"), agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"])], [edge("a", "b")]));
  await fixture.open();
  await fixture.start();
  await until("a running", async () => (await fixture.view())?.nodes.a?.status === "running");

  // Pause first so the gate is set deterministically before the next start.
  expect((await fixture.post("/run/pause")).status).toBe(200);
  expect((await fixture.post("/run/gate", { stepMode: true })).status).toBe(200);
  expect((await fixture.view())?.stepMode).toBe(true);
  await fixture.start();

  const heldA = await fixture.inbox("a", "held");
  expect(heldA.taskId).toBeNull();
  expect((await fixture.view())?.nodes.a?.status).toBe("held");
  expect((await fixture.post("/nodes/a/retry")).status).toBe(200);

  const heldB = await fixture.inbox("b", "held");
  expect(heldB.taskId).toBeNull();
  expect((await fixture.post("/nodes/b/retry")).status).toBe(200);

  expect((await fixture.done()).status).toBe("done");
}, 60_000);

it("a breakpoint holds only that node", async () => {
  fixture = deliveryFixture(graphOf([slowAgent("a", "a.txt"), agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"])], [edge("a", "b")]));
  await fixture.open();
  await fixture.start();
  expect((await fixture.post("/run/gate", { breakpoints: ["b"] })).status).toBe(200);

  const heldB = await fixture.inbox("b", "held");
  expect(heldB.taskId).toBeNull();
  expect((await fixture.view())?.nodes.a?.status).toBe("done");
  // Approving the gate clears the breakpoint and starts the node.
  expect((await fixture.post("/nodes/b/retry")).status).toBe(200);
  expect((await fixture.done()).status).toBe("done");
  expect((await fixture.view())?.breakpoints).toBeUndefined();
}, 60_000);

it("rejects a breakpoint for an unknown node", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "SUBMIT", [])]));
  await fixture.open();
  await fixture.start();
  expect((await fixture.post("/run/gate", { breakpoints: ["nope"] })).status).toBe(409);
}, 60_000);
