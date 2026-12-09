// Host-gate auto-review: with hostReview "auto" a stubbed reviewer decides risky host
// bash/check commands instead of parking; timeout/error escalates to the user held gate.
import { afterEach, expect, it, vi } from "vitest";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { deliveryFixture, agent, edge, graphOf, milestone, until } from "../testing/delivery.ts";
import { setRunSettings } from "./settings.ts";
import { setHostReviewerForTests, setIsolationSettingsProvider, type HostReviewRequest } from "./run.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => {
  setHostReviewerForTests(undefined);
  setIsolationSettingsProvider(() => ({ prBackend: "auto", hostReview: "ask" }));
  await fixture?.dispose();
  vi.unstubAllEnvs();
});

/** Enable auto mode after open() (createApp installs the settings-backed provider). */
function enableAutoReview(reviewer: (req: HostReviewRequest) => Promise<{ decision: "allow" | "deny"; reason: string } | null>) {
  const calls: HostReviewRequest[] = [];
  setHostReviewerForTests(async (req) => { calls.push(req); return reviewer(req); });
  setIsolationSettingsProvider(() => ({ prBackend: "auto", hostReview: "auto" }));
  return calls;
}

/** Faux models for the REAL default reviewer (no setHostReviewerForTests stub): the reviewer
 *  conversation (its instructions carry the marker) reads tracked.txt in its workspace, tries to
 *  escape to /etc/hosts, and submits allow only if the workspace read worked AND the escape was
 *  refused. Offered tool names are replayed from the system messages' toolsAdded/toolsRemoved.
 *  Node agents follow the DIRECTIVE plan (BASH/WRITE/SUBMIT). */
function realReviewerModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const textOf = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c)
    ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const outputs = (first: string) => (/^# Your output contract([\s\S]*?)(?=\n\n|$)/m.exec(first)?.[1] ?? "")
    .split("\n").map((s) => s.trim().replace(/^- /, "")).filter((s) => s && !s.startsWith("Plus a written"));
  const reviewerTools: string[][] = [];
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const sys = msgs.find((m) => m.role === "system");
    const sysText = sys ? getSystemMessageText(sys as any) : "";
    const toolResults = msgs.filter((m) => m.role === "toolResult");
    const resultsText = toolResults.map((m) => textOf((m as any).content));
    if (sysText.includes("strict, read-only reviewer")) {
      const offered = new Map<string, true>();
      for (const m of msgs) {
        for (const t of ((m as any).toolsRemoved ?? []) as Array<{ name: string }>) offered.delete(t.name);
        for (const t of ((m as any).toolsAdded ?? []) as Array<{ name: string }>) offered.set(t.name, true);
      }
      reviewerTools.push([...offered.keys()]);
      if (resultsText.some((t) => t.includes("Review recorded"))) return fauxAssistantMessage("verdict submitted.");
      if (!toolResults.length)
        return fauxAssistantMessage(fauxToolCall("read", { path: "tracked.txt" }), { stopReason: "toolUse" });
      if (toolResults.length === 1) {
        if (!resultsText[0]!.includes("initial"))
          return fauxAssistantMessage(fauxToolCall("submit_review", { decision: "deny", reason: "real-path reviewer: workspace read failed" }), { stopReason: "toolUse" });
        return fauxAssistantMessage(fauxToolCall("read", { path: "/etc/hosts" }), { stopReason: "toolUse" });
      }
      const refused = resultsText[1]!.includes("outside your workspace");
      return fauxAssistantMessage(fauxToolCall("submit_review", refused
        ? { decision: "allow", reason: "real-path reviewer: confined read refused escape" }
        : { decision: "deny", reason: "real-path reviewer: escape read was not refused" }), { stopReason: "toolUse" });
    }
    const plan = (/DIRECTIVE: (.*)/.exec(sysText)?.[1] ?? "");
    const actions = plan.split(";").map((s) => s.trim()).filter(Boolean);
    const action = actions[toolResults.length];
    if (!action) return fauxAssistantMessage("node finished.");
    if (action.startsWith("BASH "))
      return fauxAssistantMessage(fauxToolCall("bash", { command: action.slice(5) }), { stopReason: "toolUse" });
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
  return { models, model: { provider: m.provider, modelId: m.id }, reviewerTools };
}

it("real default reviewer: submit_review is installed and offered, confined read cannot escape, verdict allows the command", async () => {
  const built = realReviewerModels();
  fixture = deliveryFixture(graphOf([
    agent("a", "BASH rm -rf scratch && echo reviewed-ran; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]), built);
  await fixture.open();
  // Auto mode with NO reviewer stub: the real defaultHostReview conversation must decide.
  setHostReviewerForTests(undefined);
  setIsolationSettingsProvider(() => ({ prBackend: "auto", hostReview: "auto" }));
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  expect(run.inbox.filter((i) => i.kind === "held")).toEqual([]);
  const items = (await fixture.engine.items(run.nodes.a.conversationId!)).items;
  const bash = items.find((i) => i.kind === "tool" && i.name === "bash");
  expect(bash && "result" in bash && bash.result).toContain("reviewed-ran");
  // The verdict (and its reason) only exists if the installed submit_review tool executed.
  expect(run.actions ?? []).toMatchObject([
    { tool: "host_review", reasoning: "real-path reviewer: confined read refused escape", details: expect.stringContaining("rm -rf scratch") },
  ]);
  // The reviewer was offered exactly read + submit_review (harness tools, replayed from system entries).
  expect(built.reviewerTools.length).toBeGreaterThan(0);
  expect(built.reviewerTools.some((tools) => tools.includes("submit_review") && tools.includes("read"))).toBe(true);
  expect(built.reviewerTools.flat()).not.toContain("bash");
  expect(built.reviewerTools.flat()).not.toContain("submit_output");
});

it("pausing the parent aborts the reviewer: the stub observes the parent signal", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "BASH rm -rf scratch && echo reviewed-ran; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]));
  await fixture.open();
  let captured: HostReviewRequest | undefined;
  let sawAbort = false;
  setHostReviewerForTests((req) => {
    captured = req;
    return new Promise((resolve) => {
      req.signal?.addEventListener("abort", () => { sawAbort = true; resolve(null); }, { once: true });
    });
  });
  setIsolationSettingsProvider(() => ({ prBackend: "auto", hostReview: "auto" }));
  await fixture.start();
  await until("reviewer called", async () => captured);
  expect(captured!.parentConversationId).toBeTypeOf("number");
  expect(await fixture.engine.run.pauseRun("delivery")).toEqual({ ok: true });
  expect(sawAbort).toBe(true);
  expect(captured!.signal?.aborted).toBe(true);
}, 60_000);

it("real reviewer usage folds into the parent record (graph total beats stub-review control)", async () => {
  const directive = "BASH rm -rf scratch && echo reviewed-ran; WRITE a.txt|ok; SUBMIT";
  fixture = deliveryFixture(graphOf([agent("a", directive, ["a.txt"])]));
  await fixture.open();
  enableAutoReview(async () => ({ decision: "allow", reason: "stub control" }));
  await fixture.start();
  const control = (await fixture.done()).usage!.totalTokens;
  await fixture.dispose();
  const built = realReviewerModels();
  fixture = deliveryFixture(graphOf([agent("a", directive, ["a.txt"])]), built);
  await fixture.open();
  setHostReviewerForTests(undefined);
  setIsolationSettingsProvider(() => ({ prBackend: "auto", hostReview: "auto" }));
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  expect(run.usage!.totalTokens).toBeGreaterThan(control + 100);
}, 120_000);

it("auto-review allow runs a risky bash command with no held item and records the rationale", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "BASH rm -rf scratch && echo reviewed-ran; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]));
  await fixture.open();
  const calls = enableAutoReview(async () => ({ decision: "allow", reason: "scratch is disposable build output" }));
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  expect(run.inbox.filter((i) => i.kind === "held")).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    graph: "delivery", node: "a", command: "rm -rf scratch && echo reviewed-ran",
    verdict: "hold", reason: "risky command",
  });
  expect(Array.isArray(calls[0]!.transcriptTail)).toBe(true);
  const items = (await fixture.engine.items(run.nodes.a.conversationId!)).items;
  const bash = items.find((i) => i.kind === "tool" && i.name === "bash");
  expect(bash && "result" in bash && bash.result).toContain("reviewed-ran");
  expect(run.actions ?? []).toMatchObject([
    { tool: "host_review", reasoning: "scratch is disposable build output", details: expect.stringContaining("rm -rf scratch") },
  ]);
});

it("auto-review deny blocks a risky bash command with the reviewer reason and never runs it", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "BASH rm -rf scratch && echo reviewed-ran; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]));
  await fixture.open();
  enableAutoReview(async () => ({ decision: "deny", reason: "never delete scratch blindly" }));
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done"); // the directive continues after the blocked tool
  expect(run.inbox.filter((i) => i.kind === "held")).toEqual([]);
  const items = (await fixture.engine.items(run.nodes.a.conversationId!)).items;
  const bash = items.find((i) => i.kind === "tool" && i.name === "bash");
  expect(bash?.kind === "tool" && bash.status).toBe("error");
  expect(bash && "result" in bash && bash.result).toContain("Auto-review denied this command: never delete scratch blindly");
  expect(bash && "result" in bash && bash.result).not.toContain("reviewed-ran");
});

it("auto-review timeout escalates to the held-bash gate without executing, then Allow runs it", async () => {
  fixture = deliveryFixture(graphOf([
    agent("a", "BASH rm -rf scratch && echo reviewed-ran; WRITE a.txt|ok; SUBMIT", ["a.txt"]),
  ]));
  await fixture.open();
  vi.stubEnv("GV_HOST_REVIEW_TIMEOUT_MS", "50");
  const calls = enableAutoReview(() => new Promise(() => {}));
  await fixture.start();
  const held = await fixture.inbox("a", "held");
  expect(held.id).toMatch(/^held-bash-/);
  expect(held.text).toBe("rm -rf scratch && echo reviewed-ran");
  expect(calls).toHaveLength(1);
  await fixture.engine.run.decideHeld("delivery", "a", held.taskId!, true);
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  const items = (await fixture.engine.items(run.nodes.a.conversationId!)).items;
  const bash = items.find((i) => i.kind === "tool" && i.name === "bash");
  expect(bash && "result" in bash && bash.result).toContain("reviewed-ran");
});

it("auto-review allow runs a risky check command with no held item and records the rationale", async () => {
  setRunSettings({ mergeNeedsApproval: false });
  const a = agent("a", "WRITE a.txt|ok; SUBMIT", ["a.txt"]);
  a.output.check = "rm -rf scratch; echo auto-checked > check-ran.txt";
  fixture = deliveryFixture(graphOf([a, milestone("m")], [edge("a", "m")]));
  await fixture.open();
  const calls = enableAutoReview(async () => ({ decision: "allow", reason: "check cleans only its own scratch" }));
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("done");
  expect(run.inbox.filter((i) => i.kind === "held")).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    graph: "delivery", node: "a", command: "rm -rf scratch; echo auto-checked > check-ran.txt",
    verdict: "hold", reason: "risky check command",
  });
  // The check really ran (in the lane) and its marker reached the graph branch.
  expect(fixture.git(["show", "main:check-ran.txt"])).toBe("auto-checked");
  expect(run.actions ?? []).toMatchObject([
    { tool: "host_review", reasoning: "check cleans only its own scratch" },
  ]);
});

it("auto-review deny fails a risky check command with the reviewer reason, as a user deny would", async () => {
  setRunSettings({ raiseAfter: 1, mergeNeedsApproval: false });
  const a = agent("a", "WRITE a.txt|ok; SUBMIT", ["a.txt"]);
  a.output.check = "rm -rf scratch; echo auto-checked > check-ran.txt";
  fixture = deliveryFixture(graphOf([a, milestone("m")], [edge("a", "m")]));
  await fixture.open();
  enableAutoReview(async () => ({ decision: "deny", reason: "the check deletes too much" }));
  await fixture.start();
  const run = await fixture.done();
  expect(run.nodes.a.status).toBe("held");
  expect(run.inbox.find((i) => i.kind === "raise")).toMatchObject({
    reason: "check-failed",
    text: expect.stringContaining("Auto-review denied the check command: the check deletes too much"),
  });
  expect(() => fixture.git(["show", "gv/delivery/main:check-ran.txt"])).toThrow();
});
