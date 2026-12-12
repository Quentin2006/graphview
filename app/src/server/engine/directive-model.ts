// Test-only deterministic faux node model driven by DIRECTIVE: plans in node prompts.
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

/** Register the scripted faux provider only in an explicit demo process. */
export function registerDirectiveModels(models: { setProvider: (provider: any) => unknown }, enabled: boolean,
  architect?: (ctx: { messages: Message[] }) => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>): void {
  if (!enabled) return;
  for (const provider of directiveModels(architect).models.getProviders()) models.setProvider(provider);
}

/** DIRECTIVE: WRITE path|content; BASH command; ASKOPT question|a,b; PICK branch|reason; VERDICT approve|summary; SUBMIT. */
export function directiveModels(architect?: (ctx: { messages: Message[] }) => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const textOf = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c)
    ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const outputs = (first: string) => (/^# Your output contract([\s\S]*?)(?=\n\n|$)/m.exec(first)?.[1] ?? "")
    .split("\n").map((s) => s.trim().replace(/^- /, "")).filter((s) => s && !s.startsWith("Plus a written"));
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const sys = msgs.find((m) => m.role === "system");
    const sysText = sys ? getSystemMessageText(sys as any) : "";
    // The Architect's conversation shares the model: a scripted responder plays it.
    if (architect && (sysText.includes("You are the Architect in Graphview") || sysText.startsWith("You name software projects.") || (!sysText && textOf(msgs[0]?.content).startsWith("Goal: ")))) return architect(ctx);
    const plan = (/DIRECTIVE: (.*)/.exec(sysText)?.[1] ?? "");
    const actions = plan.split(";").map((s) => s.trim()).filter(Boolean);
    const first = textOf(msgs.find((m) => m.role === "user")?.content);
    const lastUser = msgs.findLastIndex((m) => m.role === "user");
    if (msgs.slice(lastUser + 1).some((m) => m.role === "toolResult" && textOf(m.content).includes("Graphview restarts the node automatically")))
      return fauxAssistantMessage("Waiting for the next attempt.");
    // After submit_route the engine says "Stop here."; ending the turn here keeps the next
    // directive in the plan for the condition's next loop pass instead of consuming it now.
    if (msgs.slice(lastUser + 1).some((m) => m.role === "toolResult" && textOf(m.content).includes("Stop here.")) && sysText.includes("# Routing decision"))
      return fauxAssistantMessage("Route recorded.");
    // A loop pass appends a "# Loop feedback" user turn: agents replay their plan from its start,
    // while a condition advances through its plan across passes (e.g. again, then pass).
    // An aborted tool call (a pause kills an in-flight turn) is not a completed step: it must not
    // consume the next directive, or a resumed node replays past the end of its plan. The exception
    // is ask_user: a pause resolves the parked question, so that step is done and the node moves on.
    const completed = (m: Message) => {
      if (m.role !== "toolResult") return false;
      const aborted = /Tool (\w+) was aborted/.exec(textOf(m.content));
      return !aborted || aborted[1] === "ask_user";
    };
    const segmentTools = msgs.slice(lastUser + 1).filter(completed).length;
    const idx = textOf(msgs[lastUser]?.content).includes("# Loop feedback") && !sysText.includes("# Routing decision")
      ? segmentTools
      : msgs.filter(completed).length;
    const action = actions[idx];
    if (!action) return fauxAssistantMessage("node finished.");
    const arg = (prefix: string) => action.slice(prefix.length);
    const pair = (rest: string): [string, string] => {
      const i = rest.indexOf("|");
      return [rest.slice(0, i).trim(), rest.slice(i + 1)];
    };
    if (action.startsWith("WRITE ")) {
      const [path, content] = pair(arg("WRITE "));
      return fauxAssistantMessage(fauxToolCall("write", { path, content: content.replaceAll("\\n", "\n") }), { stopReason: "toolUse" });
    }
    if (action.startsWith("BASH ")) return fauxAssistantMessage(fauxToolCall("bash", { command: arg("BASH ") }), { stopReason: "toolUse" });
    if (action.startsWith("ASK ")) return fauxAssistantMessage(fauxToolCall("ask_user", { question: arg("ASK ") }), { stopReason: "toolUse" });
    if (action.startsWith("ASKOPT ")) {
      const [question, list] = pair(arg("ASKOPT "));
      return fauxAssistantMessage(fauxToolCall("ask_user", { question, options: list.split(",").map((s) => s.trim()) }), { stopReason: "toolUse" });
    }
    if (action.startsWith("ROUTE ")) {
      const [route, reason] = pair(arg("ROUTE "));
      return fauxAssistantMessage(fauxToolCall("submit_route", { route, reason }), { stopReason: "toolUse" });
    }
    if (action.startsWith("PICK ")) {
      const [branch, reason] = pair(arg("PICK "));
      return fauxAssistantMessage(fauxToolCall("pick_branch", { branch, reason }), { stopReason: "toolUse" });
    }
    if (action.startsWith("VERDICT ")) {
      const [verdict, summary] = pair(arg("VERDICT "));
      return fauxAssistantMessage(fauxToolCall("submit_output", { verdict, summary, files: [] }), { stopReason: "toolUse" });
    }
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs(first), summary: "done" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 3000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

