// Test-only: a deterministic faux node model. A node's system prompt carries `DIRECTIVE: <plan>` where <plan> is a
// `;`-separated list of actions. The model walks the transcript (durable across restart) and issues the next action:
//   WRITE <path>|<content>  -> tool write(path, content)
//   BASH <command>          -> tool bash(command)
//   ASK <question>          -> tool ask_user(question)
//   SUBMIT                  -> tool submit_output(files=the node's declared outputs, summary)
//   SUBMIT_ROUTE <name>     -> tool submit_route(route=name, reason) in a condition
//   SUBMIT ON RETRY         -> end the turn until a repair message arrives, then submit
//   HANG                    -> keep the model call pending for a few seconds (a live conversation)
// When the plan is exhausted the model ends its turn with a plain text reply.
import type { Message } from "@earendil-works/pi-ai";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p: any) => (p?.type === "text" ? p.text : "")).join("")
      : "";

/** The declared output files of the node, taken from its first-message "output contract" block. */
function declaredOutputs(firstMessage: string): string[] {
  const out = /# Your output contract([\s\S]*?)(?=\n\n|$)/.exec(firstMessage)?.[1] ?? "";
  const files = [...out.matchAll(/^- (.+)$/gm)].map((m) => m[1].trim());
  return files.filter((f) => !f.startsWith("Plus a written"));
}

export function nodeModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);

  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const system = msgs.find((m) => m.role === "system");
    // Pi Durable stores instructions in a system message's `sections`, not its (empty) content.
    const sys = system ? getSystemMessageText(system as any) : "";
    const plan = /DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "";
    const actions = plan.split(";").map((s) => s.trim()).filter(Boolean);

    const lastUser = msgs.findLastIndex((m) => m.role === "user");
    if (msgs.slice(lastUser + 1).some((m) => m.role === "toolResult" && textOf(m.content).includes("Graphview restarts the node automatically")))
      return fauxAssistantMessage("Waiting for the next attempt.");
    if (msgs.slice(lastUser + 1).some((m) => m.role === "toolResult" && textOf(m.content).includes("Stop here.")) && sys.includes("# Routing decision"))
      return fauxAssistantMessage("Route recorded.");
    const toolResults = msgs.filter((m) => m.role === "toolResult");
    const firstMessage = textOf(msgs.find((m) => m.role === "user")?.content);
    const outputs = declaredOutputs(firstMessage);
    // A loop pass appends a "# Loop feedback" user turn: agents replay their plan from its start,
    // while a condition advances through its plan across passes (e.g. again, then pass).
    const segmentTools = msgs.slice(lastUser + 1).filter((m) => m.role === "toolResult").length;
    const idx = textOf(msgs[lastUser]?.content).includes("# Loop feedback") && !sys.includes("# Routing decision")
      ? segmentTools
      : toolResults.length;

    if (idx >= actions.length) return fauxAssistantMessage("node finished.");
    const action = actions[idx];

    // A slow model call, for tests that need a live conversation with no tool running.
    if (action === "HANG") return new Promise<any>((resolve) => { setTimeout(() => resolve(fauxAssistantMessage("hung up.")), 5_000); });
    if (action.startsWith("WRITE ")) {
      const rest = action.slice(6);
      const i = rest.indexOf("|");
      const path = rest.slice(0, i).trim();
      const content = rest.slice(i + 1);
      return fauxAssistantMessage(fauxToolCall("write", { path, content }), { stopReason: "toolUse" });
    }
    if (action.startsWith("BASH ")) {
      return fauxAssistantMessage(fauxToolCall("bash", { command: action.slice(5) }), { stopReason: "toolUse" });
    }
    if (action.startsWith("ASK ")) {
      return fauxAssistantMessage(fauxToolCall("ask_user", { question: action.slice(4) }), { stopReason: "toolUse" });
    }
    if (action === "SUBMIT ON RETRY") {
      const lastUser = msgs.findLast((m) => m.role === "user");
      if (!/Your previous attempt failed|The output check failed/.test(textOf(lastUser?.content))) {
        return fauxAssistantMessage("Waiting for a retry.");
      }
    }
    if (action === "DEFAULT_ROUTE" || action.startsWith("SUBMIT_ROUTE ") || action.startsWith("ROUTE ")) {
      const route = action === "DEFAULT_ROUTE" ? undefined
        : action.startsWith("ROUTE ") ? action.slice("ROUTE ".length).split("|")[0]!.trim()
        : action.slice("SUBMIT_ROUTE ".length).trim();
      return fauxAssistantMessage(fauxToolCall("submit_route", { reason: "faux condition decision", ...(route === undefined ? {} : { route }) }), { stopReason: "toolUse" });
    }
    if (action === "SUBMIT" || action === "SUBMIT ON RETRY") {
      return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs, summary: "done: SUBMIT" }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("idle.");
  };

  faux.appendResponses(Array.from({ length: 2000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}