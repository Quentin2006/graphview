import { describe, expect, it, vi } from "vitest";
import { assertQaOutput, waitForRunDone, type FetchLive } from "../scripts/qa-live-verify.ts";
import type { LiveRunState } from "./shared/runstate.ts";

const live = (patch: Partial<LiveRunState> = {}): { live: LiveRunState } => ({
  live: { status: "running", nodes: { a: { status: "running", conversationId: 1 } }, inbox: [], ...patch },
});
const noSleep = async () => {};
const seq = (views: Array<{ live: LiveRunState | null }>): FetchLive => {
  let i = 0;
  return vi.fn(async () => views[Math.min(i++, views.length - 1)]);
};
const opts = { deadline: Date.now() + 60_000, sleep: noSleep, pollMs: 1 };

describe("waitForRunDone", () => {
  it("does not pass on a merely-live run, and fails when it ends in attention", async () => {
    const fetchLive = seq([live(), live({ status: "attention", nodes: { a: { status: "failed", conversationId: 1 } } })]);
    await expect(waitForRunDone(fetchLive, opts)).rejects.toThrow(/attention.*a/);
  });

  it("returns only once the run is done", async () => {
    const fetchLive = seq([live(), live({ status: "done", nodes: { a: { status: "done", conversationId: 1 } } })]);
    await expect(waitForRunDone(fetchLive, opts)).resolves.toMatchObject({ status: "done" });
  });

  it("fails when a done-labelled run still has a failed node", async () => {
    const fetchLive = seq([live({ status: "done", nodes: { a: { status: "failed", conversationId: 1 } } })]);
    await expect(waitForRunDone(fetchLive, opts)).rejects.toThrow(/failed/);
  });

  it("times out instead of reporting success while still running", async () => {
    await expect(waitForRunDone(seq([live()]), { deadline: Date.now() - 1, sleep: noSleep })).rejects.toThrow(/deadline/);
  });
});

describe("assertQaOutput", () => {
  it("fails when the finished run produced no output (the harness must not write it itself)", () => {
    expect(() => assertQaOutput(null)).toThrow(/did not produce/);
  });

  it("fails on wrong content and passes on the run's expected content", () => {
    expect(() => assertQaOutput("something else\n")).toThrow(/does not contain/);
    expect(() => assertQaOutput("qa live ok\n")).not.toThrow();
  });
});
