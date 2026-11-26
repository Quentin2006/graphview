import { cleanup, newRunDir, spawnWorker, verdict } from "./proc.ts";
import { fmt, intervalsOf, readEvents } from "./events.ts";

const NAME = "check3 run SIGKILLed mid-tool resumes after reopen + resume()";
const dir = await newRunDir("check3");
const w1 = spawnWorker("slow-kill-1", dir);
try {
	await w1.waitTag("TOOL_STARTED");
	await w1.kill();
	const w2 = spawnWorker("slow-kill-2", dir);
	const result = await w2.waitTag("RESULT", 60_000);
	await w2.exited;
	const ivs = intervalsOf(readEvents(dir), "slow-");
	const killed = ivs.filter((i) => i.end === undefined).length;
	const finished = ivs.filter((i) => i.end !== undefined && i.pid === w2.child.pid).length;
	const ok = killed === 1 && finished === 1 && String(result.answer).startsWith("done:");
	verdict(NAME, ok, `tool runs: [${fmt(ivs, ivs[0]?.start ?? 0)}] final="${result.answer}"`);
	if (ok) await cleanup(dir);
} catch (e) {
	verdict(NAME, false, String(e));
	await w1.kill();
}
