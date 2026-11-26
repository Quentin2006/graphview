import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((p: any) => (p?.type === "text" ? p.text : "")).join("")
			: "";

/**
 * Deterministic scripted model. Replies are derived from the transcript (not from a queue order), so concurrent
 * conversations and restarts in a new process behave the same:
 *   user "slow:<ms>"    -> tool slow({ms}); then "done: <tool result>"
 *   user "ask:<q>"      -> tool ask_user({question}); then "answer: <tool result>"
 *   user "npm test" ... -> tool bash({command}); then "done: <tool result>"
 */
export function scriptedModels() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const reply = (ctx: { messages: Message[] }) => {
		const msgs = ctx.messages;
		const last = msgs[msgs.length - 1];
		if (last?.role === "toolResult") return fauxAssistantMessage(`done: ${textOf(last.content)}`);
		const user = textOf(msgs.find((m) => m.role === "user")?.content);
		if (user.startsWith("slow:")) return fauxAssistantMessage(fauxToolCall("slow", { ms: Number(user.slice(5)) }), { stopReason: "toolUse" });
		if (user.startsWith("ask:")) return fauxAssistantMessage(fauxToolCall("ask_user", { question: user.slice(4) }), { stopReason: "toolUse" });
		return fauxAssistantMessage(fauxToolCall("bash", { command: user }), { stopReason: "toolUse" });
	};
	faux.appendResponses(Array.from({ length: 500 }, () => reply as any));
	const m = faux.getModel();
	return { models, model: { provider: m.provider, modelId: m.id } };
}
