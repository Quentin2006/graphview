// HTTP routes for the graph library. The global router is mounted at /api/global next to
// the global skills router; the project routes are mounted onto the per-project graph
// router (with /api/projects/:pid).
import { Hono, type Context } from "hono";
import { isLibraryKind, type LibraryEntry, type LibraryKind } from "../shared/library.ts";
import { SKILL_NAME_RE } from "../shared/skills.ts";
import { LibraryError, type LibraryStore } from "./library.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function errors(c: Context, e: unknown) {
  if (e instanceof LibraryError) return c.json({ errors: e.errors }, e.status);
  console.error(`[graphview] library api error: ${e instanceof Error ? e.name : "unknown"}`);
  return c.json({ errors: ["internal error"] }, 500);
}

/** The `:kind` URL param as a LibraryKind (singular or plural segment), or null (the caller answers 400). */
const parseKind = (raw: string | undefined): LibraryKind | null =>
  raw === "template" || raw === "templates" ? "template" : raw === "part" || raw === "parts" ? "part" : null;

/** Routes relative to /api: GET /library?kind=, GET/PUT/DELETE /library/:kind/:name, POST .../reset. */
export function createGlobalLibraryApi(store: LibraryStore): Hono {
  const api = new Hono();
  api.onError((e, c) => errors(c, e));

  const kindParam = (c: Context): LibraryKind | null => parseKind(c.req.param("kind"));

  api.get("/library", async (c) => {
    const q = c.req.query("kind");
    if (q !== undefined && !isLibraryKind(q)) return c.json({ errors: ['kind must be "template" or "part"'] }, 400);
    return c.json(await store.listScopeWithBlocked("global", undefined, q as LibraryKind | undefined));
  });

  api.get("/library/:kind/:name", async (c) => {
    const kind = kindParam(c), name = c.req.param("name");
    if (!kind) return c.json({ errors: ['kind must be "template" or "part"'] }, 400);
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad library entry name"] }, 400);
    const entry = await store.get(kind, name);
    return entry ? c.json(entry) : c.json({ errors: [`no such ${kind} "${name}"`] }, 404);
  });

  api.put("/library/:kind/:name", async (c) => {
    const kind = kindParam(c), name = c.req.param("name");
    if (!kind) return c.json({ errors: ['kind must be "template" or "part"'] }, 400);
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad library entry name"] }, 400);
    let raw: unknown;
    try { raw = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    if (!isObj(raw)) return c.json({ errors: ["body must be a JSON object"] }, 400);
    // The URL's kind and name are authoritative (like a skill's URL name), and the server stamps the
    // origin itself: any client-supplied origin is ignored, so HTTP saves can never pose as the Architect.
    return c.json(await store.save(kind, { ...raw, kind, name } as LibraryEntry, { scope: "global", origin: { by: "user", at: new Date().toISOString() } }));
  });

  api.post("/library/:kind/:name/reset", async (c) => {
    const kind = kindParam(c), name = c.req.param("name");
    if (!kind) return c.json({ errors: ['kind must be "template" or "part"'] }, 400);
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad library entry name"] }, 400);
    await store.resetToBuiltin(kind, name, { scope: "global" });
    return c.json({ ok: true });
  });

  api.delete("/library/:kind/:name", async (c) => {
    const kind = kindParam(c), name = c.req.param("name");
    if (!kind) return c.json({ errors: ['kind must be "template" or "part"'] }, 400);
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad library entry name"] }, 400);
    await store.remove(kind, name, { scope: "global" });
    return c.json({ ok: true });
  });

  return api;
}

export interface ProjectLibraryApiDeps {
  projectDir: string;
  store: LibraryStore;
}

/** Register the project-scoped library routes on a project's graph router (merged project > global > builtin). */
export function mountProjectLibrary(api: Hono, { projectDir, store }: ProjectLibraryApiDeps): void {
  api.get("/library", async (c) => {
    const q = c.req.query("kind");
    if (q !== undefined && !isLibraryKind(q)) return c.json({ errors: ['kind must be "template" or "part"'] }, 400);
    return c.json(await store.listWithBlocked(projectDir, q as LibraryKind | undefined));
  });

  api.get("/library/:kind/:name", async (c) => {
    const kind = parseKind(c.req.param("kind")), name = c.req.param("name");
    if (!kind) return c.json({ errors: ['kind must be "template" or "part"'] }, 400);
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad library entry name"] }, 400);
    const entry = await store.get(kind, name, projectDir);
    return entry ? c.json(entry) : c.json({ errors: [`no such ${kind} "${name}"`] }, 404);
  });

  api.put("/library/:kind/:name", async (c) => {
    const kind = parseKind(c.req.param("kind")), name = c.req.param("name");
    if (!kind) return c.json({ errors: ['kind must be "template" or "part"'] }, 400);
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad library entry name"] }, 400);
    let raw: unknown;
    try { raw = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    if (!isObj(raw)) return c.json({ errors: ["body must be a JSON object"] }, 400);
    return c.json(await store.save(kind, { ...raw, kind, name } as LibraryEntry, { scope: "project", projectDir, origin: { by: "user", at: new Date().toISOString() } }));
  });

  api.post("/library/:kind/:name/reset", async (c) => {
    const kind = parseKind(c.req.param("kind")), name = c.req.param("name");
    if (!kind) return c.json({ errors: ['kind must be "template" or "part"'] }, 400);
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad library entry name"] }, 400);
    await store.resetToBuiltin(kind, name, { scope: "project", projectDir });
    return c.json({ ok: true });
  });

  api.delete("/library/:kind/:name", async (c) => {
    const kind = parseKind(c.req.param("kind")), name = c.req.param("name");
    if (!kind) return c.json({ errors: ['kind must be "template" or "part"'] }, 400);
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad library entry name"] }, 400);
    await store.remove(kind, name, { scope: "project", projectDir });
    return c.json({ ok: true });
  });
}
