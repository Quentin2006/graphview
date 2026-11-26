import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { type Harness as HarnessT, Harness, type Registry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { acquireFileLock, LockHeldError } from "./filelock.ts";

export const ctx = BACKGROUND_CONTEXT;

/** One process per database (Pi Durable has no cross-process locking): see filelock.ts. */
export async function acquireDbLock(dir: string): Promise<() => Promise<void>> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	try {
		return await acquireFileLock(join(dir, "graphview.lock"));
	} catch (error) {
		if (error instanceof LockHeldError) throw new Error(`database ${dir} is already open: ${error.message}`);
		throw error;
	}
}

export type Opened = { harness: HarnessT; close: () => Promise<void> };

export async function openDb(dir: string, models: Models, registry: Registry): Promise<Opened> {
	const release = await acquireDbLock(dir);
	try {
		const storage = await openNodeSqliteStorage(join(dir, "graphview.sqlite"));
		const harness = await Harness.open(storage, { models, registry }, ctx);
		return {
			harness,
			close: async () => {
				await harness.close(ctx);
				await release();
			},
		};
	} catch (error) {
		await release();
		throw error;
	}
}
