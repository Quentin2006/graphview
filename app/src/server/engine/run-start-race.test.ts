// Q-190: startConversation committed the conversation it had just created even when a Pause (or a
// Start-fresh Retry) landed while createConversation was in flight, overwriting the newer seq's
// conversationId/freshNext and submitting into an attempt nobody owns. The gated skill store holds
// that window open deterministically, between the node snapshot and the creation commit.
import { afterEach, expect, it, vi } from "vitest";
import { agent, deliveryFixture, graphOf, until } from "../testing/delivery.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); });

it("startConversation leaves a paused node alone instead of adopting the conversation it just created", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let enteredResolve!: () => void;
  const entered = new Promise<void>((r) => { enteredResolve = r; });
  // withSkills runs after the node snapshot and before harness.createConversation: the hold point.
  const skills = { defaults: async () => { enteredResolve(); await gate; return []; } };
  fixture = deliveryFixture(graphOf([agent("a", "SUBMIT", [])]));
  await fixture.open({ skills: skills as never });
  await fixture.start();
  await entered;

  const pause = fixture.engine.run.pauseRun("delivery");
  await until("run paused", async () => ((await fixture.view())?.status === "paused" ? true : undefined), 5_000);
  release();
  await pause;
  await sleep(300); // let the held creation window finish

  const v = await fixture.view();
  expect(v?.status).toBe("paused");
  expect(v?.nodes.a?.status).toBe("waiting");
  expect(v?.nodes.a?.conversationId).toBeNull();
}, 60_000);
