import { cleanup, newRunDir, spawnWorker, verdict } from "./proc.ts";
import { fmt, intervalsOf, overlapping, readEvents } from "./events.ts";

let allOk = true;
const report = (name: string, pass: boolean, detail: string) => {
	verdict(name, pass, detail);
	allOk &&= pass;
};

// 6: abort a queued call, then abort the holder mid-run (its bash stops on abort).
{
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
		report(NAME, pass, `queue ${r.before.queue.length}->${r.afterQueuedAbort.queue.length} after aborting a waiter; c3 ran="${r.c3Answer}"; final doc=${JSON.stringify(r.final)} [${fmt(ivs, ivs[0]?.start ?? 0)}]`);
		if (pass) await cleanup(dir);
	} catch (e) {
		report(NAME, false, String(e));
		await w.kill();
	}
}

// 6b: the holder's bash ignores the abort and finishes under an aborted invocation context. Releasing with the hook's
// own context is refused there, which leaves the holder stuck until restart (fails without withoutAbortSignal).
{
	const NAME = "check6b aborting a holder that finishes under an aborted context still releases the lock";
	const dir = await newRunDir("check6b");
	const w = spawnWorker("lock-abort-holder", dir, { GV_TEST_IGNORE_ABORT: "1" });
	try {
		const r = await w.waitTag("RESULT", 45_000);
		await w.exited;
		const pass = typeof r.c2Answer === "string" && r.c2Answer.startsWith("done:") && r.final.holder === null && r.final.queue.length === 0;
		report(NAME, pass, `waiter ran="${r.c2Answer}" final doc=${JSON.stringify(r.final)}`);
		if (pass) await cleanup(dir);
	} catch (e) {
		report(NAME, false, String(e).split("\n").slice(0, 3).join(" | "));
		await w.kill();
	}
}
process.exitCode = allOk ? 0 : 1;
