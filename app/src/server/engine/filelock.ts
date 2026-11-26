import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { link, mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Linux process start time (jiffies since boot) so a recycled pid is not mistaken for the owner. */
const startTime = (pid: number): string => {
	try {
		const s = readFileSync(`/proc/${pid}/stat`, "utf8");
		return s.slice(s.lastIndexOf(")") + 2).split(" ")[19] ?? "";
	} catch {
		return "";
	}
};

const ownerAlive = (owner: string): boolean => {
	const [pidText, start] = owner.split(":");
	const pid = Number.parseInt(pidText ?? "", 10);
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	const now = startTime(pid);
	return start === "" || now === "" || start === now; // unknown start time: fall back to "pid exists"
};

/** Remove `<lock>.<pid>.<uuid>.tmp` files left by a process that died between writing and link(). */
async function sweepStaleTemps(path: string): Promise<void> {
	const prefix = `${basename(path)}.`;
	for (const name of await readdir(dirname(path)).catch(() => [] as string[])) {
		if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
		const pid = Number.parseInt(name.slice(prefix.length), 10);
		if (Number.isInteger(pid) && pid !== process.pid && !ownerAlive(`${pid}:`)) await rm(`${dirname(path)}/${name}`, { force: true });
	}
}

export class LockHeldError extends Error {}

/**
 * Cross-process lock file. The lock is created atomically WITH its content (write temp, then link(), which fails with
 * EEXIST) so nobody reads a half-written lock. The content is `pid:starttime:uuid`. A lock is only taken over when its
 * recorded owner is dead (never by age), and the takeover itself is serialized by an O_EXCL directory so two
 * recoverers cannot both delete and re-create. release() only removes a lock that still carries our own token.
 */
export async function acquireFileLock(path: string, options: { waitMs?: number } = {}): Promise<() => Promise<void>> {
	const token = `${process.pid}:${startTime(process.pid)}:${randomUUID()}`;
	const deadline = Date.now() + (options.waitMs ?? 0);
	await sweepStaleTemps(path);
	for (;;) {
		const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(tmp, token, { mode: 0o600 });
		try {
			await link(tmp, path);
			await rm(tmp, { force: true });
			return async () => {
				if ((await readFile(path, "utf8").catch(() => "")) === token) await rm(path, { force: true });
			};
		} catch (error) {
			await rm(tmp, { force: true });
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const owner = (await readFile(path, "utf8").catch(() => "")).trim();
		if (owner !== "" && !ownerAlive(owner)) {
			await takeOver(path, owner); // then loop and create it ourselves
			continue;
		}
		if (Date.now() >= deadline) throw new LockHeldError(`${path} is held by ${owner.split(":")[0] || "another process"}`);
		await sleep(50);
	}
}

async function takeOver(path: string, staleOwner: string): Promise<void> {
	const mutex = `${path}.takeover`;
	for (let i = 0; i < 200; i++) {
		try {
			await mkdir(mutex);
			try {
				// Re-check under the mutex: only delete the very lock we judged stale.
				if ((await readFile(path, "utf8").catch(() => "")).trim() === staleOwner) await rm(path, { force: true });
			} finally {
				await rmdir(mutex).catch(() => undefined);
			}
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// A recoverer died holding the mutex (it is held for milliseconds): clear it once it is clearly abandoned.
			const age = await stat(mutex).then((s) => Date.now() - s.mtimeMs, () => 0);
			if (age > 10_000) await rmdir(mutex).catch(() => undefined);
			await sleep(25);
		}
	}
	throw new Error(`could not take over stale lock ${path}`);
}
