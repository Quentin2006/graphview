import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import { basename, join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { validateGraph } from "../shared/validate.ts";
import { inboxItems, statusCounts } from "../shared/inbox.ts";
import type { Graph } from "../shared/types.ts";
import type { RunState } from "../shared/runstate.ts";
import { canonical, readJson, writeAtomic } from "./fsutil.ts";
import { prepareRunBranch } from "./git.ts";
import {
  applyProposal, createArchitectForGraph, discardProposal, listArchitects, readArchitect, readProposal,
} from "./architect.ts";
import type { Engine } from "./engine/engine.ts";
import type { ModelRef } from "./engine/settings.ts";

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface AppOptions {
  projectDir: string;
  /** Directory of the built client; omit in dev (vite serves it). */
  staticDir?: string;
  /** Pi Durable engine. Omitted by tests that only exercise the graph files. */
  engine?: Engine | null;
  /** Model for a new graph's Architect (and the header pill before graph.json exists). */
  defaultModel?: ModelRef;
}

const incoming = (g: Graph, id: string) =>
  g.edges.filter((e) => e.to === id).map((e) => canonical(e)).sort().join("|");

const draftGraph = (name: string, goal: string, model?: string): Graph => ({
  name, goal, version: 0, ...(model ? { defaultModel: model } : {}), parallelCap: 3, nodes: [], edges: [],
});

export function createApp({ projectDir, staticDir, engine = null, defaultModel }: AppOptions) {
  const graphsRoot = join(projectDir, ".graph");
  const app = new Hono();

  // Local-only app: refuse requests addressed to any other host name (DNS rebinding).
  app.use("*", async (c, next) => {
    const host = (c.req.header("host") ?? "").replace(/:\d+$/, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "") return c.text("forbidden host", 403);
    await next();
  });

  // Writes must come from our own page (when the browser says where from) and stay small.
  app.use("/api/*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origin = c.req.header("origin");
      if (origin !== undefined) {
        let ok = false;
        try { ok = new URL(origin).host === c.req.header("host"); } catch {}
        if (!ok) return c.json({ errors: ["cross-origin request refused"] }, 403);
      }
    }
    await next();
  });
  app.use("/api/*", bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ errors: ["request body too large (max 1 MB)"] }, 413) }));

  const readMeta = (name: string) => readArchitect(projectDir, name);

  app.get("/api/project", (c) => c.json({ name: basename(projectDir) }));

  app.get("/api/graphs", async (c) => {
    // Graph folders in the project (graph.json) plus every graph with an Architect in the data dir (drafts).
    const names = new Set<string>();
    try {
      for (const d of await readdir(graphsRoot, { withFileTypes: true })) if (d.isDirectory()) names.add(d.name);
    } catch {}
    for (const [name] of await listArchitects(projectDir)) names.add(name);
    const list = [];
    for (const name of [...names].sort()) {
      try {
        if (!NAME_RE.test(name)) throw new Error("directory name is not a valid graph name");
        const graph = await readJson<Graph>(join(graphsRoot, name, "graph.json"));
        const meta = await readMeta(name);
        if (!graph) {
          if (!meta) continue; // not a graph folder
          const proposal = await readProposal(projectDir, name);
          list.push({ name, goal: meta.goal, version: 0, status: "draft", counts: { waiting: 0 }, needYou: proposal ? 1 : 0, model: meta.model, draft: true });
          continue;
        }
        const rs = await readJson<RunState>(join(graphsRoot, name, "runstate.json"));
        const proposal = await readProposal(projectDir, name);
        const live = engine ? await engine.run.runView(name).catch(() => null) : null;
        const effective: RunState | null = live
          ? { graph: name, status: live.status === "running" ? "running" : live.status === "done" ? "done" : "draft", branch: live.branch,
              nodes: Object.fromEntries(Object.entries(live.nodes).map(([id, n]) => [id, { status: n.status, finishedAt: n.finishedAt }])),
              architect: [], conversations: {} }
          : rs;
        list.push({
          name,
          goal: graph.goal,
          version: graph.version,
          status: live?.status === "running" ? "running" : live?.status === "done" ? "done" : (effective?.status ?? "draft"),
          counts: effective ? statusCounts(effective) : { waiting: graph.nodes.length },
          needYou: (effective ? inboxItems(effective).length : 0) + (live?.inbox.filter((i) => !i.resolved).length ?? 0) + (proposal ? 1 : 0),
          model: graph.defaultModel ?? meta?.model,
          draft: !rs && !live,
        });
      } catch (e) {
        list.push({ name, goal: "", version: 0, status: "draft", counts: {}, needYou: 0, invalid: true, error: String((e as Error).message ?? e) });
      }
    }
    return c.json(list);
  });

  app.get("/api/graphs/:name", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    try {
      const graph = await readJson<Graph>(join(graphsRoot, name, "graph.json"));
      const meta = await readMeta(name);
      const proposal = await readProposal(projectDir, name);
      if (!graph) {
        if (!meta) return c.json({ errors: ["no such graph"] }, 404);
        return c.json({ graph: draftGraph(name, meta.goal, meta.model), runstate: null, proposal, draft: true, architect: true });
      }
      const runstate = await readJson<RunState>(join(graphsRoot, name, "runstate.json"));
      // Phase 3: live run state comes from the engine's durable store (runstate.json keeps the old sample data).
      const live = engine ? await engine.run.runView(name) : null;
      // Phase 4: tell the proposal card which nodes would be invalidated before the user applies it.
      const impact = proposal && engine
        ? await engine.run.previewStale(name, proposal.graph).catch(() => ({ rerun: [], stale: [] }))
        : { rerun: [], stale: [] };
      const proposalView = proposal ? { ...proposal, ...impact } : proposal;
      return c.json({ graph, runstate, live, proposal: proposalView, draft: false, architect: meta !== null });
    } catch (e) {
      return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422);
    }
  });

  // New graph: a folder plus an Architect; the goal is the first message.
  app.post("/api/graphs", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ errors: ["body is not valid JSON"] }, 400);
    }
    const { name, goal } = (body ?? {}) as { name?: unknown; goal?: unknown };
    if (typeof name !== "string" || !NAME_RE.test(name)) return c.json({ errors: ["name must be a simple identifier (letters, digits, - _)"] }, 400);
    if (typeof goal !== "string" || goal.trim() === "") return c.json({ errors: ["goal must be a non-empty string"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    if (!defaultModel) return c.json({ errors: ["no default model configured"] }, 503);
    if (await readMeta(name)) return c.json({ errors: [`graph "${name}" already exists`] }, 409);
    if (await readJson<Graph>(join(graphsRoot, name, "graph.json"))) return c.json({ errors: [`graph "${name}" already exists`] }, 409);
    try {
      await createArchitectForGraph(projectDir, name, goal.trim(), defaultModel, engine);
    } catch (e) {
      return c.json({ errors: [`could not start the Architect: ${(e as Error).message}`] }, 500);
    }
    return c.json({ name, goal: goal.trim(), model: `${defaultModel.provider}/${defaultModel.modelId}` }, 201);
  });

  app.post("/api/graphs/:name/architect/messages", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    const meta = await readMeta(name);
    if (!meta) return c.json({ errors: ["no such graph"] }, 404);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ errors: ["body is not valid JSON"] }, 400);
    }
    const { text } = (body ?? {}) as { text?: unknown };
    if (typeof text !== "string" || text.trim() === "") return c.json({ errors: ["text must be a non-empty string"] }, 400);
    if (!(await engine.hasConversation(meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
    await engine.sendMessage(meta.conversationId, text.trim());
    return c.json({ ok: true });
  });

  app.get("/api/graphs/:name/architect/stream", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    const meta = await readMeta(name);
    if (!meta) return c.json({ errors: ["no such graph"] }, 404);
    if (!(await engine.hasConversation(meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
    c.header("cache-control", "no-cache");
    return streamSSE(c, async (stream) => {
      // A dead client must drop the watch: hono swallows write errors, so cleanup rides on the abort signals
      // (reader cancel in tests, the request signal under the node server) and a heartbeat that notices them.
      const signal = c.req.raw.signal;
      const closed = new Promise<void>((resolve) => {
        stream.onAbort(() => resolve());
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      let stop: () => Promise<void> = () => Promise.resolve();
      let done = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const cleanup = async () => {
        if (done) return;
        done = true;
        if (heartbeat !== undefined) clearInterval(heartbeat);
        await stop().catch(() => {});
        await stream.close().catch(() => {});
      };
      stop = await engine.watch(meta.conversationId, (e) => {
        void stream.writeSSE({ event: e.type, data: JSON.stringify(e) }).catch(() => void cleanup());
        if (stream.aborted) void cleanup();
      });
      heartbeat = setInterval(() => {
        if (signal.aborted || stream.aborted || stream.closed) return void cleanup();
        void stream.writeSSE({ event: "heartbeat", data: new Date().toISOString() }).catch(() => void cleanup());
      }, 15_000);
      try {
        await closed;
      } finally {
        await cleanup();
      }
    });
  });

  // One approve or discard per graph at a time: a second concurrent caller finds nothing pending and gets a 409.
  const pendingOps = new Map<string, Promise<unknown>>();
  const keyed = <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const run = (pendingOps.get(name) ?? Promise.resolve()).catch(() => {}).then(fn);
    pendingOps.set(name, run);
    return run.finally(() => { if (pendingOps.get(name) === run) pendingOps.delete(name); });
  };

  app.post("/api/graphs/:name/proposal/approve", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(name, async () => {
      if (!(await readJson<Graph>(join(graphsRoot, name, "graph.json"))) && !(await readMeta(name))) {
        return c.json({ errors: ["no such graph"] }, 404);
      }
      const outcome = await applyProposal(projectDir, name, engine);
      return outcome.ok ? c.json(outcome.result) : c.json({ errors: [outcome.error] }, outcome.status);
    });
  });

  app.post("/api/graphs/:name/proposal/discard", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(name, async () => {
      if (!(await readJson<Graph>(join(graphsRoot, name, "graph.json"))) && !(await readMeta(name))) {
        return c.json({ errors: ["no such graph"] }, 404);
      }
      if (!(await discardProposal(projectDir, name, engine))) return c.json({ errors: ["no pending proposal"] }, 409);
      return c.json({ ok: true });
    });
  });

  app.put("/api/graphs/:name", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    const dir = join(graphsRoot, name);
    let old: Graph | null;
    let rs: RunState | null;
    try {
      old = await readJson<Graph>(join(dir, "graph.json"));
      rs = await readJson<RunState>(join(dir, "runstate.json"));
    } catch (e) {
      return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422);
    }
    if (!old) return c.json({ errors: ["no such graph"] }, 404);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ errors: ["body is not valid JSON"] }, 400);
    }
    const result = validateGraph(body);
    if (!result.ok) return c.json({ errors: result.errors }, 400);
    const graph = result.graph;
    if (graph.name !== name) return c.json({ errors: [`graph.name must be "${name}"`] }, 400);

    // Once a graph is running, started nodes (any status but waiting) are frozen:
    // not edited, not removed, and their incoming edges unchanged. Live edits are allowed on unstarted nodes.
    const liveForEdit = engine ? await engine.run.runView(name).catch(() => null) : null;
    const statusOf = (id: string) =>
      liveForEdit?.nodes[id]?.status ?? (rs && rs.status !== "draft" ? rs.nodes[id]?.status ?? "waiting" : "waiting");
    if ((rs && rs.status !== "draft") || liveForEdit) {
      const next = new Map(graph.nodes.map((n) => [n.id, n]));
      const locked: string[] = [];
      for (const n of old.nodes) {
        if (statusOf(n.id) === "waiting") continue;
        const m = next.get(n.id);
        if (!m) locked.push(`node "${n.id}" has started and cannot be removed`);
        else if (canonical(m) !== canonical(n)) locked.push(`node "${n.id}" has started and cannot be edited`);
        else if (incoming(graph, n.id) !== incoming(old, n.id)) locked.push(`node "${n.id}" has started and its incoming edges cannot change`);
      }
      if (locked.length) return c.json({ errors: locked }, 409);
    }

    await mkdir(dir, { recursive: true });
    await writeAtomic(join(dir, "graph.json"), JSON.stringify(graph, null, 2) + "\n");
    return c.json({ graph, runstate: rs });
  });

  // ---- running (phase 3) -------------------------------------------------------

  /** SSE with the phase-2 cleanup pattern: abort signals + heartbeat, so a dead client drops its watch. */
  const openStream = (c: Context, attach: (emit: (event: string, data: unknown) => void) => Promise<() => Promise<void>>) => {
    c.header("cache-control", "no-cache");
    return streamSSE(c, async (stream) => {
      const signal = c.req.raw.signal;
      const closed = new Promise<void>((resolve) => {
        stream.onAbort(() => resolve());
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      const emit = (event: string, data: unknown) => {
        void stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {});
      };
      let stop = await attach(emit);
      let done = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const cleanup = async () => {
        if (done) return;
        done = true;
        if (heartbeat !== undefined) clearInterval(heartbeat);
        await stop().catch(() => {});
        await stream.close().catch(() => {});
      };
      heartbeat = setInterval(() => {
        if (signal.aborted || stream.aborted || stream.closed) return void cleanup();
        void stream.writeSSE({ event: "heartbeat", data: new Date().toISOString() }).catch(() => void cleanup());
      }, 15_000);
      try {
        await closed;
      } finally {
        await cleanup();
      }
    });
  };

  app.post("/api/graphs/:name/run", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(name, async () => {
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      const graph = await readJson<Graph>(join(graphsRoot, name, "graph.json"));
      if (!graph) return c.json({ errors: ["no such graph"] }, 404);
      if (await readProposal(projectDir, name)) return c.json({ errors: ["there is a pending proposal — apply or discard it first"] }, 409);
      const branch = await prepareRunBranch(projectDir, name);
      if (!branch.ok) return c.json({ errors: [branch.error] }, branch.status);
      const started = await engine.run.startRun(name, branch.branch);
      return started.ok ? c.json({ ok: true, branch: branch.branch }) : c.json({ errors: [started.error] }, 409);
    });
  });

  app.post("/api/graphs/:name/run/pause", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(name, async () => {
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      if (!(await readJson<Graph>(join(graphsRoot, name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
      const paused = await engine.run.pauseRun(name);
      return paused.ok ? c.json({ ok: true }) : c.json({ errors: [paused.error] }, 409);
    });
  });

  app.post("/api/graphs/:name/nodes/:node/answer", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const { taskId, text } = (body ?? {}) as { taskId?: unknown; text?: unknown };
    if (typeof taskId !== "number" || typeof text !== "string" || !text.trim()) return c.json({ errors: ["taskId (number) and text are required"] }, 400);
    return (await engine.run.answerQuestion(name, node, taskId, text.trim()))
      ? c.json({ ok: true })
      : c.json({ errors: ["no open question for that node and taskId"] }, 404);
  });

  app.post("/api/graphs/:name/nodes/:node/held", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const { taskId, allow } = (body ?? {}) as { taskId?: unknown; allow?: unknown };
    if (typeof taskId !== "number" || typeof allow !== "boolean") return c.json({ errors: ["taskId (number) and allow (boolean) are required"] }, 400);
    return (await engine.run.decideHeld(name, node, taskId, allow))
      ? c.json({ ok: true })
      : c.json({ errors: ["no held command for that node and taskId"] }, 404);
  });

  app.post("/api/graphs/:name/nodes/:node/retry", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    return keyed(name, async () => {
      const retried = await engine.run.retryNode(name, node);
      return retried.ok ? c.json({ ok: true }) : c.json({ errors: [retried.error] }, 409);
    });
  });

  // ---- phase 4: checkpoint, spec issue and stale re-run decisions ---------------------

  /** Read a `{ notes }` body; empty notes are allowed for a plain re-run. */
  const notesOf = async (c: Context): Promise<string | null> => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return null; }
    const notes = (body as { notes?: unknown } | null)?.notes;
    return typeof notes === "string" ? notes.trim() : null;
  };

  app.post("/api/graphs/:name/nodes/:node/checkpoint/approve", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    return keyed(name, async () => {
      const approved = await engine.run.approveCheckpoint(name, node);
      return approved.ok ? c.json({ ok: true }) : c.json({ errors: [approved.error] }, 409);
    });
  });

  app.post("/api/graphs/:name/nodes/:node/checkpoint/send-back", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    const notes = await notesOf(c);
    if (notes === null) return c.json({ errors: ["notes must be a string"] }, 400);
    return keyed(name, async () => {
      const back = await engine.run.sendBackCheckpoint(name, node, notes);
      return back.ok ? c.json({ ok: true }) : c.json({ errors: [back.error] }, 409);
    });
  });

  app.post("/api/graphs/:name/nodes/:node/resume", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    const notes = await notesOf(c);
    if (notes === null) return c.json({ errors: ["notes must be a string"] }, 400);
    return keyed(name, async () => {
      const resumed = await engine.run.resumeSpecIssue(name, node, notes);
      return resumed.ok ? c.json({ ok: true }) : c.json({ errors: [resumed.error] }, 409);
    });
  });

  app.post("/api/graphs/:name/nodes/:node/rerun", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const yes = (body as { yes?: unknown } | null)?.yes;
    if (typeof yes !== "boolean") return c.json({ errors: ["yes (boolean) is required"] }, 400);
    return keyed(name, async () => {
      const decided = await engine.run.decideRerun(name, node, yes);
      return decided.ok ? c.json({ ok: true }) : c.json({ errors: [decided.error] }, 409);
    });
  });

  app.post("/api/graphs/:name/inbox/:item/resolve", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    return (await engine.run.resolveItem(name, c.req.param("item")))
      ? c.json({ ok: true })
      : c.json({ errors: ["no such open inbox item"] }, 404);
  });

  app.get("/api/graphs/:name/run/stream", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    return openStream(c, async (emit) => {
      const stop = await engine!.run.watchRun(name, (run) => emit("state", run));
      return stop;
    });
  });

  app.get("/api/graphs/:name/nodes/:node/stream", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    const conversationId = await engine.run.nodeConversation(name, node);
    if (conversationId === null) return c.json({ errors: ["this node has no session yet"] }, 404);
    return openStream(c, async (emit) => {
      const stop = await engine!.watch(conversationId, (e) => emit(e.type, e));
      return stop;
    });
  });

  if (staticDir && existsSync(staticDir)) {
    app.use("*", serveStatic({ root: staticDir }));
    app.get("*", serveStatic({ path: join(staticDir, "index.html") }));
  }
  return app;
}
