// HTTP routes for skills. The global router is mounted at /api/global (not /api, which is
// the legacy default-project mount); the project routes are mounted onto the existing
// per-project graph router (so they work with /api/projects/:pid).
import { Hono, type Context } from "hono";
import type { SkillInput } from "../shared/skills.ts";
import { SKILL_NAME_RE } from "../shared/skills.ts";
import { SkillError, type SkillStore } from "./skills.ts";
import type { Engine } from "./engine/engine.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Convert a request body to a SkillInput, filling `name` from the URL and reporting errors as a list. */
function skillInput(raw: unknown, name: string): { ok: true; value: SkillInput } | { ok: false; errors: string[] } {
  if (!isObj(raw)) return { ok: false, errors: ["body must be a JSON object"] };
  return { ok: true, value: {
    name,
    description: raw.description as string,
    ...(raw.default !== undefined ? { default: raw.default as boolean } : {}),
    ...(raw.architect !== undefined ? { architect: raw.architect as boolean } : {}),
    content: raw.content as string,
  } };
}

function errors(c: Context, e: unknown) {
  if (e instanceof SkillError) return c.json({ errors: e.errors }, e.status);
  console.error(`[graphview] skills api error: ${e instanceof Error ? e.name : "unknown"}`);
  return c.json({ errors: ["internal error"] }, 500);
}

/** Routes relative to /api (GET /skills, PUT/PATCH/DELETE /skills/:name). Skills returned
 * include a `source` field: "agents" for read-only .agents/skills skills. */
export function createGlobalSkillsApi(store: SkillStore): Hono {
  const api = new Hono();
  api.onError((e, c) => errors(c, e));

  api.get("/skills", async (c) => c.json(await store.listScope("global")));

  api.put("/skills/:name", async (c) => {
    const name = c.req.param("name");
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad skill name"] }, 400);
    let raw: unknown;
    try { raw = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const checked = skillInput(raw, name);
    if (!checked.ok) return c.json({ errors: checked.errors }, 400);
    return c.json(await store.save("global", checked.value));
  });

  api.patch("/skills/:name", async (c) => {
    const name = c.req.param("name");
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad skill name"] }, 400);
    let raw: unknown;
    try { raw = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    if (!isObj(raw)) return c.json({ errors: ["body must be a JSON object"] }, 400);
    if (typeof raw.architect === "boolean") return c.json(await store.setArchitect("global", name, raw.architect));
    if (typeof raw.default !== "boolean") return c.json({ errors: ["default must be a boolean"] }, 400);
    return c.json(await store.setDefault("global", name, raw.default));
  });

  api.post("/skills/:name/reset", async (c) => {
    const name = c.req.param("name");
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad skill name"] }, 400);
    await store.resetToBuiltin("global", name);
    return c.json({ ok: true });
  });

  api.delete("/skills/:name", async (c) => {
    const name = c.req.param("name");
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad skill name"] }, 400);
    await store.remove("global", name);
    return c.json({ ok: true });
  });

  return api;
}

export interface ProjectSkillsApiDeps {
  projectDir: string;
  store: SkillStore;
  engine: Engine | null;
}

/** Register the project-scoped skill and proposal routes on a project's graph router. */
export function mountProjectSkills(api: Hono, { projectDir, store, engine }: ProjectSkillsApiDeps): void {
  /** Effective merged skills with content (project overrides global), sorted by name. */
  api.get("/skills", async (c) => c.json(await store.listWithContent(projectDir)));
  /** Project skills only, with content. */
  api.get("/skills/project", async (c) => c.json(await store.listScope("project", projectDir)));

  api.put("/skills/:name", async (c) => {
    const name = c.req.param("name");
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad skill name"] }, 400);
    let raw: unknown;
    try { raw = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const checked = skillInput(raw, name);
    if (!checked.ok) return c.json({ errors: checked.errors }, 400);
    return c.json(await store.save("project", checked.value, projectDir));
  });

  api.patch("/skills/:name", async (c) => {
    const name = c.req.param("name");
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad skill name"] }, 400);
    let raw: unknown;
    try { raw = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    if (!isObj(raw)) return c.json({ errors: ["body must be a JSON object"] }, 400);
    if (typeof raw.architect === "boolean") return c.json(await store.setArchitect("project", name, raw.architect, projectDir));
    if (typeof raw.default !== "boolean") return c.json({ errors: ["default must be a boolean"] }, 400);
    return c.json(await store.setDefault("project", name, raw.default, projectDir));
  });

  api.post("/skills/:name/reset", async (c) => {
    const name = c.req.param("name");
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad skill name"] }, 400);
    await store.resetToBuiltin("project", name, projectDir);
    return c.json({ ok: true });
  });

  api.delete("/skills/:name", async (c) => {
    const name = c.req.param("name");
    if (!SKILL_NAME_RE.test(name)) return c.json({ errors: ["bad skill name"] }, 400);
    await store.remove("project", name, projectDir);
    return c.json({ ok: true });
  });

  const decide = async (c: Context, approve: boolean) => {
    const graph = c.req.param("name") ?? "";
    const id = c.req.param("id");
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(graph)) return c.json({ errors: ["bad graph name"] }, 400);
    if (!id || !/^[0-9a-f-]{36}$/.test(id)) return c.json({ errors: ["bad proposal id"] }, 400);
    const pending = await store.listSkillProposals(projectDir, graph);
    const proposal = pending.find((p) => p.id === id);
    if (!proposal) return c.json({ errors: ["no such skill proposal"] }, 404);
    if (approve) await store.approveSkillProposal(projectDir, graph, id);
    else await store.rejectSkillProposal(projectDir, graph, id);
    if (engine) {
      const meta = await readMeta(projectDir, graph);
      if (meta) {
        const message = approve
          ? `The user approved your skill "${proposal.skill.name}" (${proposal.scope} scope); it is saved and usable now.`
          : `The user rejected your proposed skill "${proposal.skill.name}". Ask what to change.`;
        await engine.notify(meta.conversationId, message).catch(() => {});
      }
    }
    return c.json({ ok: true, proposal });
  };

  api.post("/graphs/:name/skill-proposals/:id/approve", (c) => decide(c, true));
  api.post("/graphs/:name/skill-proposals/:id/reject", (c) => decide(c, false));
}

/** Lazy import avoids a cycle for tests which mount skills without the architect module. */
async function readMeta(projectDir: string, graph: string): Promise<{ conversationId: number } | null> {
  const { readArchitect } = await import("./architect.ts");
  return readArchitect(projectDir, graph).catch(() => null);
}
