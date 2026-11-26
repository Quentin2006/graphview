import { cleanup, newRunDir, spawnWorker, verdict } from "./proc.ts";

const NAME = "check7 dead waiters (closed / not_found signal results) are dropped and the next live waiter is granted";
const dir = await newRunDir("check7");
const w = spawnWorker("lock-drop", dir);
try {
	const r = await w.waitTag("RESULT", 90_000);
	await w.exited;
	const pass = r.realQueue === 1 && r.injectedQueue === 3 && typeof r.c2Answer === "string" && r.c2Answer.startsWith("done:") && r.final.holder === null && r.final.queue.length === 0;
	verdict(NAME, pass, `queue ${r.realQueue}->${r.injectedQueue} with 2 dead entries; real waiter ran="${r.c2Answer}"; final doc=${JSON.stringify(r.final)}`);
	if (pass) await cleanup(dir);
} catch (e) {
	verdict(NAME, false, String(e));
	await w.kill();
}
