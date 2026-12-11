// Q-169: runFromNode reads the run, folds usage for each reset node, then commits a reset.
// A Run started inside that fold window must not have its node rewritten underneath it.
// GV_TEST_RUNFROM_HOLD_MS holds the window open; the test starts the Run inside it.
import { afterEach, expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { agent, deliveryFixture, graphOf, until } from "../testing/delivery.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Directive faux model; GATE blocks forever so a resumed node stays running. */
function gatedModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => { releaseGate = r; });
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
      await gate;
      return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs(first), summary: "done: gated" }), { stopReason: "toolUse" });
    }
    if (action?.startsWith("BASH ")) return fauxAssistantMessage(fauxToolCall("bash", { command: action.slice(5) }), { stopReason: "toolUse" });
    if (action?.startsWith("WRITE ")) {
      const rest = action.slice(6), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs(first), summary: "done" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 3000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id }, release: () => releaseGate() };
}

let fixture: ReturnType<typeof deliveryFixture>;
let built: ReturnType<typeof gatedModels>;
afterEach(async () => { built?.release(); await fixture?.dispose(); vi.unstubAllEnvs(); });

it("runFromNode leaves a node alone when a Run starts during its usage folds", async () => {
  vi.stubEnv("GV_TEST_RUNFROM_HOLD_MS", "3000");
  built = gatedModels();
  fixture = deliveryFixture(graphOf([
    agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
    agent("b", "BASH sleep 30; GATE; SUBMIT", ["b.txt"]),
  ], [{ from: "a", to: "b", label: "a.txt" }]), built as never);
  await fixture.open();
  await fixture.start();
  await until("b running", async () => {
    const v = await fixture.view();
    return v.nodes.b.status === "running" && v.nodes.b.conversationId !== null ? v : undefined;
  });
  expect((await fixture.engine.run.pauseRun("delivery")).ok).toBe(true);
  const paused = await fixture.view();
  expect(paused.status).toBe("paused");
  expect(paused.nodes.a.status).toBe("done");
  const convB = paused.nodes.b.conversationId;
  expect(convB).not.toBeNull();

  const runFrom = fixture.engine.run.runFromNode("delivery", "a");
  await sleep(100); // runFromNode is inside the held fold window
  await fixture.start();
  // Precondition: the new Run owns b again before runFromNode commits.
  await until("b restarted", async () => ((await fixture.view()).nodes.b.status === "running" ? true : undefined), 5_000);

  // Without the guard runFromNode hangs in startRun after clobbering b; treat that as failure too.
  const result = await Promise.race([runFrom, sleep(5_000).then(() => null)]);
  expect(result).toMatchObject({ ok: false });
  const v = await fixture.view();
  expect(v.nodes.a.status).toBe("done");
  expect(v.nodes.b.status).toBe("running");
  expect(v.nodes.b.conversationId).toBe(convB);
}, 60_000);
