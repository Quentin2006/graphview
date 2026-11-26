// The Graphview-side extension used by the spike: slow/ask_user/bash tools + the command-lock beforeTool hook.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, withoutAbortSignal } from "@earendil-works/chord/context";
import { bool, num, obj, str } from "@earendil-works/pi-schema";
import {
	createRegistry,
	defineDoc,
	defineExtension,
	defineSignal,
	defineTool,
	type Harness,
	hook,
	type Tx,
	ToolTask,
} from "@earendil-works/pi-durable";
import { ctx } from "./db.ts";

export const Answer = defineSignal({ name: "app.answer", version: 1, schema: obj({ text: str() }) });
export const Grant = defineSignal({ name: "app.lock-grant", version: 1, schema: obj({ ok: bool() }) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sleep that ends early (returning true) when `signal` aborts. */
const abortableSleep = (ms: number, signal?: AbortSignal): Promise<boolean> =>
	new Promise((resolve) => {
		if (signal?.aborted) return resolve(true);
		const timer = setTimeout(() => resolve(false), ms);
		signal?.addEventListener("abort", () => (clearTimeout(timer), resolve(true)), { once: true });
	});

/** Append-only event log used by the checks to prove ordering/overlap. One line per event. */
export const eventLog = (dir: string) => join(dir, "events.log");
const logEvent = (dir: string, label: string, kind: string) =>
	appendFileSync(eventLog(dir), `${Date.now()} ${process.pid} ${label} ${kind}\n`);

// ---- command lock -----------------------------------------------------------------------------------------------
// TODO(phase 3): this anchored regex only catches commands that START with npm/pnpm/yarn. `cd x && npm test`,
// `npx vitest`, `make test`, `bash -c "npm test"` etc. slip through. Phase 3 needs real shell parsing (or a
// deny-by-default classification) and a per-graph list of shared-state commands.
const SHARED = /^\s*(npm|pnpm|yarn)\s+(test|install|run\s+build)\b/;
/** Per-command base for the grant key, derived inside the hook from the call's arguments alone. */
export const lockKeyOf = (args: Record<string, unknown>): string | undefined => {
	const command = String(args.command ?? "");
	return SHARED.test(command) ? `lock.${Buffer.from(command).toString("base64url")}` : undefined;
};

type Entry = { taskId: number; key: string };
type LockState = { holder: Entry | null; queue: Entry[]; seq: number };

/**
 * The lock's single source of truth: a Pi Durable session document in the SAME SQLite file. Every change to it
 * (enqueue, release, hand-over) happens in one commit together with the `tx.signal()` that wakes the next holder, so
 * a crash can never leave "holder changed, grant not delivered" (or the reverse).
 */
export const LockDoc = defineDoc<LockState>({
	kind: "app.command-lock",
	version: 1,
	scope: "session",
	initial: () => ({ holder: null, queue: [], seq: 0 }),
	checkpointWhen: () => false,
});

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

export type TestOptions = {
	/** Test only: disable the lock (negative control). */
	lockEnabled?: boolean;
	/** Test only: fault injection, SIGKILL this process right after the named commit. */
	crashAt?: "after-release" | "after-acquire";
	/** Test only: a bash that keeps running after its call was abort-marked (hits the aborted-context release path). */
	ignoreAbort?: boolean;
};

export class LockManager {
	harness!: Harness;
	readonly test: TestOptions;
	constructor(test: TestOptions = {}) {
		this.test = test;
	}
	#crash(point: NonNullable<TestOptions["crashAt"]>) {
		if (this.test.crashAt === point) process.kill(process.pid, "SIGKILL");
	}

	/**
	 * Idempotent. Granted only when the DURABLE holder is this task, so an old grant signal from an earlier
	 * acquire (or a replayed call) can never bypass the lock. Otherwise enqueue under a fresh per-acquire key.
	 */
	async acquire(taskId: number, base: string, context: Context): Promise<{ granted: true } | { granted: false; key: string }> {
		const result = await this.harness.commit(async (tx) => {
			const doc = await tx.doc(LockDoc);
			if (doc.holder?.taskId === taskId) return { granted: true } as const;
			const queued = doc.queue.find((e) => e.taskId === taskId);
			if (queued) return { granted: false, key: queued.key } as const;
			const key = `${base}.${doc.seq}`;
			doc.seq = doc.seq + 1;
			if (doc.holder === null && doc.queue.length === 0) {
				doc.holder = { taskId, key };
				return { granted: true } as const;
			}
			doc.queue = [...plain(doc.queue), { taskId, key }];
			return { granted: false, key } as const;
		}, context);
		if (result.granted) this.#crash("after-acquire");
		return result;
	}

	/** Remove `taskId` (holder or waiter) and hand the lock to the next live waiter, all in one commit. */
	async release(taskId: number, context: Context): Promise<void> {
		await this.harness.commit((tx) => this.#rebalance(tx, (id) => id !== taskId), context);
		this.#crash("after-release");
	}

	/** Startup, before resume(): drop holder/waiters whose task is no longer live (graph) and hand over. */
	async reconcile(context: Context): Promise<void> {
		const watch = await this.harness.watchTaskGraph(context);
		const live = new Set(Object.values(watch.value.tasks).map((n) => Number(n.id)));
		await watch.stop();
		await this.harness.commit((tx) => this.#rebalance(tx, (id) => live.has(id)), context);
	}

	/** Test only: put arbitrary waiters into the queue (to exercise the dead-waiter drop path). */
	async testInjectWaiters(entries: Entry[], context: Context): Promise<void> {
		await this.harness.commit(async (tx) => {
			const doc = await tx.doc(LockDoc);
			doc.queue = [...entries, ...plain(doc.queue)];
		}, context);
	}

	async state(context: Context): Promise<LockState> {
		return this.harness.commit(async (tx) => plain(await tx.doc(LockDoc)), context);
	}

	async #rebalance(tx: Tx, keep: (taskId: number) => boolean): Promise<void> {
		const doc = await tx.doc(LockDoc);
		let holder: Entry | null = plain(doc.holder);
		const queue: Entry[] = plain(doc.queue).filter((e: Entry) => keep(e.taskId));
		if (holder !== null && !keep(holder.taskId)) holder = null;
		if (holder === null) {
			while (queue.length > 0) {
				const next = queue.shift()!;
				// `closed` / `not_found` / `invalid`: that waiter can never run; drop it and try the next one.
				const result = await tx.signal(next.taskId as never, Grant, next.key, { ok: true });
				if (result === "delivered" || result === "duplicate") {
					holder = next;
					break;
				}
			}
		}
		doc.holder = holder;
		doc.queue = queue;
	}
}

export function buildRegistry(dir: string, lock: LockManager) {
	const slow = defineTool({
		name: "slow",
		description: "Sleep for ms milliseconds",
		parameters: obj({ ms: num() }),
		replay: "safe",
		execute: async ({ ms }, api) => {
			logEvent(dir, `slow-${api.taskId}`, "START");
			await sleep(ms);
			logEvent(dir, `slow-${api.taskId}`, "END");
			return { output: [{ type: "text", text: `slept ${ms}` }] };
		},
	});

	const askUser = defineTool({
		name: "ask_user",
		description: "Ask the user a question and wait for the answer",
		parameters: obj({ question: str() }),
		replay: "safe", // a crash just before parking re-asks cleanly
		execute: async (_args, api, context) => {
			const state = await api.readSignal(Answer, "answer", context);
			if (state?.kind === "value") return { output: [{ type: "text", text: state.value.text }] };
			if (state !== undefined) return { output: [{ type: "text", text: "no answer" }], isError: true };
			logEvent(dir, `ask-${api.taskId}`, "ASKED"); // counted by check2: must be exactly once
			return { kind: "sleep", signals: [Answer.key("answer")] } as any;
		},
	});

	// Fake shared-state command runner: `npm test` = 2 s of work. Honours abort.
	const bash = defineTool({
		name: "bash",
		description: "Run a shell command",
		parameters: obj({ command: str() }),
		replay: "safe",
		execute: async ({ command }, api, context) => {
			// Second line of defence (found by check 4c): once a call has passed its beforeTool gate, Pi Durable never
			// runs the gate again for that call, so a replay after a crash (e.g. between our release and the call's
			// terminal commit) would run with no lock. execute() DOES run again on replay, so it re-checks the durable
			// holder and parks on a fresh key if the lock now belongs to someone else.
			const base = lockKeyOf({ command });
			if (base !== undefined && lock.test.lockEnabled !== false) {
				const held = await lock.acquire(Number(api.taskId), base, context);
				if (!held.granted) return { kind: "sleep", signals: [Grant.key(held.key)] } as any;
			}
			logEvent(dir, `bash-${api.taskId}`, "START");
			const aborted = await abortableSleep(2000, lock.test.ignoreAbort ? undefined : context.abortSignal);
			logEvent(dir, `bash-${api.taskId}`, "END"); // an aborted run ends its interval at the abort
			if (aborted) return { output: [{ type: "text", text: "aborted" }], isError: true };
			return { output: [{ type: "text", text: `ran: ${command}` }] };
		},
	});

	const commandLock = defineExtension({
		name: "command-lock",
		hooks: [
			hook(ToolTask, {
				// Parks via { sleep: { signals } } (never waits in-process), so there is nothing for the hook's own
				// context.signal to interrupt; the contexts passed here are the hook's own.
				beforeTool: async (call, api, context) => {
					const base = lockKeyOf(call.arguments as Record<string, unknown>);
					if (call.name !== "bash" || base === undefined || lock.test.lockEnabled === false) return undefined;
					const result = await lock.acquire(Number(api.taskId), base, context);
					if (result.granted) return undefined;
					return { sleep: { signals: [Grant.key(result.key)] } };
				},
				// Runs for results, errors and aborts alike, so aborting a queued call or the holder frees the lock.
				afterTool: async (call, _result, api, context) => {
					const base = lockKeyOf(call.arguments as Record<string, unknown>);
					if (call.name === "bash" && base !== undefined && lock.test.lockEnabled !== false) // An abort-marked task's invocation context is already aborted and Pi's commit path refuses to write on an
					// aborted context, so release with the signal stripped (as Pi's own abort cleanup does).
					await lock.release(Number(api.taskId), withoutAbortSignal(context));
					return undefined;
				},
			}),
		],
	});

	const registry = createRegistry();
	registry.install(defineExtension({ name: "app-tools", tools: [slow, askUser, bash] }));
	registry.install(commandLock);
	return registry;
}
