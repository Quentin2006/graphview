import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import { basename, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { loadGraph, NODE_ID_RE, stripGlobalRunSettings, validateGraph } from "../shared/validate.ts";
import type { Graph } from "../shared/types.ts";
import { maxAttemptRaiseIds, needsUser, type LiveRunState } from "../shared/runstate.ts";
import { readJson, writeAtomic } from "./fsutil.ts";
import { createSseSender } from "./sse.ts";
import {
  applyProposal, architectStatePaths, createArchitectForGraph, deleteGraphState, discardProposal, ensureSubgraphArchitect, listArchitectNames, maxAttachments, readArchitect, readChildArchitect, readProposal, readProposalChecked,
  readProposalHistory, sendArchitectMessage, writeArchitect, writeChildArchitect, type ArchitectMeta, type Proposal,
} from "./architect.ts";
import { maxUploadBytes, missingUpload, readUpload, saveUpload, UPLOAD_ID_RE, UploadError } from "./uploads.ts";
import { isPreviewAsset, previewHeaders, readPreviewFile } from "./preview.ts";
import { artifactHeaders, readArtifactFile } from "./artifacts.ts";
import picomatch from "picomatch";
import { proxyToDevServer } from "./preview-portal.ts";
import { DevServerStore } from "./dev-servers.ts";
import { devServerPortProblem } from "../shared/preview.ts";
import type { Engine } from "./engine/engine.ts";
import type { Projects } from "./projects.ts";
import { projectId } from "./engine/paths.ts";
import { browseDir } from "./browse.ts";
import { withGraphLock } from "./graphlock.ts";
import type { ProjectSummary } from "../shared/projects.ts";
import { buildDigest } from "../shared/digest.ts";
import type { Models } from "@earendil-works/pi-ai";
import { formatModel, parseModel, type ModelRef, type SettingsService } from "./engine/settings.ts";
import { humanizeGraphId } from "../shared/graphTitle.ts";
import { generateGraphTitle, isReservedGraphName, sanitizeName, uniqueName, unreservedSlug } from "./engine/titles.ts";
import { createSettingsApi, type SettingsApiDeps } from "./settings-api.ts";
import { createPushApi, type PushApiDeps } from "./push-api.ts";
import { SkillStore, skillProposalsPath } from "./skills.ts";
import { sharedKnowledgeStore, knowledgeProposalsPath, type KnowledgeStore } from "./knowledge.ts";
import { createGlobalKnowledgeApi, mountProjectKnowledge } from "./knowledge-api.ts";
import type { KnowledgeProposal } from "../shared/knowledge.ts";
import type { SkillProposal } from "../shared/skills.ts";
import { createGlobalSkillsApi, mountProjectSkills } from "./skills-api.ts";
import { LibraryError, LibraryStore } from "./library.ts";
import { createGlobalLibraryApi, mountProjectLibrary } from "./library-api.ts";
import { buildExportBundle } from "./export.ts";
import { AutomationError, type AutomationService } from "./automations.ts";
import { OMARCHY_THEME_PATH } from "../shared/omarchy.ts";
import { detectPodman, PODMAN_SETUP } from "./engine/podman.ts";
import { runtimeStatuses } from "./engine/runtimes.ts";
import { runDoctor, type DoctorSeams } from "./doctor.ts";
import { decideHost, originAllowed, type RemoteConfig } from "./remote.ts";
import { hostRiskyNodeIds, projectIdOfPath, requiredScope, scopeAllows, type TokenPrincipal, type TokenStore } from "./api-tokens.ts";
import { setIsolationSettingsProvider } from "./engine/run.ts";
import { systemGitRunner } from "./engine/gitflow.ts";
import type { GhRunner } from "./engine/github.ts";
import { fetchIssueBrief, githubOrigin, resolveBase } from "./github-intake.ts";
import { analyzeLanes } from "../shared/lanes.ts";
import { fetchGraphFromUrl } from "./url-import.ts";
import { collectFleetInbox } from "./fleet-inbox.ts";
import { defaultOmarchyThemeDir, readOmarchyTheme } from "./omarchy.ts";
import { removeSecret, secretNames, setSecret } from "./engine/secrets.ts";

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

let sidebarBuilds = 0;
/** Test-only: sidebar entries rebuilt from disk since the last reset, to check the poll cache. */
export function sidebarBuildsForTests(): number { return sidebarBuilds; }
export function resetSidebarBuildsForTests(): void { sidebarBuilds = 0; }

/** Request-body cap of every /api route except uploads (1 MB), and of the uploads POST (the image limit plus slack). */
const DEFAULT_BODY_LIMIT = 1024 * 1024;
/** Headroom on top of the image limit for the multipart request itself. */
const UPLOAD_BODY_SLACK = 2 * 1024 * 1024;
const UPLOAD_POST_PATH = /^\/api(?:\/v1)?(?:\/projects\/[^/]+)?\/uploads\/?$/;
/** Set by the project-scoped forwarder so a sub-app can build absolute upload URLs. */
const API_BASE_HEADER = "x-graphview-api-base";
const API_BASE_RE = /^\/api(?:\/v1)?\/projects\/[0-9a-f]{16}$/;
/** The package version reported by GET /api/v1/health. */
const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch { return "0.0.0"; }
})();

interface ProjectContext {
  projectId: string;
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
  knowledge: KnowledgeStore;
  /** Graph library on disk; the same store is shared by every project router. */
  library: LibraryStore;
  /** Scheduled graph runs; shared by every project router, scoped by `projectId` per record. Absent: routes answer 503. */
  automations?: AutomationService | null;
  /** Fetch used by import-from-URL; tests inject a stub. Default: global fetch. */
  importFetch?: typeof fetch;
  /** gh runner used by GitHub intake; tests inject a stub. Default: real gh. */
  ghRunner?: GhRunner;
  /** Fetch used by GitHub issue intake; tests inject a stub. Default: global fetch. */
  intakeFetch?: typeof fetch;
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
  /** Web Push API (/api/push). Omitted: a file-backed store under the config dir. */
  push?: PushApiDeps;
  /** Skill store; a new SkillStore() (global config dir) is used when omitted. */
  skills?: SkillStore;
  /** Project knowledge store for a project directory; one under the data dir is used when omitted. */
  knowledge?: (projectDir: string) => KnowledgeStore;
  /** Library store; a new LibraryStore() (global config dir) is used when omitted. */
  library?: LibraryStore;
  /** Automation service (one per server, constructed and started by index.ts). Omitted: automation routes answer 503, like a missing engine. */
  automations?: AutomationService;
  /** Tailnet access config (remote.ts). Omitted or disabled: local-only, exactly as before. */
  remote?: RemoteConfig;
  /** API tokens for /api/v1 (api-tokens.ts). Omitted: only the local bypass exists. */
  tokens?: TokenStore;
  /** Active Omarchy theme directory; defaults to the standard active-theme path. */
  omarchyThemeDir?: string;
  /** Fetch used by import-from-URL; tests inject a stub. Default: global fetch. */
  importFetch?: typeof fetch;
  /** gh runner used by GitHub intake; tests inject a stub. Default: real gh. */
  ghRunner?: GhRunner;
  /** Fetch used by GitHub issue intake; tests inject a stub. Default: global fetch. */
  intakeFetch?: typeof fetch;
  /** Per-project dev server ports for the /preview proxy. Default: the global config-dir store. */
  devServers?: DevServerStore;
  /** Command/detector overrides for GET /api/doctor; tests inject stubs so no real binaries run. */
  doctor?: DoctorSeams;
}

/** A steering message to a node is at most this long. */
const MAX_STEER_CHARS = 20_000;
/** Nodes a user can reference in one Architect message. */
const MAX_REFERENCED_NODES = 20;
/** Character cap of a lane diff response (the chat diff budget in engine/diff.ts); past it, `truncated` is set. */
const MAX_LANE_DIFF_CHARS = 40_000;

type AppEnv = { Variables: { apiToken: TokenPrincipal | null } };

export type GraphviewApp = Hono<AppEnv> & { close(): Promise<void> };

const draftGraph = (name: string, goal: string, model?: string): Graph => ({
  name, goal, version: 0, ...(model ? { defaultModel: model } : {}), nodes: [], edges: [],
});

/** Built-in first-run sample: a tiny linear graph written directly (no model, no Architect). */
const sampleGraph = (name: string): Graph => ({
  name,
  goal: "Sample: write a short guide (outline, then draft, then review)",
  version: 1,
  nodes: [
    { id: "outline", title: "Outline", prompt: "Outline the guide.", input: { files: [] }, output: { files: ["docs/outline.md"], summary: true } },
    { id: "draft", title: "Draft guide", prompt: "Write the full guide from the outline.", input: { files: ["docs/outline.md"] }, output: { files: ["docs/guide.md"], summary: true } },
    { id: "review", title: "Review", prompt: "Review the guide against the goal.", kind: "milestone", input: { files: [] }, output: { files: [], summary: true } },
  ],
  edges: [
    { from: "outline", to: "draft", label: "docs/outline.md" },
    { from: "draft", to: "review", label: "docs/guide.md" },
  ],
});

/** The graph routes of one project, relative to its mount point (/graphs, /graphs/:name/...). */
function buildGraphApi({ projectId: ctxProjectId, projectDir, engine, defaultModel, resolveArchitectModel, models, settings, skills, knowledge, library, automations, importFetch, ghRunner, intakeFetch }: ProjectContext): Hono {
    // One write per graph at a time: an approve, PUT or run cannot land between another's checks and write.
    // Shared with the Architect's edit_graph (graphlock.ts), which runs in the engine outside this router.
    const keyed = <T>(name: string, fn: () => Promise<T>): Promise<T> => withGraphLock(projectDir, name, fn);
    const keyedPair = <T>(a: string, b: string, fn: () => Promise<T>): Promise<T> => {
      const [first, second] = [a, b].sort();
      return withGraphLock(projectDir, first!, () => withGraphLock(projectDir, second!, fn));
    };
    // Name allocation and the destination write are one critical section: uniqueName() reads the
    // name list, so two requests locked on different source names could otherwise choose the same
    // destination and silently overwrite one graph.
    let allocating: Promise<unknown> = Promise.resolve();
    const allocate = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = allocating.catch(() => {}).then(fn);
      allocating = run;
      return run;
    };

    const graphNames = async (): Promise<string[]> => {
      const names = new Set<string>();
      try {
        for (const d of await readdir(join(projectDir, ".graph"), { withFileTypes: true })) if (d.isDirectory()) names.add(d.name);
      } catch {}
      for (const name of await listArchitectNames(projectDir)) names.add(name);
      // Reserved entries (.graph/skills, .graph/library, ...) are project data, not graphs.
      return [...names].filter((n) => !isReservedGraphName(n)).sort();
    };

    /** A broken run must not silently look like a draft. `cached`: the sidebar poll uses the engine's watch-backed view. */
    const warnedRuns = new Set<string>();
    const liveOf = async (name: string, cached = false): Promise<LiveRunState | null> => {
      if (!engine) return null;
      try {
        return await (cached && engine.run.sidebarView ? engine.run.sidebarView(name) : engine.run.runView(name));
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

    /** `nodes` of an Architect message: referenced node ids, at most MAX_REFERENCED_NODES, each one in graph.json. Duplicates are merged. */
    const checkReferencedNodes = async (name: string, raw: unknown): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }> => {
      if (raw === undefined || raw === null) return { ok: true, ids: [] };
      if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) return { ok: false, error: "nodes must be an array of node ids" };
      const ids = [...new Set(raw as string[])];
      if (ids.length > MAX_REFERENCED_NODES) return { ok: false, error: `at most ${MAX_REFERENCED_NODES} referenced nodes per message` };
      if (!ids.length) return { ok: true, ids };
      let graph: Graph | null;
      try { graph = await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")); } catch (e) {
        return { ok: false, error: `graph files are unreadable: ${(e as Error).message}` };
      }
      const known = new Set(graph?.nodes.map((n) => n.id) ?? []);
      const bad = ids.find((id) => !known.has(id));
      if (bad !== undefined) return { ok: false, error: `unknown node "${bad.slice(0, 60)}"` };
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
    /** Raw meta.json object ({} when missing/unreadable); unknown fields are preserved on write. */
    const readMeta = async (name: string): Promise<Record<string, unknown>> =>
      (await readJson<Record<string, unknown>>(metaPath(name)).catch(() => null)) ?? {};
    const writeMeta = async (name: string, meta: Record<string, unknown>) =>
      writeAtomic(metaPath(name), JSON.stringify(meta, null, 2) + "\n");
    /** Sidebar fields of a meta object, tolerant of missing/invalid values on old metas. */
    const metaFields = (meta: Record<string, unknown>) => ({
      title: typeof meta.title === "string" ? meta.title.trim() || undefined : undefined,
      pin: meta.pin === true,
      snoozeUntil: typeof meta.snoozeUntil === "string" && !Number.isNaN(Date.parse(meta.snoozeUntil)) ? meta.snoozeUntil : null,
      sample: meta.sample === true,
    });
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

    /**
     * The file-derived half of a sidebar entry, rebuilt only when one of its source files changed:
     * the 5s poll then costs a stat per source instead of re-reading and re-parsing every graph.
     * The stat signature covers every writer (this server, the engine, a hand edit), so nothing
     * has to remember to invalidate it.
     */
    const sidebarSources = (name: string) => [
      metaPath(name),
      join(projectDir, ".graph", name, "graph.json"),
      ...architectStatePaths(projectDir, name),
      skillProposalsPath(projectDir, name),
      knowledgeProposalsPath(projectDir, name),
    ];
    const stampOf = async (paths: string[]): Promise<string> => {
      const parts: string[] = [];
      for (const path of paths) {
        try { const s = await stat(path); parts.push(`${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`); } catch { parts.push("-"); }
      }
      return parts.join("|");
    };
    type SidebarFiles = {
      title?: string; pin: boolean; snoozeUntil: string | null; sample: boolean;
      graph: Graph | null; legacy?: string; continuedFrom?: unknown; meta: ArchitectMeta | null;
      proposal: Proposal | null; skillProposals: SkillProposal[]; knowledgeProposals: KnowledgeProposal[]; lastActivity: string;
    };
    const sidebarCache = new Map<string, { stamp: string; files: SidebarFiles | null }>();
    /** null: not a graph folder (no graph.json and no Architect), remembered so a poll does not retry it. */
    const readSidebarFiles = async (name: string): Promise<SidebarFiles | null> => {
      const stamp = await stampOf(sidebarSources(name));
      const hit = sidebarCache.get(name);
      if (hit?.stamp === stamp) return hit.files;
      sidebarBuilds += 1;
      const graphMeta = await readMeta(name);
      const { title, pin, snoozeUntil, sample } = metaFields(graphMeta);
      const loaded = await readLoaded(name);
      const graph = loaded?.graph ?? null;
      const meta = await readArchitect(projectDir, name);
      const proposal = await readProposal(projectDir, name).catch(() => null);
      const skillProposals = await skills.listSkillProposals(projectDir, name).catch(() => []);
      const knowledgeProposals = await knowledge.listProposals(projectDir, name).catch(() => []);
      const files = graph || meta ? {
        title, pin, snoozeUntil, sample, graph, ...(typeof graphMeta.lineage === "object" ? { continuedFrom: graphMeta.lineage } : {}), ...(loaded?.legacy ? { legacy: loaded.legacy } : {}), meta, proposal, skillProposals, knowledgeProposals,
        lastActivity: await lastActivity(name, proposal?.createdAt),
      } : null;
      sidebarCache.set(name, { stamp, files });
      return files;
    };

    const listGraphs = async () => {
      const list = [];
      const names = await graphNames();
      for (const name of names) {
        let title: string | undefined;
        let pin = false;
        let snoozeUntil: string | null = null;
        try {
          if (!NAME_RE.test(name)) throw new Error("directory name is not a valid graph name");
          const files = await readSidebarFiles(name);
          if (!files) continue; // not a graph folder
          ({ title, pin, snoozeUntil } = files);
          const { graph, meta, proposal, skillProposals, knowledgeProposals, sample, legacy, continuedFrom } = files;
          const live = await liveOf(name, true);
          if (!graph) {
            if (!meta) continue;
            list.push({ name, title, pin, snoozeUntil, ...(sample ? { sample: true } : {}), goal: meta.goal, version: 0, status: "draft", counts: { waiting: 0 }, needYou: 1 + skillProposals.length + knowledgeProposals.length,
              model: meta.model, draft: true, lastActivity: files.lastActivity });
            continue;
          }
          const counts: Record<string, number> = {};
          // View-only subgraph rollups are not nodes: counting them double-counts every child.
          for (const n of Object.values(live?.nodes ?? {})) if (!n.subgraph) counts[n.status] = (counts[n.status] ?? 0) + 1;
          const maxAttemptRaises = legacy ? [] : maxAttemptRaiseIds(live);
          const open = live?.inbox.filter(needsUser) ?? [];
          const recentActions = (live?.actions ?? []).slice(-10).map((a) => ({ id: a.id, tool: a.tool, title: a.title, reasoning: a.reasoning }));
          list.push({
            name, title, pin, snoozeUntil, ...(sample ? { sample: true } : {}), goal: graph.goal, version: graph.version, status: live?.status ?? "draft",
            counts: Object.keys(counts).length ? counts : { waiting: graph.nodes.length },
            // A raise the Architect is still handling does not need the user yet.
            needYou: open.length + (proposal ? 1 : 0) + skillProposals.length + knowledgeProposals.length,
            ...(maxAttemptRaises.length ? { maxAttemptRaises } : {}),
            ...(open.length ? { userItems: open.map((i) => ({ id: i.id, node: i.node, ...(i.reason ? { reason: i.reason } : {}), text: i.text.slice(0, 300) })) } : {}),
            ...(recentActions.length ? { actions: recentActions } : {}),
            model: graph.defaultModel ?? meta?.model, draft: false,
            ...(continuedFrom ? { continuedFrom } : {}),
            ...(legacy ? { legacy } : {}),
            lastActivity: files.lastActivity,
          });
        } catch (e) {
          list.push({ name, title, pin, snoozeUntil, goal: "", version: 0, status: "draft", counts: {}, needYou: 0, invalid: true,
            error: String((e as Error).message ?? e), lastActivity: "" });
        }
      }
      // Drop entries of graphs that vanished, or the cache would outlive their folders.
      const keep = new Set(names);
      for (const name of sidebarCache.keys()) if (!keep.has(name)) sidebarCache.delete(name);
      return list;
    };

    const api = new Hono();
    mountProjectSkills(api, { projectDir, store: skills, engine });
    mountProjectKnowledge(api, { projectDir, store: knowledge, engine });
    mountProjectLibrary(api, { projectDir, store: library });

    // Automations: one shared service, but every route is scoped to this project's id (forced from
    // the route context — a body `projectId` may only repeat it). The service rearms timers itself
    // on create/update/delete/fire (see server/automations.ts), so routes add no timer code.
    const automationUnavailable = (c: Context) => c.json({ errors: ["automations are not available on this server"] }, 503);
    const automationError = (c: Context, e: unknown) => {
      if (e instanceof AutomationError) return c.json({ errors: e.errors }, e.status);
      console.error(`[graphview] automations api error: ${e instanceof Error ? e.name : "unknown"}`);
      return c.json({ errors: ["internal error"] }, 500);
    };
    const ownAutomation = async (id: string) => {
      await automations!.load();
      const rec = automations!.get(id);
      return rec && rec.projectId === ctxProjectId ? rec : null;
    };
    const automationBody = async (c: Context) => {
      let body: unknown;
      try { body = await c.req.json(); } catch { return null; }
      return typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : null;
    };

    api.get("/automations", async (c) => {
      if (!automations) return automationUnavailable(c);
      try {
        await automations.load();
        return c.json(automations.list(ctxProjectId));
      } catch (e) { return automationError(c, e); }
    });

    api.post("/automations", async (c) => {
      if (!automations) return automationUnavailable(c);
      const body = await automationBody(c);
      if (!body) return c.json({ errors: ["body must be a JSON object"] }, 400);
      if (body.projectId !== undefined && body.projectId !== ctxProjectId)
        return c.json({ errors: [`projectId must be "${ctxProjectId}" for this project`] }, 400);
      try {
        return c.json(await automations.create({ ...body, projectId: ctxProjectId }), 201);
      } catch (e) { return automationError(c, e); }
    });

    api.put("/automations/:id", async (c) => {
      if (!automations) return automationUnavailable(c);
      const id = c.req.param("id");
      const body = await automationBody(c);
      if (!body) return c.json({ errors: ["body must be a JSON object"] }, 400);
      if (body.projectId !== undefined && body.projectId !== ctxProjectId)
        return c.json({ errors: [`projectId must be "${ctxProjectId}" for this project`] }, 400);
      try {
        if (!(await ownAutomation(id))) return c.json({ errors: [`no such automation "${id}"`] }, 404);
        return c.json(await automations.update(id, { ...body, projectId: ctxProjectId }));
      } catch (e) { return automationError(c, e); }
    });

    api.delete("/automations/:id", async (c) => {
      if (!automations) return automationUnavailable(c);
      const id = c.req.param("id");
      try {
        if (!(await ownAutomation(id))) return c.json({ errors: [`no such automation "${id}"`] }, 404);
        await automations.delete(id);
        return c.json({ ok: true });
      } catch (e) { return automationError(c, e); }
    });

    api.post("/automations/:id/run-now", async (c) => {
      if (!automations) return automationUnavailable(c);
      const id = c.req.param("id");
      try {
        if (!(await ownAutomation(id))) return c.json({ errors: [`no such automation "${id}"`] }, 404);
        return c.json(await automations.runNow(id));
      } catch (e) { return automationError(c, e); }
    });

    api.get("/graphs", async (c) => c.json(await listGraphs()));

    api.get("/graphs/:name", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      try {
        const { title, sample } = metaFields(await readMeta(name));
        const loaded = await readLoaded(name);
        const graph = loaded?.graph ?? null;
        const meta = await readArchitect(projectDir, name);
        const proposal = await readProposal(projectDir, name).catch(() => null);
        const skillProposals = await skills.listSkillProposals(projectDir, name).catch(() => []);
        const knowledgeProposals = await knowledge.listProposals(projectDir, name).catch(() => []);
        if (!graph) {
          if (!meta) return c.json({ errors: ["no such graph"] }, 404);
          return c.json({ graph: draftGraph(name, meta.goal, meta.model), title, live: null, proposal, skillProposals, knowledgeProposals, draft: true, architect: true, architectModel: meta.model, ...(sample ? { sample: true } : {}) });
        }
        const graphMeta = await readMeta(name);
        return c.json({
          graph, title, live: await liveOf(name), proposal, skillProposals, knowledgeProposals, draft: false, architect: meta !== null,
          architectModel: meta?.model ?? graph.defaultModel ?? "",
          ...(typeof graphMeta.lineage === "object" ? { lineage: graphMeta.lineage } : {}),
          ...(sample ? { sample: true } : {}),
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
      const { name: rawName, goal, model: rawModel, attachments: rawAttachments, template: rawTemplate } = (body ?? {}) as { name?: unknown; goal?: unknown; model?: unknown; attachments?: unknown; template?: unknown };
      const generate = rawName === undefined || rawName === null || (typeof rawName === "string" && rawName.trim() === "");
      if (!generate && (typeof rawName !== "string" || !NAME_RE.test(rawName))) {
        return c.json({ errors: ["name must be a simple identifier (letters, digits, - _)"] }, 400);
      }
      if (!generate && isReservedGraphName(String(rawName))) {
        return c.json({ errors: [`name "${String(rawName)}" is reserved for Graphview project data`] }, 400);
      }
      if (typeof goal !== "string" || goal.trim() === "") return c.json({ errors: ["goal must be a non-empty string"] }, 400);
      let template: string | undefined;
      if (rawTemplate !== undefined && rawTemplate !== null) {
        if (typeof rawTemplate !== "string" || rawTemplate.trim() === "") return c.json({ errors: ["template must be the name of a library template"] }, 400);
        template = rawTemplate.trim();
        let known: Awaited<ReturnType<LibraryStore["get"]>>;
        try {
          known = await library.get("template", template, projectDir);
        } catch (e) {
          if (e instanceof LibraryError) return c.json({ errors: [`template "${template}" is unreadable: ${e.errors.join("; ")}`] }, 400);
          throw e;
        }
        if (!known) return c.json({ errors: [`no template named "${template}"`] }, 400);
      }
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
      const slug = unreservedSlug(sanitizeName(title));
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
            // Forget the Architect first, as DELETE does (deleteGraphState): the entry check above proved no meta pre-existed, so any meta now is this request's.
            if (await readArchitect(projectDir, name).catch(() => null)) await deleteGraphState(projectDir, name, engine).catch(() => {});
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
            await createArchitectForGraph(projectDir, name, goalText, architectModel, engine, attached.ids, template);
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

    // First-run sample: writes the built-in sample graph directly (no model or Architect needed).
    // Body { name? }: explicit names 409 when taken; the default name is made unique.
    api.post("/graphs/sample", async (c) => {
      let body: unknown = {};
      try { body = await c.req.json(); } catch { /* empty body: use the default name */ }
      const rawName = (body as { name?: unknown } | null)?.name;
      const explicit = rawName !== undefined && rawName !== null && !(typeof rawName === "string" && rawName.trim() === "");
      if (explicit && (typeof rawName !== "string" || !NAME_RE.test(rawName))) {
        return c.json({ errors: ["name must be a simple identifier (letters, digits, - _)"] }, 400);
      }
      if (explicit && isReservedGraphName(rawName as string)) {
        return c.json({ errors: [`name "${String(rawName)}" is reserved for Graphview project data`] }, 400);
      }
      const name = explicit ? rawName as string : uniqueName("sample-tour", await graphNames());
      const title = "Sample tour";
      return keyed(name, async () => {
        const graphDir = join(projectDir, ".graph", name);
        if (await readArchitect(projectDir, name).catch(() => null) || await readJson<Graph>(join(graphDir, "graph.json")).catch(() => null)) {
          return c.json({ errors: [`graph "${name}" already exists`] }, 409);
        }
        const checked = validateGraph(sampleGraph(name));
        if (!checked.ok) return c.json({ errors: checked.errors }, 500);
        try {
          await mkdir(graphDir, { recursive: true });
          await writeAtomic(join(graphDir, "graph.json"), JSON.stringify(checked.graph ?? sampleGraph(name), null, 2) + "\n");
          await writeAtomic(metaPath(name), JSON.stringify({ title, sample: true }, null, 2) + "\n");
        } catch (e) {
          await rm(graphDir, { recursive: true, force: true }).catch(() => {});
          return c.json({ errors: [`could not save the sample graph: ${(e as Error).message}`] }, 500);
        }
        return c.json({ name, title, sample: true }, 201);
      });
    });

    // Duplicate a graph: copy graph.json only (no Architect conversation or run state) as a fresh draft.
    // Body { newName? }: without it the name is `<name>-copy` (unique-ified) and the title gains " copy";
    // with it, the title is the humanized new name. An invalid source graph is a 400 before anything is written.
    api.post("/graphs/:name/duplicate", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      let body: unknown = {};
      try { body = await c.req.json(); } catch { /* empty body: generated name */ }
      const rawNew = (body as { newName?: unknown } | null)?.newName;
      const explicit = typeof rawNew === "string" && rawNew.trim() !== "";
      if (rawNew !== undefined && rawNew !== null && !explicit && !(typeof rawNew === "string"))
        return c.json({ errors: ["newName must be a string"] }, 400);
      if (explicit && !NAME_RE.test(rawNew.trim())) return c.json({ errors: ["newName must be a simple identifier (letters, digits, - _)"] }, 400);
      if (explicit && isReservedGraphName(rawNew.trim())) return c.json({ errors: [`newName "${rawNew.trim()}" is reserved for Graphview project data`] }, 400);
      const wantedName = explicit ? rawNew.trim() : undefined;
      return keyed(name, async () => {
        let source: Graph | null;
        try { source = await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")); }
        catch (e) { return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422); }
        if (!source) return c.json({ errors: ["no such graph"] }, 404);
        const src = stripGlobalRunSettings(source);
        return allocate(async () => {
          const wanted = wantedName ?? (sanitizeName(`${name}-copy`) || `${name}-copy`);
          const newName = uniqueName(wanted, await graphNames());
          const checked = validateGraph({ ...src, name: newName });
          if (!checked.ok) return c.json({ errors: checked.errors }, 400);
          const title = explicit ? humanizeGraphId(newName)
            : `${metaFields(await readMeta(name)).title ?? humanizeGraphId(name)} copy`;
          const destDir = join(projectDir, ".graph", newName);
          let created = false;
          try {
            await mkdir(join(projectDir, ".graph"), { recursive: true });
            await mkdir(destDir); // non-recursive: an existing destination is an error, never an overwrite
            created = true;
            await writeAtomic(join(destDir, "graph.json"), JSON.stringify(checked.graph, null, 2) + "\n");
            await writeAtomic(metaPath(newName), JSON.stringify({ title }, null, 2) + "\n");
          } catch (e) {
            if (created) await rm(destDir, { recursive: true, force: true }).catch(() => {});
            return c.json({ errors: [`could not save the duplicated graph: ${(e as Error).message}`] }, 500);
          }
          return c.json({ name: newName, title, source: name }, 201);
        });
      });
    });

    api.post("/graphs/:name/continue", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      let body: unknown = {};
      try { body = await c.req.json(); } catch { /* defaults */ }
      const input = (body && typeof body === "object" ? body : {}) as { newName?: unknown; fromNode?: unknown; start?: unknown };
      if (input.newName !== undefined && input.newName !== null && (typeof input.newName !== "string" || (input.newName.trim() !== "" && !NAME_RE.test(input.newName.trim()))))
        return c.json({ errors: ["newName must be a simple identifier (letters, digits, - _)"] }, 400);
      if (typeof input.newName === "string" && isReservedGraphName(input.newName.trim())) return c.json({ errors: ["newName is reserved for Graphview project data"] }, 400);
      if (input.fromNode !== undefined && (typeof input.fromNode !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.fromNode)))
        return c.json({ errors: ["fromNode must be a node id"] }, 400);
      if (input.start !== undefined && typeof input.start !== "boolean") return c.json({ errors: ["start must be a boolean"] }, 400);
      return allocate(async () => {
        const wanted = typeof input.newName === "string" && input.newName.trim() ? input.newName.trim() : `${name}-continued`;
        const newName = uniqueName(wanted, await graphNames());
        return keyedPair(name, newName, async () => {
        const source = await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")).catch(() => null);
        if (!source) return c.json({ errors: ["no such graph"] }, 404);
        const loaded = validateGraph(source);
        if (!loaded.ok || !loaded.graph) return c.json({ errors: loaded.ok ? ["invalid source graph"] : loaded.errors }, 400);
        if (input.fromNode && !source.nodes.some((n) => n.id === input.fromNode)) return c.json({ errors: [`unknown node "${input.fromNode}"`] }, 404);
        const from = await engine.run.runView(name).catch(() => null);
        if (!from) return c.json({ errors: ["the source graph has no run state"] }, 409);
        if (from.status !== "paused" && from.status !== "finished") return c.json({ errors: ["continue is available for paused or finished source graphs"] }, 409);
        if (from.runId === "legacy") return c.json({ errors: ["legacy runs cannot be continued"] }, 409);
          const checked = validateGraph({ ...source, name: newName });
          if (!checked.ok || !checked.graph) return c.json({ errors: checked.ok ? ["invalid source graph"] : checked.errors }, 400);
          const childDir = join(projectDir, ".graph", newName);
          let created = false;
          try {
            await mkdir(join(projectDir, ".graph"), { recursive: true });
            await mkdir(childDir); // non-recursive: an existing destination is an error, never an overwrite
            created = true;
            await writeAtomic(join(childDir, "graph.json"), JSON.stringify(checked.graph, null, 2) + "\n");
            const lineage = { parent: { graph: name, runId: from.runId, ...(input.fromNode ? { fromNode: input.fromNode } : {}) } };
            await writeAtomic(metaPath(newName), JSON.stringify({ title: humanizeGraphId(newName), lineage }, null, 2) + "\n");
            const seeded = await engine.run.continueGraph(name, newName, input.fromNode as string | undefined);
            if (!seeded.ok) { await rm(childDir, { recursive: true, force: true }); return c.json({ errors: [seeded.error] }, 409); }
            let started = false;
            if (input.start === true) {
              const result = await engine.run.startRun(newName);
              if (!result.ok) return c.json({ errors: [result.error], name: newName, seeded: seeded.seeded, dropped: seeded.dropped }, 409);
              started = true;
            }
            return c.json({ name: newName, seeded: seeded.seeded, dropped: seeded.dropped, started, lineage }, 201);
          } catch (e) {
            if (created) await rm(childDir, { recursive: true, force: true }).catch(() => {});
            return c.json({ errors: [`could not continue the graph: ${(e as Error).message}`] }, 500);
          }
        });
      });
    });

    // Import a graph bundle: validate the supplied graph, sanitize + unique-ify its name (like
    // duplicate), and write a fresh graph.json + meta {title} only. Body { graph } (a bare graph
    // object is also accepted). An invalid graph is a 400 before anything is written.
    const importRecord = (c: Context, raw: unknown) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return c.json({ errors: ["graph must be an object"] }, 400);
      }
      const rec = raw as Record<string, unknown>;
      const fromName = typeof rec.name === "string" ? rec.name : "";
      const fromGoal = typeof rec.goal === "string" ? rec.goal : "";
      let wanted = unreservedSlug(sanitizeName(fromName) || sanitizeName(fromGoal) || "imported-graph");
      return allocate(async () => {
        const newName = uniqueName(wanted, await graphNames());
        const checked = validateGraph({ ...stripGlobalRunSettings(rec), name: newName });
        if (!checked.ok) return c.json({ errors: checked.errors }, 400);
        const title = humanizeGraphId(newName);
        const destDir = join(projectDir, ".graph", newName);
        let created = false;
        try {
          await mkdir(join(projectDir, ".graph"), { recursive: true });
          await mkdir(destDir); // non-recursive: an existing destination is an error, never an overwrite
          created = true;
          await writeAtomic(join(destDir, "graph.json"), JSON.stringify(checked.graph, null, 2) + "\n");
          await writeAtomic(metaPath(newName), JSON.stringify({ title }, null, 2) + "\n");
        } catch (e) {
          if (created) await rm(destDir, { recursive: true, force: true }).catch(() => {});
          return c.json({ errors: [`could not save the imported graph: ${(e as Error).message}`] }, 500);
        }
        return c.json({ name: newName, title }, 201);
      });
    };
    api.post("/graphs/import", async (c) => {
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const raw = (typeof body === "object" && body !== null && !Array.isArray(body) && "graph" in body)
        ? (body as { graph?: unknown }).graph : body;
      return importRecord(c, raw);
    });

    // Import from URL: fetch a graph JSON under the strict policy in url-import.ts
    // (https only, timeout, size cap, private-host rejection, re-validated redirects),
    // then validate it exactly like a direct import before anything is written. Body { url }.
    api.post("/graphs/import/url", async (c) => {
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const url = (typeof body === "object" && body !== null && !Array.isArray(body)) ? (body as { url?: unknown }).url : undefined;
      if (typeof url !== "string") return c.json({ errors: ["url must be a string"] }, 400);
      const fetched = await fetchGraphFromUrl(url, importFetch ?? fetch);
      if (!fetched.ok) return c.json({ errors: fetched.errors }, fetched.status);
      const raw = (typeof fetched.value === "object" && fetched.value !== null && !Array.isArray(fetched.value) && "graph" in fetched.value)
        ? (fetched.value as { graph?: unknown }).graph : fetched.value;
      return importRecord(c, raw);
    });

    // GitHub issue intake: fetch an issue (gh when available, else public REST) and return a
    // brief for the Architect. The URL/number is validated in github-intake.ts; no host is fetched
    // except api.github.com, and gh runs with an argument array (never a shell).
    api.post("/github/issue", async (c) => {
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const issue = (typeof body === "object" && body !== null && !Array.isArray(body)) ? (body as { issue?: unknown }).issue : undefined;
      if (typeof issue !== "string" || !issue.trim()) return c.json({ errors: ["issue must be a GitHub issue URL or number"] }, 400);
      const origin = await githubOrigin(projectDir, systemGitRunner);
      const fetched = await fetchIssueBrief({
        raw: issue, origin, cwd: projectDir,
        ...(ghRunner ? { ghRunner } : {}),
        ...(intakeFetch ? { fetchImpl: intakeFetch } : {}),
      });
      if (!fetched.ok) return c.json({ errors: [fetched.error] }, 400);
      return c.json(fetched.value);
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
        // Bump version (graph was re-read inside the keyed lock): a stale editor's PUT CAS must fail after this write.
        const version = Number.isInteger(graph.version) && graph.version >= 1 ? graph.version : 1;
        const next: Graph = { ...graph, version: version + 1, nodes: graph.nodes.map((n, i) => (i === index ? (wanted ? { ...rest, model: wanted } : rest) : n)) };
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
      const { text, attachments: rawAttachments, nodes: rawNodes, mode } = (body ?? {}) as { text?: unknown; attachments?: unknown; nodes?: unknown; mode?: unknown };
      if (typeof text !== "string" || text.trim() === "") return c.json({ errors: ["text must be a non-empty string"] }, 400);
      if (mode !== undefined && mode !== "queue" && mode !== "interrupt") return c.json({ errors: ['mode must be "queue" or "interrupt"'] }, 400);
      const attached = await checkAttachments(rawAttachments);
      if (!attached.ok) return c.json({ errors: [attached.error] }, 400);
      const referenced = await checkReferencedNodes(name, rawNodes);
      if (!referenced.ok) return c.json({ errors: [referenced.error] }, 400);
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
        let sent: Awaited<ReturnType<typeof sendArchitectMessage>> | undefined;
        try {
          sent = await sendArchitectMessage(projectDir, name, fresh, text.trim(), attached.ids, engine, undefined, referenced.ids, mode === "interrupt" ? "interrupt" : "queue");
        } catch (e) {
          if (e instanceof UploadError) return c.json({ errors: [e.message] }, e.status);
          throw e;
        }
        // `{ queued: true }`: the interrupt was admitted but its abort/continue failed — the message stays in
        // pi.inbox and is delivered at the next turn. (A fake engine may return nothing; treat it as sent.)
        return c.json({ ok: true, ...(sent?.queued ? { queued: true } : {}) });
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

    // Embedded HTML preview: a node's output file (entry page or its assets) at /graphs/:name/files/<relpath>.
    // Root resolution (confinement per root, extension allowlist, size cap and headers live in preview.ts):
    //   ?node=<id> present (Panels always sends it for the entry file): ONLY that node's workspaceDir
    //     (its lane dir when workspaceDir is absent or still the project default), plus projectDir iff
    //     that node's effective isolation is "host" (live record wins; the graph node's isolation is the
    //     fallback). An unknown node gets no roots (404) — so a container node can never read another
    //     node's lane, or the project root (other graphs' graph.json, library entries, configs)
    //     through its preview URL.
    //   No ?node= (relative assets inherit the entry path but not its query): asset extensions
    //     (css/js/img/font — isPreviewAsset) resolve under every live node's workspaceDir and lane dir
    //     plus projectDir; entry-type files (.html/.htm/.json/.txt/.md) resolve ONLY via a host-node
    //     match in this graph (live or graph host node ⇒ projectDir, the host workspace) — or, with no
    //     live run at all (no engine / never run), projectDir as before.
    // Residual, by design: asset requests without ?node= stay readable across this graph's lanes and
    // the project root, because browsers drop the entry's query for relative assets. The extension
    // allowlist (no .env/secrets), realpath confinement and the size cap still apply to them.
    api.get("/graphs/:name/files/*", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!existsSync(join(projectDir, ".graph", name, "graph.json"))) return c.json({ errors: ["no such graph"] }, 404);
      const pathname = new URL(c.req.url).pathname;
      const marker = `/graphs/${name}/files/`;
      const at = pathname.indexOf(marker);
      const relpath = at >= 0 ? pathname.slice(at + marker.length) : "";
      const live = await liveOf(name);
      const asked = c.req.query("node");
      const graph = (await readLoaded(name).catch(() => null))?.graph ?? null;
      const graphNodeById = (id: string) => graph?.nodes?.find((n) => n.id === id);
      const roots: string[] = [];
      if (asked) {
        const rec = live?.nodes[asked];
        const isolation = rec?.isolation ?? graphNodeById(asked)?.isolation;
        const laneDir = rec?.lane ? live?.lanes?.[rec.lane]?.dir : undefined;
        // workspaceDir defaults to the project dir for never-started nodes: a container may only read
        // its own lane, never the project root through ?node=.
        const wsDir = rec?.workspaceDir && resolve(rec.workspaceDir) !== resolve(projectDir) ? rec.workspaceDir : laneDir;
        if (wsDir) roots.push(wsDir);
        if (isolation === "host") roots.push(projectDir);
      } else if (isPreviewAsset(relpath)) {
        if (live) {
          for (const n of Object.values(live.nodes)) if (n.workspaceDir) roots.push(n.workspaceDir);
          for (const lane of Object.values(live.lanes ?? {})) if (lane.dir) roots.push(lane.dir);
        }
        roots.push(projectDir);
      } else if (!live) {
        roots.push(projectDir);
      } else {
        for (const [id, rec] of Object.entries(live.nodes)) {
          if ((rec.isolation ?? graphNodeById(id)?.isolation) !== "host") continue;
          if (rec.workspaceDir) roots.push(rec.workspaceDir);
          const laneDir = rec.lane ? live.lanes?.[rec.lane]?.dir : undefined;
          if (laneDir) roots.push(laneDir);
          roots.push(projectDir);
        }
        if (graph?.nodes?.some((n) => n.isolation === "host")) roots.push(projectDir);
      }
      const out = await readPreviewFile([...new Set(roots)], relpath);
      if (!out.ok) return c.json({ errors: [out.error] }, out.status);
      return new Response(out.bytes as unknown as BodyInit, { headers: previewHeaders(out.mime, out.bytes.length) });
    });

    // Output artifact reads are node scoped: unlike the HTML preview asset route, every requested
    // file must match that node's output contract and is resolved only within its own lane/root.
    api.get("/graphs/:name/nodes/:node/outputs/*", async (c) => {
      const name = c.req.param("name");
      const nodeId = c.req.param("node");
      if (!NAME_RE.test(name) || !NAME_RE.test(nodeId)) return c.json({ errors: ["bad graph or node name"] }, 400);
      const loaded = await readLoaded(name).catch(() => null);
      const node = loaded?.graph.nodes.find((n) => n.id === nodeId);
      if (!node) return c.json({ errors: [`no such node "${nodeId}"`] }, 404);
      const pathname = new URL(c.req.url).pathname;
      const marker = `/nodes/${nodeId}/outputs/`;
      const at = pathname.indexOf(marker);
      const relpath = at >= 0 ? pathname.slice(at + marker.length) : "";
      const live = await liveOf(name);
      const rec = live?.nodes[nodeId];
      const isolation = rec?.isolation ?? node.isolation ?? "container";
      const laneDir = rec?.lane ? live?.lanes?.[rec.lane]?.dir : undefined;
      const workspace = rec?.workspaceDir && resolve(rec.workspaceDir) !== resolve(projectDir) ? rec.workspaceDir : laneDir;
      const root = isolation === "host" ? (workspace ?? projectDir) : workspace;
      if (!root) return c.json({ errors: [`node "${nodeId}" has no output lane`] }, 404);
      const out = await readArtifactFile(root, relpath, node.output.files, (pattern, path) => {
        try { return picomatch(pattern, { dot: true })(path); } catch { return false; }
      });
      if (!out.ok) return c.json({ errors: [out.error] }, out.status);
      return new Response(out.bytes as unknown as BodyInit, {
        headers: artifactHeaders(out.mime, out.bytes.length, out.filename),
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
          sender.close();
          if (heartbeat !== undefined) clearInterval(heartbeat);
          await stop().catch(() => {});
          await stream.close().catch(() => {});
        };
        const sender = createSseSender({
          write: (m) => stream.writeSSE(m),
          onError: () => void cleanup(),
        });
        stop = await engine.watch(meta.conversationId, (e) => {
          sender.send(e.type, JSON.stringify(e));
          if (stream.aborted) void cleanup();
        });
        heartbeat = setInterval(() => {
          if (signal.aborted || stream.aborted || stream.closed) return void cleanup();
          sender.send("heartbeat", new Date().toISOString());
        }, 15_000);
        try { await closed; } finally { await cleanup(); }
      });
    });

    // The CLI's proposal wait: is the Architect still working, and what is the newest chat item?
    // A turn that ended without a proposal leaves busy=false with a non-user item last, so the CLI
    // can fail fast instead of waiting out --proposal-timeout.
    api.get("/graphs/:name/architect/state", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      const meta = await readArchitect(projectDir, name);
      if (!meta) return c.json({ errors: ["no such graph"] }, 404);
      if (!(await engine.hasConversation(meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
      const { items, busy } = await engine.items(meta.conversationId);
      return c.json({ busy, last: items.at(-1)?.kind ?? null });
    });

    // A subgraph node's own Architect (design _4 PR3): the same chat surface as the graph Architect,
    // scoped to its subtree. The conversation is created lazily on first open.
    const childMeta = async (name: string, node: string): Promise<{ meta: ArchitectMeta } | { error: string; status: 400 | 404 | 503 }> => {
      if (!NAME_RE.test(name)) return { error: "bad graph name", status: 400 };
      if (!NODE_ID_RE.test(node)) return { error: "bad node id", status: 400 };
      if (!engine) return { error: "the engine is not running", status: 503 };
      const meta = await ensureSubgraphArchitect(projectDir, name, node, engine);
      if (!meta) return { error: `no subgraph node "${node}" in graph "${name}"`, status: 404 };
      return { meta };
    };

    api.post("/graphs/:name/subgraphs/:node/architect/messages", async (c) => {
      const name = c.req.param("name");
      const node = c.req.param("node");
      const found = await childMeta(name, node);
      if ("error" in found) return c.json({ errors: [found.error] }, found.status);
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const { text, attachments: rawAttachments, mode } = (body ?? {}) as { text?: unknown; attachments?: unknown; mode?: unknown };
      if (typeof text !== "string" || text.trim() === "") return c.json({ errors: ["text must be a non-empty string"] }, 400);
      if (mode !== undefined && mode !== "queue" && mode !== "interrupt") return c.json({ errors: ['mode must be "queue" or "interrupt"'] }, 400);
      const attached = await checkAttachments(rawAttachments);
      if (!attached.ok) return c.json({ errors: [attached.error] }, 400);
      if (!(await engine!.hasConversation(found.meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
      return keyed(name, async () => {
        const fresh = await readChildArchitect(projectDir, name, node);
        if (!fresh) return c.json({ errors: [`no subgraph node "${node}" in graph "${name}"`] }, 404);
        if (attached.ids.length) {
          let ref: ModelRef | undefined;
          try { ref = parseModel(fresh.model); } catch { ref = undefined; }
          const refused = imageGate(ref);
          if (refused) return c.json({ errors: [refused] }, 422);
        }
        let sent: Awaited<ReturnType<typeof sendArchitectMessage>> | undefined;
        try {
          sent = await sendArchitectMessage(projectDir, name, fresh, text.trim(), attached.ids, engine!, undefined, undefined, mode === "interrupt" ? "interrupt" : "queue");
        } catch (e) {
          if (e instanceof UploadError) return c.json({ errors: [e.message] }, e.status);
          throw e;
        }
        return c.json({ ok: true, ...(sent?.queued ? { queued: true } : {}) });
      });
    });

    api.get("/graphs/:name/subgraphs/:node/architect/stream", async (c) => {
      const name = c.req.param("name");
      const node = c.req.param("node");
      const found = await childMeta(name, node);
      if ("error" in found) return c.json({ errors: [found.error] }, found.status);
      if (!(await engine!.hasConversation(found.meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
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
          sender.close();
          if (heartbeat !== undefined) clearInterval(heartbeat);
          await stop().catch(() => {});
          await stream.close().catch(() => {});
        };
        const sender = createSseSender({
          write: (m) => stream.writeSSE(m),
          onError: () => void cleanup(),
        });
        stop = await engine!.watch(found.meta.conversationId, (e) => {
          sender.send(e.type, JSON.stringify(e));
          if (stream.aborted) void cleanup();
        });
        heartbeat = setInterval(() => {
          if (signal.aborted || stream.aborted || stream.closed) return void cleanup();
          sender.send("heartbeat", new Date().toISOString());
        }, 15_000);
        try { await closed; } finally { await cleanup(); }
      });
    });

    api.post("/graphs/:name/subgraphs/:node/architect/model", async (c) => {
      const name = c.req.param("name");
      const node = c.req.param("node");
      const found = await childMeta(name, node);
      if ("error" in found) return c.json({ errors: [found.error] }, found.status);
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const checked = await checkModelRef((body as { model?: unknown } | null)?.model);
      if (!checked.ok) return c.json({ errors: [checked.error] }, 400);
      return keyed(name, async () => {
        const meta = await readChildArchitect(projectDir, name, node);
        if (!meta) return c.json({ errors: [`no subgraph node "${node}" in graph "${name}"`] }, 404);
        if (!(await engine!.hasConversation(meta.conversationId))) return c.json({ errors: ["the Architect conversation is missing"] }, 404);
        const model = formatModel(checked.ref);
        if (meta.model === model) return c.json({ ok: true, model });
        let switched;
        try { switched = await engine!.setArchitectModel(meta.conversationId, checked.ref); } catch (e) {
          return c.json({ errors: [`could not switch the Architect model: ${(e as Error).message}`] }, 500);
        }
        if (!switched.ok) {
          return switched.busy
            ? c.json({ errors: ["the Architect is answering right now — wait for it to finish, then switch the model"] }, 409)
            : c.json({ errors: [switched.error] }, 404);
        }
        await writeChildArchitect(projectDir, name, node, { ...meta, model });
        return c.json({ ok: true, model });
      });
    });

    // Every proposal the Architect stored for this graph, newest first (pending one included).
    api.get("/graphs/:name/proposal/history", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!(await readArchitect(projectDir, name).catch(() => null))) return c.json({ errors: ["no such graph"] }, 404);
      const history = await readProposalHistory(projectDir, name);
      return c.json({ history: history.reverse() });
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

    /** Design folders of deleted graphs live in `.graph/.trash/<name>-<ts>`; entries older than 30 days (by mtime) are purged on delete/restore. */
    const TRASH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
    /** The part of a trash id after `<graph name>-`: the ISO timestamp we generate, plus `-2` per collision. */
    const TRASH_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-2)*$/;
    const trashDir = () => join(projectDir, ".graph", ".trash");
    const purgeTrash = async () => {
      const entries = await readdir(trashDir(), { withFileTypes: true }).catch(() => null);
      if (!entries) return;
      const cutoff = Date.now() - TRASH_MAX_AGE_MS;
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const p = join(trashDir(), e.name);
        try { if ((await stat(p)).mtimeMs < cutoff) await rm(p, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    };

    // Delete a graph: engine/Architect state first (a failure leaves the design intact and retryable),
    // then the design folder moves to the trash instead of being removed. Nothing else in the project.
    api.delete("/graphs/:name", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      // Never move a reserved entry (.graph/skills, .graph/library, ...) to the trash.
      if (isReservedGraphName(name)) return c.json({ errors: [`name "${name}" is reserved for Graphview project data`] }, 400);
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
        await purgeTrash().catch(() => {}); // before the move: the new entry's folder mtime may predate the cutoff
        let trashId: string | null = null;
        try {
          await deleteGraphState(projectDir, name, engine); // engine first: a failure leaves the graph intact and retryable
          if (existsSync(designDir)) {
            await mkdir(trashDir(), { recursive: true });
            trashId = `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
            while (existsSync(join(trashDir(), trashId))) trashId += "-2";
            const dest = join(trashDir(), trashId);
            await rename(designDir, dest);
            const now = new Date();
            await utimes(dest, now, now).catch(() => {}); // trash age counts from deletion, not the design's last edit
          }
        } catch (e) {
          return c.json({ errors: [`could not delete the graph: ${(e as Error).message}`] }, 500);
        }
        return c.json({ ok: true, trashId });
      });
    });

    // Undo a delete: move the trashed design folder back. Engine/Architect state was forgotten at delete
    // time, so this restores the design only — the graph reappears as a not-running draft.
    api.post("/graphs/:name/restore", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (isReservedGraphName(name)) return c.json({ errors: [`name "${name}" is reserved for Graphview project data`] }, 400);
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const trashId = (body as { trashId?: unknown } | null)?.trashId;
      // Graph names may contain hyphens, so the prefix alone does not prove ownership: graph "a" would
      // accept "a-b-<ts>", the trash of graph "a-b". The remainder must be the timestamp we generate.
      const rest = typeof trashId === "string" && trashId.startsWith(`${name}-`) ? trashId.slice(name.length + 1) : "";
      if (typeof trashId !== "string" || basename(trashId) !== trashId || !TRASH_TS_RE.test(rest)) {
        return c.json({ errors: ["bad trashId"] }, 400);
      }
      return keyed(name, async () => {
        const designDir = join(projectDir, ".graph", name);
        const src = join(trashDir(), trashId);
        if (!existsSync(src)) return c.json({ errors: ["no such trashed graph"] }, 404);
        if (existsSync(designDir)) return c.json({ errors: ["a graph with this name already exists"] }, 409);
        try { await rename(src, designDir); } catch (e) {
          return c.json({ errors: [`could not restore the graph: ${(e as Error).message}`] }, 500);
        }
        await purgeTrash().catch(() => {});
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
      const result = validateGraph(body, { defaultRuntime: settings?.get().defaultNodeRuntime });
      if (!result.ok) return c.json({ errors: result.errors }, 400);
      const graph = result.graph;
      if (graph.name !== name) return c.json({ errors: [`graph.name must be "${name}"`] }, 400);
      return keyed(name, async () => {
        // Read the live run view here, inside the mutex: never a cached poll value.
        const live = await liveOf(name);
        // Actively running: the run is in "running" status or a node is executing. Paused, waiting,
        // finished/done and never-started runs stay editable (pauseRun flips running nodes to waiting).
        const running =
          live?.status === "running" ||
          Object.values(live?.nodes ?? {}).some((n) => n.status === "running");
        if (running) return c.json({ errors: ["graph is running — pause it to edit"] }, 409);
        // CAS: re-read inside the lock so a save/proposal landing after the editor opened is not silently overwritten.
        let onDisk: Graph | null;
        try { onDisk = await readJson<Graph>(join(graphDir, "graph.json")); } catch (e) {
          return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422);
        }
        if (!onDisk) return c.json({ errors: ["no such graph"] }, 404);
        const currentVersion = Number.isInteger(onDisk.version) && onDisk.version >= 1 ? onDisk.version : 1;
        if (graph.version !== currentVersion) return c.json({ errors: ["graph changed elsewhere — reopen to edit the latest version"] }, 409);
        const next = { ...graph, version: currentVersion + 1 };
        await mkdir(graphDir, { recursive: true });
        await writeAtomic(join(graphDir, "graph.json"), JSON.stringify(next, null, 2) + "\n");
        // Mirror the Architect's edit_graph path: reconcile run records with the new node set. syncGraph
        // no-ops when there is no run yet, so this is safe for never-started graphs.
        if (engine && typeof engine.run.syncGraph === "function") await engine.run.syncGraph(name);
        return c.json({ graph: next, live });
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
        let stop: () => Promise<void> = () => Promise.resolve();
        let done = false;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const cleanup = async () => {
          if (done) return;
          done = true;
          sender.close();
          if (heartbeat !== undefined) clearInterval(heartbeat);
          await stop().catch(() => {});
          await stream.close().catch(() => {});
        };
        // Serialized + bounded: a slow client coalesces `state` to its newest
        // snapshot instead of accumulating one queued payload per publication.
        const sender = createSseSender({
          write: (m) => stream.writeSSE(m),
          onError: () => void cleanup(),
        });
        const emit = (event: string, data: unknown) => { sender.send(event, JSON.stringify(data)); };
        stop = await attach(emit);
        heartbeat = setInterval(() => {
          if (signal.aborted || stream.aborted || stream.closed) return void cleanup();
          sender.send("heartbeat", new Date().toISOString());
        }, 15_000);
        try { await closed; } finally { await cleanup(); }
      });
    };

    api.post("/graphs/:name/run", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      // Optional base: resolve it (gh + git fetch, network-bound) BEFORE the per-graph lock so a
      // slow origin cannot stall every other operation on this graph.
      let body: { fromBranch?: unknown; fromPr?: unknown } = {};
      try { body = await c.req.json(); } catch { /* no base */ }
      if (body?.fromBranch !== undefined && typeof body.fromBranch !== "string") return c.json({ errors: ["fromBranch must be a branch name"] }, 400);
      if (body?.fromPr !== undefined && typeof body.fromPr !== "number" && typeof body.fromPr !== "string") return c.json({ errors: ["fromPr must be a PR number or URL"] }, 400);
      if (body?.fromBranch !== undefined && body?.fromPr !== undefined) return c.json({ errors: ["choose a branch or a pull request, not both"] }, 400);
      let base: { sha: string; branch: string; label: string } | null = null;
      if (engine && (body?.fromBranch !== undefined || body?.fromPr !== undefined)) {
        const origin = typeof body.fromPr === "string" ? await githubOrigin(projectDir, systemGitRunner) : null;
        const resolved = await resolveBase({
          projectDir,
          origin,
          ...(body.fromBranch !== undefined ? { branch: body.fromBranch as string } : { pr: body.fromPr as string | number }),
          ...(ghRunner ? { ghRunner } : {}),
        });
        if (!resolved.ok) return c.json({ errors: [resolved.error] }, 400);
        base = resolved.value;
      }
      return keyed(name, async () => {
        if (!engine) return (await legacyRefusal(c, name)) ?? c.json({ errors: ["the engine is not running"] }, 503);
        if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
        const { proposal, error } = await readProposalChecked(projectDir, name);
        if (error) return c.json({ errors: [`the pending proposal is unreadable (${error}) — discard it first`] }, 409);
        if (proposal) return c.json({ errors: ["there is a pending proposal — apply or discard it first"] }, 409);
        const before = await engine.run.runView(name).catch(() => null);
        const started = await engine.run.startRun(name, base ? { base } : undefined);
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
        if (body?.force !== undefined && typeof body.force !== "boolean") return c.json({ errors: ["force must be a boolean"] }, 400);
        const finished = await engine.run.finishGraph(name, body?.force);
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
        if (body?.force !== undefined && typeof body.force !== "boolean") return c.json({ errors: ["force must be a boolean"] }, 400);
        const result = await engine.run.resetRun(name, body?.force);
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

    // Sidebar meta for one graph (pin / snooze), persisted in meta.json beside the title.
    // Partial update: only the fields present change; other meta fields are preserved.
    api.put("/graphs/:name/meta", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return c.json({ errors: ["body must be a JSON object"] }, 400);
      const { pin, snoozeUntil } = body as { pin?: unknown; snoozeUntil?: unknown };
      const hasPin = "pin" in body;
      const hasSnooze = "snoozeUntil" in body;
      if (!hasPin && !hasSnooze) return c.json({ errors: ["pin or snoozeUntil is required"] }, 400);
      if (hasPin && typeof pin !== "boolean") return c.json({ errors: ["pin must be a boolean"] }, 400);
      let snoozeISO: string | null | undefined;
      if (hasSnooze) {
        if (snoozeUntil === null) snoozeISO = null;
        else if (typeof snoozeUntil === "string" && !Number.isNaN(Date.parse(snoozeUntil))) snoozeISO = new Date(snoozeUntil).toISOString();
        else return c.json({ errors: ["snoozeUntil must be an ISO date string or null"] }, 400);
      }
      return keyed(name, async () => {
        const known = existsSync(join(projectDir, ".graph", name, "graph.json"))
          || (await readArchitect(projectDir, name).catch(() => null)) !== null;
        if (!known) return c.json({ errors: ["no such graph"] }, 404);
        const meta = await readMeta(name);
        if (hasPin) meta.pin = pin;
        if (hasSnooze) {
          if (snoozeISO === null) delete meta.snoozeUntil;
          else meta.snoozeUntil = snoozeISO;
        }
        await mkdir(join(projectDir, ".graph", name), { recursive: true });
        await writeMeta(name, meta);
        const fields = metaFields(meta);
        return c.json({ ok: true, pin: fields.pin, snoozeUntil: fields.snoozeUntil });
      });
    });

    // Rename a graph: writes the title in meta.json (the folder name never changes), preserving every other meta field.
    api.put("/graphs/:name/title", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return c.json({ errors: ["body must be a JSON object"] }, 400);
      const raw = (body as { title?: unknown }).title;
      if (typeof raw !== "string" || raw.trim() === "") return c.json({ errors: ["title must be a non-empty string"] }, 400);
      const title = raw.trim();
      if (title.length > 120) return c.json({ errors: ["title is too long (max 120 characters)"] }, 400);
      return keyed(name, async () => {
        const known = existsSync(join(projectDir, ".graph", name, "graph.json"))
          || (await readArchitect(projectDir, name).catch(() => null)) !== null;
        if (!known) return c.json({ errors: ["no such graph"] }, 404);
        const meta = await readMeta(name);
        meta.title = title;
        await mkdir(join(projectDir, ".graph", name), { recursive: true });
        await writeMeta(name, meta);
        return c.json({ ok: true, title });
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

    // Run export bundle (JSON download): graph.json + per-node status/summary/usage and transcripts.
    // Transcripts come from engine.items — the same buildItems snapshot behind the node stream route
    // (nodeConversation resolves the conversation, as that route does) — so existing item caps apply.
    // Redaction and the total size cap live in export.ts; no engine means waiting nodes, empty transcripts.
    api.get("/graphs/:name/export", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      let graph: Graph | null;
      try { graph = await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")); }
      catch (e) { return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422); }
      if (!graph) return c.json({ errors: ["no such graph"] }, 404);
      const bundle = await buildExportBundle({
        graph,
        live: await liveOf(name),
        transcriptOf: async (nodeId, conversationId) => {
          if (!engine || typeof engine.items !== "function") return [];
          let cid = conversationId;
          if (cid === null && typeof engine.run?.nodeConversation === "function") {
            try { cid = await engine.run.nodeConversation(name, nodeId); } catch { cid = null; }
          }
          if (cid === null) return [];
          try { return (await engine.items(cid))?.items ?? []; } catch { return []; }
        },
      });
      const slug = name.replace(/[^A-Za-z0-9_-]/g, "-");
      return new Response(JSON.stringify(bundle), {
        headers: {
          "content-type": "application/json",
          "content-disposition": `attachment; filename="${slug}-export.json"`,
        },
      });
    });

    // Live per-lane diff: the node's lane clone against its parent branch. Parent ref derivation
    // mirrors prepareNodeLane in run.ts (liveOf exposes lane/workspaceDir, not the internal branch):
    // a fork lane's parent is the fork source's lane, any other lane's parent is the lane feeding
    // its first node; that lane's branch is gv/<graph>/f/<forkRoot> for a fork lane, else
    // gv/<graph>/l/<lane>. In a lane clone only origin/<parent> usually resolves (the clone-time
    // copy); in a legacy host worktree the local branch does. Fallback: gv/<graph>/main.
    // `git diff <ref> -- .` in the lane dir is the worktree (committed + staged/unstaged tracked
    // changes) versus <ref>; untracked files are not shown. Lane-cwd git is lane-sanitised.
    api.get("/graphs/:name/nodes/:node/diff", async (c) => {
      const name = c.req.param("name");
      const node = c.req.param("node");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      let graph: Graph | null;
      try { graph = (await readLoaded(name))?.graph ?? null; }
      catch (e) { return c.json({ errors: [`graph files are unreadable: ${(e as Error).message}`] }, 422); }
      if (!graph) return c.json({ errors: ["no such graph"] }, 404);
      const live = await liveOf(name);
      const rec = live?.nodes[node];
      const laneDir = rec?.workspaceDir ?? (rec?.lane ? live?.lanes?.[rec.lane]?.dir : undefined);
      // workspaceDir defaults to the project dir for never-started nodes, so a lane needs the
      // lane id or a workspace outside the project.
      const hasLane = !!rec && (!!rec.lane || (!!laneDir && resolve(laneDir) !== resolve(projectDir)));
      if (!rec || !hasLane || !laneDir) return c.json({ errors: [`no lane for node "${node}"`] }, 404);
      const analysis = analyzeLanes(graph);
      const lane = analysis.lanes.find((l) => l.id === (rec.lane ?? analysis.laneOf[node]));
      const branchOf = (l: (typeof analysis.lanes)[number]): string =>
        l.forkRoot ? `gv/${name}/f/${l.forkRoot}` : `gv/${name}/l/${l.id}`;
      const parentIds = lane?.forkRoot && lane.parentForkLane ? [lane.parentForkLane] : lane?.parentLanes ?? [];
      const candidates: string[] = [];
      for (const pid of parentIds) {
        const parent = analysis.lanes.find((l) => l.id === pid);
        if (parent) candidates.push(branchOf(parent), `origin/${branchOf(parent)}`);
      }
      candidates.push(`gv/${name}/main`, `origin/gv/${name}/main`);
      const laneOpts = resolve(laneDir) !== resolve(projectDir) ? { lane: true } : undefined;
      let ref: string | null = null;
      for (const cand of [...new Set(candidates)]) {
        const check = await systemGitRunner(["rev-parse", "--verify", `${cand}^{commit}`], laneDir, undefined, laneOpts);
        if (check.ok) { ref = cand; break; }
      }
      if (!ref) return c.json({ errors: [`no parent branch for node "${node}" (tried ${[...new Set(candidates)].join(", ")})`] }, 409);
      const result = await systemGitRunner(
        ["diff", "--no-color", "--no-ext-diff", "--no-textconv", ref, "--", "."],
        laneDir, undefined, laneOpts);
      if (!result.ok) return c.json({ errors: [`could not diff the lane for node "${node}": ${result.stderr.trim() || result.stdout.trim() || "git diff failed"}`] }, 500);
      const truncated = result.stdout.length > MAX_LANE_DIFF_CHARS;
      let diff = result.stdout;
      if (truncated) {
        const cut = diff.slice(0, MAX_LANE_DIFF_CHARS);
        diff = cut.slice(0, cut.lastIndexOf("\n") + 1) || cut;
      }
      return c.json({ diff, truncated, ref });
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

    // Stop a run: RunApi has no distinct stop primitive, so this reuses pauseRun — which already aborts
    // the running node conversations AND the scheduler run task and checkpoints lanes, leaving status
    // "paused" (completed nodes kept). Resume (POST /run) recreates the run task and continues where it stopped.
    api.post("/graphs/:name/run/stop", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      return keyed(name, async () => {
        if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
        if (!(await readJson<Graph>(join(projectDir, ".graph", name, "graph.json")))) return c.json({ errors: ["no such graph"] }, 404);
        const stopped = await engine.run.pauseRun(name);
        if (!stopped.ok) return c.json({ errors: [stopped.error] }, 409);
        return c.json({ ok: true, status: "paused" });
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
      const { text, mode } = (body ?? {}) as { text?: unknown; mode?: unknown };
      if (typeof text !== "string" || text.trim() === "") return c.json({ errors: ["text must be a non-empty string"] }, 400);
      if (text.length > MAX_STEER_CHARS) return c.json({ errors: [`text is too long (max ${MAX_STEER_CHARS} characters)`] }, 400);
      if (mode !== undefined && mode !== "queue" && mode !== "interrupt") return c.json({ errors: ['mode must be "queue" or "interrupt"'] }, 400);
      // An Engine without the method (a fake) cannot steer.
      if (typeof engine.run.sendNodeMessage !== "function") return c.json({ errors: ["node is not running"] }, 409);
      return keyed(name, async () => {
        const sent = await engine.run.sendNodeMessage(name, node, text.trim(), mode === "interrupt" ? "interrupt" : "queue");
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

    // Stop ONE running node (cooperatively, via the engine's pause machinery); other nodes keep running.
    api.post("/graphs/:name/nodes/:node/stop", async (c) => {
      const name = c.req.param("name");
      const node = c.req.param("node");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return (await legacyRefusal(c, name)) ?? c.json({ errors: ["the engine is not running"] }, 503);
      if (typeof engine.run.stopNode !== "function") return c.json({ errors: ["stopping a node is not available"] }, 409);
      return keyed(name, async () => {
        const stopped = await engine.run.stopNode(name, node);
        return stopped.ok ? c.json({ ok: true, live: await engine.run.runView(name) }) : c.json({ errors: [stopped.error] }, stopped.unknown ? 404 : 409);
      });
    });

    // Skip a waiting/held node; dead downstream settles as skipped in the engine.
    api.post("/graphs/:name/nodes/:node/skip", async (c) => {
      const name = c.req.param("name");
      const node = c.req.param("node");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return (await legacyRefusal(c, name)) ?? c.json({ errors: ["the engine is not running"] }, 503);
      if (typeof engine.run.skipNode !== "function") return c.json({ errors: ["skipping a node is not available"] }, 409);
      return keyed(name, async () => {
        const skipped = await engine.run.skipNode(name, node);
        return skipped.ok ? c.json({ ok: true, skipped: skipped.skipped, live: await engine.run.runView(name) }) : c.json({ errors: [skipped.error] }, skipped.unknown ? 404 : 409);
      });
    });

    // Run from here: reset the node and its transitive downstream to waiting, then start the run (upstream kept).
    api.post("/graphs/:name/nodes/:node/run-from-here", async (c) => {
      const name = c.req.param("name");
      const node = c.req.param("node");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return (await legacyRefusal(c, name)) ?? c.json({ errors: ["the engine is not running"] }, 503);
      if (typeof engine.run.runFromNode !== "function") return c.json({ errors: ["run from here is not available for this node"] }, 409);
      return keyed(name, async () => {
        const ran = await engine.run.runFromNode(name, node);
        return ran.ok ? c.json({ ok: true, reset: ran.reset }) : c.json({ errors: [ran.error] }, ran.unknown ? 404 : 409);
      });
    });

    // Rewind a container lane's files to the node's current-attempt checkpoint; the node waits retry-ready.
    api.post("/graphs/:name/nodes/:node/rewind", async (c) => {
      const name = c.req.param("name");
      const node = c.req.param("node");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return (await legacyRefusal(c, name)) ?? c.json({ errors: ["the engine is not running"] }, 503);
      if (typeof engine.run.rewindNode !== "function") return c.json({ errors: ["rewind is not available for this node"] }, 409);
      return keyed(name, async () => {
        const rewound = await engine.run.rewindNode(name, node);
        if (!rewound.ok) return c.json({ errors: [rewound.error] }, 409);
        return c.json({ ok: true, live: await engine.run.runView(name) });
      });
    });

    api.get("/graphs/:name/run/stream", async (c) => {
      const name = c.req.param("name");
      if (!NAME_RE.test(name)) return c.json({ errors: ["bad graph name"] }, 400);
      if (!engine) return c.json({ errors: ["the engine is not running"] }, 503);
      return openStream(c, async (emit) => {
        // "action": every Architect run-control action as it happens (the client turns it into a desktop notification).
        const stopActions = engine.run.watchActions(name, (action) => emit("action", action));
        let stopRun: () => Promise<void>;
        try {
          stopRun = await engine.run.watchRun(name, (run) => emit("state", run));
        } catch (e) {
          // watchActions registered first: stop it, or the listener (and the SSE stream it holds) leaks on every reconnect.
          stopActions();
          throw e;
        }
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

    // Project secrets: names only on read; values are write-only (never echoed back).
    api.get("/secrets", async (c) => c.json({ names: secretNames(projectDir) }));
    api.put("/secrets/:name", async (c) => {
      const name = c.req.param("name");
      let body: unknown;
      try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
      const value = (body as { value?: unknown } | null)?.value;
      const problem = setSecret(projectDir, name, typeof value === "string" ? value : "");
      if (problem) return c.json({ errors: [problem] }, 400);
      return c.json({ name });
    });
    api.delete("/secrets/:name", async (c) => {
      if (!removeSecret(projectDir, c.req.param("name"))) return c.json({ errors: ["no such secret"] }, 404);
      return c.json({ ok: true });
    });

  return api;
}

type V1Status = 400 | 401 | 403 | 404 | 409 | 500 | 503;

const v1Error = (c: Context<AppEnv>, status: V1Status, code: string, message: string, details?: unknown) =>
  c.json({ error: { code, message, ...(details !== undefined ? { details } : {}) } }, status);

const v1ErrorCode = (status: number): string => {
  switch (status) {
    case 400: case 413: case 415: case 422: return "validation";
    case 401: return "unauthorized";
    case 403: return "forbidden";
    case 404: return "not_found";
    case 409: return "conflict";
    case 503: return "engine_unavailable";
    default: return status >= 500 ? "error" : "request_failed";
  }
};

const LOCAL_PRINCIPAL: TokenPrincipal = { id: "local", name: "local", scopes: ["read", "run", "admin"], projects: null };

/**
 * /api/v1 auth: a bearer token when present (always checked, never downgraded), else the local-only
 * bypass. GRAPHVIEW_REQUIRE_API_TOKEN=1 removes that bypass. Scope and project allowlist are checked here.
 */
async function authorizeV1(c: Context<AppEnv>, tokens: TokenStore | undefined, remote: RemoteConfig): Promise<TokenPrincipal | Response> {
  const decision = decideHost(remote, c.req.header("host"), c.req.header("tailscale-user-login"), c.req.header("x-forwarded-host"));
  const local = decision.kind === "local";
  const header = c.req.header("authorization");
  if (header === undefined) {
    if (local && process.env.GRAPHVIEW_REQUIRE_API_TOKEN !== "1") return LOCAL_PRINCIPAL;
    return v1Error(c, 401, "unauthorized", "missing API token");
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
  if (!bearer) return v1Error(c, 401, "unauthorized", "expected an Authorization: Bearer token");
  const principal = tokens ? await tokens.verify(bearer) : null;
  if (!principal) return v1Error(c, 401, "unauthorized", "invalid, expired or revoked API token");
  const needed = requiredScope(c.req.method, c.req.path);
  if (!scopeAllows(principal.scopes, needed)) return v1Error(c, 403, "forbidden", `this token needs the "${needed}" scope`);
  const pid = projectIdOfPath(c.req.path);
  if (pid !== null && principal.projects !== null && !principal.projects.includes(pid)) return v1Error(c, 403, "forbidden", "this token is not allowed for this project");
  return principal;
}

/** Rewrites the legacy `{errors:[...]}` body of a forwarded v1 response into the v1 error envelope. */
async function mapV1Error(c: Context<AppEnv>): Promise<void> {
  const res = c.res;
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) return;
  const body = await res.clone().json().catch(() => undefined) as { errors?: unknown } | undefined;
  if (!body || !Array.isArray(body.errors) || body.errors.length === 0) return;
  const message = String(body.errors[0]);
  c.res = c.json({ error: { code: v1ErrorCode(res.status), message, ...(body.errors.length > 1 ? { details: body.errors.slice(1) } : {}) } }, res.status as V1Status);
}

export function createApp({ projectDir, staticDir, engine = null, defaultModel, projects, settings, push, skills = new SkillStore(), knowledge = (dir) => sharedKnowledgeStore({ projectDir: dir }), library = new LibraryStore(), automations, omarchyThemeDir = defaultOmarchyThemeDir(), remote = { enabled: false, hosts: [], users: [] }, importFetch, ghRunner, intakeFetch, doctor, tokens, devServers = new DevServerStore() }: AppOptions): GraphviewApp {
  const app = new Hono<AppEnv>() as GraphviewApp;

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
  // /api/v1 is authenticated (except the public health check) and speaks the v1 error envelope.
  app.use("/api/v1/*", async (c, next) => {
    if (c.req.method === "GET" && c.req.path === "/api/v1/health") return next();
    const principal = await authorizeV1(c, tokens, remote);
    if (principal instanceof Response) return principal;
    c.set("apiToken", principal);
    await next();
  });
  app.use("/api/v1/*", async (c, next) => { await next(); await mapV1Error(c); });
  // 1 MB everywhere, except the uploads POST (images up to 8 MB; the extra headroom is for the request itself).
  const jsonLimit = bodyLimit({ maxSize: DEFAULT_BODY_LIMIT, onError: (c) => c.json({ errors: ["request body too large (max 1 MB)"] }, 413) });
  // The upload limit is a run setting the user can change at any time, so the limiter is built per request.
  const uploadLimit = () => bodyLimit({ maxSize: maxUploadBytes() + UPLOAD_BODY_SLACK, onError: (c) => c.json({ errors: [`the image is too large (max ${maxUploadBytes() / 1024 / 1024} MB)`] }, 413) });
  app.use("/api/*", (c, next) => (c.req.method === "POST" && UPLOAD_POST_PATH.test(c.req.path) ? uploadLimit()(c, next) : jsonLimit(c, next)));

  const settingsApi = settings ? createSettingsApi(settings) : undefined;
  const pushApi = createPushApi(push ?? {});
  const resolveArchitectModel = settings ? () => settings.settings.resolveArchitectModel() : undefined;
  const models = settings?.models;
  const runtimeSettings = settings?.settings;
  const defaultApi = buildGraphApi({ projectId: projectId(projectDir), projectDir, engine, defaultModel, resolveArchitectModel, models, settings: runtimeSettings, skills, knowledge: knowledge(projectDir), library, automations, importFetch, ghRunner, intakeFetch });

  // Without a registry (tests), the single project is the one given.
  const registry: Pick<Projects, "list" | "add" | "remove"> & { get(id: string): Promise<{ summary: ProjectSummary; projectDir: string; engine: Engine | null } | null>; peek(id: string): Promise<{ summary: ProjectSummary; projectDir: string; engine: Engine | null } | null> } = projects ?? (() => {
    const summary = async (): Promise<ProjectSummary> => ({
      id: projectId(projectDir), name: basename(resolve(projectDir)), path: resolve(projectDir), isDefault: true,
      missing: !existsSync(projectDir),
    });
    return {
      list: async () => [await summary()],
      get: async (id: string) => { const s = await summary(); return id === s.id && !s.missing ? { summary: s, projectDir, engine } : null; },
      // The injected engine is already loaded; peek never creates one (there is no factory here).
      peek: async (id: string) => { const s = await summary(); return id === s.id && !s.missing ? { summary: s, projectDir, engine } : null; },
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

  app.get("/api/runtimes", async (c) => c.json({ runtimes: await runtimeStatuses(c.req.query("refresh") === "1") }));

  // Environment doctor: one report of the tools, paths, project repo and optional services.
  app.get("/api/doctor", async (c) => {
    const requested = c.req.query("project");
    const summary = requested ? (await registry.list()).find((p) => p.id === requested) : undefined;
    const url = new URL(c.req.url);
    return c.json(await runDoctor({
      ...doctor,
      projectDir: summary?.path ?? projectDir,
      port: Number(url.port || process.env.PORT || 4317),
      host: c.req.header("host") ?? url.host,
      refresh: c.req.query("refresh") === "1",
    }));
  });

  if (settings) setIsolationSettingsProvider(() => {
    const runtime = settings.settings.nodeRuntime();
    return { ...settings.settings.isolation(), ...(runtime ? { defaultNodeRuntime: runtime } : {}) };
  });

  app.get("/api/projects", async (c) => c.json(await registry.list()));

  // One digest handler, two mounts: /api/v1/digest for notification clients (behind authorizeV1,
  // read scope + project allowlist) and legacy /api/digest for the browser UI, which authenticates
  // exactly like every other UI call (the legacy /api surface, no bearer token). The legacy mount
  // exposes the same all-projects view the UI already gets from /api/projects.
  const digestHandler = async (c: Context<AppEnv>, principal: TokenPrincipal) => {
    const now = new Date();
    const rawSince = c.req.query("since");
    const since = rawSince ? new Date(rawSince) : new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const rawUntil = c.req.query("until");
    const until = rawUntil ? new Date(rawUntil) : now;
    if (!Number.isFinite(since.getTime()) || !Number.isFinite(until.getTime()) || since > until)
      return c.json({ errors: ["since and until must be valid ISO timestamps with since <= until"] }, 400);
    const snapshots: Array<{ projectId: string; project: string; graph: string; live: LiveRunState | null }> = [];
    for (const project of await registry.list()) {
      if (principal.projects !== null && !principal.projects.includes(project.id)) continue;
      if (project.missing) continue;
      // Graph names come from disk first: a project with no graphs must not spin up an engine.
      let names: string[] = [];
      try {
        names = (await readdir(join(project.path, ".graph"), { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && !isReservedGraphName(entry.name) && NAME_RE.test(entry.name))
          .map((entry) => entry.name);
      } catch { continue; }
      if (names.length === 0) continue;
      // Only already-loaded engines: a digest request must never initialize every project's engine.
      let handle: Awaited<ReturnType<typeof registry.peek>>;
      try { handle = await registry.peek(project.id); } catch { continue; }
      if (!handle?.engine) continue;
      for (const graph of names) {
        try {
          const run = handle.engine.run;
          snapshots.push({ projectId: project.id, project: project.name, graph, live: await (run.sidebarView ? run.sidebarView(graph) : run.runView(graph)) });
        }
        catch { snapshots.push({ projectId: project.id, project: project.name, graph, live: null }); }
      }
    }
    return c.json({ since: since.toISOString(), until: until.toISOString(), events: buildDigest(snapshots, since, until) });
  };
  app.get("/api/v1/digest", (c) => digestHandler(c, c.get("apiToken") ?? LOCAL_PRINCIPAL));
  app.get("/api/digest", (c) => digestHandler(c, LOCAL_PRINCIPAL));

  // Fleet "needs you" inbox: every item waiting on the user across all projects (F1).
  // /api/v1 additionally honours a token's project allowlist (null = all projects).
  const fleetInbox = async (allowed: readonly string[] | null) => {
    const summaries = (await registry.list()).filter((p) => !p.missing && (!allowed || allowed.includes(p.id)));
    const handles = await Promise.all(summaries.map(async (s) => {
      try { return await registry.get(s.id); } catch { return null; }
    }));
    const items = await collectFleetInbox(handles.filter((h) => h !== null), skills);
    return { items, total: items.length };
  };
  app.get("/api/inbox", async (c) => c.json(await fleetInbox(null)));
  app.get("/api/v1/inbox", async (c) => c.json(await fleetInbox(c.get("apiToken")?.projects ?? null)));

  // Read-only folder browser for the "add project" dialog.
  app.get("/api/fs/dirs", async (c) => {
    const out = await browseDir(c.req.query("path"), { showHidden: c.req.query("hidden") === "1" });
    return out.ok ? c.json(out.result) : c.json({ errors: [out.error] }, out.status);
  });

  // Current-folder summary for the picker: git? graphs? already a project?
  app.get("/api/fs/info", async (c) => {
    const raw = c.req.query("path");
    if (!raw || !raw.startsWith("/")) return c.json({ errors: ["path must be absolute"] }, 400);
    const dir = resolve(raw);
    let isDirectory = false;
    try { isDirectory = (await stat(dir)).isDirectory(); } catch { /* missing */ }
    if (!isDirectory) {
      let exists = false;
      try { await stat(dir); exists = true; } catch { /* missing */ }
      return c.json({ exists, isGit: false, graphCount: 0, added: false });
    }
    let graphCount = 0;
    try {
      const graphDir = join(dir, ".graph");
      const children = await readdir(graphDir, { withFileTypes: true });
      graphCount = children.filter((d) => d.isDirectory() && existsSync(join(graphDir, d.name, "graph.json"))).length;
    } catch { graphCount = 0; }
    const id = projectId(dir);
    const added = (await registry.list()).some((p) => p.id === id || resolve(p.path) === dir);
    return c.json({ exists: true, isGit: existsSync(join(dir, ".git")), graphCount, added });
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

  // Per-project dev server port for the /preview proxy. The port is server-side config: the preview
  // URL carries only the project id, never a host or port, so this can never become an open proxy.
  const projectSummary = async (pid: string) => (await registry.list()).find((p) => p.id === pid);
  app.get("/api/projects/:pid/dev-server", async (c) => {
    const pid = c.req.param("pid");
    if (!(await projectSummary(pid))) return c.json({ errors: ["no such project"] }, 404);
    return c.json({ devServer: await devServers.get(pid) });
  });
  app.put("/api/projects/:pid/dev-server", async (c) => {
    const pid = c.req.param("pid");
    if (!(await projectSummary(pid))) return c.json({ errors: ["no such project"] }, 404);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ errors: ["body is not valid JSON"] }, 400); }
    const port = (body as { port?: unknown } | null)?.port;
    if (port === null || port === undefined) {
      await devServers.set(pid, null);
      return c.json({ devServer: null });
    }
    const problem = devServerPortProblem(port);
    if (problem) return c.json({ errors: [problem] }, 400);
    await devServers.set(pid, { port: port as number });
    return c.json({ devServer: { port } });
  });

  // Preview portal: /preview/<projectId>/... proxies to that project's dev server on 127.0.0.1:<port>.
  // Host-level auth (local bypass or an allowed Tailscale identity) already ran in the global middleware;
  // a bearer token, when sent, is verified exactly like /api/v1 and never forwarded upstream.
  const previewPrincipal = async (c: Context<AppEnv>): Promise<TokenPrincipal | Response | null> => {
    const header = c.req.header("authorization");
    if (header === undefined) {
      if (process.env.GRAPHVIEW_REQUIRE_API_TOKEN === "1") return v1Error(c, 401, "unauthorized", "missing API token");
      return null;
    }
    const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
    if (!bearer) return v1Error(c, 401, "unauthorized", "expected an Authorization: Bearer token");
    const principal = tokens ? await tokens.verify(bearer) : null;
    if (!principal) return v1Error(c, 401, "unauthorized", "invalid, expired or revoked API token");
    // The portal forwards any method to the dev server, so the token's scope must cover it too:
    // a read token may not POST/DELETE through it.
    const needed = requiredScope(c.req.method, c.req.path);
    if (!scopeAllows(principal.scopes, needed)) return v1Error(c, 403, "forbidden", `this token needs the "${needed}" scope`);
    return principal;
  };
  app.get("/preview/:pid", (c) => c.redirect(`/preview/${c.req.param("pid")}/`));
  app.all("/preview/:pid/*", async (c) => {
    const pid = c.req.param("pid");
    const principal = await previewPrincipal(c);
    if (principal instanceof Response) return principal;
    const summary = await projectSummary(pid);
    if (!summary) return c.json({ errors: ["no such project"] }, 404);
    if (summary.missing) return c.json({ errors: ["the project directory is missing"] }, 409);
    if (principal?.projects !== null && principal?.projects !== undefined && !principal.projects.includes(pid)) {
      return c.json({ errors: ["this token is not allowed for this project"] }, 403);
    }
    const devServer = await devServers.get(pid);
    if (!devServer) return c.json({ errors: ["no dev server is configured for this project"] }, 404);
    return proxyToDevServer(c.req.raw, devServer.port, `/preview/${pid}`);
  });

  // Host-executing v1 POSTs, matched against the same decoded, dot-segment-normalised path Hono routes on.
  // retry/run-from-here get the same conditional gate as run: admin + allow-host only when the graph is host-risky.
  const RUN_START_RE = /^\/graphs\/([^/]+)\/(?:run|nodes\/[^/]+\/(?:run-from-here|retry))$/;
  // Routes that execute host work regardless of the graph: approving a held action, the Architect's
  // unsandboxed run_command, and an automation's startRun.
  const OTHER_HOST_EXEC_RE = /^\/graphs\/[^/]+\/(?:nodes\/[^/]+\/held|architect\/messages)$|^\/automations\/[^/]+\/run-now$/;

  // Every graph route again, under <prefix>/:pid/...; forwarded with the prefix stripped.
  // The same forwarder serves the legacy /api/projects mount and the versioned /api/v1/projects alias.
  const forwardProjectApi = (apiPrefix: string) => {
    app.all(`${apiPrefix}/:pid/*`, async (c) => {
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
          entry = { engine: handle.engine, dir: handle.projectDir, app: buildGraphApi({ projectId: pid, projectDir: handle.projectDir, engine: handle.engine, defaultModel, resolveArchitectModel, models, settings: runtimeSettings, skills, knowledge: knowledge(handle.projectDir), library, automations, importFetch, ghRunner, intakeFetch }) };
          subApps.set(pid, entry);
        }
        sub = entry.app;
      }
      const base = `${apiPrefix}/${pid}`;
      const url = new URL(c.req.url);
      url.pathname = url.pathname.slice(base.length) || "/";
      // v1 only: starting a graph that can execute on the host needs admin and an explicit opt-in
      // (the CLI's --allow-host sends x-graphview-allow-host: 1, or the server sets GRAPHVIEW_HEADLESS_ALLOW_HOST=1).
      // c.req.path is what Hono routed on (percent-decoded, dot segments resolved); url.pathname is not.
      if (apiPrefix.startsWith("/api/v1") && c.req.method === "POST") {
        const path = c.req.path.slice(base.length) || "/";
        const admin = c.get("apiToken")?.scopes.includes("admin") ?? false;
        const start = RUN_START_RE.exec(path);
        if (start) {
          const name = start[1]!;
          if (NAME_RE.test(name)) {
            const graph = await readJson<Graph>(join(handle.projectDir, ".graph", name, "graph.json")).catch(() => null);
            const risky = graph ? hostRiskyNodeIds(graph) : [];
            if (risky.length > 0) {
              const allowHost = c.req.header("x-graphview-allow-host") === "1" || process.env.GRAPHVIEW_HEADLESS_ALLOW_HOST === "1";
              if (!admin || !allowHost) return v1Error(c, 403, "forbidden", `starting this graph can run on the host (nodes: ${risky.join(", ")}); an admin token and an explicit allow-host opt-in are required`, { nodes: risky });
            }
          }
        } else if (!admin && OTHER_HOST_EXEC_RE.test(path)) {
          return v1Error(c, 403, "forbidden", "this route can execute on the host; an admin token is required");
        }
      }
      const method = c.req.method;
      const body = method === "GET" || method === "HEAD" ? undefined : await c.req.arrayBuffer();
      const headers = new Headers(c.req.raw.headers);
      headers.set(API_BASE_HEADER, base);
      return sub.fetch(new Request(url, { method, headers, body, signal: c.req.raw.signal }));
    });
  };
  forwardProjectApi("/api/projects");
  forwardProjectApi("/api/v1/projects");

  app.get("/api/v1/health", (c) => c.json({ status: "ok", apiVersion: 1, pkgVersion: PKG_VERSION }));

  // Providers, models and settings (only when the server was given a settings service).
  if (settingsApi) app.route("/api", settingsApi);

  // Web Push (design _11 PR3): mounted before the default project's /api so /api/push is global.
  app.route("/api", pushApi);

  // Global skills live in the config dir, under /api/global. They must not share the
  // legacy /api prefix: that is the default project's mount below, so /api/skills there
  // means the default project's merged skills — mounting globals at /api shadowed it (Q-117).
  app.route("/api/global", createGlobalSkillsApi(skills));
  app.route("/api/global", createGlobalKnowledgeApi(knowledge(projectDir)));

  // Global library likewise (/api/global/library); project library routes are on the graph routers.
  app.route("/api/global", createGlobalLibraryApi(library));

  // Legacy un-prefixed routes: the default project.
  app.route("/api", defaultApi);

  app.close = async () => { settingsApi?.dispose(); };

  if (staticDir && existsSync(staticDir)) {
    // The service worker and manifest must revalidate on every load; the worker may control the whole origin.
    app.use("/sw.js", async (c, next) => {
      c.header("Cache-Control", "no-cache");
      c.header("Service-Worker-Allowed", "/");
      await next();
    });
    app.use("/manifest.webmanifest", async (c, next) => {
      c.header("Cache-Control", "no-cache");
      await next();
    });
    // The SPA fallback is for client routes only: unmatched /api paths must 404 as JSON, not serve the app shell.
    const isApi = (path: string) => path === "/api" || path.startsWith("/api/");
    // The app has no cookies, so an iframe overlay is the only way another site could click its
    // destructive buttons: refuse framing of every app page. The preview route above stays embeddable.
    app.use("*", async (c, next) => {
      if (!isApi(c.req.path)) {
        c.header("X-Frame-Options", "DENY");
        c.header("Content-Security-Policy", "frame-ancestors 'none'");
      }
      await next();
    });
    const files = serveStatic({ root: staticDir });
    const index = serveStatic({ path: join(staticDir, "index.html") });
    app.use("*", async (c, next) => (isApi(c.req.path) ? next() : files(c, next)));
    app.get("*", async (c, next) => (isApi(c.req.path) ? c.json({ errors: ["not found"] }, 404) : index(c, next)));
  }
  return app;
}
