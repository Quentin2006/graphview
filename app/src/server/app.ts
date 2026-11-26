import { Hono } from "hono";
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
        list.push({
          name,
          goal: graph.goal,
          version: graph.version,
          status: rs?.status ?? "draft",
          counts: rs ? statusCounts(rs) : { waiting: graph.nodes.length },
          needYou: (rs ? inboxItems(rs).length : 0) + (proposal ? 1 : 0),
          model: graph.defaultModel ?? meta?.model,
          draft: !rs,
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
      return c.json({ graph, runstate, proposal, draft: false, architect: meta !== null });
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
    // not edited, not removed, and their incoming edges unchanged.
    if (rs && rs.status !== "draft") {
      const next = new Map(graph.nodes.map((n) => [n.id, n]));
      const locked: string[] = [];
      for (const n of old.nodes) {
        if ((rs.nodes[n.id]?.status ?? "waiting") === "waiting") continue;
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

  if (staticDir && existsSync(staticDir)) {
    app.use("*", serveStatic({ root: staticDir }));
    app.get("*", serveStatic({ path: join(staticDir, "index.html") }));
  }
  return app;
}
