// Library on disk: Graphview-managed global (<configDir>/library/{templates,parts}) and
// project (<projectDir>/.graph/library/{templates,parts}) flat JSON files, plus the read-only
// built-in folder shipped with the app (app/library/). Precedence project > global > builtin,
// first-wins per kind by name. Managed (and built-in) roots refuse symlinks.
import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LIBRARY_MAX_BYTES, checkLibraryEntry, isLibraryKind, libraryId, librarySummary,
  type LibraryEntry, type LibraryEntryWithMeta, type LibraryKind, type LibraryOrigin, type LibraryScope, type LibrarySource, type LibrarySummary,
} from "../shared/library.ts";
import { SKILL_NAME_RE } from "../shared/skills.ts";
import { checkShape, validateGraph, validatePart } from "../shared/validate.ts";
import { configDir } from "./engine/paths.ts";
import { writeAtomic } from "./fsutil.ts";

/** Bad input to the library store; `errors` go to the client as {errors}. */
export class LibraryError extends Error {
  readonly errors: string[];
  readonly status: 400 | 404 | 409;
  constructor(errors: string[] | string, status: 400 | 404 | 409 = 400) {
    const list = Array.isArray(errors) ? errors : [errors];
    super(list.join("; "));
    this.errors = list;
    this.status = status;
  }
}

const isInside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) && !resolve(rel).startsWith("..");
};

const warnedMalformed = new Set<string>();
function warnMalformed(path: string, errors: string[]): void {
  const key = `${path}: ${errors.join("; ")}`;
  if (warnedMalformed.has(key)) return;
  warnedMalformed.add(key);
  console.warn(`[graphview] ignoring malformed library entry at ${path}: ${errors.join("; ")}`);
}

/** One root of library entries on disk: a single kind directory under an anchored root. */
interface LibraryRoot {
  base: string;
  /** Trusted anchor (projectDir / globalDir / builtinDir); components below it must not be symlinks. */
  anchor: string;
  source: LibrarySource;
}

type ReadResult =
  | { status: "ok"; entry: LibraryEntry }
  | { status: "missing" }
  | { status: "bad"; errors: string[] };

// ---- secret scan (authoritative in save; the Architect handler reuses it as an early reject) ----
export const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["a private-key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["an AWS access key", /AKIA[0-9A-Z]{16}/],
  ["a GitHub token", /(?:gh[pousr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)/],
  ["an sk- API key", /sk-[A-Za-z0-9-]+/],
  ["a JWT", /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/],
  ["a credential assignment", /(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/i],
];
const HOME_PATTERNS: Array<[string, RegExp]> = [
  ["an absolute /home/ path", /\/home\/[^/\s"']+(?:\/|(?=$|[\s"']))/],
  ["a ~user home path", /(?:^|[\s"'(=])~[A-Za-z0-9_.-]+\//],
  ["a $HOME path", /\$HOME(?:\/|(?=$|[\s"']))/],
];
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every key and string value of `v`; strings inside mounts[].path go to `all` only (mounts may name host paths). */
function collectStrings(v: unknown, all: string[], outsideMounts: string[], inMountItem = false): void {
  if (typeof v === "string") { all.push(v); if (!inMountItem) outsideMounts.push(v); return; }
  if (Array.isArray(v)) { for (const item of v) collectStrings(item, all, outsideMounts, inMountItem); return; }
  if (!isRec(v)) return;
  for (const [k, val] of Object.entries(v)) {
    all.push(k);
    if (!inMountItem) outsideMounts.push(k);
    if (k === "mounts" && Array.isArray(val)) {
      for (const m of val) collectStrings(m, all, outsideMounts, true);
    } else {
      collectStrings(val, all, outsideMounts, inMountItem);
    }
  }
}

/**
 * Secret/home-path scan of a serialized candidate entry, keys included. Returns a rejection reason or null.
 * Secret patterns run over the whole JSON text; home patterns over everything except mounts[].path values.
 */
export function librarySecretProblem(entry: unknown): string | null {
  let text: string;
  try { text = JSON.stringify(entry) ?? ""; } catch { return "the entry is not JSON-serializable; secrets are never saved to the library"; }
  for (const [what, re] of SECRET_PATTERNS) {
    if (re.test(text)) return `the entry contains ${what}; secrets are never saved to the library`;
  }
  const all: string[] = [], outsideMounts: string[] = [];
  collectStrings(entry, all, outsideMounts);
  const homeText = outsideMounts.join("\n");
  for (const [what, re] of HOME_PATTERNS) {
    if (re.test(homeText)) return `the entry contains ${what} outside a mount path; such paths are never saved to the library`;
  }
  return null;
}

const kindDirName = (kind: LibraryKind): string => (kind === "template" ? "templates" : "parts");

/** Built-in library entries ship next to this module (app/library), not relative to the cwd. */
export function defaultBuiltinLibraryDir(): string | undefined {
  const override = process.env.GRAPHVIEW_BUILTIN_LIBRARY_DIR;
  if (override !== undefined) return override.trim() === "" ? undefined : resolve(override);
  // Under vitest the shipped entries are disabled unless a test opts in explicitly.
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") return undefined;
  return fileURLToPath(new URL("../../library/", import.meta.url));
}

export interface LibraryStoreOptions {
  /** Defaults to join(configDir(), "library"). Tests pass a temp dir. */
  globalDir?: string;
  /** Defaults to app/library next to this module (GRAPHVIEW_BUILTIN_LIBRARY_DIR overrides). Pass "" to disable. */
  builtinDir?: string | null;
}

export interface LibrarySaveOptions {
  scope: LibraryScope;
  /** Required for scope "project". */
  projectDir?: string;
  /** Legacy string alias for projectDir, or the audit origin persisted on the entry (overrides entry.origin). */
  origin?: string | LibraryOrigin;
}

/**
 * Deep-validate an entry and strip model choices (templates: graph.defaultModel and every
 * node's model; parts: every node's model) — models are re-picked at instantiation.
 * Templates are validated as a whole graph with graph.name renamed to the entry name
 * (the stored name is only a placeholder); parts go through checkShape on a wrapper
 * graph plus validatePart.
 */
function normalizeEntry(kind: LibraryKind, raw: unknown): LibraryEntry {
  const checked = checkLibraryEntry(raw);
  if (!checked.ok) throw new LibraryError(checked.errors);
  if (checked.value.kind !== kind) throw new LibraryError([`entry kind must be "${kind}"`]);
  const entry = structuredClone(checked.value) as LibraryEntry;
  if (entry.kind === "template") {
    const { defaultModel: _dm, ...graph } = entry.graph;
    entry.graph = { ...graph, nodes: entry.graph.nodes.map((n) => { const { model: _m, ...rest } = n; return rest; }) };
    const result = validateGraph({ ...entry.graph, name: entry.name });
    if (!result.ok) throw new LibraryError(result.errors);
  } else {
    entry.nodes = entry.nodes.map((n) => { const { model: _m, ...rest } = n; return rest; });
    const errors: string[] = [];
    const wrapper = { name: entry.name, goal: "", version: 1, nodes: entry.nodes, edges: entry.edges };
    if (!checkShape(wrapper, errors)) throw new LibraryError(errors);
    const result = validatePart(entry.nodes, entry.edges, entry.entries, entry.exits);
    if (!result.ok) throw new LibraryError(result.errors);
  }
  return entry;
}

/** File-backed library. Reads go straight to disk; each kind/scope is a flat dir of <name>.json. */
export class LibraryStore {
  readonly globalDir: string;
  readonly builtinDir: string | undefined;
  /** Mutation queue: every save/remove/reset runs through it. AsyncLocalStorage marks code already inside a transaction. */
  private queue: Promise<void> = Promise.resolve();
  private readonly inTransaction = new AsyncLocalStorage<boolean>();

  /** Run `fn` serialized against every other store mutation (check-then-save transactions included). */
  serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.inTransaction.run(true, fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private mutated<T>(fn: () => Promise<T>): Promise<T> {
    return this.inTransaction.getStore() ? fn() : this.serialize(fn);
  }

  constructor(globalDirOrOptions?: string | LibraryStoreOptions, maybeOptions: LibraryStoreOptions = {}) {
    const options: LibraryStoreOptions = typeof globalDirOrOptions === "string"
      ? { ...maybeOptions, globalDir: globalDirOrOptions } : globalDirOrOptions ?? {};
    this.globalDir = resolve(options.globalDir ?? join(configDir(), "library"));
    const builtin = options.builtinDir !== undefined ? options.builtinDir : defaultBuiltinLibraryDir();
    this.builtinDir = builtin ? resolve(builtin) : undefined;
  }

  private projectKindDir(projectDir: string, kind: LibraryKind): string {
    if (typeof projectDir !== "string" || projectDir.trim() === "") throw new LibraryError("projectDir is required");
    return join(resolve(projectDir), ".graph", "library", kindDirName(kind));
  }

  private managedBase(scope: LibraryScope, kind: LibraryKind, projectDir?: string): string {
    if (scope !== "global" && scope !== "project") throw new LibraryError('scope must be "global" or "project"');
    return scope === "global" ? join(this.globalDir, kindDirName(kind)) : this.projectKindDir(projectDir!, kind);
  }

  private rootFor(scope: LibraryScope, kind: LibraryKind, projectDir?: string): LibraryRoot {
    return {
      base: this.managedBase(scope, kind, projectDir),
      anchor: scope === "global" ? this.globalDir : resolve(projectDir!),
      source: "graphview",
    };
  }

  /** Roots for one kind/scope, highest precedence first (global scope includes the built-ins last). */
  private roots(scope: LibraryScope, kind: LibraryKind, projectDir?: string): LibraryRoot[] {
    if (scope === "global") {
      return [
        { base: join(this.globalDir, kindDirName(kind)), anchor: this.globalDir, source: "graphview" },
        ...(this.builtinDir ? [{ base: join(this.builtinDir, kindDirName(kind)), anchor: this.builtinDir, source: "builtin" as const }] : []),
      ];
    }
    return [this.rootFor(scope, kind, projectDir)];
  }

  /**
   * Walk every component of `base` below `anchor`: "symlink" if any is a symlink (refuse),
   * "missing" if a component does not exist yet, else "ok". Unexpected lstat errors refuse too.
   */
  private async ancestorStatus(root: LibraryRoot): Promise<"ok" | "missing" | "symlink"> {
    let cur = root.anchor;
    for (const seg of relative(root.anchor, root.base).split(sep).filter(Boolean)) {
      cur = join(cur, seg);
      try {
        if ((await lstat(cur)).isSymbolicLink()) return "symlink";
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR" ? "missing" : "symlink";
      }
    }
    return "ok";
  }

  /**
   * Read one <name>.json. Only ENOENT/ENOTDIR is "missing"; ancestor/final symlinks, oversize files,
   * invalid JSON and validation failures are "bad" (callers surface them instead of falling through).
   */
  private async readEntryFile(root: LibraryRoot, fileName: string, kind: LibraryKind): Promise<ReadResult> {
    const file = join(root.base, fileName);
    const bad = (errors: string[]): ReadResult => { warnMalformed(file, errors); return { status: "bad", errors }; };
    const anc = await this.ancestorStatus(root);
    if (anc === "symlink") return bad([`library path ${file} passes through a symlink component below "${root.anchor}"; refusing to follow it`]);
    if (anc === "missing") return { status: "missing" };
    let st;
    try { st = await lstat(file); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
      return bad([`cannot read ${file}: ${(e as Error).message}`]);
    }
    if (st.isSymbolicLink()) return bad([`${file} is a symlink; refusing to follow it`]);
    if (!st.isFile()) return bad([`${file} is not a regular file`]);
    if (st.size > LIBRARY_MAX_BYTES) return bad([`${file} exceeds the ${LIBRARY_MAX_BYTES} byte library entry cap; refusing to read it`]);
    const [realBase, realFile] = await Promise.all([
      realpath(root.base).catch(() => resolve(root.base)), realpath(file).catch(() => resolve(file)),
    ]);
    if (!isInside(realBase, realFile)) return bad([`${file} resolves outside its library directory; refusing to follow it`]);
    let raw: unknown;
    try { raw = JSON.parse(await readFile(file, "utf8")); } catch (e) {
      return bad([e instanceof SyntaxError ? `invalid JSON in ${file}: ${(e as Error).message}` : `cannot read ${file}: ${(e as Error).message}`]);
    }
    // File name and folder (kind) are authoritative, like a skill folder's name.
    const name = fileName.slice(0, -".json".length);
    const body = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? { ...raw, kind, name } : raw;
    try {
      return { status: "ok", entry: normalizeEntry(kind, body) };
    } catch (e) {
      return bad(e instanceof LibraryError ? e.errors : [(e as Error).message]);
    }
  }

  private async namesIn(root: LibraryRoot): Promise<{ names: string[]; blocked: string[] }> {
    const empty = { names: [] as string[], blocked: [] as string[] };
    const anc = await this.ancestorStatus(root);
    if (anc === "missing") return empty;
    if (anc === "symlink") {
      warnMalformed(root.base, [`library directory passes through a symlink component below "${root.anchor}"; refusing to list it`]);
      return empty;
    }
    try {
      const entries = await readdir(root.base, { withFileTypes: true });
      const out: string[] = [], blocked: string[] = [];
      for (const entry of entries) {
        if (!entry.name.endsWith(".json")) continue;
        const name = entry.name.slice(0, -".json".length);
        if (!SKILL_NAME_RE.test(name)) {
          warnMalformed(join(root.base, entry.name), [`invalid library entry file name "${entry.name}"`]);
          continue;
        }
        // Anything that is not a regular file (symlink, directory, socket, ...) blocks the id:
        // readEntryFile refuses it too, so list and get must agree.
        if (entry.isFile()) out.push(name);
        else blocked.push(name);
      }
      return { names: out, blocked };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return empty;
      throw e;
    }
  }

  /**
   * Effective entries of one scope for one or all kinds, first-wins by name per kind, sorted by id.
   * A bad (malformed/symlink/oversize) file blocks its id: lower-precedence roots never show through it.
   * Lists skip bad entries (one corrupt file must not break listing); get() is where they surface as errors.
   */
  private async collect(scope: LibraryScope, kind: LibraryKind | undefined, projectDir?: string): Promise<{ entries: Array<{ entry: LibraryEntry; source: LibrarySource }>; blocked: Set<string> }> {
    const kinds = kind ? [kind] : (["template", "part"] as const);
    const byId = new Map<string, { entry: LibraryEntry; source: LibrarySource }>();
    const blocked = new Set<string>();
    for (const k of kinds) {
      for (const root of this.roots(scope, k, projectDir)) {
        const { names, blocked: blockedNames } = await this.namesIn(root);
        for (const name of blockedNames) {
          const id = libraryId(k, name);
          if (!byId.has(id)) blocked.add(id);
        }
        for (const name of names) {
          const id = libraryId(k, name);
          if (byId.has(id) || blocked.has(id)) continue;
          const res = await this.readEntryFile(root, `${name}.json`, k);
          if (res.status === "ok") byId.set(id, { entry: res.entry, source: root.source });
          else if (res.status === "bad") blocked.add(id);
        }
      }
    }
    const entries = [...byId.values()].sort((a, b) => libraryId(a.entry.kind, a.entry.name).localeCompare(libraryId(b.entry.kind, b.entry.name)));
    return { entries, blocked };
  }

  /** First hit in a scope. Falls through only on missing; a bad hit throws (no silent lower-scope fallback). */
  private async findWithSource(scope: LibraryScope, kind: LibraryKind, name: string, projectDir?: string): Promise<{ entry: LibraryEntry; source: LibrarySource } | null> {
    if (!SKILL_NAME_RE.test(name)) return null;
    for (const root of this.roots(scope, kind, projectDir)) {
      const res = await this.readEntryFile(root, `${name}.json`, kind);
      if (res.status === "ok") return { entry: res.entry, source: root.source };
      if (res.status === "bad") throw new LibraryError(res.errors, 409);
    }
    return null;
  }

  /** Best-effort probe for override flags: bad/missing both read as "no usable entry". */
  private async findSoft(scope: LibraryScope, kind: LibraryKind, name: string, projectDir?: string): Promise<{ entry: LibraryEntry; source: LibrarySource } | null> {
    try { return await this.findWithSource(scope, kind, name, projectDir); } catch { return null; }
  }

  /** Whether a built-in entry file exists with this id (used by reset/delete safeguards). */
  async hasBuiltin(kind: LibraryKind, name: string): Promise<boolean> {
    if (!this.builtinDir || !isLibraryKind(kind) || !SKILL_NAME_RE.test(name)) return false;
    const root: LibraryRoot = { base: join(this.builtinDir, kindDirName(kind)), anchor: this.builtinDir, source: "builtin" };
    return (await this.readEntryFile(root, `${name}.json`, kind)).status !== "missing";
  }

  private async withOverridesBuiltin(summary: LibrarySummary): Promise<LibrarySummary> {
    if (summary.source !== "builtin" && await this.hasBuiltin(summary.kind, summary.name)) summary.overridesBuiltin = true;
    return summary;
  }

  /** Summaries of one scope plus the ids blocked by a bad entry (sorted). Bad entries are skipped (and block lower roots). */
  async listScopeWithBlocked(scope: LibraryScope, projectDir?: string, kind?: LibraryKind): Promise<{ items: LibrarySummary[]; blocked: string[] }> {
    const { entries, blocked } = await this.collect(scope, kind, projectDir);
    const items = await Promise.all(entries.map(async ({ entry, source }) => this.withOverridesBuiltin(librarySummary(entry, scope, source))));
    return { items, blocked: [...blocked].sort() };
  }

  async listScope(scope: LibraryScope, projectDir?: string, kind?: LibraryKind): Promise<LibrarySummary[]> {
    return (await this.listScopeWithBlocked(scope, projectDir, kind)).items;
  }

  /** Effective summaries (project > global > builtin) plus blocked ids: a bad entry at the winning
   *  scope blocks its id; a valid project entry over a bad global one is not blocked. */
  async listWithBlocked(projectDir?: string, kind?: LibraryKind): Promise<{ items: LibrarySummary[]; blocked: string[] }> {
    const globals = await this.collect("global", kind);
    const locals = projectDir === undefined ? { entries: [], blocked: new Set<string>() } : await this.collect("project", kind, projectDir);
    const globalIds = new Set(globals.entries.map(({ entry }) => libraryId(entry.kind, entry.name)));
    const byId = new Map<string, LibrarySummary>();
    // A bad project entry blocks the global one here too (get() surfaces the error; list just omits the id).
    for (const { entry, source } of globals.entries) {
      const id = libraryId(entry.kind, entry.name);
      if (!locals.blocked.has(id)) byId.set(id, librarySummary(entry, "global", source));
    }
    const localIds = new Set<string>();
    for (const { entry, source } of locals.entries) {
      const id = libraryId(entry.kind, entry.name);
      localIds.add(id);
      byId.set(id, librarySummary(entry, "project", source, { overridesGlobal: globalIds.has(id) }));
    }
    const blocked = new Set(locals.blocked);
    for (const id of globals.blocked) if (!localIds.has(id)) blocked.add(id);
    for (const id of byId.keys()) blocked.delete(id);
    const items = await Promise.all([...byId.values()].sort((a, b) => a.id.localeCompare(b.id)).map((s) => this.withOverridesBuiltin(s)));
    return { items, blocked: [...blocked].sort() };
  }

  /** Effective summaries (project > global > builtin), first-wins per kind by name, sorted by id. */
  async list(projectDir?: string, kind?: LibraryKind): Promise<LibrarySummary[]> {
    return (await this.listWithBlocked(projectDir, kind)).items;
  }

  /** One effective entry: project first, then global (managed, then built-in). A bad hit in a scope throws. */
  async get(kind: LibraryKind, name: string, projectDir?: string): Promise<LibraryEntryWithMeta | undefined> {
    if (!isLibraryKind(kind) || !SKILL_NAME_RE.test(name)) return undefined;
    const scopes: Array<{ scope: LibraryScope; projectDir?: string }> = [];
    if (projectDir !== undefined) scopes.push({ scope: "project", projectDir });
    scopes.push({ scope: "global" });
    let found: { scope: LibraryScope; entry: LibraryEntry; source: LibrarySource } | undefined;
    for (const s of scopes) {
      const hit = await this.findWithSource(s.scope, kind, name, s.projectDir);
      if (hit) { found = { scope: s.scope, entry: hit.entry, source: hit.source }; break; }
    }
    if (!found) return undefined;
    const overridden = found.scope === "project" && (await this.findSoft("global", kind, name)) != null;
    const id = libraryId(kind, name);
    return {
      ...found.entry, id, scope: found.scope, source: found.source,
      ...(overridden ? { overridesGlobal: true } : {}),
      ...(found.source !== "builtin" && await this.hasBuiltin(kind, name) ? { overridesBuiltin: true } : {}),
    } as LibraryEntryWithMeta;
  }

  /** Effective full entries (project > global > builtin), sorted by id. */
  async listEntries(projectDir?: string, kind?: LibraryKind): Promise<LibraryEntryWithMeta[]> {
    const out: LibraryEntryWithMeta[] = [];
    for (const s of await this.list(projectDir, kind)) {
      const entry = await this.get(s.kind, s.name, projectDir);
      if (entry) out.push(entry);
    }
    return out;
  }

  private resolveOptions(options: LibrarySaveOptions): { scope: LibraryScope; projectDir?: string } {
    if (options?.scope !== "global" && options?.scope !== "project") throw new LibraryError('scope must be "global" or "project"');
    const projectDir = options.projectDir ?? (typeof options.origin === "string" ? options.origin : undefined);
    if (options.scope === "project" && (typeof projectDir !== "string" || projectDir.trim() === "")) throw new LibraryError("projectDir is required");
    return { scope: options.scope, ...(projectDir ? { projectDir } : {}) };
  }

  /** Create or replace a managed entry in one scope. Models are stripped; invalid/secret-bearing entries are rejected. */
  save(kind: LibraryKind, entry: LibraryEntry, options: LibrarySaveOptions): Promise<LibraryEntryWithMeta> {
    return this.mutated(() => this.saveLocked(kind, entry, options));
  }

  private async saveLocked(kind: LibraryKind, entry: LibraryEntry, options: LibrarySaveOptions): Promise<LibraryEntryWithMeta> {
    const { scope, projectDir } = this.resolveOptions(options);
    const withOrigin = options.origin && typeof options.origin === "object" ? { ...entry, origin: options.origin } : entry;
    const stored = normalizeEntry(kind, withOrigin);
    const secret = librarySecretProblem(stored);
    if (secret) throw new LibraryError([secret], 400);
    const root = this.rootFor(scope, kind, projectDir);
    const base = root.base;
    const file = join(base, `${stored.name}.json`);
    // Never replace a file through a symlink: no component below the anchor, nor the file itself, may be one.
    if ((await this.ancestorStatus(root)) === "symlink") throw new LibraryError(`library directory "${kindDirName(kind)}" is a symlink`, 409);
    const existingFile = await lstat(file).catch(() => null);
    if (existingFile?.isSymbolicLink()) throw new LibraryError(`${kind} "${stored.name}" is a symlink`, 409);
    await mkdir(base, { recursive: true, mode: 0o700 });
    // Recheck after mkdir: a component swapped for a symlink during creation must not be written through.
    if ((await this.ancestorStatus(root)) === "symlink") throw new LibraryError(`library directory "${kindDirName(kind)}" is a symlink`, 409);
    const [realAnchor, realBase] = await Promise.all([realpath(root.anchor), realpath(base)]);
    if (realBase !== join(realAnchor, relative(root.anchor, base))) {
      throw new LibraryError(`library directory "${kindDirName(kind)}" resolves outside its root; refusing to write`, 409);
    }
    const racedFile = await lstat(file).catch(() => null);
    if (racedFile?.isSymbolicLink()) throw new LibraryError(`${kind} "${stored.name}" is a symlink`, 409);
    await writeAtomic(file, `${JSON.stringify(stored, null, 2)}\n`);
    const overridden = scope === "project" && (await this.findSoft("global", kind, stored.name)) != null;
    return {
      ...stored, id: libraryId(kind, stored.name), scope, source: "graphview" as const,
      ...(overridden ? { overridesGlobal: true } : {}),
      ...(await this.hasBuiltin(kind, stored.name) ? { overridesBuiltin: true } : {}),
    };
  }

  /** Remove a managed entry from one scope. Missing entries are a 404; built-ins are read-only. */
  remove(kind: LibraryKind, name: string, options: LibrarySaveOptions): Promise<void> {
    return this.mutated(() => this.removeLocked(kind, name, options));
  }

  private async removeLocked(kind: LibraryKind, name: string, options: LibrarySaveOptions): Promise<void> {
    const { scope, projectDir } = this.resolveOptions(options);
    if (!isLibraryKind(kind)) throw new LibraryError('kind must be "template" or "part"');
    if (!SKILL_NAME_RE.test(name)) throw new LibraryError("bad library entry name");
    const root = this.rootFor(scope, kind, projectDir);
    if ((await this.ancestorStatus(root)) === "symlink") throw new LibraryError(`library directory "${kindDirName(kind)}" is a symlink; refusing to remove through it`, 409);
    const file = join(root.base, `${name}.json`);
    const st = await lstat(file).catch(() => null);
    if (st?.isSymbolicLink()) throw new LibraryError(`${kind} "${name}" is a symlink; refusing to remove it`, 409);
    if (!st || !st.isFile()) {
      if (await this.hasBuiltin(kind, name)) throw new LibraryError(`${kind} "${name}" is built-in and read-only; edit it to save a managed copy`, 409);
      throw new LibraryError(`no such ${scope} ${kind} "${name}"`, 404);
    }
    await rm(file, { force: true });
  }

  /**
   * Remove a managed copy so the read-only built-in shows again. Refuses when no built-in of
   * that id exists; a project reset also removes a shadowing global managed copy (like skills).
   */
  resetToBuiltin(kind: LibraryKind, name: string, options: LibrarySaveOptions): Promise<void> {
    return this.mutated(() => this.resetLocked(kind, name, options));
  }

  private async resetLocked(kind: LibraryKind, name: string, options: LibrarySaveOptions): Promise<void> {
    const { scope, projectDir } = this.resolveOptions(options);
    if (!isLibraryKind(kind) || !SKILL_NAME_RE.test(name)) throw new LibraryError("bad library entry name");
    if (!await this.hasBuiltin(kind, name)) throw new LibraryError(`no built-in ${kind} "${name}"`, 404);
    const managed = this.rootFor(scope, kind, projectDir);
    if ((await this.readEntryFile(managed, `${name}.json`, kind)).status !== "missing") await this.removeLocked(kind, name, { scope, projectDir });
    if (scope === "project") {
      const global = this.rootFor("global", kind);
      if ((await this.readEntryFile(global, `${name}.json`, kind)).status !== "missing") await this.removeLocked(kind, name, { scope: "global" });
    }
  }
}
