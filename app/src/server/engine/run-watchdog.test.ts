// The watchdog's pure decisions: what counts as activity, what counts as parked, and when to raise.
import { expect, it } from "vitest";
import { heartbeatSignature, liveParked, normalizeNodeRec, watchdogVerdict } from "./run.ts";

const MIN = 60_000;

it("the heartbeat signature moves with the generation, tools and compactions", () => {
  const base = { run: {}, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }, tools: [], nestedTools: [], compactions: [] };
  expect(heartbeatSignature(base)).toBe(heartbeatSignature(structuredClone(base)));
  expect(heartbeatSignature({ ...base, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "hi there" }] } } }))
    .not.toBe(heartbeatSignature(base));
  expect(heartbeatSignature({ ...base, tools: [{ callId: "c1", status: "running", output: "abc" }] }))
    .not.toBe(heartbeatSignature(base));
  expect(heartbeatSignature({ ...base, compactions: [{ taskId: 7, attempt: 2 }] })).not.toBe(heartbeatSignature(base));
});

it("a conversation parked on a person or a retry is not a stall", () => {
  const now = 1_000_000;
  expect(liveParked({ tools: [{ callId: "c", status: "waiting" }] }, now)).toBe(true);
  expect(liveParked({ tools: [{ callId: "c", status: "sleeping" }] }, now)).toBe(true);
  expect(liveParked({ generation: { retry: { at: now + 1 } } }, now)).toBe(true);
  expect(liveParked({ generation: { deferred: { pollAt: now + 1 } } }, now)).toBe(true);
  expect(liveParked({ generation: { retry: { at: now - 1 } }, tools: [{ status: "running" }] }, now)).toBe(false);
});

const input = (over: Partial<Parameters<typeof watchdogVerdict>[0]> = {}) => ({
  now: 100 * MIN, stallMs: 30 * MIN, deadlineMs: 0,
  heartbeatAt: 90 * MIN, signature: "a", liveSignature: "a", activeMs: 5 * MIN, parked: false, ...over,
});

it("refreshes the heartbeat when the live conversation moved", () => {
  expect(watchdogVerdict(input({ liveSignature: "b" }))).toEqual({ action: "heartbeat", at: 100 * MIN, signature: "b" });
});

it("raises a node whose signature did not change inside the stall window", () => {
  expect(watchdogVerdict(input({ heartbeatAt: 60 * MIN }))).toMatchObject({ action: "stall" });
  expect(watchdogVerdict(input({ heartbeatAt: 90 * MIN }))).toBeNull(); // still inside the window
  expect(watchdogVerdict(input({ stallMs: 0, heartbeatAt: null }))).toBeNull(); // watchdog off
});

it("raises a node past its active-time deadline even when it is still moving", () => {
  expect(watchdogVerdict(input({ deadlineMs: 5 * MIN, activeMs: 5 * MIN, liveSignature: "b" }))).toMatchObject({ action: "deadline" });
});

it("never raises a parked conversation", () => {
  expect(watchdogVerdict(input({ parked: true, heartbeatAt: 0, activeMs: 999 * MIN, deadlineMs: 5 * MIN }))).toBeNull();
});

it("old docs normalize the heartbeat fields to null", () => {
  const rec = normalizeNodeRec({ status: "running" }, "n");
  expect(rec.lastHeartbeatAt).toBeNull();
  expect(rec.heartbeatSig).toBeNull();
});
