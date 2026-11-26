// Child process used by the checks: `node src/worker.ts <scenario> <dir>`. Prints `@@ TAG {json}` lines.
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import { Answer, LockManager, buildRegistry } from "./app.ts";
import { ctx, openDb } from "./db.ts";
import { readEvents } from "./events.ts";
import { scriptedModels } from "./faux.ts";

const [scenario, dir] = process.argv.slice(2) as [string, string];
const say = (tag: string, data?: unknown) => console.log(`@@ ${tag}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hang = (): Promise<never> => new Promise(() => setInterval(() => {}, 1 << 30));
async function until<T>(what: string, fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 30_000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await fn();
		if (v) return v as T;
		if (Date.now() > end) throw new Error(`timeout: ${what}`);
		await sleep(20);
	}
}

const { models, model } = scriptedModels();
// Test-only knobs come from the worker's environment, never from production code paths.
const lock = new LockManager({
	lockEnabled: process.env.GV_TEST_LOCK_OFF ? false : true,
	ignoreAbort: Boolean(process.env.GV_TEST_IGNORE_ABORT),
	crashAt: (process.env.GV_TEST_CRASH_AT as "after-release" | "after-acquire" | undefined) || undefined,
});
const registry = buildRegistry(dir, lock);
const { harness, close } = await openDb(dir, models, registry);
lock.harness = harness;
await lock.reconcile(ctx); // prune dead holder/waiters against watchTaskGraph() and hand over, BEFORE resume()

const statePath = join(dir, "state.json");
const saveIds = (ids: unknown[]) => writeFileSync(statePath, JSON.stringify(ids));
const loadConvs = async (): Promise<Conversation[]> =>
	Promise.all((JSON.parse(readFileSync(statePath, "utf8")) as any[]).map(async (id) => (await harness.conversation(id, ctx))!));
const newConvs = async (n: number) => {
	const convs = await Promise.all(Array.from({ length: n }, () => harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model } }, ctx)));
	saveIds(convs.map((c) => c.id));
	return convs;
};
const answerText = async (conv: Conversation): Promise<string | undefined> => {
	const page = await conv.entries({}, 30, undefined, ctx);
	for (const e of page.items) {
		const m: any = e.model?.[0];
		if (m?.role === "assistant") {
			const t = (m.content as any[]).map((p) => (p.type === "text" ? p.text : "")).join("");
			if (t.startsWith("done:")) return t;
		}
	}
	return undefined;
};
/** Tool tasks currently asleep on a lock.* signal, read from watchTaskGraph(). */
const lockSleepers = async (): Promise<number[]> => {
	const watch = await harness.watchTaskGraph(ctx);
	const nodes = Object.values(watch.value.tasks) as any[];
	await watch.stop();
	return nodes.filter((n) => n.state.status === "sleeping" && n.state.signals?.some((s: any) => String(s.key).startsWith("lock."))).map((n) => Number(n.id));
};
const parkedSlot = (conv: Conversation) =>
	until("a parked (sleeping) tool call", async () => (await harness.snapshot(LiveDoc, conv.id, ctx))?.tools?.find((t: any) => t.status === "sleeping"));

try {
	switch (scenario) {
		case "concurrent": {
			const convs = await newConvs(3);
			const subs = await Promise.all(convs.map((c) => c.submit({ type: "input", content: "slow:800" }, ctx)));
			const settled = await Promise.all(subs.map((s) => s.wait(ctx)));
			const answers = await Promise.all(convs.map(answerText));
			const probe = new DatabaseSync(join(dir, "graphview.sqlite"), { readOnly: true });
			const journalMode = (probe.prepare("PRAGMA journal_mode").get() as any).journal_mode;
			probe.close();
			say("RESULT", { statuses: settled.map((s) => s.status), answers, journalMode });
			break;
		}
		case "ask-park": {
			const [c] = await newConvs(1);
			await c!.submit({ type: "input", content: "ask:What is 6x7?" }, ctx);
			const slot: any = await parkedSlot(c!);
			say("PARKED", { taskId: String(slot.taskId), status: slot.status });
			await hang();
			break;
		}
		case "ask-resume": {
			const [c] = await loadConvs();
			harness.resume();
			const slot: any = await parkedSlot(c!); // still parked after reopen, nothing re-asked
			const result = await harness.signal(slot.taskId, Answer, "answer", { text: "42" }, ctx);
			const text = await until("final answer", () => answerText(c!));
			say("RESULT", { parkedAfterRestart: slot.status, signalResult: result, answer: text });
			break;
		}
		case "slow-kill-1": {
			const [c] = await newConvs(1);
			await c!.submit({ type: "input", content: "slow:4000" }, ctx);
			await until("tool start", () => readEvents(dir).some((e) => e.kind === "START"));
			say("TOOL_STARTED");
			await hang();
			break;
		}
		case "slow-kill-2": {
			const [c] = await loadConvs();
			harness.resume();
			const text = await until("final answer", () => answerText(c!), 40_000);
			say("RESULT", { answer: text });
			break;
		}
		case "lock-nokill": {
			const convs = await newConvs(2);
			await Promise.all(convs.map((c) => c.submit({ type: "input", content: "npm test" }, ctx)));
			const answers = await Promise.all(convs.map((c) => until("answer", () => answerText(c), 40_000)));
			say("RESULT", { answers });
			break;
		}
		case "lock-abort-holder": {
			// Abort a holder whose bash does not stop on abort (GV_TEST_IGNORE_ABORT): the tool finishes under an
			// aborted invocation context, which is where a release with the hook's own context would be refused.
			const [c1, c2] = await newConvs(2);
			await c1!.submit({ type: "input", content: "npm test" }, ctx);
			await until("holder running", () => readEvents(dir).some((e) => e.kind === "START"));
			await c2!.submit({ type: "input", content: "npm test" }, ctx);
			await until("waiter asleep", async () => (await lockSleepers()).length === 1);
			await c1!.abort(ctx);
			const c2Answer = await until("waiter runs after holder abort", () => answerText(c2!), 40_000);
			const final = await until("lock idle", async () => {
				const st = await lock.state(ctx);
				return st.holder === null && st.queue.length === 0 ? st : undefined;
			});
			say("RESULT", { c2Answer, final });
			break;
		}
		case "lock-drop": {
			// A finished task id (-> closed/not_found) and a made-up id sit ahead of the real waiter; the hand-over
			// must drop both inside the release commit and grant the real waiter.
			const [c0, c1, c2] = await newConvs(3);
			await (await c0!.submit({ type: "input", content: "slow:50" }, ctx)).wait(ctx);
			const finished = readEvents(dir).find((e) => e.label.startsWith("slow-"))!.label.slice(5);
			await c1!.submit({ type: "input", content: "npm test" }, ctx);
			await until("holder running", () => readEvents(dir).some((e) => e.label.startsWith("bash-")));
			await c2!.submit({ type: "input", content: "npm test" }, ctx);
			await until("waiter asleep", async () => (await lockSleepers()).length === 1);
			const real = await lock.state(ctx);
			await lock.testInjectWaiters([{ taskId: Number(finished), key: "lock.dead.0" }, { taskId: 999_999, key: "lock.dead.1" }], ctx);
			const injected = await lock.state(ctx);
			const c2Answer = await until("real waiter granted after dead ones dropped", () => answerText(c2!), 40_000);
			const final = await until("lock idle", async () => {
				const st = await lock.state(ctx);
				return st.holder === null && st.queue.length === 0 ? st : undefined;
			});
			say("RESULT", { realQueue: real.queue.length, injectedQueue: injected.queue.length, c2Answer, final });
			break;
		}
		case "lock-crash-1": {
			// Fault injection (GV_TEST_CRASH_AT) SIGKILLs this process by itself; the parent just waits for it.
			const convs = await newConvs(2);
			await Promise.all(convs.map((c) => c.submit({ type: "input", content: "npm test" }, ctx)));
			await hang();
			break;
		}
		case "lock-abort": {
			const [c1, c2, c3] = await newConvs(3);
			await c1!.submit({ type: "input", content: "npm test" }, ctx);
			await until("holder running", () => readEvents(dir).some((e) => e.kind === "START"));
			await c2!.submit({ type: "input", content: "npm test" }, ctx);
			await until("first waiter asleep", async () => (await lockSleepers()).length === 1);
			await c3!.submit({ type: "input", content: "npm test" }, ctx);
			await until("second waiter asleep", async () => (await lockSleepers()).length === 2);
			const before = await lock.state(ctx);
			await c2!.abort(ctx); // abort a QUEUED call
			const afterQueuedAbort = await until("queued abort frees its slot", async () => {
				const st = await lock.state(ctx);
				return st.queue.length === 1 ? st : undefined;
			});
			await c1!.abort(ctx); // abort the HOLDER mid-run
			const c3Answer = await until("c3 runs after holder abort", () => answerText(c3!), 40_000);
			const final = await until("lock idle", async () => {
				const st = await lock.state(ctx);
				return st.holder === null && st.queue.length === 0 ? st : undefined;
			});
			say("RESULT", { before, afterQueuedAbort, final, c3Answer, c1Answer: (await answerText(c1!)) ?? null, c2Answer: (await answerText(c2!)) ?? null });
			break;
		}
		case "lock-kill-1": {
			const convs = await newConvs(2);
			await Promise.all(convs.map((c) => c.submit({ type: "input", content: "npm test" }, ctx)));
			await until("one running + one waiter asleep (watchTaskGraph)", async () => readEvents(dir).some((e) => e.kind === "START") && (await lockSleepers()).length === 1);
			say("KILLME", await lock.state(ctx));
			await hang();
			break;
		}
		case "lock-kill-2": {
			say("REBUILT", await lock.state(ctx));
			const convs = await loadConvs();
			harness.resume();
			const answers = await Promise.all(convs.map((c) => until("answer", () => answerText(c), 60_000)));
			say("RESULT", { answers });
			break;
		}
		default:
			throw new Error(`unknown scenario ${scenario}`);
	}
	await close();
	process.exit(0);
} catch (error) {
	console.error(error);
	process.exit(1);
}
