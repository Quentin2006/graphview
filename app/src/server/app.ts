import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { basename, join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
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
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Atomic write: temp file in the same directory, then rename. */
async function writeAtomic(path: string, data: string) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, data, "utf8");
  await rename(tmp, path);
}

export function createApp({ projectDir, staticDir }: AppOptions) {
  const graphsRoot = join(projectDir, ".graph");
  const app = new Hono();

  // Local-only app: refuse requests addressed to any other host name (DNS rebinding).
  app.use("*", async (c, next) => {
    const host = (c.req.header("host") ?? "").replace(/:\d+$/, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "") return c.text("forbidden host", 403);
    await next();
  });

  app.get("/api/project", (c) => c.json({ name: basename(projectDir) }));

  app.get("/api/graphs", async (c) => {
    let names: string[] = [];
    try {
      names = (await readdir(graphsRoot, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {}
    const list = [];
    for (const name of names.sort()) {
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
    }
    return c.json(list);
  });

  app.get("/api/graphs/:name", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    const graph = await readJson<Graph>(join(graphsRoot, name, "graph.json"));
    if (!graph) return c.json({ errors: ["no such graph"] }, 404);
    const runstate = await readJson<RunState>(join(graphsRoot, name, "runstate.json"));
    return c.json({ graph, runstate });
  });

  app.put("/api/graphs/:name", async (c) => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
    const dir = join(graphsRoot, name);
    const old = await readJson<Graph>(join(dir, "graph.json"));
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

    // Only nodes that haven't started may be edited or removed once a graph is running.
    const rs = await readJson<RunState>(join(dir, "runstate.json"));
    if (rs && rs.status !== "draft") {
      const next = new Map(graph.nodes.map((n) => [n.id, JSON.stringify(n)]));
      const locked = old.nodes
        .filter((n) => (rs.nodes[n.id]?.status ?? "waiting") !== "waiting" && next.get(n.id) !== JSON.stringify(n))
        .map((n) => `node "${n.id}" has started and cannot be edited or removed`);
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
