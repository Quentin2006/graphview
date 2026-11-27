import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { validateGraph } from "../shared/validate.ts";
import type { Graph } from "../shared/types.ts";
import type { LiveRunState } from "../shared/runstate.ts";
import { readJson, writeAtomic } from "./fsutil.ts";
import {
  applyProposal, createArchitectForGraph, discardProposal, listArchitects, readArchitect, readProposal,
} from "./architect.ts";
import type { Engine } from "./engine/engine.ts";
import { formatModel, type ModelRef } from "./engine/settings.ts";

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface AppOptions {
  /** The one project this server serves: PROJECT_DIR, default process.cwd(). */
  projectDir: string;
  /** Directory of the built client; omit in dev (vite serves it). */
  staticDir?: string;
  /** Pi Durable engine. Omitted by tests that only exercise the graph files. */
  engine?: Engine | null;
  /** Model for a new graph's Architect. */
  defaultModel?: ModelRef;
}

export type GraphviewApp = Hono & { close(): Promise<void> };

const draftGraph = (name: string, goal: string, model?: string): Graph => ({
  name, goal, version: 0, ...(model ? { defaultModel: model } : {}), parallelCap: 2, nodes: [], edges: [],
});

export function createApp({ projectDir, staticDir, engine = null, defaultModel }: AppOptions): GraphviewApp {
  const app = new Hono() as GraphviewApp;

  // Local-only app: refuse requests addressed to any other host name (DNS rebinding).
  app.use("*", async (c, next) => {
    const host = (c.req.header("host") ?? "").replace(/:\d+$/, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "") return c.text("forbidden host", 403);
    await next();
  });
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

  // One write per graph at a time: an approve, PUT or run cannot land between another's checks and write.
  const pendingOps = new Map<string, Promise<unknown>>();
  const keyed = <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const run = (pendingOps.get(name) ?? Promise.resolve()).catch(() => {}).then(fn);
    pendingOps.set(name, run);
    return run.finally(() => { if (pendingOps.get(name) === run) pendingOps.delete(name); });
  };

  const graphNames = async (): Promise<string[]> => {
    const names = new Set<string>();
    try {
      for (const d of await readdir(join(projectDir, ".graph"), { withFileTypes: true })) if (d.isDirectory()) names.add(d.name);
    } catch {}
    for (const [name] of await listArchitects(projectDir)) names.add(name);
    return [...names].sort();
  };

  /** The live run view is read fresh; there is no poll cache. */
  const liveOf = async (name: string): Promise<LiveRunState | null> =>
    engine ? await engine.run.runView(name).catch(() => null) : null;

  const lastActivity = async (name: string, proposalCreated?: string) => {
    if (proposalCreated) return proposalCreated;
    try { return (await stat(join(projectDir, ".graph", name, "graph.json"))).mtime.toISOString(); } catch { return ""; }
  };

  const listGraphs = async () => {
    const list = [];
    for (const name of await graphNames()) {
      try {
        if (!NAME_RE.test(name)) throw new Error("directory name is not a valid graph name");
        const graph = await readJson<Graph>(join(projectDir, ".graph", name, "graph.json"));
        const meta = await readArchitect(projectDir, name);
        const proposal = await readProposal(projectDir, name).catch(() => null);
        const live = await liveOf(name);
        if (!graph) {
          if (!meta) continue; // not a graph folder
          list.push({ name, goal: meta.goal, version: 0, status: "draft", counts: { waiting: 0 }, needYou: 1,
            model: meta.model, draft: true, lastActivity: await lastActivity(name, proposal?.createdAt) });
          continue;
        }
        const counts: Record<string, number> = {};
        for (const n of Object.values(live?.nodes ?? {})) counts[n.status] = (counts[n.status] ?? 0) + 1;
        list.push({
          name, goal: graph.goal, version: graph.version, status: live?.status ?? "draft",
          counts: Object.keys(counts).length ? counts : { waiting: graph.nodes.length },
          needYou: (live?.inbox.filter((i) => !i.resolved).length ?? 0) + (proposal ? 1 : 0),
          model: graph.defaultModel ?? meta?.model, draft: false,
          lastActivity: await lastActivity(name, proposal?.createdAt),
        });
      } catch (e) {
        list.push({ name, goal: "", version: 0, status: "draft", counts: {}, needYou: 0, invalid: true,
          error: String((e as Error).message ?? e), lastActivity: "" });
      }
    }
    return list;
  };

  const api = new Hono();

  api.get("/graphs", async (c) => c.json(await listGraphs()));

  api.get("/graphs/:name", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    try {
      const graph = await readJson<Graph>(join(projectDir, ".graph", name, "graph.json"));
      const meta = await readArchitect(projectDir, name);
      const proposal = await readProposal(projectDir, name).catch(() => null);
      if (!graph) {
        if (!meta) return c.json({ errors: ["no such graph"] }, 404);
        return c.json({ graph: draftGraph(name, meta.goal, meta.model), live: null, proposal, draft: true, architect: true });
      }
      return c.json({ graph, live: await liveOf(name), proposal, draft: false, architect: meta !== null });
    } catch (e) {
      return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422);
    }
  });

  // New graph: a folder plus an Architect; the goal is the first message.
  api.post("/graphs", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const { name, goal } = (body ?? {}) as { name?: unknown; goal?: unknown };
    if (typeof name !== "string" || !NAME_RE.test(name)) return c.json({ errors: ["name must be a simple identifier (letters, digits, - _)"] }, 400);
    if (typeof goal !== "string" || goal.trim() === "") return c.json({ errors: ["goal must be a non-empty string"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    if (!defaultModel) return c.json({ errors: ["no default model configured"] }, 503);
    return keyed(name, async () => {
      if (await readArchitect(projectDir, name) || await readJson<Graph>(join(projectDir, ".graph", name, "graph.json"))) {
        return c.json({ errors: [`graph "${name}" already exists`] }, 409);
      }
      try {
        await createArchitectForGraph(projectDir, name, goal.trim(), defaultModel, engine);
      } catch (e) {
        return c.json({ errors: [`could not start the Architect: ${(e as Error).message}`] }, 500);
      }
      return c.json({ name, goal: goal.trim(), model: formatModel(defaultModel) }, 201);
    });
  });

  api.post("/graphs/:name/architect/messages", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    const meta = await readArchitect(projectDir, name);
    if (!meta) return c.json({ errors: ["no such graph"] }, 404);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const { text } = (body ?? {}) as { text?: unknown };
    if (typeof text !== "string" || text.trim() === "") return c.json({ errors: ["text must be a non-empty string"] }, 400);
    if (!(await engine.hasConversation(meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
    await engine.sendMessage(meta.conversationId, text.trim());
    return c.json({ ok: true });
  });

  api.get("/graphs/:name/architect/stream", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    const meta = await readArchitect(projectDir, name);
    if (!meta) return c.json({ errors: ["no such graph"] }, 404);
    if (!(await engine.hasConversation(meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
    c.header("cache-control", "no-cache");
    return streamSSE(c, async (stream) => {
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
      try { await closed; } finally { await cleanup(); }
    });
  });

  api.post("/graphs/:name/proposal/approve", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(name, async () => {
      if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json"))) && !(await readArchitect(projectDir, name))) {
        return c.json({ errors: ["no such graph"] }, 404);
      }
      const outcome = await applyProposal(projectDir, name, engine);
      return outcome.ok ? c.json(outcome.result) : c.json({ errors: [outcome.error] }, outcome.status);
    });
  });

  api.post("/graphs/:name/proposal/discard", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(name, async () => {
      if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json"))) && !(await readArchitect(projectDir, name))) {
        return c.json({ errors: ["no such graph"] }, 404);
      }
      if (!(await discardProposal(projectDir, name, engine))) return c.json({ errors: ["no pending proposal"] }, 409);
      return c.json({ ok: true });
    });
  });

  api.put("/graphs/:name", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    const graphDir = join(projectDir, ".graph", name);
    try {
      if (!await readJson<Graph>(join(graphDir, "graph.json"))) return c.json({ errors: ["no such graph"] }, 404);
    } catch (e) {
      return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422);
    }
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const result = validateGraph(body);
    if (!result.ok) return c.json({ errors: result.errors }, 400);
    const graph = result.graph;
    if (graph.name !== name) return c.json({ errors: [`graph.name must be "${name}"`] }, 400);
    return keyed(name, async () => {
      // Read the live run view here, inside the mutex: never a cached poll value.
      const live = await liveOf(name);
      await mkdir(graphDir, { recursive: true });
      await writeAtomic(join(graphDir, "graph.json"), JSON.stringify(graph, null, 2) + "\n");
      return c.json({ graph, live });
    });
  });

  const openStream = (c: Context, attach: (emit: (event: string, data: unknown) => void) => Promise<() => Promise<void>>) => {
    c.header("cache-control", "no-cache");
    return streamSSE(c, async (stream) => {
      const signal = c.req.raw.signal;
      const closed = new Promise<void>((resolve) => {
        stream.onAbort(() => resolve());
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      const emit = (event: string, data: unknown) => { void stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {}); };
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
      try { await closed; } finally { await cleanup(); }
    });
  };

  api.post("/graphs/:name/run", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(name, async () => {
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
      if (await readProposal(projectDir, name)) return c.json({ errors: ["there is a pending proposal — apply or discard it first"] }, 409);
      const started = await engine.run.startRun(name);
      if (!started.ok) return c.json({ errors: [started.error] }, 409);
      return c.json({ ok: true });
    });
  });

  api.post("/graphs/:name/run/pause", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(name, async () => {
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
      const paused = await engine.run.pauseRun(name);
      if (!paused.ok) return c.json({ errors: [paused.error] }, 409);
      return c.json({ ok: true });
    });
  });

  api.post("/graphs/:name/nodes/:node/answer", async (c) => {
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

  api.post("/graphs/:name/nodes/:node/held", async (c) => {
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

  api.post("/graphs/:name/nodes/:node/retry", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    return keyed(name, async () => {
      const retried = await engine.run.retryNode(name, node);
      return retried.ok ? c.json({ ok: true }) : c.json({ errors: [retried.error] }, 409);
    });
  });

  api.get("/graphs/:name/run/stream", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    return openStream(c, async (emit) => engine.run.watchRun(name, (run) => emit("state", run)));
  });

  api.get("/graphs/:name/nodes/:node/stream", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
    const conversationId = await engine.run.nodeConversation(name, node);
    if (conversationId === null) return c.json({ errors: ["this node has no session yet"] }, 404);
    return openStream(c, async (emit) => engine.watch(conversationId, (e) => emit(e.type, e)));
  });

  app.route("/api", api);

  app.close = async () => {};

  if (staticDir && existsSync(staticDir)) {
    app.use("*", serveStatic({ root: staticDir }));
    app.get("*", serveStatic({ path: join(staticDir, "index.html") }));
  }
  return app;
}
