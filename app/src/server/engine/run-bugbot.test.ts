import { afterEach, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { agent, deliveryFixture, edge, graphOf, milestone } from "../testing/delivery.ts";
import { directiveModels } from "./directive-model.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); });

type FauxFinding = { severity: string; file: string; line?: number; title: string; explanation: string; suggestedFix: string };

/** A Bugbot conversation that submits `findings` once, then ends its turn. */
const bugbotReply = (findings: FauxFinding[]) => (ctx: { messages: any[] }) => {
  const msgs = ctx.messages;
  const lastUser = msgs.findLastIndex((m) => m.role === "user");
  if (msgs.slice(lastUser + 1).some((m) => m.role === "toolResult")) return fauxAssistantMessage("review submitted.");
  return fauxAssistantMessage(fauxToolCall("submit_bugbot", { findings }), { stopReason: "toolUse" });
};

/** The bugbot conversation gets its own system prompt (not a DIRECTIVE plan), so the directive
 *  model hands it to this responder (it is only called when the system prompt says "You are Bugbot"). */
const bugbotModels = (reply: ReturnType<typeof bugbotReply>) => directiveModels(undefined, reply);

const withBugbot = (bugbot: boolean | { model?: string } = true) => {
  const m = milestone("m");
  m.bugbot = bugbot;
  return m;
};

it("reviews the combined diff before approval and lists unresolved high findings on the gate", async () => {
  fixture = deliveryFixture(
    graphOf([agent("a", "WRITE a.txt|visible diff; SUBMIT", ["a.txt"]), withBugbot()], [edge("a", "m")]),
    bugbotModels(bugbotReply([
      { severity: "high", file: "a.txt", line: 1, title: "Command injection", explanation: "the diff interpolates input into a shell", suggestedFix: "pass argv" },
      { severity: "low", file: "a.txt", title: "Naming nit", explanation: "minor", suggestedFix: "" },
    ])),
  );
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.text).toContain("unresolved high-severity finding(s)");
  expect(held.text).toContain("Command injection");
  const run = await fixture.view();
  expect(run.nodes.m.bugbot).toMatchObject({
    status: "ok",
    findings: [{ id: "bugbot-1", severity: "high" }, { id: "bugbot-2", severity: "low" }],
  });
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  expect((await fixture.done()).status).toBe("done");
});

it("fails safe on malformed reviewer output: shows Bugbot failed, still allows approval", async () => {
  fixture = deliveryFixture(
    graphOf([agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]), withBugbot()], [edge("a", "m")]),
    bugbotModels(() => fauxAssistantMessage("I could not review this diff.")),
  );
  await fixture.open();
  await fixture.start();
  const held = await fixture.inbox("m", "held");
  expect(held.text).toContain("Bugbot failed");
  const run = await fixture.view();
  expect(run.nodes.m.bugbot).toMatchObject({ status: "failed", findings: [] });
  expect(run.nodes.m.bugbot?.error).toMatch(/^Bugbot failed:/);
  await fixture.engine.run.decideHeld("delivery", "m", held.taskId!, true);
  expect((await fixture.done()).status).toBe("done");
});

it("routes a Fix to the node that owns the finding's file", async () => {
  fixture = deliveryFixture(
    graphOf([
      agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
      withBugbot(),
    ], [edge("a", "m"), edge("b", "m")]),
    bugbotModels(bugbotReply([
      { severity: "high", file: "b.txt", line: 1, title: "Injection in b", explanation: "unsafe command", suggestedFix: "escape it" },
    ])),
  );
  await fixture.open();
  await fixture.start();
  await fixture.inbox("m", "held");
  const before = await fixture.view();
  const fixed = await fixture.engine.run.fixBugbotFinding("delivery", "m", "bugbot-1");
  expect(fixed).toMatchObject({ ok: true, target: "b" });
  const after = await fixture.view();
  expect(after.nodes.b.attempt).toBeGreaterThan(before.nodes.b.attempt ?? 0);
  expect(after.nodes.a.attempt).toBe(before.nodes.a.attempt);
  expect(after.nodes.m.bugbot?.findings[0]?.fixed).toBe(true);
  expect(await fixture.engine.run.dismissBugbotFinding("delivery", "m", "missing")).toMatchObject({ ok: false });
});
