// Registry of the projects this server can serve, plus one lazily created engine per project.
// The default project is always present and never persisted; extra ones live in <configDir>/projects.json.
import { realpath, stat, mkdir, writeFile, rm } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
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
export type BootstrapResult = { ok: true; project: ProjectSummary } | { ok: false; status: 400 | 409; error: string };

const execFile = promisify(execFileCb);

/** Accept HTTPS, SSH (URL or SCP syntax), and absolute local repository paths. */
export function validGitSource(value: string): boolean {
  if (!value || value.startsWith("-") || /[\0\r\n]/.test(value)) return false;
  if (isAbsolute(value)) return true;
  if (/^(?:ext|file|git|http|ftp)::/i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "https:" || parsed.protocol === "ssh:") && !!parsed.hostname && !parsed.hostname.startsWith("-") && (parsed.protocol === "ssh:" || !parsed.username) && !parsed.password;
  } catch {
    return /^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9.-]*:[A-Za-z0-9_./~][^\s:\r\n]*$/.test(value);
  }
}

export interface Projects {
  list(): Promise<ProjectSummary[]>;
  get(id: string): Promise<ProjectHandle | null>;
  add(path: string): Promise<AddResult>;
  create(parent: string, name: string, starter?: boolean): Promise<BootstrapResult>;
  clone(source: string, parent: string, name: string): Promise<BootstrapResult>;
  setDefault(id: string): Promise<{ ok: true } | { ok: false; status: 400 | 404; error: string }>;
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
  let defaultId = projectId(defaultDir);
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
      const file = await readJson<{ projects?: unknown; defaultProject?: unknown }>(registryPath());
      if (file && Array.isArray(file.projects)) {
        for (const p of file.projects) {
          if (typeof p !== "string" || !isAbsolute(p)) continue;
          const id = projectId(p);
          if (id !== projectId(defaultDir) && !map.has(id)) map.set(id, p);
        }
      }
      if (typeof file?.defaultProject === "string" && isAbsolute(file.defaultProject)) {
        const savedDefaultId = projectId(file.defaultProject);
        if (savedDefaultId === projectId(defaultDir) || map.has(savedDefaultId)) defaultId = savedDefaultId;
      }
    } catch {} // corrupt file: start empty
    return (extras = map);
  };

  const save = async (map: Map<string, string>) => {
    await mkdir(configDir(), { recursive: true });
    const defaultProject = defaultId === projectId(defaultDir) ? undefined : map.get(defaultId);
    await writeAtomic(registryPath(), JSON.stringify({ projects: [...map.values()], ...(defaultProject ? { defaultProject } : {}) }, null, 2) + "\n");
  };

  const summarize = async (path: string, _isDefault: boolean): Promise<ProjectSummary> => ({
    id: projectId(path), name: basename(path), path, isDefault: projectId(path) === defaultId, missing: !(await isDir(path)),
  });

  const list = async (): Promise<ProjectSummary[]> => {
    const map = await load();
    return Promise.all([summarize(defaultDir, true), ...[...map.values()].map((p) => summarize(p, false))]);
  };

  const pathOf = async (id: string): Promise<{ path: string; isDefault: boolean } | null> => {
    const map = await load();
    if (id === projectId(defaultDir)) return { path: defaultDir, isDefault: id === defaultId };
    const p = map.get(id);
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

  const addNow = async (path: string): Promise<AddResult> => {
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
    if (id === projectId(defaultDir) || map.has(id)) return { ok: false, status: 409, error: "project is already added" };
    const next = new Map(map).set(id, real);
    await save(next);
    extras = next;
    return { ok: true, project: await summarize(real, false) };
  };
  const add = (path: string): Promise<AddResult> => serial(() => addNow(path));

  const targetFor = async (parent: string, name: string): Promise<string | null> => {
    if (typeof parent !== "string" || !isAbsolute(parent) || typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/.test(name) || name === "." || name === "..") return null;
    const realParent = await realpath(parent).catch(() => null);
    return realParent && await isDir(realParent) ? join(realParent, name) : null;
  };

  // create/clone run one at a time: their mkdir-then-check section races otherwise, and a failure must never
  // remove a directory another request made.
  const create = (parent: string, name: string, starter = true): Promise<BootstrapResult> => serial(async () => {
    const target = await targetFor(parent, name);
    if (!target) return { ok: false, status: 400, error: "choose an existing parent folder and a valid project name" };
    try {
      await mkdir(target); // non-recursive: EEXIST means the folder is not ours
    } catch {
      return { ok: false, status: 409, error: "the project folder already exists" };
    }
    try {
      await execFile("git", ["init", "--", target], { timeout: 30_000 });
      if (starter) {
        await writeFile(join(target, "README.md"), `# ${name}\n`, { flag: "wx" });
        await writeFile(join(target, ".gitignore"), "\n", { flag: "wx" });
      }
      const added = await addNow(target);
      if (!added.ok) throw new Error(added.error);
      return { ok: true, project: added.project };
    } catch (e) {
      await rm(target, { recursive: true, force: true }).catch(() => {}); // only ever the folder mkdir made above
      return { ok: false, status: 400, error: `could not create project: ${e instanceof Error ? e.message : String(e)}` };
    }
  });

  const clone = (source: string, parent: string, name: string): Promise<BootstrapResult> => serial(async () => {
    if (typeof source !== "string" || !validGitSource(source)) return { ok: false, status: 400, error: "use an HTTPS or SSH Git URL" };
    const target = await targetFor(parent, name);
    if (!target) return { ok: false, status: 400, error: "choose an existing parent folder and a valid project name" };
    try {
      await mkdir(target); // non-recursive: EEXIST means the folder is not ours
    } catch {
      return { ok: false, status: 409, error: "the project folder already exists" };
    }
    try {
      await execFile("git", ["-c", "protocol.ext.allow=never", "clone", "--", source, target], { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 });
      const added = await addNow(target);
      if (!added.ok) throw new Error(added.error);
      return { ok: true, project: added.project };
    } catch (e) {
      await rm(target, { recursive: true, force: true }).catch(() => {}); // only ever the folder mkdir made above
      return { ok: false, status: 400, error: `could not clone repository: ${e instanceof Error ? e.message : String(e)}` };
    }
  });

  const setDefault = (id: string) => serial(async () => {
    const map = await load();
    const path = id === projectId(defaultDir) ? defaultDir : map.get(id);
    if (!path || !(await isDir(path))) return { ok: false as const, status: 404 as const, error: "no such project" };
    defaultId = id;
    await save(map);
    return { ok: true as const };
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

  return { list, get, add, create, clone, setDefault, remove, close };
}
