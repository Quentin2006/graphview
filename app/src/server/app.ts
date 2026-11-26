import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import { basename, join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { validateGraph } from "../shared/validate.ts";
import { inboxItems, statusCounts } from "../shared/inbox.ts";
import type { Graph } from "../shared/types.ts";
import type { RunState, LiveRunState } from "../shared/runstate.ts";
import { canonical, readJson, writeAtomic } from "./fsutil.ts";
import { prepareRunBranch } from "./git.ts";
import {
  applyProposal, createArchitectForGraph, discardProposal, listArchitects, readArchitect, readProposal,
} from "./architect.ts";
import { readArchived, setArchived } from "./archive.ts";
import { addProject, readProjects } from "./projects.ts";
import type { Engine } from "./engine/engine.ts";
import { projectId } from "./engine/paths.ts";
import { formatModel, parseModel, type ModelRef } from "./engine/settings.ts";

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface AppOptions {
  /** The default (first) project; PROJECT_DIR in production. */
  projectDir: string;
  /** Directory of the built client; omit in dev (vite serves it). */
  staticDir?: string;
  /** Pi Durable engine. Omitted by tests that only exercise the graph files. */
  engine?: Engine | null;
  /** Model for a new graph's Architect (and the header pill before graph.json exists). */
  defaultModel?: ModelRef;
  /** Phase 5: lazily open an engine per project, with its own database lock. */
  openEngine?: (projectDir: string) => Promise<Engine>;
}

interface ProjectEntry {
  id: string;
  projectDir: string;
  engine: Engine | null;
  defaultModel?: ModelRef;
}

type GContext = Context<{ Variables: { project: ProjectEntry } }>;
export type GraphviewApp = Hono & { close(): Promise<void> };

const incoming = (g: Graph, id: string) =>
  g.edges.filter((e) => e.to === id).map((e) => canonical(e)).sort().join("|");

const draftGraph = (name: string, goal: string, model?: string): Graph => ({
  name, goal, version: 0, ...(model ? { defaultModel: model } : {}), parallelCap: 3, nodes: [], edges: [],
});

export function createApp({ projectDir, staticDir, engine = null, defaultModel, openEngine }: AppOptions): GraphviewApp {
  const app = new Hono() as GraphviewApp;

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

  const owned: Engine[] = [];
  const root: ProjectEntry = { id: projectId(projectDir), projectDir, engine, defaultModel };
  const entries = new Map<string, ProjectEntry>([[root.id, root]]);
  const opening = new Map<string, Promise<ProjectEntry>>();
  const locating = new Map<string, Promise<ProjectEntry | null>>();

  /** Entries are created once per project id and never replaced: concurrent callers share one object. */
  const entryFor = (id: string, dir: string): ProjectEntry => {
    let p = entries.get(id);
    if (!p) { p = { id, projectDir: dir, engine: null, defaultModel }; entries.set(id, p); }
    return p;
  };

  /** One engine (and one DB lock) per project, opened on first use. */
  const ensureEngine = async (p: ProjectEntry): Promise<Engine | null> => {
    const target = entryFor(p.id, p.projectDir);
    if (target.engine) return target.engine;
    if (!openEngine) return null;
    let pending = opening.get(p.id);
    if (!pending) {
      pending = openEngine(target.projectDir).then((e) => {
        target.engine = e;
        owned.push(e);
        return target;
      }).finally(() => { if (opening.get(p.id) === pending) opening.delete(p.id); });
      opening.set(p.id, pending);
    }
    return (await pending).engine;
  };

  const byId = async (id: string): Promise<ProjectEntry | null> => {
    const known = entries.get(id);
    if (known) return known;
    let pending = locating.get(id);
    if (!pending) {
      pending = readProjects().then((list) => {
        const found = list.find((p) => projectId(p) === id);
        return found ? entryFor(id, found) : null;
      }).finally(() => { if (locating.get(id) === pending) locating.delete(id); });
      locating.set(id, pending);
    }
    return pending;
  };

  /** All open projects: the default one first, then the registry. */
  const projectPaths = async (): Promise<ProjectEntry[]> => {
    const out = [root];
    for (const p of await readProjects()) {
      const id = projectId(p);
      const entry = entryFor(id, p);
      if (id !== root.id) out.push(entry);
    }
    return out;
  };

  /** runView is recomputed only when the durable run doc emits, not on every 5 s poll. */
  const runViews = new Map<string, { value: LiveRunState | null; stop?: () => Promise<void> }>();
  const runKey = (p: ProjectEntry, name: string) => `${p.id}/${name}`;
  const cachedRunView = async (p: ProjectEntry, name: string): Promise<LiveRunState | null> => {
    const key = runKey(p, name);
    const hit = runViews.get(key);
    if (hit) return hit.value;
    const eng = await ensureEngine(p).catch(() => null);
    if (!eng) return null;
    const entry: { value: LiveRunState | null; stop?: () => Promise<void> } =
      { value: await eng.run.runView(name).catch(() => null) };
    runViews.set(key, entry);
    try {
      const stop = await eng.run.watchRun(name, (v) => { entry.value = v; });
      entry.stop = stop;
    } catch { /* a graph that never ran has no watchable run doc yet */ }
    return entry.value;
  };
  const invalidateRunView = (p: ProjectEntry, name: string) => {
    const key = runKey(p, name);
    runViews.get(key)?.stop?.().catch(() => {});
    runViews.delete(key);
  };

  // One approve/archive/run/pause per graph at a time: a second caller cannot land between the checks and the write.
  const pendingOps = new Map<string, Promise<unknown>>();
  const keyed = <T>(c: GContext, name: string, fn: () => Promise<T>): Promise<T> => {
    const key = `${c.get("project").id}/${name}`;
    const run = (pendingOps.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
    pendingOps.set(key, run);
    return run.finally(() => { if (pendingOps.get(key) === run) pendingOps.delete(key); });
  };

  const graphNames = async (dir: string): Promise<string[]> => {
    const names = new Set<string>();
    try {
      for (const d of await readdir(join(dir, ".graph"), { withFileTypes: true })) if (d.isDirectory()) names.add(d.name);
    } catch {}
    for (const [name] of await listArchitects(dir)) names.add(name);
    return [...names].sort();
  };

  const lastActivity = async (dir: string, name: string, effective: RunState | null, live: LiveRunState | null, proposalCreated?: string) => {
    const times = [
      ...(effective ? Object.values(effective.nodes).map((n) => n.finishedAt) : []),
      ...(live ? Object.values(live.nodes).map((n) => n.finishedAt) : []),
      proposalCreated,
    ].filter((x): x is string => typeof x === "string" && x.length > 0).sort();
    if (times.length) return times.at(-1)!;
    try { return (await stat(join(dir, ".graph", name, "graph.json"))).mtime.toISOString(); } catch { return ""; }
  };

  /** The graph cards on the home screen and behind both /api/graphs aliases. */
  const listGraphs = async (p: ProjectEntry, includeArchived = false) => {
    const { projectDir: dir } = p;
    const eng = await ensureEngine(p).catch(() => null);
    const archived = new Set(await readArchived(dir));
    const list = [];
    for (const name of await graphNames(dir)) {
      if (archived.has(name) && !includeArchived) continue;
      try {
        if (!NAME_RE.test(name)) throw new Error("directory name is not a valid graph name");
        const graph = await readJson<Graph>(join(dir, ".graph", name, "graph.json"));
        const meta = await readArchitect(dir, name);
        if (!graph) {
          if (!meta) continue; // not a graph folder
          const proposal = await readProposal(dir, name);
          list.push({ name, goal: meta.goal, version: 0, status: "draft", counts: { waiting: 0 }, needYou: proposal ? 1 : 0, model: meta.model, draft: true,
            archived: archived.has(name), lastActivity: await lastActivity(dir, name, null, null, proposal?.createdAt) });
          continue;
        }
        const rs = await readJson<RunState>(join(dir, ".graph", name, "runstate.json"));
        const proposal = await readProposal(dir, name);
        const live = await cachedRunView(p, name);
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
          archived: archived.has(name),
          lastActivity: await lastActivity(dir, name, effective, live, proposal?.createdAt),
        });
      } catch (e) {
        list.push({ name, goal: "", version: 0, status: "draft", counts: {}, needYou: 0, invalid: true, error: String((e as Error).message ?? e),
          archived: archived.has(name), lastActivity: "" });
      }
    }
    return list;
  };

  /** Needs-you items from every graph of every open project, for the inbox's "All graphs" scope. */
  const allInbox = async () => {
    const out: Array<Record<string, unknown>> = [];
    for (const p of await projectPaths()) {
      const eng = await ensureEngine(p).catch(() => null);
      const archived = new Set(await readArchived(p.projectDir));
      for (const name of await graphNames(p.projectDir)) {
        if (!NAME_RE.test(name) || archived.has(name)) continue;
        const where = { projectId: p.id, project: basename(p.projectDir), graph: name };
        const live = await cachedRunView(p, name);
        for (const item of (live?.inbox ?? []).filter((i) => !i.resolved)) {
          out.push({ ...where, id: item.id, kind: item.kind, node: item.node, text: item.text });
        }
        const proposal = await readProposal(p.projectDir, name).catch(() => null);
        if (proposal) out.push({ ...where, id: `proposal-${name}`, kind: "proposal", node: "", text: `Proposal v${proposal.graph.version} — review it` });
      }
    }
    return out;
  };

  // ---- projects and home screen --------------------------------------------------------

  const homeProjects = async () => {
    const out = [];
    for (const p of await projectPaths()) {
      const cards = await listGraphs(p, true);
      out.push({
        id: p.id, name: basename(p.projectDir), path: p.projectDir,
        graphs: cards.filter((g) => !g.archived), archived: cards.filter((g) => g.archived),
      });
    }
    return out;
  };

  /** One combined request for the 5 s poll: home cards plus the cross-graph inbox. */
  app.get("/api/poll", async (c) => c.json({ projects: await homeProjects(), inbox: await allInbox() }));

  app.get("/api/projects", async (c) => c.json(await homeProjects()));

  app.post("/api/projects", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const result = await addProject((body as { path?: unknown } | null)?.path, [root.id]);
    return result.ok
      ? c.json({ id: result.id, path: result.path, name: basename(result.path) }, 201)
      : c.json({ errors: [result.error] }, result.status);
  });

  app.get("/api/inbox/all", async (c) => c.json(await allInbox()));

  // The graph API is mounted twice: unscoped aliases address the default project, and
  // /api/projects/:projectId/... addresses any other open project.
  const api = new Hono<{ Variables: { project: ProjectEntry } }>();
  api.use("*", async (c, next) => {
    // Both mounts' middleware see a scoped request; only the scoped one may open a database.
    if (!c.req.param("projectId") && c.req.path.startsWith("/api/projects/")) return next();
    const id = c.req.param("projectId");
    const p = id ? await byId(id) : root;
    if (!p) return c.json({ errors: ["no such project"] }, 404);
    try { await ensureEngine(p); } catch (e) {
      return c.json({ errors: [`could not open the project: ${(e as Error).message}`] }, 503);
    }
    c.set("project", p);
    await next();
  });

  api.get("/project", (c) => c.json({ name: basename(c.get("project").projectDir) }));

  api.get("/graphs", async (c) => c.json(await listGraphs(c.get("project"), c.req.query("archived") === "1")));

  api.get("/graphs/:name", async (c) => {
    const name = c.req.param("name");
    const p = c.get("project");
    const { projectDir: dir, engine: eng } = p;
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    try {
      const graph = await readJson<Graph>(join(dir, ".graph", name, "graph.json"));
      const meta = await readArchitect(dir, name);
      const proposal = await readProposal(dir, name);
      if (!graph) {
        if (!meta) return c.json({ errors: ["no such graph"] }, 404);
        return c.json({ graph: draftGraph(name, meta.goal, meta.model), runstate: null, proposal, draft: true, architect: true,
          archived: (await readArchived(dir)).includes(name) });
      }
      const runstate = await readJson<RunState>(join(dir, ".graph", name, "runstate.json"));
      // Phase 3: live run state comes from the engine's durable store (runstate.json keeps the old sample data).
      const live = await cachedRunView(p, name);
      // Phase 4: tell the proposal card which nodes would be invalidated before the user applies it.
      const impact = proposal && eng
        ? await eng.run.previewStale(name, proposal.graph).catch(() => ({ rerun: [], stale: [] }))
        : { rerun: [], stale: [] };
      const proposalView = proposal ? { ...proposal, ...impact } : proposal;
      return c.json({ graph, runstate, live, proposal: proposalView, draft: !runstate && !live, architect: meta !== null,
        archived: (await readArchived(dir)).includes(name) });
    } catch (e) {
      return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422);
    }
  });

  // New graph: a folder plus an Architect; the goal is the first message.
  api.post("/graphs", async (c) => {
    const { projectDir: dir, engine: eng, defaultModel: model } = c.get("project");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ errors: ["body is not valid JSON"] }, 400);
    }
    const { name, goal } = (body ?? {}) as { name?: unknown; goal?: unknown };
    if (typeof name !== "string" || !NAME_RE.test(name)) return c.json({ errors: ["name must be a simple identifier (letters, digits, - _)"] }, 400);
    if (typeof goal !== "string" || goal.trim() === "") return c.json({ errors: ["goal must be a non-empty string"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    if (!model) return c.json({ errors: ["no default model configured"] }, 503);
    if (await readArchitect(dir, name)) return c.json({ errors: [`graph "${name}" already exists`] }, 409);
    if (await readJson<Graph>(join(dir, ".graph", name, "graph.json"))) return c.json({ errors: [`graph "${name}" already exists`] }, 409);
    try {
      await createArchitectForGraph(dir, name, goal.trim(), model, eng);
    } catch (e) {
      return c.json({ errors: [`could not start the Architect: ${(e as Error).message}`] }, 500);
    }
    return c.json({ name, goal: goal.trim(), model: formatModel(model) }, 201);
  });

  /** Fork: a copy of graph.json under a new name, a fresh Architect and no run state. */
  api.post("/graphs/:name/fork", async (c) => {
    const name = c.req.param("name");
    const { projectDir: dir, engine: eng, defaultModel: fallback } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const next = (body as { name?: unknown } | null)?.name;
    if (typeof next !== "string" || !NAME_RE.test(next)) return c.json({ errors: ["name must be a simple identifier (letters, digits, - _)"] }, 400);
    const source = await readJson<Graph>(join(dir, ".graph", name, "graph.json"));
    if (!source) return c.json({ errors: ["no such graph"] }, 404);
    if (next === name || await readJson<Graph>(join(dir, ".graph", next, "graph.json")) || await readArchitect(dir, next)) {
      return c.json({ errors: [`graph "${next}" already exists`] }, 409);
    }
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    let model: ModelRef | undefined;
    try { model = source.defaultModel ? parseModel(source.defaultModel) : fallback; } catch { model = undefined; }
    if (!model) return c.json({ errors: ["no model configured for the source graph"] }, 503);

    const copy: Graph = { ...source, name: next, version: 0 };
    const target = join(dir, ".graph", next);
    await mkdir(target, { recursive: true });
    await writeAtomic(join(target, "graph.json"), JSON.stringify(copy, null, 2) + "\n");
    // The Architect's first message carries a summary of what it forked, so the user can redirect it.
    const summary = `Fork of graph "${name}" — ${source.goal}. The source graph has ${source.nodes.length} nodes (${source.nodes.map((n) => n.id).join(", ")}) and ${source.edges.length} edges. Describe what should change in this fork, then propose its graph.`;
    try {
      await createArchitectForGraph(dir, next, summary, model, eng);
    } catch (e) {
      return c.json({ errors: [`could not start the Architect: ${(e as Error).message}`] }, 500);
    }
    return c.json({ name: next, goal: source.goal, draft: true }, 201);
  });

  /** Archive/unarchive are reversible and stored outside the repo; they share the run mutex. */
  api.post("/graphs/:name/archive", async (c) => {
    const name = c.req.param("name");
    const p = c.get("project");
    const dir = p.projectDir;
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(c, name, async () => {
      const graph = await readJson<Graph>(join(dir, ".graph", name, "graph.json"));
      if (!graph && !await readArchitect(dir, name)) return c.json({ errors: ["no such graph"] }, 404);
      // Read fresh, not the polled cache, so a run that just won the mutex is never missed.
      const live = p.engine ? await p.engine.run.runView(name).catch(() => null) : null;
      const rs = await readJson<RunState>(join(dir, ".graph", name, "runstate.json"));
      if (live?.status === "running" || rs?.status === "running") {
        return c.json({ errors: ["a running graph cannot be archived — pause it first"] }, 409);
      }
      await setArchived(dir, name, true);
      return c.json({ ok: true, archived: true });
    });
  });

  api.post("/graphs/:name/unarchive", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(c, name, async () => {
      await setArchived(c.get("project").projectDir, name, false);
      return c.json({ ok: true, archived: false });
    });
  });

  api.post("/graphs/:name/architect/messages", async (c) => {
    const name = c.req.param("name");
    const { projectDir: dir, engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    const meta = await readArchitect(dir, name);
    if (!meta) return c.json({ errors: ["no such graph"] }, 404);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ errors: ["body is not valid JSON"] }, 400);
    }
    const { text } = (body ?? {}) as { text?: unknown };
    if (typeof text !== "string" || text.trim() === "") return c.json({ errors: ["text must be a non-empty string"] }, 400);
    if (!(await eng.hasConversation(meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
    await eng.sendMessage(meta.conversationId, text.trim());
    return c.json({ ok: true });
  });

  api.get("/graphs/:name/architect/stream", async (c) => {
    const name = c.req.param("name");
    const { projectDir: dir, engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    const meta = await readArchitect(dir, name);
    if (!meta) return c.json({ errors: ["no such graph"] }, 404);
    if (!(await eng.hasConversation(meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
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
      stop = await eng.watch(meta.conversationId, (e) => {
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

  api.post("/graphs/:name/proposal/approve", async (c) => {
    const name = c.req.param("name");
    const { projectDir: dir, engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(c, name, async () => {
      if (!(await readJson<Graph>(join(dir, ".graph", name, "graph.json"))) && !(await readArchitect(dir, name))) {
        return c.json({ errors: ["no such graph"] }, 404);
      }
      const outcome = await applyProposal(dir, name, eng);
      return outcome.ok ? c.json(outcome.result) : c.json({ errors: [outcome.error] }, outcome.status);
    });
  });

  api.post("/graphs/:name/proposal/discard", async (c) => {
    const name = c.req.param("name");
    const { projectDir: dir, engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(c, name, async () => {
      if (!(await readJson<Graph>(join(dir, ".graph", name, "graph.json"))) && !(await readArchitect(dir, name))) {
        return c.json({ errors: ["no such graph"] }, 404);
      }
      if (!(await discardProposal(dir, name, eng))) return c.json({ errors: ["no pending proposal"] }, 409);
      return c.json({ ok: true });
    });
  });

  api.put("/graphs/:name", async (c) => {
    const name = c.req.param("name");
    const { projectDir: dir, engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    const graphDir = join(dir, ".graph", name);
    let old: Graph | null;
    let rs: RunState | null;
    try {
      old = await readJson<Graph>(join(graphDir, "graph.json"));
      rs = await readJson<RunState>(join(graphDir, "runstate.json"));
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
    const liveForEdit = await cachedRunView(c.get("project"), name);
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

    await mkdir(graphDir, { recursive: true });
    await writeAtomic(join(graphDir, "graph.json"), JSON.stringify(graph, null, 2) + "\n");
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

  api.post("/graphs/:name/run", async (c) => {
    const name = c.req.param("name");
    const p = c.get("project");
    const { projectDir: dir, engine: eng } = p;
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(c, name, async () => {
      if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
      const graph = await readJson<Graph>(join(dir, ".graph", name, "graph.json"));
      if (!graph) return c.json({ errors: ["no such graph"] }, 404);
      if ((await readArchived(dir)).includes(name)) return c.json({ errors: ["an archived graph must be unarchived before it can run"] }, 409);
      if (await readProposal(dir, name)) return c.json({ errors: ["there is a pending proposal — apply or discard it first"] }, 409);
      const branch = await prepareRunBranch(dir, name);
      if (!branch.ok) return c.json({ errors: [branch.error] }, branch.status);
      const started = await eng.run.startRun(name, branch.branch);
      if (!started.ok) return c.json({ errors: [started.error] }, 409);
      invalidateRunView(p, name);
      return c.json({ ok: true, branch: branch.branch });
    });
  });

  api.post("/graphs/:name/run/pause", async (c) => {
    const name = c.req.param("name");
    const p = c.get("project");
    const { projectDir: dir, engine: eng } = p;
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    return keyed(c, name, async () => {
      if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
      if (!(await readJson<Graph>(join(dir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
      const paused = await eng.run.pauseRun(name);
      if (!paused.ok) return c.json({ errors: [paused.error] }, 409);
      invalidateRunView(p, name);
      return c.json({ ok: true });
    });
  });

  api.post("/graphs/:name/nodes/:node/answer", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    const { engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const { taskId, text } = (body ?? {}) as { taskId?: unknown; text?: unknown };
    if (typeof taskId !== "number" || typeof text !== "string" || !text.trim()) return c.json({ errors: ["taskId (number) and text are required"] }, 400);
    return (await eng.run.answerQuestion(name, node, taskId, text.trim()))
      ? c.json({ ok: true })
      : c.json({ errors: ["no open question for that node and taskId"] }, 404);
  });

  api.post("/graphs/:name/nodes/:node/held", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    const { engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const { taskId, allow } = (body ?? {}) as { taskId?: unknown; allow?: unknown };
    if (typeof taskId !== "number" || typeof allow !== "boolean") return c.json({ errors: ["taskId (number) and allow (boolean) are required"] }, 400);
    return (await eng.run.decideHeld(name, node, taskId, allow))
      ? c.json({ ok: true })
      : c.json({ errors: ["no held command for that node and taskId"] }, 404);
  });

  api.post("/graphs/:name/nodes/:node/retry", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    const { engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    return keyed(c, name, async () => {
      const retried = await eng.run.retryNode(name, node);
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

  api.post("/graphs/:name/nodes/:node/checkpoint/approve", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    const { engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    return keyed(c, name, async () => {
      const approved = await eng.run.approveCheckpoint(name, node);
      return approved.ok ? c.json({ ok: true }) : c.json({ errors: [approved.error] }, 409);
    });
  });

  api.post("/graphs/:name/nodes/:node/checkpoint/send-back", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    const { engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    const notes = await notesOf(c);
    if (notes === null) return c.json({ errors: ["notes must be a string"] }, 400);
    return keyed(c, name, async () => {
      const back = await eng.run.sendBackCheckpoint(name, node, notes);
      return back.ok ? c.json({ ok: true }) : c.json({ errors: [back.error] }, 409);
    });
  });

  api.post("/graphs/:name/nodes/:node/resume", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    const { engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    const notes = await notesOf(c);
    if (notes === null) return c.json({ errors: ["notes must be a string"] }, 400);
    return keyed(c, name, async () => {
      const resumed = await eng.run.resumeSpecIssue(name, node, notes);
      return resumed.ok ? c.json({ ok: true }) : c.json({ errors: [resumed.error] }, 409);
    });
  });

  api.post("/graphs/:name/nodes/:node/rerun", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    const { engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const yes = (body as { yes?: unknown } | null)?.yes;
    if (typeof yes !== "boolean") return c.json({ errors: ["yes (boolean) is required"] }, 400);
    return keyed(c, name, async () => {
      const decided = await eng.run.decideRerun(name, node, yes);
      return decided.ok ? c.json({ ok: true }) : c.json({ errors: [decided.error] }, 409);
    });
  });

  api.post("/graphs/:name/inbox/:item/resolve", async (c) => {
    const name = c.req.param("name");
    const { engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    return (await eng.run.resolveItem(name, c.req.param("item")))
      ? c.json({ ok: true })
      : c.json({ errors: ["no such open inbox item"] }, 404);
  });

  api.get("/graphs/:name/run/stream", async (c) => {
    const name = c.req.param("name");
    const { engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    return openStream(c, async (emit) => {
      const stop = await eng!.run.watchRun(name, (run) => emit("state", run));
      return stop;
    });
  });

  api.get("/graphs/:name/nodes/:node/stream", async (c) => {
    const name = c.req.param("name");
    const node = c.req.param("node");
    const { engine: eng } = c.get("project");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!eng) return c.json({ errors: ["the engine is not running"] }, 503);
    const conversationId = await eng.run.nodeConversation(name, node);
    if (conversationId === null) return c.json({ errors: ["this node has no session yet"] }, 404);
    return openStream(c, async (emit) => {
      const stop = await eng!.watch(conversationId, (e) => emit(e.type, e));
      return stop;
    });
  });

  app.route("/api", api);
  app.route("/api/projects/:projectId", api);

  app.close = async () => {
    for (const view of runViews.values()) await view.stop?.().catch(() => {});
    runViews.clear();
    for (const e of owned) await e.close().catch(() => {});
    owned.length = 0;
  };

  if (staticDir && existsSync(staticDir)) {
    app.use("*", serveStatic({ root: staticDir }));
    app.get("*", serveStatic({ path: join(staticDir, "index.html") }));
  }
  return app;
}
