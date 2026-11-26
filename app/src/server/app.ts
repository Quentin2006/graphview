import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { randomBytes } from "node:crypto";
import { serveStatic } from "@hono/node-server/serve-static";
import { basename, dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { validateGraph } from "../shared/validate.ts";
import { inboxItems, statusCounts } from "../shared/inbox.ts";
import type { Graph } from "../shared/types.ts";
import type { RunState } from "../shared/runstate.ts";

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface AppOptions {
  projectDir: string;
  /** Directory of the built client; omit in dev (vite serves it). */
  staticDir?: string;
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    const v: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${basename(path)} is not a JSON object`);
    return v as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Atomic write: unique temp file in the same directory, fsync, then rename. */
async function writeAtomic(path: string, data: string) {
  const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const fh = await open(tmp, "wx", 0o644);
    try {
      await fh.writeFile(data, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
    const dh = await open(dirname(path), "r"); // make the rename itself durable
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** Key-order-independent serialization, for comparing graph parts. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
const incoming = (g: Graph, id: string) =>
  g.edges.filter((e) => e.to === id).map((e) => canonical(e)).sort().join("|");

export function createApp({ projectDir, staticDir }: AppOptions) {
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

  app.get("/api/project", (c) => c.json({ name: basename(projectDir) }));

  app.get("/api/graphs", async (c) => {
    let names: string[] = [];
    try {
      names = (await readdir(graphsRoot, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {}
    const list = [];
    for (const name of names.sort()) {
      try {
        if (!NAME_RE.test(name)) throw new Error("directory name is not a valid graph name");
        const graph = await readJson<Graph>(join(graphsRoot, name, "graph.json"));
        if (!graph) continue;
        const rs = await readJson<RunState>(join(graphsRoot, name, "runstate.json"));
        list.push({
          name,
          goal: graph.goal,
          version: graph.version,
          status: rs?.status ?? "draft",
          counts: rs ? statusCounts(rs) : { waiting: graph.nodes.length },
          needYou: rs ? inboxItems(rs).length : 0,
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
      if (!graph) return c.json({ errors: ["no such graph"] }, 404);
      const runstate = await readJson<RunState>(join(graphsRoot, name, "runstate.json"));
      return c.json({ graph, runstate });
    } catch (e) {
      return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422);
    }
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
