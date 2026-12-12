// The durable run doc keeps its history bounded: resolved inbox items and notes are capped like the
// action log, while unresolved inbox items (live state) are always kept.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "../testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { nodeModels } from "../testing/nodemodels.ts";
import { createEngine, type Engine } from "./engine.ts";
import { MAX_RESOLVED_INBOX, MAX_RUN_NOTES, RunDoc, pruneRunDocHistory, type InboxRec } from "./run.ts";

const item = (id: string, resolved: boolean): InboxRec =>
  ({ id, kind: "raise", node: "a", conversationId: 1, taskId: null, text: id, resolved });

describe("pruneRunDocHistory", () => {
  it("keeps every unresolved item and only the newest resolved ones, in order", () => {
    const state = {
      inbox: [
        ...Array.from({ length: MAX_RESOLVED_INBOX + 50 }, (_, i) => item(`old-${i}`, true)),
        item("live-1", false),
        item("new-1", true),
        item("live-2", false),
      ],
      notes: [] as string[],
    };
    pruneRunDocHistory(state);
    expect(state.inbox.filter((i) => !i.resolved).map((i) => i.id)).toEqual(["live-1", "live-2"]);
    expect(state.inbox.filter((i) => i.resolved)).toHaveLength(MAX_RESOLVED_INBOX);
    expect(state.inbox.map((i) => i.id)).toContain("old-51");
    expect(state.inbox.map((i) => i.id)).not.toContain("old-50");
    // Original order is preserved (oldest resolved first), so the newest entries stay at the end.
    expect(state.inbox.map((i) => i.id).slice(-3)).toEqual(["live-1", "new-1", "live-2"]);
  });

  it("caps notes and drops repeats, keeping the newest occurrence", () => {
    const state = {
      inbox: [],
      notes: Array.from({ length: MAX_RUN_NOTES + 10 }, (_, i) => `note ${i}`),
    };
    pruneRunDocHistory(state);
    expect(state.notes).toHaveLength(MAX_RUN_NOTES);
    expect(state.notes.at(-1)).toBe(`note ${MAX_RUN_NOTES + 9}`);
    expect(state.notes).not.toContain("note 0");
    const repeated = { inbox: [], notes: ["a", "b", "a"] };
    pruneRunDocHistory(repeated);
    expect(repeated.notes).toEqual(["b", "a"]);
  });
});

describe("run doc history pruning", () => {
  let dataDir: string;
  let dir: string;
  let engine: Engine | undefined;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "graphview-prune-data-"));
    process.env.GRAPHVIEW_DATA_DIR = dataDir;
    dir = mkdtempSync(join(tmpdir(), "graphview-prune-"));
    mkdirSync(join(dir, ".graph", "g"), { recursive: true });
    writeFileSync(join(dir, ".graph", "g", "graph.json"), JSON.stringify({ name: "g", goal: "prune", version: 1, nodes: [], edges: [] }));
  });
  afterEach(async () => {
    await engine?.close().catch(() => {});
    engine = undefined;
    delete process.env.GRAPHVIEW_DATA_DIR;
  });

  it("bounds an oversized stored inbox and notes at startup without losing unresolved items", async () => {
    const { models, model } = nodeModels();
    const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
    const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
    try {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(RunDoc, "g", "g");
        doc.status = "done";
        doc.inbox = [
          ...Array.from({ length: 500 }, (_, i) => item(`old-${i}`, true)),
          item("live-1", false),
          ...Array.from({ length: 50 }, (_, i) => item(`new-${i}`, true)),
          item("live-2", false),
        ];
        doc.notes = [...Array.from({ length: 500 }, (_, i) => `note ${i}`), "note 499"];
      }, BACKGROUND_CONTEXT);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
      await storage.close(BACKGROUND_CONTEXT).catch(() => {});
    }

    engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    expect((await engine.run.runView("g"))?.notes).toHaveLength(MAX_RUN_NOTES);

    const storage2 = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
    const harness2 = await Harness.open(storage2, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
    try {
      const stored = (await harness2.snapshot(RunDoc, "g", BACKGROUND_CONTEXT)) as any;
      expect(stored.inbox.filter((i: InboxRec) => !i.resolved).map((i: InboxRec) => i.id)).toEqual(["live-1", "live-2"]);
      expect(stored.inbox.filter((i: InboxRec) => i.resolved)).toHaveLength(MAX_RESOLVED_INBOX);
      expect(stored.inbox.map((i: InboxRec) => i.id)).not.toContain("old-0");
      expect(stored.notes).toHaveLength(MAX_RUN_NOTES);
      expect(new Set(stored.notes).size).toBe(MAX_RUN_NOTES);
    } finally {
      await harness2.close(BACKGROUND_CONTEXT);
      await storage2.close(BACKGROUND_CONTEXT).catch(() => {});
    }
  });
});
