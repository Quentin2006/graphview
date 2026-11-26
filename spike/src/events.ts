import { readFileSync } from "node:fs";
import { eventLog } from "./app.ts";

export type Ev = { ts: number; pid: number; label: string; kind: "START" | "END" | "ASKED" };
export type Interval = { label: string; pid: number; start: number; end?: number };

export const readEvents = (dir: string): Ev[] => {
	try {
		return readFileSync(eventLog(dir), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => {
				const [ts, pid, label, kind] = l.split(" ");
				return { ts: Number(ts), pid: Number(pid), label: label!, kind: kind as Ev["kind"] };
			});
	} catch {
		return [];
	}
};

/** START..END per (pid,label); an interval without END was cut off (killed). */
export const intervalsOf = (events: Ev[], prefix: string): Interval[] => {
	const open = new Map<string, Interval>();
	const out: Interval[] = [];
	for (const e of events.filter((e) => e.label.startsWith(prefix))) {
		const k = `${e.pid}/${e.label}`;
		if (e.kind === "START") {
			const iv = { label: e.label, pid: e.pid, start: e.ts };
			open.set(k, iv);
			out.push(iv);
		} else if (e.kind === "END") {
			const iv = open.get(k);
			if (iv) iv.end = e.ts;
		}
	}
	return out;
};

export const overlapping = (ivs: Interval[]): Array<[Interval, Interval]> => {
	const done = ivs.filter((i) => i.end !== undefined);
	const bad: Array<[Interval, Interval]> = [];
	for (let i = 0; i < done.length; i++)
		for (let j = i + 1; j < done.length; j++) if (done[i]!.start < done[j]!.end! && done[j]!.start < done[i]!.end!) bad.push([done[i]!, done[j]!]);
	return bad;
};

export const peakConcurrency = (ivs: Interval[]): number => {
	const pts = ivs.flatMap((i) => [[i.start, 1], [i.end ?? i.start, -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let cur = 0, peak = 0;
	for (const [, d] of pts) peak = Math.max(peak, (cur += d));
	return peak;
};

export const fmt = (ivs: Interval[], t0: number) =>
	ivs.map((i) => `${i.label}@${i.pid} ${i.start - t0}ms..${i.end === undefined ? "KILLED" : `${i.end - t0}ms`}`).join("; ");
