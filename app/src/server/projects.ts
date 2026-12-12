// Registry of the projects this server can serve, plus one lazily created engine per project.
// The default project is always present and never persisted; extra ones live in <configDir>/projects.json.
import { realpath, stat, mkdir } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import type { SettingsService } from "./engine/settings.ts";
import type { ProjectSummary } from "../shared/projects.ts";
import { createEditGraphHandler, createProposeHandler, createProposeKnowledgeHandler, createProposeSkillHandler, createSaveLibraryEntryHandler, ensureSubgraphArchitect, listArchitectNames, listArchitects, listChildArchitects, readArchitect, readChildArchitect } from "./architect.ts";
import { SkillStore } from "./skills.ts";
import { LibraryStore } from "./library.ts";
import { sharedKnowledgeStore, type KnowledgeStore } from "./knowledge.ts";
import { createEngine, type Engine } from "./engine/engine.ts";
import { configDir, projectId } from "./engine/paths.ts";
import { readJson, writeAtomic } from "./fsutil.ts";
import type { GlobalScheduler } from "./engine/scheduler.ts";

export interface ProjectsOptions {
  defaultProjectDir: string;
  models: Models;
  /** Runtime settings, given to every project's engine and propose handler. */
  settings?: SettingsService;
  /** Shared server-wide admission broker for every project engine. */
  scheduler?: GlobalScheduler;
  /** Test seam; defaults to createEngine with the Architect propose handler. */
  makeEngine?: (projectDir: string) => Promise<Engine>;
  /** An already created engine for the default project, so it is not created twice. */
  defaultEngine?: Engine;
  /** Skill store shared by every project's engine and API. */
  skills?: SkillStore;
  /** Library store shared by every project's engine and API. */
  library?: LibraryStore;
  /** Project knowledge store per project directory (it is project-scoped data). */
  knowledge?: (projectDir: string) => KnowledgeStore;
}

export interface ProjectHandle { summary: ProjectSummary; projectDir: string; engine: Engine }

export type AddResult = { ok: true; project: ProjectSummary } | { ok: false; status: 400 | 409; error: string };
export type RemoveResult = { ok: true } | { ok: false; status: 404 | 409; error: string };

export interface Projects {
  list(): Promise<ProjectSummary[]>;
  get(id: string): Promise<ProjectHandle | null>;
  /** The handle only when the engine was already created; never creates one. */
  peek(id: string): Promise<ProjectHandle | null>;
  add(path: string): Promise<AddResult>;
  remove(id: string): Promise<RemoveResult>;
  close(): Promise<void>;
}

const registryPath = () => join(configDir(), "projects.json");

const isDir = async (p: string): Promise<boolean> => {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
};

export function createProjects(opts: ProjectsOptions): Projects {
  const log = (m: string) => console.log(`[graphview] ${m}`);
  const defaultDir = resolve(opts.defaultProjectDir);
  const defaultId = projectId(defaultDir);
  const skills = opts.skills ?? new SkillStore();
  const library = opts.library ?? new LibraryStore();
  const knowledgeFor = opts.knowledge ?? ((projectDir: string) => sharedKnowledgeStore({ projectDir }));
  const makeEngine = opts.makeEngine ?? ((projectDir: string) => {
    const knowledge = knowledgeFor(projectDir); // one store for the engine and the propose handler
    // The engine needs itself for lazy child-Architect creation; the ref is set once createEngine resolves.
    let self: Engine | undefined;
    const created = createEngine({
      projectDir,
      models: opts.models,
      ...(opts.settings ? { settings: opts.settings } : {}),
      ...(opts.scheduler ? { scheduler: opts.scheduler } : {}),
      skills,
      library,
      knowledge,
      onPropose: createProposeHandler(projectDir, log, { models: opts.models, skills, ...(opts.settings ? { settings: opts.settings } : {}) }),
      onProposeSkill: createProposeSkillHandler(projectDir, skills),
      onProposeKnowledge: createProposeKnowledgeHandler(projectDir, knowledge),
      onSaveLibraryEntry: createSaveLibraryEntryHandler(projectDir, library, skills),
      graphOfConversation: async (id) => (await listArchitects(projectDir)).find(([, m]) => m.conversationId === id)?.[0] ?? null,
      conversationOfGraph: async (name) => (await readArchitect(projectDir, name))?.conversationId ?? null,
      conversationOfSubgraph: async (name, node) => (await readChildArchitect(projectDir, name, node).catch(() => null))?.conversationId ?? null,
      ensureSubgraphArchitect: async (name, node) => self ? (await ensureSubgraphArchitect(projectDir, name, node, self))?.conversationId ?? null : null,
      subgraphOfConversation: async (id) => {
        for (const name of await listArchitectNames(projectDir)) {
          for (const [node, meta] of await listChildArchitects(projectDir, name)) if (meta.conversationId === id) return { graph: name, node };
        }
        return null;
      },
      onEditGraph: createEditGraphHandler(projectDir, log, { models: opts.models, skills, ...(opts.settings ? { settings: opts.settings } : {}) }),
    });
    return created.then((engine) => { self = engine; return engine; });
  });

  // Extra (registered) projects: id -> real path, in insertion order.
  let extras: Map<string, string> | null = null;
  const engines = new Map<string, Promise<Engine>>();
  if (opts.defaultEngine) engines.set(defaultId, Promise.resolve(opts.defaultEngine));

  // Registry mutations run one at a time.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.catch(() => {}).then(fn);
    chain = run;
    return run;
  };

  const load = async (): Promise<Map<string, string>> => {
    if (extras) return extras;
    const map = new Map<string, string>();
    try {
      const file = await readJson<{ projects?: unknown }>(registryPath());
      if (file && Array.isArray(file.projects)) {
        for (const p of file.projects) {
          if (typeof p !== "string" || !isAbsolute(p)) continue;
          const id = projectId(p);
          if (id !== defaultId && !map.has(id)) map.set(id, p);
        }
      }
    } catch {} // corrupt file: start empty
    return (extras = map);
  };

  const save = async (map: Map<string, string>) => {
    await mkdir(configDir(), { recursive: true });
    await writeAtomic(registryPath(), JSON.stringify({ projects: [...map.values()] }, null, 2) + "\n");
  };

  const summarize = async (path: string, isDefault: boolean): Promise<ProjectSummary> => ({
    id: isDefault ? defaultId : projectId(path), name: basename(path), path, isDefault, missing: !(await isDir(path)),
  });

  const list = async (): Promise<ProjectSummary[]> => {
    const map = await load();
    return Promise.all([summarize(defaultDir, true), ...[...map.values()].map((p) => summarize(p, false))]);
  };

  const pathOf = async (id: string): Promise<{ path: string; isDefault: boolean } | null> => {
    if (id === defaultId) return { path: defaultDir, isDefault: true };
    const p = (await load()).get(id);
    return p ? { path: p, isDefault: false } : null;
  };

  const get = async (id: string): Promise<ProjectHandle | null> => {
    const found = await pathOf(id);
    if (!found) return null;
    const summary = await summarize(found.path, found.isDefault);
    if (summary.missing) return null;
    let pending = engines.get(id);
    if (!pending) {
      pending = makeEngine(found.path);
      engines.set(id, pending);
      pending.catch(() => { if (engines.get(id) === pending) engines.delete(id); }); // let a later call retry
    }
    return { summary, projectDir: found.path, engine: await pending };
  };

  const peek = async (id: string): Promise<ProjectHandle | null> => {
    const pending = engines.get(id);
    if (!pending) return null;
    const found = await pathOf(id);
    if (!found) return null;
    const summary = await summarize(found.path, found.isDefault);
    if (summary.missing) return null;
    return { summary, projectDir: found.path, engine: await pending };
  };

  const add = (path: string): Promise<AddResult> => serial(async () => {
    if (typeof path !== "string" || !isAbsolute(path)) return { ok: false, status: 400, error: "path must be absolute" };
    let real: string;
    try {
      real = await realpath(path);
    } catch {
      return { ok: false, status: 400, error: "path does not exist" };
    }
    if (!(await isDir(real))) return { ok: false, status: 400, error: "path is not a directory" };
    const map = await load();
    const id = projectId(real);
    if (id === defaultId || map.has(id)) return { ok: false, status: 409, error: "project is already added" };
    const next = new Map(map).set(id, real);
    await save(next);
    extras = next;
    return { ok: true, project: await summarize(real, false) };
  });

  const closeEngine = async (id: string) => {
    const pending = engines.get(id);
    engines.delete(id);
    if (!pending) return;
    try { await (await pending).close(); } catch (e) { log(`closing engine ${id}: ${String(e)}`); }
  };

  const remove = (id: string): Promise<RemoveResult> => serial(async () => {
    if (id === defaultId) return { ok: false, status: 409, error: "the default project cannot be removed" };
    const map = await load();
    if (!map.has(id)) return { ok: false, status: 404, error: "no such project" };
    const next = new Map(map);
    next.delete(id);
    await save(next);
    extras = next;
    await closeEngine(id); // closes the engine only; project files are never touched
    return { ok: true };
  });

  const close = async () => {
    await Promise.all([...engines.keys()].map(closeEngine));
  };

  return { list, get, peek, add, remove, close };
}
