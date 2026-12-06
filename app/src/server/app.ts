import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import { basename, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { loadGraph, validateGraph } from "../shared/validate.ts";
import type { Graph } from "../shared/types.ts";
import { maxAttemptRaiseIds, needsUser, type LiveRunState } from "../shared/runstate.ts";
import { readJson, writeAtomic } from "./fsutil.ts";
import {
  applyProposal, createArchitectForGraph, deleteGraphState, discardProposal, listArchitects, maxAttachments, readArchitect, readProposal,
  sendArchitectMessage, writeArchitect,
} from "./architect.ts";
import { maxUploadBytes, missingUpload, readUpload, saveUpload, UPLOAD_ID_RE, UploadError } from "./uploads.ts";
import type { Engine } from "./engine/engine.ts";
import type { Projects } from "./projects.ts";
import { projectId } from "./engine/paths.ts";
import { browseDir } from "./browse.ts";
import type { ProjectSummary } from "../shared/projects.ts";
import type { Models } from "@earendil-works/pi-ai";
import { formatModel, parseModel, type ModelRef, type SettingsService } from "./engine/settings.ts";
import { humanizeGraphId } from "../shared/graphTitle.ts";
import { generateGraphTitle, sanitizeName, uniqueName } from "./engine/titles.ts";
import { createSettingsApi, type SettingsApiDeps } from "./settings-api.ts";
import { SkillStore } from "./skills.ts";
import { createGlobalSkillsApi, mountProjectSkills } from "./skills-api.ts";
import { OMARCHY_THEME_PATH } from "../shared/omarchy.ts";
import { detectPodman, PODMAN_SETUP } from "./engine/podman.ts";
import { decideHost, originAllowed, type RemoteConfig } from "./remote.ts";
import { setIsolationSettingsProvider } from "./engine/run.ts";
import { defaultOmarchyThemeDir, readOmarchyTheme } from "./omarchy.ts";

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Request-body cap of every /api route except uploads (1 MB), and of the uploads POST (the image limit plus slack). */
const DEFAULT_BODY_LIMIT = 1024 * 1024;
/** Headroom on top of the image limit for the multipart request itself. */
const UPLOAD_BODY_SLACK = 2 * 1024 * 1024;
const UPLOAD_POST_PATH = /^\/api(?:\/projects\/[^/]+)?\/uploads\/?$/;
/** Set by the project-scoped forwarder so a sub-app can build absolute upload URLs. */
const API_BASE_HEADER = "x-graphview-api-base";
const API_BASE_RE = /^\/api\/projects\/[0-9a-f]{16}$/;

interface ProjectContext {
  projectDir: string;
  engine: Engine | null;
  defaultModel?: ModelRef;
  /** Resolves the Architect model at request time (runtime settings); wins over `defaultModel` when it succeeds. */
  resolveArchitectModel?: () => Promise<ModelRef>;
  /** The live provider registry: model choices are validated against what is available now. Omitted in tests. */
  models?: Models;
  /** Runtime settings (title model for generated names). */
  settings?: SettingsService;
  /** Skills on disk; the same store is shared by every project router. */
  skills: SkillStore;
}

export interface AppOptions {
  /** The one project this server serves: PROJECT_DIR, default process.cwd(). */
  projectDir: string;
  /** Directory of the built client; omit in dev (vite serves it). */
  staticDir?: string;
  /** Pi Durable engine. Omitted by tests that only exercise the graph files. */
  engine?: Engine | null;
  /** Model for a new graph's Architect. */
  defaultModel?: ModelRef;
  /** Registry of projects (createProjects). Omitted: a single-project registry around projectDir/engine. */
  projects?: Projects;
  /** Providers/settings API (/api/settings, /models, /providers, /logins, /endpoints). Omitted: those routes are not mounted. */
  settings?: SettingsApiDeps;
  /** Skill store; a new SkillStore() (global config dir) is used when omitted. */
  skills?: SkillStore;
  /** Tailnet access config (remote.ts). Omitted or disabled: local-only, exactly as before. */
  remote?: RemoteConfig;
  /** Active Omarchy theme directory; defaults to the standard active-theme path. */
  omarchyThemeDir?: string;
}

/** A steering message to a node is at most this long. */
const MAX_STEER_CHARS = 20_000;

export type GraphviewApp = Hono & { close(): Promise<void> };

const draftGraph = (name: string, goal: string, model?: string): Graph => ({
  name, goal, version: 0, ...(model ? { defaultModel: model } : {}), nodes: [], edges: [],
});

/** The graph routes of one project, relative to its mount point (/graphs, /graphs/:name/...). */
function buildGraphApi({ projectDir, engine, defaultModel, resolveArchitectModel, models, settings, skills }: ProjectContext): Hono {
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

    /** The live run view is read fresh; there is no poll cache. A broken run must not silently look like a draft. */
    const warnedRuns = new Set<string>();
    const liveOf = async (name: string): Promise<LiveRunState | null> => {
      if (!engine) return null;
      try {
        return await engine.run.runView(name);
      } catch (e) {
        if (!warnedRuns.has(name)) {
          warnedRuns.add(name);
          console.warn(`run view failed for graph "${name}": ${(e as Error)?.message ?? String(e)}`);
        }
        return null;
      }
    };

    /** A well-formed "provider/id" that is available now. Without a registry (tests) only the form is checked. */
    const checkModelRef = async (value: unknown): Promise<{ ok: true; ref: ModelRef } | { ok: false; error: string }> => {
      if (typeof value !== "string" || value.trim() === "") return { ok: false, error: "model must be a \"provider/modelId\" string" };
      let ref: ModelRef;
      try { ref = parseModel(value.trim()); } catch (e) { return { ok: false, error: (e as Error).message }; }
      if (models) {
        const available = await models.getAvailable().catch(() => []);
        if (!available.some((m) => m.provider === ref.provider && m.id === ref.modelId)) {
          return { ok: false, error: `model "${formatModel(ref)}" is not available: configure its provider in Settings first` };
        }
      }
      return { ok: true, ref };
    };

    /** `attachments` of a request body: upload ids, at most maxAttachments(), each one existing. Duplicates are merged. */
    const checkAttachments = async (raw: unknown): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }> => {
      if (raw === undefined || raw === null) return { ok: true, ids: [] };
      if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) return { ok: false, error: "attachments must be an array of upload ids" };
      const ids = [...new Set(raw as string[])];
      if (ids.length > maxAttachments()) return { ok: false, error: `at most ${maxAttachments()} screenshots per message` };
      const bad = ids.find((id) => !UPLOAD_ID_RE.test(id));
      if (bad !== undefined) return { ok: false, error: `unknown attachment "${bad.slice(0, 60)}"` };
      const missing = await missingUpload(projectDir, ids);
      if (missing !== null) return { ok: false, error: `unknown attachment "${missing}"` };
      return { ok: true, ids };
    };

    /** An error text when this model does not take images (the registry decides), else null. */
    const imageGate = (ref: ModelRef | undefined): string | null => {
      const label = ref ? formatModel(ref) : "(none)";
      return ref && engine?.acceptsImages(ref) ? null : `the model ${label} does not accept images; pick a vision model or remove the screenshot`;
    };

    const lastActivity = async (name: string, proposalCreated?: string) => {
      if (proposalCreated) return proposalCreated;
      try { return (await stat(join(projectDir, ".graph", name, "graph.json"))).mtime.toISOString(); } catch { return ""; }
    };

    const metaPath = (name: string) => join(projectDir, ".graph", name, "meta.json");
    const readTitle = async (name: string) => {
      const meta = await readJson<{ title?: unknown }>(metaPath(name)).catch(() => null);
      return typeof meta?.title === "string" ? meta.title.trim() || undefined : undefined;
    };

    /** graph.json loaded for display: removed fields dropped, `legacy` set for graphs that use removed features. */
    const readLoaded = async (name: string) => {
      const raw = await readJson<unknown>(join(projectDir, ".graph", name, "graph.json"));
      return raw ? loadGraph(raw) : null;
    };

    /** 409 with the reason when the graph is legacy (the engine refuses these too, so this only matters without one). */
    const legacyRefusal = async (c: Context, name: string) => {
      const legacy = (await readLoaded(name))?.legacy;
      return legacy ? c.json({ errors: [legacy], legacy }, 409) : null;
    };

    const listGraphs = async () => {
      const list = [];
      for (const name of await graphNames()) {
        let title: string | undefined;
        try {
          if (!NAME_RE.test(name)) throw new Error("directory name is not a valid graph name");
          title = await readTitle(name);
          const loaded = await readLoaded(name);
          const graph = loaded?.graph ?? null;
          const meta = await readArchitect(projectDir, name);
          const proposal = await readProposal(projectDir, name).catch(() => null);
          const skillProposals = await skills.listSkillProposals(projectDir, name).catch(() => []);
          const live = await liveOf(name);
          if (!graph) {
            if (!meta) continue; // not a graph folder
            list.push({ name, title, goal: meta.goal, version: 0, status: "draft", counts: { waiting: 0 }, needYou: 1 + skillProposals.length,
              model: meta.model, draft: true, lastActivity: await lastActivity(name, proposal?.createdAt) });
            continue;
          }
          const counts: Record<string, number> = {};
          for (const n of Object.values(live?.nodes ?? {})) counts[n.status] = (counts[n.status] ?? 0) + 1;
          const maxAttemptRaises = loaded?.legacy ? [] : maxAttemptRaiseIds(live);
          const open = live?.inbox.filter(needsUser) ?? [];
          const recentActions = (live?.actions ?? []).slice(-10).map((a) => ({ id: a.id, tool: a.tool, title: a.title, reasoning: a.reasoning }));
          list.push({
            name, title, goal: graph.goal, version: graph.version, status: live?.status ?? "draft",
            counts: Object.keys(counts).length ? counts : { waiting: graph.nodes.length },
            // A raise the Architect is still handling does not need the user yet.
            needYou: open.length + (proposal ? 1 : 0) + skillProposals.length,
            ...(maxAttemptRaises.length ? { maxAttemptRaises } : {}),
            ...(open.length ? { userItems: open.map((i) => ({ id: i.id, node: i.node, ...(i.reason ? { reason: i.reason } : {}), text: i.text.slice(0, 300) })) } : {}),
            ...(recentActions.length ? { actions: recentActions } : {}),
            model: graph.defaultModel ?? meta?.model, draft: false,
            ...(loaded?.legacy ? { legacy: loaded.legacy } : {}),
            lastActivity: await lastActivity(name, proposal?.createdAt),
          });
        } catch (e) {
          list.push({ name, title, goal: "", version: 0, status: "draft", counts: {}, needYou: 0, invalid: true,
            error: String((e as Error).message ?? e), lastActivity: "" });
        }
      }
      return list;
    };

    const api = new Hono();
    mountProjectSkills(api, { projectDir, store: skills, engine });

    api.get("/graphs", async (c) => c.json(await listGraphs()));

    api.get("/graphs/:name", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      try {
        const title = await readTitle(name);
        const loaded = await readLoaded(name);
        const graph = loaded?.graph ?? null;
        const meta = await readArchitect(projectDir, name);
        const proposal = await readProposal(projectDir, name).catch(() => null);
        const skillProposals = await skills.listSkillProposals(projectDir, name).catch(() => []);
        if (!graph) {
          if (!meta) return c.json({ errors: ["no such graph"] }, 404);
          return c.json({ graph: draftGraph(name, meta.goal, meta.model), title, live: null, proposal, skillProposals, draft: true, architect: true, architectModel: meta.model });
        }
        return c.json({
          graph, title, live: await liveOf(name), proposal, skillProposals, draft: false, architect: meta !== null,
          architectModel: meta?.model ?? graph.defaultModel ?? "",
          // Set when the graph uses removed features: shown read-only, never started or resumed.
          ...(loaded?.legacy ? { legacy: loaded.legacy } : {}),
        });
      } catch (e) {
        return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422);
      }
    });

    // New graph: a folder plus an Architect; the goal is the first message. `name` is optional (generated from the goal).
    api.post("/graphs", async (c) => {
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const { name: rawName, goal, model: rawModel, attachments: rawAttachments } = (body ?? {}) as { name?: unknown; goal?: unknown; model?: unknown; attachments?: unknown };
      const generate = rawName === undefined || rawName === null || (typeof rawName === "string" && rawName.trim() === "");
      if (!generate && (typeof rawName !== "string" || !NAME_RE.test(rawName))) {
        return c.json({ errors: ["name must be a simple identifier (letters, digits, - _)"] }, 400);
      }
      if (typeof goal !== "string" || goal.trim() === "") return c.json({ errors: ["goal must be a non-empty string"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      let model = defaultModel;
      if (rawModel !== undefined && rawModel !== null && rawModel !== "") {
        const checked = await checkModelRef(rawModel);
        if (!checked.ok) return c.json({ errors: [checked.error] }, 400);
        model = checked.ref;
      } else {
        if (resolveArchitectModel) {
          try { model = await resolveArchitectModel(); } catch (e) {
            if (!model) return c.json({ errors: [(e as Error).message] }, 503);
          }
        }
        if (!model) return c.json({ errors: ["no model configured: open Settings"] }, 503);
      }
      const architectModel = model!;
      const goalText = goal.trim();
      const attached = await checkAttachments(rawAttachments);
      if (!attached.ok) return c.json({ errors: [attached.error] }, 400);
      if (attached.ids.length) {
        const refused = imageGate(architectModel);
        if (refused) return c.json({ errors: [refused] }, 422);
      }

      // Choose the title once; collisions change only the folder id.
      const titleModel = generate ? await settings?.resolveTitleModel().catch(() => undefined) : undefined;
      const explicitName = generate ? undefined : rawName as string;
      const title = explicitName ? humanizeGraphId(explicitName)
        : await generateGraphTitle(goalText, { models, titleModel, signal: c.req.raw.signal });
      const slug = sanitizeName(title);
      for (let attempt = 0; attempt < 5; attempt++) {
        const name = explicitName ?? uniqueName(slug, await graphNames());
        const outcome = await keyed(name, async () => {
          if (await readArchitect(projectDir, name) || await readJson<Graph>(join(projectDir, ".graph", name, "graph.json"))) {
            return generate ? ("taken" as const) : c.json({ errors: [`graph "${name}" already exists`] }, 409);
          }
          const graphDir = join(projectDir, ".graph", name);
          const dirExisted = existsSync(graphDir);
          const metaExisted = existsSync(metaPath(name));
          /** Undo what this request wrote, so a failed creation leaves no half-made graph behind. */
          const undo = async () => {
            if (!dirExisted) await rm(graphDir, { recursive: true, force: true }).catch(() => {});
            else if (!metaExisted) await rm(metaPath(name), { force: true }).catch(() => {});
          };
          try {
            await mkdir(graphDir, { recursive: true });
            await writeAtomic(metaPath(name), JSON.stringify({ title }, null, 2) + "\n");
          } catch (e) {
            await undo();
            return c.json({ errors: [`could not save the graph title: ${(e as Error).message}`] }, 500);
          }
          try {
            await createArchitectForGraph(projectDir, name, goalText, architectModel, engine, attached.ids);
          } catch (e) {
            await undo();
            return c.json({ errors: [`could not start the Architect: ${(e as Error).message}`] }, 500);
          }
          return c.json({ name, title, goal: goalText, model: formatModel(architectModel) }, 201);
        });
        if (outcome !== "taken") return outcome;
      }
      return c.json({ errors: ["could not find a free graph name; pass one"] }, 409);
    });

    // Switch the Architect of a graph to another model. Pi Durable can reconfigure a conversation's model in place,
    // so the transcript is kept (no recap or new conversation needed).
    api.post("/graphs/:name/architect/model", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const checked = await checkModelRef((body as { model?: unknown } | null)?.model);
      if (!checked.ok) return c.json({ errors: [checked.error] }, 400);
      return keyed(name, async () => {
        const meta = await readArchitect(projectDir, name);
        if (!meta) return c.json({ errors: ["no such graph"] }, 404);
        if (!(await engine.hasConversation(meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
        const model = formatModel(checked.ref);
        if (meta.model === model) return c.json({ ok: true, model });
        let switched;
        try { switched = await engine.setArchitectModel(meta.conversationId, checked.ref); } catch (e) {
          return c.json({ errors: [`could not switch the Architect model: ${(e as Error).message}`] }, 500);
        }
        if (!switched.ok) {
          return switched.busy
            ? c.json({ errors: ["the Architect is answering right now — wait for it to finish, then switch the model"] }, 409)
            : c.json({ errors: [switched.error] }, 404);
        }
        await writeArchitect(projectDir, name, { ...meta, model });
        return c.json({ ok: true, model });
      });
    });

    // Choose (or clear) one node's model in graph.json. Only before the node starts: waiting or failed nodes.
    const setNodeModel = async (c: Context) => {
      const name = c.req.param("name") ?? "";
      const nodeId = c.req.param("node") ?? "";
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      if (typeof body !== "object" || body === null || !("model" in body)) return c.json({ errors: ["model is required: a \"provider/modelId\" string, or null for the graph default"] }, 400);
      const raw = (body as { model: unknown }).model;
      let wanted: string | null = null;
      if (raw !== null) {
        const checked = await checkModelRef(raw);
        if (!checked.ok) return c.json({ errors: [checked.error] }, 400);
        wanted = formatModel(checked.ref);
      }
      return keyed(name, async () => {
        const path = join(projectDir, ".graph", name, "graph.json");
        let graph: Graph | null;
        try { graph = await readJson<Graph>(path); } catch (e) {
          return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422);
        }
        if (!graph) return c.json({ errors: ["no such graph"] }, 404);
        const index = graph.nodes.findIndex((n) => n.id === nodeId);
        if (index < 0) return c.json({ errors: [`no such node "${nodeId}"`] }, 404);
        const status = (await liveOf(name))?.nodes[nodeId]?.status;
        if (status === "running" || status === "done") {
          return c.json({ errors: [`node "${nodeId}" is ${status}: its model can no longer be changed`] }, 409);
        }
        const { model: _old, ...rest } = graph.nodes[index]!;
        const next: Graph = { ...graph, nodes: graph.nodes.map((n, i) => (i === index ? (wanted ? { ...rest, model: wanted } : rest) : n)) };
        await writeAtomic(path, JSON.stringify(next, null, 2) + "\n");
        return c.json({ ok: true, graph: next });
      });
    };
    api.put("/graphs/:name/nodes/:node/model", setNodeModel);
    api.post("/graphs/:name/nodes/:node/model", setNodeModel);

    api.post("/graphs/:name/architect/messages", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      const meta = await readArchitect(projectDir, name);
      if (!meta) return c.json({ errors: ["no such graph"] }, 404);
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const { text, attachments: rawAttachments } = (body ?? {}) as { text?: unknown; attachments?: unknown };
      if (typeof text !== "string" || text.trim() === "") return c.json({ errors: ["text must be a non-empty string"] }, 400);
      const attached = await checkAttachments(rawAttachments);
      if (!attached.ok) return c.json({ errors: [attached.error] }, 400);
      if (!(await engine.hasConversation(meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
      return keyed(name, async () => {
        // architect.json is read again inside the lock: it records the attachments, which other messages also change.
        const fresh = await readArchitect(projectDir, name);
        if (!fresh) return c.json({ errors: ["no such graph"] }, 404);
        if (attached.ids.length) {
          let ref: ModelRef | undefined;
          try { ref = parseModel(fresh.model); } catch { ref = undefined; }
          const refused = imageGate(ref);
          if (refused) return c.json({ errors: [refused] }, 422);
        }
        try {
          await sendArchitectMessage(projectDir, name, fresh, text.trim(), attached.ids, engine);
        } catch (e) {
          if (e instanceof UploadError) return c.json({ errors: [e.message] }, e.status);
          throw e;
        }
        return c.json({ ok: true });
      });
    });

    // Screenshot uploads: the raw request body is the image (Content-Type image/*), stored outside the repo.
    api.post("/uploads", async (c) => {
      if (!/^image\//i.test(c.req.header("content-type") ?? "")) return c.json({ errors: ["send the image as the raw request body with a Content-Type of image/png, image/jpeg, image/webp or image/gif"] }, 415);
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      try {
        const saved = await saveUpload(projectDir, bytes, c.req.header("content-type"));
        const header = c.req.header(API_BASE_HEADER) ?? "";
        const base = API_BASE_RE.test(header) ? header : "/api";
        return c.json({ ...saved, url: `${base}/uploads/${saved.id}` }, 201);
      } catch (e) {
        if (e instanceof UploadError) return c.json({ errors: [e.message] }, e.status);
        throw e;
      }
    });

    api.get("/uploads/:id", async (c) => {
      const id = c.req.param("id");
      if (!UPLOAD_ID_RE.test(id)) return c.json({ errors: ["bad upload id"] }, 400);
      const up = await readUpload(projectDir, id);
      if (!up) return c.json({ errors: ["no such upload"] }, 404);
      return new Response(up.bytes as unknown as BodyInit, {
        headers: {
          "content-type": up.mime,
          "content-length": String(up.bytes.length),
          "x-content-type-options": "nosniff",
          "content-disposition": "inline",
          "cache-control": "private, max-age=31536000, immutable",
          "content-security-policy": "default-src 'none'; sandbox",
        },
      });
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

    // Delete a graph: its design folder, its runtime state and its engine-side data. Nothing else in the project.
    api.delete("/graphs/:name", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      return keyed(name, async () => {
        const designDir = join(projectDir, ".graph", name);
        let hasGraph: boolean;
        try { hasGraph = existsSync(join(designDir, "graph.json")); } catch { hasGraph = false; }
        if (!hasGraph && !(await readArchitect(projectDir, name).catch(() => null))) {
          return c.json({ errors: ["no such graph"] }, 404);
        }
        if ((await liveOf(name))?.status === "running") {
          return c.json({ errors: ["the graph is running — pause the run first, then delete it"] }, 409);
        }
        try {
          await deleteGraphState(projectDir, name, engine); // engine first: a failure leaves the graph intact and retryable
          await rm(designDir, { recursive: true, force: true });
        } catch (e) {
          return c.json({ errors: [`could not delete the graph: ${(e as Error).message}`] }, 500);
        }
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
        if (!engine) return (await legacyRefusal(c, name)) ?? c.json({ errors: ["the engine is not running"] }, 503);
        if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
        if (await readProposal(projectDir, name)) return c.json({ errors: ["there is a pending proposal — apply or discard it first"] }, 409);
        const before = await engine.run.runView(name).catch(() => null);
        const started = await engine.run.startRun(name);
        if (!started.ok) return c.json({ errors: [started.error] }, 409);
        // The run starts: the Architect carries a compact summary of the plan, the goal and what the user wants into supervising it.
        // In the background (a summary is one model call); a failure leaves the transcript as it was.
        const neverStarted = !before || !Object.values(before.nodes).some((n) => n.conversationId !== null);
        if (neverStarted && engine.compactArchitect) {
          const meta = await readArchitect(projectDir, name).catch(() => null);
          if (meta) void engine.compactArchitect(meta.conversationId).then((r) => {
            if (!r.ok) console.warn(`graph "${name}": could not compact the Architect conversation: ${r.error}`);
          }).catch(() => {});
        }
        return c.json({ ok: true });
      });
    });

    api.post("/graphs/:name/finish", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      return keyed(name, async () => {
        if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
        if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
        const body = await c.req.json<{ force?: boolean }>().catch(() => ({} as { force?: boolean }));
        const finished = await engine.run.finishGraph(name, body.force);
        if (!finished.ok) {
          if (finished.unsaved) return c.json({ errors: [finished.error], unsaved: finished.unsaved }, 409);
          return c.json({ errors: [finished.error] }, 409);
        }
        return c.json(finished);
      });
    });

    api.post("/graphs/:name/run/reset", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      return keyed(name, async () => {
        if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
        if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
        const body = await c.req.json<{ force?: boolean }>().catch(() => ({} as { force?: boolean }));
        const result = await engine.run.resetRun(name, body.force);
        if (!result.ok) {
          if (result.unsaved) return c.json({ errors: [result.error], unsaved: result.unsaved }, 409);
          return c.json({ errors: [result.error] }, 409);
        }
        return c.json(result);
      });
    });

    api.post("/graphs/:name/reopen", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      return keyed(name, async () => {
        if (!engine) return (await legacyRefusal(c, name)) ?? c.json({ errors: ["the engine is not running"] }, 503);
        if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
        const reopened = await engine.run.reopenGraph(name);
        if (!reopened.ok) return c.json({ errors: [reopened.error] }, 409);
        return c.json({ ok: true, status: reopened.status });
      });
    });

    api.get("/graphs/:name/containers", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
      const containers = await engine.run.containers(name);
      return containers === null ? c.json({ errors: ["no such run"] }, 404) : c.json({ containers });
    });

    api.get("/graphs/:name/containers/:lane", async (c) => {
      const name = c.req.param("name");
      const lane = c.req.param("lane");
      if (!NAME_RE.test(name) || !NAME_RE.test(lane)) return c.json({ errors: ["bad graph or lane name"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
      const container = await engine.run.container(name, lane);
      return container ? c.json({ container }) : c.json({ errors: ["no such lane container"] }, 404);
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

    // Steering: a message to a RUNNING node's agent, delivered at its next turn boundary.
    api.post("/graphs/:name/nodes/:node/messages", async (c) => {
      const name = c.req.param("name");
      const node = c.req.param("node");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const { text } = (body ?? {}) as { text?: unknown };
      if (typeof text !== "string" || text.trim() === "") return c.json({ errors: ["text must be a non-empty string"] }, 400);
      if (text.length > MAX_STEER_CHARS) return c.json({ errors: [`text is too long (max ${MAX_STEER_CHARS} characters)`] }, 400);
      // An Engine without the method (a fake) cannot steer.
      if (typeof engine.run.sendNodeMessage !== "function") return c.json({ errors: ["node is not running"] }, 409);
      return keyed(name, async () => {
        const sent = await engine.run.sendNodeMessage(name, node, text.trim());
        if (sent.ok) return c.json({ ok: true });
        return c.json({ errors: [sent.error] }, sent.reason === "unknown" ? 404 : 409);
      });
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
        : c.json({ errors: ["no held action for that node and taskId"] }, 404);
    });

    api.post("/graphs/:name/nodes/:node/retry", async (c) => {
      const name = c.req.param("name");
      const node = c.req.param("node");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return (await legacyRefusal(c, name)) ?? c.json({ errors: ["the engine is not running"] }, 503);
      let fresh = false;
      try {
        const body = await c.req.json().catch(() => undefined);
        if (body !== undefined && body !== null) {
          if (typeof body !== "object" || Array.isArray(body) || ("fresh" in body && typeof (body as any).fresh !== "boolean"))
            return c.json({ errors: ["fresh must be a boolean"] }, 400);
          fresh = (body as { fresh?: boolean }).fresh === true;
        }
      } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      return keyed(name, async () => {
        const retried = await engine.run.retryNode(name, node, { fresh });
        return retried.ok ? c.json({ ok: true }) : c.json({ errors: [retried.error] }, 409);
      });
    });

    api.get("/graphs/:name/run/stream", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      return openStream(c, async (emit) => {
        // "action": every Architect run-control action as it happens (the client turns it into a desktop notification).
        const stopActions = engine.run.watchActions(name, (action) => emit("action", action));
        const stopRun = await engine.run.watchRun(name, (run) => emit("state", run));
        return async () => { stopActions(); await stopRun(); };
      });
    });

    /** What the Architect did to this run: [{ id, time, tool, title, reasoning, details }], oldest first. */
    api.get("/graphs/:name/run/actions", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      return c.json({ actions: (await engine.run.runView(name))?.actions ?? [] });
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

  return api;
}

export function createApp({ projectDir, staticDir, engine = null, defaultModel, projects, settings, skills = new SkillStore(), omarchyThemeDir = defaultOmarchyThemeDir(), remote = { enabled: false, hosts: [], users: [] } }: AppOptions): GraphviewApp {
  const app = new Hono() as GraphviewApp;

  // Local-only by default: refuse requests addressed to any other host name (DNS rebinding).
  // With tailnet access on, an allowed remote host is accepted only for an allowed Tailscale identity.
  app.use("*", async (c, next) => {
    const decision = decideHost(remote, c.req.header("host"), c.req.header("tailscale-user-login"), c.req.header("x-forwarded-host"));
    if (decision.kind === "refuse") return c.text(decision.reason, decision.status);
    await next();
  });
  app.use("/api/*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origin = c.req.header("origin");
      if (origin !== undefined) {
        const ok = originAllowed(remote, origin, c.req.header("host"), c.req.header("x-forwarded-host"), c.req.header("tailscale-user-login"));
        if (!ok) return c.json({ errors: ["cross-origin request refused"] }, 403);
      }
    }
    await next();
  });
  // 1 MB everywhere, except the uploads POST (images up to 8 MB; the extra headroom is for the request itself).
  const jsonLimit = bodyLimit({ maxSize: DEFAULT_BODY_LIMIT, onError: (c) => c.json({ errors: ["request body too large (max 1 MB)"] }, 413) });
  // The upload limit is a run setting the user can change at any time, so the limiter is built per request.
  const uploadLimit = () => bodyLimit({ maxSize: maxUploadBytes() + UPLOAD_BODY_SLACK, onError: (c) => c.json({ errors: [`the image is too large (max ${maxUploadBytes() / 1024 / 1024} MB)`] }, 413) });
  app.use("/api/*", (c, next) => (c.req.method === "POST" && UPLOAD_POST_PATH.test(c.req.path) ? uploadLimit()(c, next) : jsonLimit(c, next)));

  const settingsApi = settings ? createSettingsApi(settings) : undefined;
  const resolveArchitectModel = settings ? () => settings.settings.resolveArchitectModel() : undefined;
  const models = settings?.models;
  const runtimeSettings = settings?.settings;
  const defaultApi = buildGraphApi({ projectDir, engine, defaultModel, resolveArchitectModel, models, settings: runtimeSettings, skills });

  // Without a registry (tests), the single project is the one given.
  const registry: Pick<Projects, "list" | "add" | "remove"> & { get(id: string): Promise<{ summary: ProjectSummary; projectDir: string; engine: Engine | null } | null> } = projects ?? (() => {
    const summary = async (): Promise<ProjectSummary> => ({
      id: projectId(projectDir), name: basename(resolve(projectDir)), path: resolve(projectDir), isDefault: true,
      missing: !existsSync(projectDir),
    });
    return {
      list: async () => [await summary()],
      get: async (id: string) => { const s = await summary(); return id === s.id && !s.missing ? { summary: s, projectDir, engine } : null; },
      add: async () => ({ ok: false as const, status: 400 as const, error: "this server was started without a project registry" }),
      remove: async (id: string) => id === projectId(projectDir)
        ? { ok: false as const, status: 409 as const, error: "the default project cannot be removed" }
        : { ok: false as const, status: 404 as const, error: "no such project" },
    };
  })();

  // Podman status is global: the cached detection is refreshed on demand.
  app.get("/api/podman/status", async (c) => {
    const detection = await detectPodman(undefined, c.req.query("refresh") === "1");
    return c.json({
      available: detection.available,
      ...(detection.version ? { version: detection.version } : {}),
      ...(detection.available ? {} : {
        commands: PODMAN_SETUP.commands, rootlessHint: PODMAN_SETUP.rootlessHint,
        ...(detection.error ? { error: detection.error } : {}),
      }),
    });
  });

  if (settings) setIsolationSettingsProvider(() => settings.settings.isolation());

  app.get("/api/projects", async (c) => c.json(await registry.list()));

  // Read-only folder browser for the "add project" dialog.
  app.get("/api/fs/dirs", async (c) => {
    const out = await browseDir(c.req.query("path"), { showHidden: c.req.query("hidden") === "1" });
    return out.ok ? c.json(out.result) : c.json({ errors: [out.error] }, out.status);
  });

  // Active Omarchy theme, read from disk on every request (no caching, no request-controlled paths).
  app.get(OMARCHY_THEME_PATH, async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await readOmarchyTheme(omarchyThemeDir));
  });

  app.post("/api/projects", async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const { path } = (body ?? {}) as { path?: unknown };
    if (typeof path !== "string" || path.trim() === "") return c.json({ errors: ["path must be a non-empty string"] }, 400);
    const added = await registry.add(path);
    return added.ok ? c.json(added.project, 201) : c.json({ errors: [added.error] }, added.status);
  });

  // One built graph router per project; rebuilt if the project's engine was replaced (removed, then added again).
  const subApps = new Map<string, { engine: Engine | null; dir: string; app: Hono }>();

  app.delete("/api/projects/:pid", async (c) => {
    const pid = c.req.param("pid");
    const removed = await registry.remove(pid);
    if (!removed.ok) return c.json({ errors: [removed.error] }, removed.status);
    subApps.delete(pid);
    return c.json({ ok: true });
  });

  // Every graph route again, under /api/projects/:pid/...; forwarded with the prefix stripped.
  app.all("/api/projects/:pid/*", async (c) => {
    const pid = c.req.param("pid");
    const summary = (await registry.list()).find((p) => p.id === pid);
    if (!summary) return c.json({ errors: ["no such project"] }, 404);
    if (summary.missing) return c.json({ errors: ["the project directory is missing"] }, 409);
    let handle;
    try { handle = await registry.get(pid); } catch (e) {
      return c.json({ errors: [`could not start the project's engine: ${(e as Error).message}`] }, 500);
    }
    if (!handle) return c.json({ errors: ["the project directory is missing"] }, 409);
    let sub: Hono;
    if (handle.summary.isDefault) {
      sub = defaultApi; // shares the default project's write locks with the legacy routes
    } else {
      let entry = subApps.get(pid);
      if (!entry || entry.engine !== handle.engine || entry.dir !== handle.projectDir) {
        entry = { engine: handle.engine, dir: handle.projectDir, app: buildGraphApi({ projectDir: handle.projectDir, engine: handle.engine, defaultModel, resolveArchitectModel, models, settings: runtimeSettings, skills }) };
        subApps.set(pid, entry);
      }
      sub = entry.app;
    }
    const url = new URL(c.req.url);
    const prefix = `/api/projects/${pid}`;
    url.pathname = url.pathname.slice(prefix.length) || "/";
    const method = c.req.method;
    const body = method === "GET" || method === "HEAD" ? undefined : await c.req.arrayBuffer();
    const headers = new Headers(c.req.raw.headers);
    headers.set(API_BASE_HEADER, prefix);
    return sub.fetch(new Request(url, { method, headers, body, signal: c.req.raw.signal }));
  });

  // Providers, models and settings (only when the server was given a settings service).
  if (settingsApi) app.route("/api", settingsApi);

  // Global skills live in the config dir; project skills are on the graph routers above.
  app.route("/api", createGlobalSkillsApi(skills));

  // Legacy un-prefixed routes: the default project.
  app.route("/api", defaultApi);

  app.close = async () => { settingsApi?.dispose(); };

  if (staticDir && existsSync(staticDir)) {
    app.use("*", serveStatic({ root: staticDir }));
    app.get("*", serveStatic({ path: join(staticDir, "index.html") }));
  }
  return app;
}
