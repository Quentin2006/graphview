// Regression Q-25: the sidebar polls every graph every 5s and used to rebuild each graph's full
// run view from a fresh snapshot. sidebarView keeps the view current through a document watch, so
// repeated polls take no snapshot read, while a run change still reaches the sidebar.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "../testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { nodeModels } from "../testing/nodemodels.ts";
import { createRunEngine, RunDoc } from "./run.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(20);
  }
}

let dir: string;
let dataDir: string;
let harness: Harness | undefined;
let storage: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined;
let run: ReturnType<typeof createRunEngine> | undefined;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-sidebar-data-"));
  dir = mkdtempSync(join(tmpdir(), "graphview-sidebar-"));
  storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
  harness = await Harness.open(storage, { models: nodeModels().models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  run = createRunEngine({ projectDir: dir, context: BACKGROUND_CONTEXT, worktreeRoot: join(dataDir, "worktrees") });
  run.api.setHarness(harness);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await run?.api.close().catch(() => {});
  await harness?.close(BACKGROUND_CONTEXT).catch(() => {});
  await storage?.close(BACKGROUND_CONTEXT).catch(() => {});
});

const seed = (name: string, status: "running" | "done") => harness!.commit(async (tx) => {
  (await tx.doc(RunDoc, name, name)).status = status;
}, BACKGROUND_CONTEXT);

describe("sidebar run view", () => {
  it("serves repeated polls without another snapshot read and follows a run change", async () => {
    await seed("g", "running");
    const snapshot = vi.spyOn(harness!, "snapshot");

    expect((await run!.api.sidebarView!("g"))?.status).toBe("running");
    expect(snapshot).not.toHaveBeenCalled();
    // A second poll (the 5s tick) is a cache hit: no snapshot, no normalization.
    expect((await run!.api.sidebarView!("g"))?.status).toBe("running");
    expect(snapshot).not.toHaveBeenCalled();

    // The document watch, not a poll, brings the change in.
    await seed("g", "done");
    await until("watch delivers the new status", async () => (await run!.api.sidebarView!("g"))?.status === "done");
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("drops a cached view when the run doc is retired", async () => {
    await seed("g", "done");
    expect((await run!.api.sidebarView!("g"))?.status).toBe("done");
    await harness!.commit(async (tx) => { await tx.retireDoc(RunDoc, "g"); }, BACKGROUND_CONTEXT);
    await until("the retired doc stops showing the old run", async () => (await run!.api.sidebarView!("g")) === null);
  });

  it("returns null for a graph with no run doc", async () => {
    expect(await run!.api.sidebarView!("never")).toBeNull();
  });

  it("probes a graph with no run doc once instead of on every poll", async () => {
    const watch = vi.spyOn(harness!, "watchDoc");
    const snapshot = vi.spyOn(harness!, "snapshot");
    expect(await run!.api.sidebarView!("never")).toBeNull();
    expect(watch).toHaveBeenCalledTimes(1);
    expect(snapshot).not.toHaveBeenCalled();
    // The next 5s poll is a cached miss: no watch, no snapshot.
    expect(await run!.api.sidebarView!("never")).toBeNull();
    expect(watch).toHaveBeenCalledTimes(1);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("does not thrash the watch cache when a project has more graphs than the cap", async () => {
    const names = Array.from({ length: 17 }, (_, i) => `g${i}`);
    for (const name of names) await seed(name, "running");
    const watch = vi.spyOn(harness!, "watchDoc");
    for (const name of names) expect((await run!.api.sidebarView!(name))?.status).toBe("running");
    expect(watch).toHaveBeenCalledTimes(17);
    // Every graph was touched by the last poll, so none may be evicted: the second poll is all hits.
    for (const name of names) expect((await run!.api.sidebarView!(name))?.status).toBe("running");
    expect(watch).toHaveBeenCalledTimes(17);
  });
});
