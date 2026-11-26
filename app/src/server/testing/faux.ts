// Test-only: a deterministic faux Architect. First proposal is invalid (overlapping outputs + an unproduced
// input), the retry is valid; a discard note gets a plain answer instead of another proposal.
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p: any) => (p?.type === "text" ? p.text : "")).join("")
      : "";

export const invalidGraph = (name: string) => ({
  name,
  goal: "Build the thing",
  version: 1,
  parallelCap: 3,
  nodes: [
    { id: "a", title: "A", prompt: "write a", input: { files: [] }, output: { files: ["src/**"], summary: true }, checkpoint: false },
    { id: "b", title: "B", prompt: "write b", input: { files: ["missing.md"] }, output: { files: ["src/x.ts"], summary: true }, checkpoint: false },
  ],
  edges: [],
});

export const validGraph = (name: string) => ({
  name,
  goal: "Build the thing",
  version: 1,
  parallelCap: 3,
  nodes: [
    { id: "a", title: "A", prompt: "write a", input: { files: [] }, output: { files: ["src/a.ts"], summary: true }, checkpoint: false },
    { id: "b", title: "B", prompt: "write b", input: { files: ["src/a.ts"] }, output: { files: ["src/b.ts"], summary: true }, checkpoint: false },
  ],
  edges: [{ from: "a", to: "b", label: "src/a.ts" }],
});

export function proposalModels(name = "g") {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const last = msgs[msgs.length - 1];
    const lastUser = textOf([...msgs].reverse().find((m) => m.role === "user")?.content);
    if (last?.role !== "toolResult" && /discarded your proposal/i.test(lastUser)) {
      return fauxAssistantMessage("Understood — what should change?");
    }
    const calls = msgs.filter(
      (m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p: any) => p.type === "toolCall" && p.name === "propose_graph"),
    ).length;
    if (last?.role === "toolResult") {
      return calls % 2 === 1
        ? fauxAssistantMessage(fauxToolCall("propose_graph", { graph: validGraph(name) }), { stopReason: "toolUse" })
        : fauxAssistantMessage("The proposal is ready — review it on the right.");
    }
    return fauxAssistantMessage(fauxToolCall("propose_graph", { graph: invalidGraph(name) }), { stopReason: "toolUse" });
  };
  faux.appendResponses(Array.from({ length: 200 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}
