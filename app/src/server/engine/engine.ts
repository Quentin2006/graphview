// The ONE module that talks to Pi Durable. Everything else uses the small `Engine` interface below
// (createArchitect, sendMessage, watch, close), so API churn in the experimental package touches only this file.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { bool, int, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { createRegistry, defineExtension, defineTool, Harness, LiveDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { ConfineError, listFilesTool, readFileTool, searchTool } from "./confined.ts";
import { acquireFileLock, LockHeldError } from "./filelock.ts";
import { buildItems, diffItems, type ArchItem, type EntryLike, type StreamEvent } from "./items.ts";
import { architectPrompt } from "./prompt.ts";
import { projectDataDir } from "./paths.ts";
import { createRunEngine, type RunApi } from "./run.ts";
import type { LiveRunState } from "../../shared/runstate.ts";
import type { ModelRef } from "./settings.ts";

const ctx = BACKGROUND_CONTEXT;

export interface ProposeResult { ok: boolean; text: string }

export interface EngineOptions {
  projectDir: string;
  models: Models;
  /** Defaults to ~/.local/share/graphview/<hash of the project path>. */
  dataDir?: string;
  /** Called by the propose_graph tool. The app validates and stores the proposal; the engine never writes graph.json. */
  onPropose(conversationId: number, graph: unknown): Promise<ProposeResult>;
}

export interface Engine {
  readonly dataDir: string;
  createArchitect(opts: { graphName: string; model: ModelRef }): Promise<number>;
  /** Queues the message (a busy Architect takes it as a follow-up). Resolves once it is durably admitted. */
  sendMessage(conversationId: number, text: string): Promise<void>;
  /** Adds a note the Architect sees on its next turn without starting a run. */
  note(conversationId: number, text: string): Promise<void>;
  /** Tells the Architect something as a user turn (starts a run if idle), shown as a system note. */
  notify(conversationId: number, text: string): Promise<void>;
  items(conversationId: number): Promise<{ items: ArchItem[]; busy: boolean }>;
  /** Streams a snapshot, then item/delta/remove/busy events. Returns a stop function. */
  watch(conversationId: number, listener: (e: StreamEvent) => void): Promise<() => Promise<void>>;
  /** Number of live SSE watchers — used by tests to prove a disconnect releases its watch. */
  activeWatches(): number;
  hasConversation(conversationId: number): Promise<boolean>;
  /** Phase 3: running graphs. */
  run: RunApi;
  close(): Promise<void>;
}

const text = (t: string, isError = false) => ({ output: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

export async function createEngine(opts: EngineOptions): Promise<Engine> {
  const dataDir = opts.dataDir ?? projectDataDir(opts.projectDir);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  // One process per database (Pi Durable has no cross-process locking).
  let release: () => Promise<void>;
  try {
    release = await acquireFileLock(join(dataDir, "graphview.lock"));
  } catch (e) {
    if (e instanceof LockHeldError) throw new Error(`Graphview is already running for this project (${e.message})`);
    throw e;
  }

  const guarded = (fn: (a: any) => Promise<string>) => async (args: any) => {
    try {
      return text(await fn(args));
    } catch (e) {
      if (e instanceof ConfineError) return text(e.message, true);
      return text(`error: ${(e as Error).message}`, true);
    }
  };

  const readTool = defineTool({
    name: "read",
    description: "Read a text file of the project (path relative to the project root). Returns numbered lines; use offset/limit for big files.",
    parameters: obj({ path: str(), offset: opt(int({ minimum: 1 })), limit: opt(int({ minimum: 1 })) }),
    replay: "safe",
    execute: guarded((a) => readFileTool(opts.projectDir, a.path, a.offset, a.limit)),
  });
  const listTool = defineTool({
    name: "list_files",
    description: "List project files (gitignore-aware, at most 500). Optional glob such as 'src/**/*.ts' narrows the list.",
    parameters: obj({ glob: opt(str()) }),
    replay: "safe",
    execute: guarded((a) => listFilesTool(opts.projectDir, a.glob)),
  });
  const searchT = defineTool({
    name: "search",
    description: "Search project text files for a literal string (or a regular expression with regex=true). Returns up to 100 'file:line: text' matches. Optional glob limits the files.",
    parameters: obj({ pattern: str(), regex: opt(bool()), ignoreCase: opt(bool()), glob: opt(str()) }),
    replay: "safe",
    execute: guarded((a) => searchTool(opts.projectDir, a.pattern, { regex: a.regex, ignoreCase: a.ignoreCase, glob: a.glob })),
  });
  const proposeTool = defineTool({
    name: "propose_graph",
    description: "Propose the complete graph to the user. The app validates it; on errors you get them back and must fix and call again. On success the proposal is shown to the user to approve. The user's approval, not you, saves it.",
    parameters: obj({ graph: unknown({ description: "The complete graph object, as described in your instructions" }) }),
    replay: "safe", // storing the same proposal twice is harmless
    execute: async (args: any, api: any) => {
      let graph = args.graph;
      if (typeof graph === "string") {
        try { graph = JSON.parse(graph); } catch { return text("graph must be a JSON object, not a string that fails to parse", true); }
      }
      const r = await opts.onPropose(Number(api.conversationId), graph);
      return text(r.text, !r.ok);
    },
  });

  const registry = createRegistry();
  // Phase 3: the scheduler task (registered under its own extension; it selects nothing) and the node tools.
  const architectExtension = defineExtension({ name: "graphview-architect", tools: [readTool, listTool, searchT, proposeTool] as any });
  const run = createRunEngine({
    projectDir: opts.projectDir,
    dataDir,
    context: BACKGROUND_CONTEXT,
    note: async (conversationId, text) => {
      const c = await harness.conversation(conversationId as never, ctx);
      if (c) await c.submit({ type: "write", entry: { kind: "app.note", model: [{ role: "user", content: `[Graphview] ${text}`, timestamp: Date.now() }] } } as any, ctx);
    },
  });
  // Node conversations select "graphview-node" by name, so it must be in the registry too.
  registry.install(run.nodeExtension);
  registry.install(defineExtension({ name: "graphview-run", tasks: [run.runTask] as any }));
  registry.install(architectExtension);

  let harness: Harness;
  try {
    const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
    harness = await Harness.open(storage, {
      models: opts.models,
      registry,
      // The node sessions' coding tools (read/write/edit/bash) run against the conversation's cwd.
      env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? opts.projectDir }),
    }, ctx);
  } catch (e) {
    await release();
    throw e;
  }
  try {
    run.api.setHarness(harness);
    await harness.root(ctx); // the run task's owner conversation
    await run.api.reconcile(); // heal crash windows, prune the command locks — BEFORE resume()
    harness.resume(); // continue any run the last process left unfinished
  } catch (e) {
    await harness.close(ctx).catch(() => {});
    await release();
    throw e;
  }

  const watches = new Set<() => Promise<void>>();
  const conv = async (id: number) => {
    const c = await harness.conversation(id as any, ctx);
    if (!c) throw new Error(`no such conversation ${id}`);
    return c;
  };

  async function allEntries(c: Awaited<ReturnType<typeof conv>>): Promise<EntryLike[]> {
    const out: EntryLike[] = [];
    let cursor: any;
    for (;;) {
      const page = await c.entries({ order: "ascending" }, 200, cursor, ctx);
      out.push(...(page.items as unknown as EntryLike[]));
      if (!page.next) return out;
      cursor = page.next;
    }
  }

  return {
    dataDir,
    activeWatches: () => watches.size,
    run: run.api,
    async createArchitect({ graphName, model }) {
      const c = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model, instructions: architectPrompt(graphName), cwd: opts.projectDir, maxTurns: 40,
            // only the read-only Architect tools — never the node extension's bash/submit_output
            extensions: [architectExtension] as any,
          },
        },
        ctx,
      );
      return Number(c.id);
    },
    async sendMessage(id, message) {
      await (await conv(id)).submit({ type: "input", content: message }, ctx);
    },
    async note(id, message) {
      await (await conv(id)).submit(
        { type: "write", entry: { kind: "app.note", model: [{ role: "user", content: `[Graphview] ${message}`, timestamp: Date.now() }] } } as any,
        ctx,
      );
    },
    async notify(id, message) {
      // An input with an app.note entry: it starts a run (so a discard gets an answer) and renders as a system line.
      await (await conv(id)).submit(
        { type: "input", content: `[Graphview] ${message}`, entry: { kind: "app.note" } },
        ctx,
      );
    },
    async hasConversation(id) {
      return (await harness.conversation(id as any, ctx)) !== undefined;
    },
    async items(id) {
      const c = await conv(id);
      const live: any = await harness.snapshot(LiveDoc, c.id, ctx);
      return { items: buildItems(await allEntries(c), live), busy: live?.run !== undefined };
    },
    async watch(id, listener) {
      const c = await conv(id);
      const w = await c.watch(ctx);
      const known = new Map<number, EntryLike>();
      for (const e of await allEntries(c)) known.set(e.id, e);
      let prev: ArchItem[] = [];
      let busy = false;
      const rebuild = (view: any): StreamEvent[] => {
        for (const e of view.entries as EntryLike[]) known.set(e.id, e);
        const live = view.docs?.["pi.live"];
        const next = buildItems([...known.values()].sort((a, b) => a.id - b.id), live);
        const events = diffItems(prev, next);
        prev = next;
        const nowBusy = live?.run !== undefined;
        if (nowBusy !== busy) { busy = nowBusy; events.push({ type: "busy", busy }); }
        return events;
      };
      rebuild(w.value);
      listener({ type: "snapshot", items: prev, busy });
      w.start(async (call: any) => {
        if (call.kind !== "value") return;
        for (const ev of rebuild(call.value)) listener(ev);
      });
      const stop = async () => {
        watches.delete(stop);
        await w.stop();
      };
      watches.add(stop);
      return stop;
    },
    async close() {
      for (const stop of [...watches]) await stop().catch(() => {});
      try {
        await harness.close(ctx);
      } finally {
        await release();
      }
    },
  };
}
