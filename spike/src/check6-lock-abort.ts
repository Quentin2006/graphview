import { cleanup, newRunDir, spawnWorker, verdict } from "./proc.ts";
import { fmt, intervalsOf, overlapping, readEvents } from "./events.ts";

const NAME = "check6 aborting a queued call and aborting the holder both free the lock";
const dir = await newRunDir("check6");
const w = spawnWorker("lock-abort", dir);
try {
	const r = await w.waitTag("RESULT", 90_000);
	await w.exited;
	const ivs = intervalsOf(readEvents(dir), "bash-");
	const labels = [...new Set(ivs.map((i) => i.label))];
	const queuedDropped = r.before.queue.length === 2 && r.afterQueuedAbort.queue.length === 1;
	const c3Ran = typeof r.c3Answer === "string" && r.c3Answer.startsWith("done:");
	const idle = r.final.holder === null && r.final.queue.length === 0;
	// Only the holder (aborted) and the surviving waiter ever started bash; the aborted waiter never did.
	const pass = queuedDropped && c3Ran && idle && labels.length === 2 && overlapping(ivs).length === 0;
	verdict(NAME, pass, `queue ${r.before.queue.length}->${r.afterQueuedAbort.queue.length} after aborting a waiter; c3 ran="${r.c3Answer}"; final doc=${JSON.stringify(r.final)} [${fmt(ivs, ivs[0]?.start ?? 0)}]`);
	if (pass) await cleanup(dir);
} catch (e) {
	verdict(NAME, false, String(e));
	await w.kill();
}
