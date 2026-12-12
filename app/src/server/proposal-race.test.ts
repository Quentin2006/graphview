// Proposal file writes are serialized: a propose that started before an apply/discard must not be
// deleted (apply) or silently survive a discard that never saw it. The gated propose below holds
// its place in the queue between reading graph.json and writing proposal.json; without the
// per-graph lock the apply/discard runs straight through that window.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyProposal, createProposeHandler, deleteGraphState, discardProposal, readArchitect, readProposal, writeArchitect } from "./architect.ts";
import type { Engine } from "./engine/engine.ts";
import { validGraph } from "./testing/faux.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

let dir: string;
let dataDir: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "proposal-race-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  dir = mkdtempSync(join(tmpdir(), "proposal-race-proj-"));
  mkdirSync(join(dir, ".graph", "g"), { recursive: true });
  writeFileSync(join(dir, ".graph", "g", "graph.json"), `${JSON.stringify(validGraph("g"), null, 2)}\n`);
  await writeArchitect(dir, "g", { conversationId: 7, goal: "x", model: "fx/big" });
  // P1 is the pending proposal both races start from.
  expect((await createProposeHandler(dir)(7, { ...validGraph("g"), goal: "first proposal" })).ok).toBe(true);
});
afterEach(() => { delete process.env.GRAPHVIEW_DATA_DIR; });

/** Start a second propose and wait until it is inside its critical section (base already read). */
async function gatedPropose() {
  const entered = deferred<void>();
  const gate = deferred<void>();
  const settings = {
    resolveNodeModel: async () => {
      entered.resolve();
      await gate.promise;
      return { provider: "fx", modelId: "big" };
    },
  };
  const pending = createProposeHandler(dir, () => {}, { settings })(7, { ...validGraph("g"), goal: "second proposal" });
  await entered.promise;
  return { pending, release: () => gate.resolve() };
}

describe("proposal writes serialized with apply/discard", () => {
  it("an apply queued behind an in-flight propose applies that newer proposal instead of deleting it", async () => {
    const { pending, release } = await gatedPropose();
    const applied = applyProposal(dir, "g", null, () => {});
    await sleep(50); // without the lock the apply runs to completion here, on the stale P1
    release();
    expect((await pending).ok).toBe(true);
    const out = await applied;
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.result.graph.goal).toBe("second proposal");
    expect(await readProposal(dir, "g")).toBeNull();
    expect(existsSync(join(dir, ".graph", "g", "graph.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, ".graph", "g", "graph.json"), "utf8")).goal).toBe("second proposal");
  });

  it("a discard queued behind an in-flight propose discards that newer proposal", async () => {
    const { pending, release } = await gatedPropose();
    const discarded = discardProposal(dir, "g", null);
    await sleep(50); // without the lock the discard removes P1 here and P2 survives it
    release();
    expect((await pending).ok).toBe(true);
    expect(await discarded).toBe(true);
    expect(await readProposal(dir, "g")).toBeNull();
    // graph.json untouched: neither proposal was applied
    expect(JSON.parse(readFileSync(join(dir, ".graph", "g", "graph.json"), "utf8"))).toEqual(validGraph("g"));
  });

  it("delete does not deadlock when aborting the Architect waits for a propose queued on the lock", async () => {
    const proposed: { ok: boolean }[] = [];
    // Aborting the conversation waits for the pending propose tool call, which needs the proposal lock.
    const engine = {
      forgetGraph: async () => {
        proposed.push(await createProposeHandler(dir)(7, { ...validGraph("g"), goal: "during delete" }));
      },
    } as unknown as Engine;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("deleteGraphState deadlocked on the proposal lock")), 1000);
    });
    try {
      await expect(Promise.race([deleteGraphState(dir, "g", engine), timeout])).resolves.toBeUndefined();
    } finally {
      clearTimeout(timer);
    }
    expect(proposed[0]?.ok).toBe(true);
    expect(await readArchitect(dir, "g")).toBeNull();
  });
});
