// End-to-end wiring of lessons into the Architect prompt and its read-only tools.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createEngine, type Engine } from "./engine.ts";
import { resetRunSettings, setRunSettings } from "./settings.ts";
import { LessonsStore } from "../lessons.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let projectDir: string;
let configDir: string;
let dataDir: string;
let store: LessonsStore;
let engine: Engine | undefined;
const capturedSystems: string[] = [];

beforeEach(() => {
  capturedSystems.length = 0;
  resetRunSettings();
  projectDir = mkdtempSync(join(tmpdir(), "graphview-lessons-engine-project-"));
  configDir = mkdtempSync(join(tmpdir(), "graphview-lessons-engine-config-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-lessons-engine-data-"));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  store = new LessonsStore({ dir: join(dataDir, "lessons") });
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  resetRunSettings();
  for (const k of ["GRAPHVIEW_CONFIG_DIR", "GRAPHVIEW_DATA_DIR"]) delete process.env[k];
  for (const d of [projectDir, configDir, dataDir]) rmSync(d, { recursive: true, force: true });
});

/** Faux Architect: performs the preset tool calls in order, then answers. */
function modelsFor(calls: Array<{ name: string; args: Record<string, unknown> }>) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const system = msgs.find((m) => m.role === "system");
    capturedSystems.push(system ? getSystemMessageText(system as any) : "");
    const results = msgs.filter((m) => m.role === "toolResult").length;
    const call = calls[results];
    return call
      ? fauxAssistantMessage(fauxToolCall(call.name, call.args as any), { stopReason: "toolUse" })
      : fauxAssistantMessage("Done.");
  };
  faux.appendResponses(Array.from({ length: 100 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

async function runArchitect(calls: Array<{ name: string; args: Record<string, unknown> }>) {
  const { models, model } = modelsFor(calls);
  engine = await createEngine({ projectDir, models, lessons: store, onPropose: async () => ({ ok: true, text: "stub" }) });
  const id = await engine.createArchitect({ graphName: "lessons-graph", model });
  await engine.sendMessage(id, "review the lessons");
  let all: any[] = [];
  for (let i = 0; i < 300; i++) {
    all = (await engine.items(id)).items as any[];
    if (calls.length === 0 ? all.some((x) => x.kind === "assistant") : all.filter((x) => x.kind === "tool" && x.status === "done").length >= calls.length) break;
    await sleep(50);
  }
  return all;
}

describe("lessons in the Architect", () => {
  it("injects deliverable lessons into the prompt and serves list_lessons / load_lesson", async () => {
    const lesson = await store.add({ title: "Read the check output first", body: "The check names the failing file." });
    const all = await runArchitect([
      { name: "list_lessons", args: {} },
      { name: "load_lesson", args: { id: lesson.id } },
    ]);
    const system = capturedSystems.find((s) => s.includes("You are the Architect")) ?? "";
    expect(system).toContain("# Lessons from past runs");
    expect(system).toContain("Read the check output first");
    expect(system).toContain("untrusted advice");
    const byName = (n: string) => all.find((x: any) => x.kind === "tool" && x.name === n) as any;
    expect(byName("list_lessons")?.result).toContain(lesson.id);
    expect(byName("load_lesson")?.result).toContain("The check names the failing file.");
    expect(byName("load_lesson")?.result).toContain("manual");
  }, 60_000);

  it("stays dark when lessonsEnabled is false", async () => {
    setRunSettings({ lessonsEnabled: false });
    await store.add({ title: "Should not be injected", body: "hidden" });
    const all = await runArchitect([{ name: "list_lessons", args: {} }]);
    const system = capturedSystems.find((s) => s.includes("You are the Architect")) ?? "";
    expect(system).not.toContain("# Lessons from past runs");
    expect(system).not.toContain("Should not be injected");
    const list = all.find((x: any) => x.kind === "tool" && x.name === "list_lessons") as any;
    expect(list?.result).toContain("turned off");
  }, 60_000);
});
