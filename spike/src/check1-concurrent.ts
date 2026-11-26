import { cleanup, newRunDir, spawnWorker, verdict } from "./proc.ts";
import { fmt, intervalsOf, peakConcurrency, readEvents } from "./events.ts";

const dir = await newRunDir("check1");
const w = spawnWorker("concurrent", dir);
try {
	const result = await w.waitTag("RESULT", 60_000);
	await w.exited;
	const ivs = intervalsOf(readEvents(dir), "slow-");
	const peak = peakConcurrency(ivs);
	const ok = result.statuses.length === 3 && result.statuses.every((s: string) => s === "done") && result.answers.every((a: string) => a?.startsWith("done:")) && peak === 3 && result.journalMode === "wal";
	verdict("check1 three concurrent conversations on SQLite", ok, `statuses=${result.statuses} peakConcurrency=${peak} journal_mode=${result.journalMode} [${fmt(ivs, ivs[0]?.start ?? 0)}]`);
	if (ok) await cleanup(dir);
} catch (e) {
	verdict("check1 three concurrent conversations on SQLite", false, String(e));
	await w.kill();
}
