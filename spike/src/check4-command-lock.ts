import { cleanup, newRunDir, spawnWorker, verdict, type Worker } from "./proc.ts";
import { fmt, intervalsOf, overlapping, readEvents } from "./events.ts";

const NAME = "check4 command lock (beforeTool parks with sleep.signals; holder lives in SQLite)";
let ok = true;
const notes: string[] = [];
const record = (label: string, pass: boolean, detail: string) => {
	notes.push(`${label}: ${pass ? "PASS" : "FAIL"} ${detail}`);
	ok &&= pass;
};
const summary = (dir: string) => {
	const ivs = intervalsOf(readEvents(dir), "bash-");
	return { ivs, bad: overlapping(ivs), labels: [...new Set(ivs.map((i) => i.label))] };
};

// 4a: two conversations, no kill: the two `npm test` calls never overlap.
{
	const dir = await newRunDir("check4a");
	const w = spawnWorker("lock-nokill", dir);
	try {
		await w.waitTag("RESULT", 60_000);
		await w.exited;
		const { ivs, bad } = summary(dir);
		const pass = ivs.length === 2 && ivs.every((i) => i.end !== undefined) && bad.length === 0;
		record("4a no kill", pass, `[${fmt(ivs, ivs[0]?.start ?? 0)}]`);
		if (pass) await cleanup(dir);
	} catch (e) {
		record("4a no kill", false, String(e));
		await w.kill();
	}
}

// 4b: external SIGKILL with one running and one waiter asleep (checked via watchTaskGraph).
{
	const dir = await newRunDir("check4b");
	const w1 = spawnWorker("lock-kill-1", dir);
	try {
		const kill = await w1.waitTag("KILLME");
		await w1.kill();
		const startedBefore = new Set(intervalsOf(readEvents(dir), "bash-").map((i) => i.label));
		const w2 = spawnWorker("lock-kill-2", dir);
		const rebuilt = await w2.waitTag("REBUILT");
		await w2.waitTag("RESULT", 90_000);
		await w2.exited;
		const { ivs, bad, labels } = summary(dir);
		const queued = labels.find((l) => !startedBefore.has(l));
		const ran = ivs.some((i) => i.label === queued && i.pid === w2.child.pid && i.end !== undefined);
		record("4b SIGKILL running+queued", bad.length === 0 && labels.length === 2 && ran, `doc@kill=${JSON.stringify(kill)} doc@reopen=${JSON.stringify(rebuilt)} [${fmt(ivs, ivs[0]?.start ?? 0)}]`);
		if (bad.length === 0 && ran) await cleanup(dir);
	} catch (e) {
		record("4b SIGKILL running+queued", false, String(e));
		await w1.kill();
	}
}

// 4c / 4d: fault injection. The first process SIGKILLs itself right after the named commit.
async function crashCase(label: string, crashAt: string, expectTwoRunsOfHolder: boolean) {
	const dir = await newRunDir(`check4-${crashAt}`);
	const w1: Worker = spawnWorker("lock-crash-1", dir, { GV_TEST_CRASH_AT: crashAt });
	try {
		const exit = await Promise.race([w1.exited, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("injected crash never happened")), 30_000))]);
		const w2 = spawnWorker("lock-kill-2", dir);
		const rebuilt = await w2.waitTag("REBUILT");
		await w2.waitTag("RESULT", 90_000);
		await w2.exited;
		const { ivs, bad, labels } = summary(dir);
		const reruns = labels.some((l) => ivs.filter((i) => i.label === l && i.end !== undefined).length === 2);
		const pass = exit.signal === "SIGKILL" && bad.length === 0 && labels.length === 2 && (!expectTwoRunsOfHolder || reruns);
		record(label, pass, `crash=${exit.signal} doc@reopen=${JSON.stringify(rebuilt)} [${fmt(ivs, ivs[0]?.start ?? 0)}]`);
		if (pass) await cleanup(dir);
	} catch (e) {
		record(label, false, String(e));
		await w1.kill();
	}
}
// 4c: A released (B is now holder+granted), process dies before A's terminal commit; A replays bash with its old
//     grant while B holds the lock. It must re-queue behind B, not overlap.
await crashCase("4c crash after release, before holder's terminal commit", "after-release", true);
// 4d: holder committed to SQLite, process dies before the hook returns: no wedge, no overlap.
await crashCase("4d crash right after holder commit", "after-acquire", false);

verdict(NAME, ok, `\n  ${notes.join("\n  ")}`);
