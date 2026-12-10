// Q-142: pauseRun must not rewrite a node that completed between its snapshot and its pause
// commit. GV_TEST_PAUSE_HOLD_MS holds that window open; the gated node's submit lands inside
// it, and the pause commit must leave the node done (the still-running filler is paused).
import { afterEach, expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { agent, deliveryFixture, graphOf, until } from "../testing/delivery.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Directive faux model whose GATE action blocks until released, then submits. */
function gatedModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => { releaseGate = r; });
  let enteredResolve!: () => void;
  const gateEntered = new Promise<void>((r) => { enteredResolve = r; });
  const textOf = (c: unknown): string => typeof c === "string" ? c
    : Array.isArray(c) ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const outputs = (first: string): string[] => (/^# Your output contract([\s\S]*?)(?=\n\n|$)/m.exec(first)?.[1] ?? "")
    .split("\n").map((s) => s.trim().replace(/^- /, "")).filter((s) => s && !s.startsWith("Plus a written"));
  const reply = async (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const sys = getSystemMessageText((msgs.find((m) => m.role === "system") ?? {}) as any);
    const actions = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);
    const action = actions[msgs.filter((m) => m.role === "toolResult").length];
    const first = textOf(msgs.find((m) => m.role === "user")?.content);
    if (action === "GATE") {
      enteredResolve();
      await gate;
      return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs(first), summary: "done: gated" }), { stopReason: "toolUse" });
    }
    if (action?.startsWith("WRITE ")) {
      const rest = action.slice(6), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action?.startsWith("ASK ")) return fauxAssistantMessage(fauxToolCall("ask_user", { question: action.slice(4) }), { stopReason: "toolUse" });
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs(first), summary: "done" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 3000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id }, gateEntered, release: () => releaseGate() };
}

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); });

it("pauseRun leaves a node that completed during the pause done instead of resetting it to waiting", async () => {
  vi.stubEnv("GV_TEST_PAUSE_HOLD_MS", "800");
  const gated = gatedModels();
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE a.txt|A; GATE", ["a.txt"]),
    agent("f0", "ASK wait", []),
  ]), gated as never);
  await fixture.open();
  await fixture.start();
  await gated.gateEntered;
  await fixture.inbox("f0", "question");

  const pause = fixture.engine.run.pauseRun("delivery");
  await sleep(50); // pauseRun has its snapshot and is inside the held window
  gated.release();
  // Precondition: the completion really lands before the pause commit.
  await until("a done during pause", async () => ((await fixture.view())?.nodes.a?.status === "done" ? true : undefined), 5_000);
  await pause;

  const v = await fixture.view();
  expect(v?.status).toBe("paused");
  expect(v?.nodes.a?.status).toBe("done");
  expect(v?.nodes.a?.summary).toContain("done: gated");
  expect(v?.nodes.f0?.status).toBe("waiting");
}, 60_000);
