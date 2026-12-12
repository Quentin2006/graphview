import { describe, expect, it } from "vitest";
import { buildItems, createItemBuildState, diffItems, EXTERNAL_TURN, STEER_PREFIX, SYSTEM_TURN, takeNewEntries, type EntryLike } from "./items.ts";

const entry = (id: number, kind: string, model?: any[], data?: unknown): EntryLike =>
  ({ id, kind, ...(model ? { model } : {}), ...(data === undefined ? {} : { data }) });
const user = (id: number, text: string) => entry(id, "app.user", [{ role: "user", content: text }]);
const call = (id: number, callId: string) =>
  entry(id, "assistant", [{ role: "assistant", content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: "a.ts" } }] }]);
const result = (id: number, callId: string, text: string) => entry(id, "tool", [{ role: "toolResult", toolCallId: callId, content: text }]);
const answer = (id: number, text: string) => entry(id, "assistant", [{ role: "assistant", content: [{ type: "text", text }] }]);

describe("incremental item building", () => {
  it("matches a one-shot build when entries arrive in batches", () => {
    const entries = [user(1, "look"), call(2, "c1"), result(3, "c1", "file"), entry(4, SYSTEM_TURN), answer(5, "done")];
    const live = { run: { id: "r" }, tools: [{ callId: "c1", output: "partial" }] };
    const inbox = { items: [{ id: "q1", mode: "followUp", content: "later", entry: { kind: "app.user", data: {} } }] };

    const state = createItemBuildState();
    buildItems(entries.slice(0, 2), undefined, undefined, state);
    buildItems(entries.slice(2, 4), undefined, undefined, state);
    const incremental = buildItems(entries.slice(4), live, inbox, state);

    expect(incremental).toEqual(buildItems(entries, live, inbox));
  });

  it("shows external (PR babysitter) entries as system items, never as user steering", () => {
    const items = buildItems([
      entry(1, EXTERNAL_TURN, [{ role: "user", content: "[PR babysitter] New feedback on graph PR #42:\n\n- Comment by @a: hi" }]),
      entry(2, "app.user", [{ role: "user", content: `${STEER_PREFIX}please use tabs` }]),
    ], undefined);
    expect(items).toEqual([
      { id: "e1", kind: "sys", text: "[PR babysitter] New feedback on graph PR #42:\n\n- Comment by @a: hi" },
      { id: "e2", kind: "user", text: "please use tabs" },
    ]);
  });

  it("keeps the live answer out of the durable state", () => {
    const entries = [user(1, "hi")];
    const state = createItemBuildState();
    const streaming = buildItems(entries, { generation: { message: { role: "assistant", content: "hel" } } }, undefined, state);
    expect(streaming.some((i) => i.id === "live")).toBe(true);

    expect(buildItems([], undefined, undefined, state)).toEqual(buildItems(entries, undefined));
  });

  it("a tool result in a later batch still reaches the UI (no in-place mutation)", () => {
    const state = createItemBuildState();
    const running = buildItems([call(2, "c1")], undefined, undefined, state);
    const done = buildItems([result(3, "c1", "file")], undefined, undefined, state);
    // The earlier snapshot must keep the running item: a mutation would change it too and hide the update.
    expect(running[0]).toMatchObject({ id: "tc1", status: "running" });
    expect(done[0]).toMatchObject({ id: "tc1", status: "done", output: "file" });
    expect(diffItems(running, done)).toEqual([{ type: "item", item: expect.objectContaining({ id: "tc1", status: "done" }) }]);
  });

  it("takes a lower-id append the window delivers after a higher id", () => {
    const seen = new Set<number>();
    const state = createItemBuildState();
    // A commit can append an entry whose id is lower than the newest one already seen (ids have holes).
    buildItems(takeNewEntries(seen, [call(2, "c1"), answer(5, "done")]), undefined, undefined, state);
    const fresh = takeNewEntries(seen, [result(3, "c1", "file")]);
    expect(fresh.map((e) => e.id)).toEqual([3]);
    const items = buildItems(fresh, undefined, undefined, state);
    expect(items.find((i) => i.id === "tc1")).toMatchObject({ status: "done", output: "file" });
    // Seen entries are not built twice when the window repeats them.
    expect(takeNewEntries(seen, [call(2, "c1"), result(3, "c1", "file")])).toEqual([]);
  });

  it("only reads entries added since the last build", () => {
    let reads = 0;
    const counted = (id: number): EntryLike => ({
      id, kind: "app.note",
      get model() { reads++; return [{ role: "user", content: `note ${id}` }]; },
    });
    const state = createItemBuildState();
    buildItems([counted(1), counted(2)], undefined, undefined, state);

    reads = 0;
    buildItems([counted(3)], undefined, undefined, state);
    expect(reads).toBe(1);
  });
});
