import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { spikeDataDir } from "./paths.ts";

export const newRunDir = async (name: string) => {
	const dir = join(spikeDataDir(), `${name}-${Date.now()}`);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	return dir;
};
export const cleanup = (dir: string) => rm(dir, { recursive: true, force: true });

export type Worker = {
	child: ChildProcess;
	lines: string[];
	/** Resolve with the JSON after `@@ <tag> `. */
	waitTag(tag: string, timeoutMs?: number): Promise<any>;
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	kill(): Promise<void>;
};

/** Run `node src/worker.ts <scenario> <dir>` as a separate process; tags are printed as `@@ TAG {json}`. */
export function spawnWorker(scenario: string, dir: string, env: Record<string, string> = {}): Worker {
	const child = spawn(process.execPath, ["src/worker.ts", scenario, dir], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
	const lines: string[] = [];
	const listeners: Array<() => void> = [];
	let buf = "";
	child.stdout!.on("data", (d) => {
		buf += d;
		let i: number;
		while ((i = buf.indexOf("\n")) >= 0) {
			lines.push(buf.slice(0, i));
			buf = buf.slice(i + 1);
			for (const l of listeners) l();
		}
	});
	child.stderr!.on("data", (d) => lines.push(`[stderr] ${String(d).trimEnd()}`));
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
		child.on("exit", (code, signal) => resolve({ code, signal })),
	);
	const waitTag = (tag: string, timeoutMs = 60_000) =>
		new Promise<any>((resolve, reject) => {
			const find = () => {
				const line = lines.find((l) => l.startsWith(`@@ ${tag} `) || l === `@@ ${tag}`);
				if (line === undefined) return false;
				const json = line.slice(`@@ ${tag}`.length).trim();
				resolve(json ? JSON.parse(json) : undefined);
				return true;
			};
			if (find()) return;
			const timer = setTimeout(() => reject(new Error(`timeout waiting for ${tag}\n${lines.join("\n")}`)), timeoutMs);
			const check = () => {
				if (find()) {
					clearTimeout(timer);
					listeners.splice(listeners.indexOf(check), 1);
				}
			};
			listeners.push(check);
			void exited.then(() => {
				if (!find()) {
					clearTimeout(timer);
					reject(new Error(`worker exited before ${tag}\n${lines.join("\n")}`));
				}
			});
		});
	return {
		child,
		lines,
		waitTag,
		exited,
		kill: async () => {
			child.kill("SIGKILL");
			await exited;
		},
	};
}

export const verdict = (name: string, ok: boolean, detail: string) => {
	console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
	process.exitCode = ok ? 0 : 1;
};
