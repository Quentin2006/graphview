import { cleanup, newRunDir, spawnWorker, verdict } from "./proc.ts";
import { fmt, intervalsOf, overlapping, readEvents } from "./events.ts";

const NAME = "check4n negative control (lock disabled => the same scenario MUST overlap)";
const dir = await newRunDir("check4n");
const w = spawnWorker("lock-nokill", dir, { GV_TEST_LOCK_OFF: "1" });
try {
	await w.waitTag("RESULT", 60_000);
	await w.exited;
	const ivs = intervalsOf(readEvents(dir), "bash-");
	const bad = overlapping(ivs);
	verdict(NAME, bad.length > 0, `${bad.length} overlapping pair(s) without the lock [${fmt(ivs, ivs[0]?.start ?? 0)}]`);
	if (bad.length > 0) await cleanup(dir);
} catch (e) {
	verdict(NAME, false, String(e));
	await w.kill();
}
