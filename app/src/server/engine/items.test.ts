import { describe, expect, it } from "vitest";
import { buildItems, createItemBuildState, SYSTEM_TURN, type EntryLike } from "./items.ts";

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

  it("keeps the live answer out of the durable state", () => {
    const entries = [user(1, "hi")];
    const state = createItemBuildState();
    const streaming = buildItems(entries, { generation: { message: { role: "assistant", content: "hel" } } }, undefined, state);
    expect(streaming.some((i) => i.id === "live")).toBe(true);

    expect(buildItems([], undefined, undefined, state)).toEqual(buildItems(entries, undefined));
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
