import { afterEach, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { agent, deliveryFixture, edge, graphOf, milestone, until } from "../testing/delivery.ts";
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
const bugbotModels = (reply: ReturnType<typeof bugbotReply>, onSystem?: (text: string) => void) => directiveModels(undefined, onSystem, reply);

const withBugbot = (bugbot: boolean | { model?: string } = true) => {
  const m = milestone("m");
  m.bugbot = bugbot;
  return m;
};

it("reviews the combined diff before approval and lists unresolved high findings on the gate", async () => {
  const systems: string[] = [];
  fixture = deliveryFixture(
    graphOf([agent("a", "WRITE a.txt|visible diff; SUBMIT", ["a.txt"]), withBugbot()], [edge("a", "m")]),
    bugbotModels(bugbotReply([
      { severity: "high", file: "a.txt", line: 1, title: "Command injection", explanation: "the diff interpolates input into a shell", suggestedFix: "pass argv" },
      { severity: "low", file: "a.txt", title: "Naming nit", explanation: "minor", suggestedFix: "" },
    ]), (s) => systems.push(s)),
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
  // The onSystem hook and the Bugbot responder are two different parameters: both must fire.
  expect(systems.some((s) => s.includes("You are Bugbot"))).toBe(true);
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
      { severity: "low", file: "a.txt", title: "Nit in a", explanation: "minor", suggestedFix: "" },
    ])),
  );
  await fixture.open();
  await fixture.start();
  await fixture.inbox("m", "held");
  const before = await fixture.view();
  expect(await fixture.engine.run.dismissBugbotFinding("delivery", "m", "bugbot-2")).toMatchObject({ ok: true });
  expect((await fixture.view()).nodes.m.bugbot?.findings[1]?.dismissed).toBe(true);
  expect(await fixture.engine.run.dismissBugbotFinding("delivery", "m", "missing")).toMatchObject({ ok: false });
  const fixed = await fixture.engine.run.fixBugbotFinding("delivery", "m", "bugbot-1");
  expect(fixed).toMatchObject({ ok: true, target: "b" });
  const after = await fixture.view();
  expect(after.nodes.b.attempt).toBeGreaterThan(before.nodes.b.attempt ?? 0);
  expect(after.nodes.a.attempt).toBe(before.nodes.a.attempt);
  // The pre-fix review and its parked approval are dropped, not marked fixed: the milestone
  // re-merges the owner's new head and reviews it again.
  expect(after.nodes.m.bugbot).toBeUndefined();
  expect(["waiting", "running"]).toContain(after.nodes.m.status);
  expect(after.inbox.some((i) => i.node === "m" && i.kind === "held" && !i.resolved)).toBe(false);
});

const toolText = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c)
  ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";

/** Tool results in the current turn, oldest first. */
const turnResults = (ctx: { messages: any[] }): string[] => {
  const msgs = ctx.messages;
  const lastUser = msgs.findLastIndex((m) => m.role === "user");
  return msgs.slice(lastUser + 1).filter((m) => m.role === "toolResult").map((m) => toolText(m.content));
};

it("reads the reviewed head, not the working tree, and refuses paths outside it", async () => {
  const reply = (ctx: { messages: any[] }) => {
    const results = turnResults(ctx);
    const next = ["tracked.txt", "/etc/hosts", "uncommitted.txt"][results.length];
    if (next) return fauxAssistantMessage(fauxToolCall("read", { path: next }), { stopReason: "toolUse" });
    if (results.length === 3) return fauxAssistantMessage(fauxToolCall("submit_bugbot", { findings: [{
      severity: "low", file: "tracked.txt", title: "read confinement",
      explanation: `inside=${results[0]?.includes("initial")} abs=${results[1]?.includes("outside your workspace")} uncommitted=${results[2]?.includes("not in the reviewed head")}`,
      suggestedFix: "",
    }] }), { stopReason: "toolUse" });
    return fauxAssistantMessage("review submitted.");
  };
  fixture = deliveryFixture(
    graphOf([agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]), withBugbot()], [edge("a", "m")]),
    bugbotModels(reply),
  );
  writeFileSync(join(fixture.repo, "uncommitted.txt"), "secret\n");
  await fixture.open();
  await fixture.start();
  await fixture.inbox("m", "held");
  expect((await fixture.view()).nodes.m.bugbot?.findings[0]?.explanation).toBe("inside=true abs=true uncommitted=true");
});

it("does not cache a timed-out review: a retry runs Bugbot again on the same diff", async () => {
  let reviews = 0;
  const reply = (ctx: { messages: any[] }) => {
    const results = turnResults(ctx);
    if (results.length === 0) reviews += 1;
    if (reviews === 1) return fauxAssistantMessage(fauxToolCall("read", { path: "tracked.txt" }), { stopReason: "toolUse" });
    if (results.length === 0) return fauxAssistantMessage(fauxToolCall("submit_bugbot", { findings: [] }), { stopReason: "toolUse" });
    return fauxAssistantMessage("review submitted.");
  };
  vi.stubEnv("GV_BUGOT_TIMEOUT_MS", "20");
  try {
    fixture = deliveryFixture(
      graphOf([agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]), withBugbot()], [edge("a", "m")]),
      bugbotModels(reply),
    );
    await fixture.open();
    await fixture.start();
    await fixture.inbox("m", "held");
    const first = await fixture.view();
    expect(first.nodes.m.bugbot).toMatchObject({ status: "failed" });
    expect(first.nodes.m.bugbot?.error).toContain("timed out");
    const retry = await fixture.engine.run.retryNode("delivery", "m", { fresh: true });
    expect(retry, JSON.stringify(retry)).toMatchObject({ ok: true });
    const retried = await until("Bugbot review ok", async () => {
      const v = await fixture.view();
      return v?.nodes.m.bugbot?.status === "ok" ? v : undefined;
    });
    expect(retried.nodes.m.bugbot?.findings).toEqual([]);
    expect(reviews).toBe(2);
  } finally { vi.unstubAllEnvs(); }
});
