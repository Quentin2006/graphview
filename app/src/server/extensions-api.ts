import { Hono, type Context } from "hono";
import { ExtensionTrustError, type ExtensionStore } from "./extensions.ts";

function error(c: Context, e: unknown) {
  if (e instanceof ExtensionTrustError) return c.json({ errors: [e.message] }, e.status);
  console.error(`[graphview] extensions api error: ${e instanceof Error ? e.message : String(e)}`);
  return c.json({ errors: ["internal error"] }, 500);
}

/** Project discovery and the explicit id+digest approval for repository extensions. */
export function createExtensionsApi(store: ExtensionStore, projectDir: string, featureEnabled: () => boolean = () => false): Hono {
  const api = new Hono();
  /** One switch for both routes: the env kill switch and the settings feature flag. */
  const isEnabled = () => process.env.GRAPHVIEW_EXTENSIONS !== "0" && featureEnabled();
  const list = async () => {
    const extensions = await store.list(projectDir);
    return isEnabled() ? extensions : extensions.map((e) => ({ ...e, enabled: false }));
  };
  api.get("/extensions", async (c) => c.json({ enabled: isEnabled(), extensions: await list() }));
  api.put("/extensions/:id/trust", async (c) => {
    if (!isEnabled()) return c.json({ errors: ["extensions are disabled"] }, 403);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return c.json({ errors: ["body must be an object"] }, 400);
    const b = body as { digest?: unknown; enabled?: unknown };
    if (typeof b.digest !== "string" || typeof b.enabled !== "boolean") return c.json({ errors: ["digest and enabled are required"] }, 400);
    try {
      await store.setProjectTrust(projectDir, c.req.param("id"), b.digest, b.enabled);
      return c.json({ ok: true, extensions: await list() });
    } catch (e) { return error(c, e); }
  });
  return api;
}
