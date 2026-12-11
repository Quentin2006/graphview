import { Hono } from "hono";
import type { ExtensionStore } from "./extensions.ts";

function error(c: import("hono").Context, e: unknown) {
  console.error(`[graphview] extensions api error: ${e instanceof Error ? e.name : "unknown"}`);
  return c.json({ errors: [e instanceof Error ? e.message : "internal error"] }, 400);
}

/** Project discovery and the explicit id+digest approval for repository extensions. */
export function createExtensionsApi(store: ExtensionStore, projectDir: string, featureEnabled: () => boolean = () => false): Hono {
  const api = new Hono();
  api.get("/extensions", async (c) => c.json({ enabled: process.env.GRAPHVIEW_EXTENSIONS !== "0" && featureEnabled(), extensions: await store.list(projectDir) }));
  api.put("/extensions/:id/trust", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return c.json({ errors: ["body must be an object"] }, 400);
    const b = body as { digest?: unknown; enabled?: unknown };
    if (typeof b.digest !== "string" || typeof b.enabled !== "boolean") return c.json({ errors: ["digest and enabled are required"] }, 400);
    try {
      await store.setProjectTrust(projectDir, c.req.param("id"), b.digest, b.enabled);
      return c.json({ ok: true, extensions: await store.list(projectDir) });
    } catch (e) { return error(c, e); }
  });
  return api;
}
