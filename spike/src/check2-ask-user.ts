import { cleanup, newRunDir, spawnWorker, verdict } from "./proc.ts";
import { readEvents } from "./events.ts";

const NAME = "check2 ask_user parks across SIGKILL, signal after restart completes it";
const dir = await newRunDir("check2");
const w1 = spawnWorker("ask-park", dir);
try {
	const parked = await w1.waitTag("PARKED");
	await w1.kill(); // SIGKILL while parked
	const w2 = spawnWorker("ask-resume", dir);
	const result = await w2.waitTag("RESULT", 60_000);
	await w2.exited;
	const ok = result.parkedAfterRestart === "sleeping" && result.signalResult === "delivered";
	const asked = readEvents(dir).filter((e) => e.kind === "ASKED").length; // one park, never re-asked after restart
	const answered = typeof result.answer === "string" && result.answer.includes("42");
	verdict(NAME, Boolean(ok) && answered && asked === 1, `parked task ${parked.taskId} -> after restart: ${result.parkedAfterRestart}, signal=${JSON.stringify(result.signalResult)}, final="${result.answer}", ask_user started ${asked}x`);
	if (ok && answered && asked === 1) await cleanup(dir);
} catch (e) {
	verdict(NAME, false, String(e));
	await w1.kill();
}
