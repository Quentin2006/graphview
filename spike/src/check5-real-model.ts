import { createGraphviewModels } from "./models.ts";
import { verdict } from "./proc.ts";

// Pinned explicitly (present in pi-ai 1.6.1's catalog; newer claude-haiku-5-5 also exists).
const HAIKU = "claude-haiku-4-5";
const { models, store } = createGraphviewModels();
if ((await store.read("anthropic")) === undefined) {
	console.log("SKIP check5 real Haiku call: run npm run login -- anthropic first");
	process.exit(0);
}
try {
	const haiku = models.getModel("anthropic", HAIKU);
	if (!haiku) throw new Error(`${HAIKU} is not in pi-ai's anthropic catalog`);
	const reply = await models.complete(haiku, { messages: [{ role: "user", content: "Reply with the single word: pong", timestamp: Date.now() }] });
	const text = reply.content.map((p: any) => (p.type === "text" ? p.text : "")).join("");
	verdict("check5 real Haiku call via Graphview credential store", reply.stopReason !== "error" && text.length > 0, `${haiku.id} -> "${text.slice(0, 60)}"`);
} catch (e) {
	verdict("check5 real Haiku call via Graphview credential store", false, String(e));
}
