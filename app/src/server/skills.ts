// Skills on disk: Graphview-managed global (<configDir>/skills) and project
// (<projectDir>/.graph/skills) folders, plus read-only ~/.agents/skills,
// <projectDir>/.agents/skills and the read-only built-in folder shipped with the app.
// Per-graph pending proposals live in the runtime state dir.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkSkillInput, formatSkillMd, parseSkillMd, SKILL_NAME_RE,
  type Skill, type SkillInput, type SkillProposal, type SkillScope, type SkillSource, type SkillSummary,
} from "../shared/skills.ts";
import { configDir, projectDataDir } from "./engine/paths.ts";
import { readJson, writeAtomic } from "./fsutil.ts";

/** Bad input to the skills store; `errors` go to the client as {errors}. */
export class SkillError extends Error {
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
  console.warn(`[graphview] ignoring malformed SKILL.md at ${path}: ${errors.join("; ")}`);
}

/** One root of skills on disk. Managed roots refuse symlinks; .agents roots follow them. */
interface SkillRoot {
  base: string;
  source: SkillSource;
  followLinks: boolean;
  /** When set with followLinks, symlink targets must stay inside this directory. */
  confine?: string;
}

/** Built-in skills ship next to this module (app/skills), not relative to the cwd. */
export function defaultBuiltinSkillsDir(): string | undefined {
  const override = process.env.GRAPHVIEW_BUILTIN_SKILLS_DIR;
  if (override !== undefined) return override.trim() === "" ? undefined : resolve(override);
  // Under vitest the shipped skills are disabled unless a test opts in explicitly.
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") return undefined;
  return fileURLToPath(new URL("../../skills/", import.meta.url));
}

/** Where a skill comes from: source roots, in precedence order (highest first). */
type Roots = SkillRoot[];

/**
 * Read one <name>/SKILL.md. Managed folders stay strictly inside the root (no symlinks);
 * .agents folders are user-owned dotfiles and may be symlinked anywhere, except a
 * project .agents root, whose links must stay inside the project.
 */
async function readSkillFile(root: SkillRoot, name: string): Promise<SkillInput | null> {
  if (!SKILL_NAME_RE.test(name)) return null;
  const dir = join(root.base, name);
  const file = join(dir, "SKILL.md");
  try {
    const dirLstat = await lstat(dir);
    if (dirLstat.isSymbolicLink() && !root.followLinks) return null;
    if (!dirLstat.isDirectory() && !root.followLinks) return null;
    const fileLstat = await lstat(file);
    if (fileLstat.isSymbolicLink() && !root.followLinks) return null;
    if (!fileLstat.isFile() && !fileLstat.isSymbolicLink()) return null;
    if (!root.followLinks) {
      const [realBase, realDir, realFile] = await Promise.all([
        realpath(root.base).catch(() => resolve(root.base)), realpath(dir), realpath(file),
      ]);
      if (!isInside(realBase, realDir) || !isInside(realDir, realFile)) return null;
    } else {
      const [realBase, realDir, realFile] = await Promise.all([realpath(root.base), realpath(dir), realpath(file)]);
      // A project .agents root is repository content: follow links only within the project.
      // Compare real paths: the project dir itself may be reached through a symlink.
      if (root.confine) {
        const realConfine = await realpath(root.confine);
        if (!isInside(realConfine, realBase) || !isInside(realConfine, realDir) || !isInside(realConfine, realFile)) return null;
      }
    }
    const text = await readFile(file, "utf8");
    const parsed = parseSkillMd(text, root.source === "agents");
    if (parsed.errors.length) { warnMalformed(file, parsed.errors); return null; }
    const checked = checkSkillInput({ ...parsed.input, name }); // folder name is authoritative
    if (!checked.ok) { warnMalformed(file, checked.errors); return null; }
    return checked.value;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") console.warn(`[graphview] cannot read ${file}: ${(e as Error).message}`);
    return null;
  }
}

const summary = (input: SkillInput, scope: SkillScope, overridesGlobal = false, source: SkillSource = "graphview"): SkillSummary => ({
  name: input.name, description: input.description, default: input.default === true,
  architect: input.architect === true, scope,
  ...(overridesGlobal ? { overridesGlobal: true } : {}),
  source,
});

/** Default global .agents root. Tests set GRAPHVIEW_AGENTS_SKILLS_DIR explicitly; under vitest
 * the default is disabled so a test never reads the developer's real dotfiles. */
export function defaultAgentsGlobalDir(): string | undefined {
  const override = process.env.GRAPHVIEW_AGENTS_SKILLS_DIR;
  if (override !== undefined) return override.trim() === "" ? undefined : resolve(override);
  if (process.env.VITEST === "true") return undefined;
  return join(homedir(), ".agents", "skills");
}

export interface SkillStoreOptions {
  /** Defaults to join(configDir(), "skills"). Tests pass a temp dir. */
  globalDir?: string;
  /** Defaults to ~/.agents/skills (GRAPHVIEW_AGENTS_SKILLS_DIR overrides). Pass "" to disable. */
  agentsGlobalDir?: string | null;
  /** Defaults to app/skills next to this module (GRAPHVIEW_BUILTIN_SKILLS_DIR overrides). Pass "" to disable. */
  builtinDir?: string | null;
}

/** File holding one graph's pending skill proposals (outside the project, next to the database). */
export function skillProposalsPath(projectDir: string, graph: string): string {
  if (!SKILL_NAME_RE.test(graph) && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(graph)) throw new SkillError("bad graph name");
  return join(projectDataDir(projectDir), "graphs", graph, "skill-proposals.json");
}

/** File-backed skills. Reads go straight to disk; each scope is a flat directory of <name>/SKILL.md. */
export class SkillStore {
  readonly globalDir: string;
  readonly agentsGlobalDir: string | undefined;
  readonly builtinDir: string | undefined;

  constructor(globalDirOrOptions?: string | SkillStoreOptions, maybeOptions: SkillStoreOptions = {}) {
    const options: SkillStoreOptions = typeof globalDirOrOptions === "string"
      ? { ...maybeOptions, globalDir: globalDirOrOptions } : globalDirOrOptions ?? {};
    this.globalDir = resolve(options.globalDir ?? join(configDir(), "skills"));
    const agents = options.agentsGlobalDir !== undefined ? options.agentsGlobalDir : defaultAgentsGlobalDir();
    this.agentsGlobalDir = agents ? resolve(agents) : undefined;
    const builtin = options.builtinDir !== undefined ? options.builtinDir : defaultBuiltinSkillsDir();
    this.builtinDir = builtin ? resolve(builtin) : undefined;
  }

  private projectDirRoot(projectDir: string): string {
    if (typeof projectDir !== "string" || projectDir.trim() === "") throw new SkillError("projectDir is required");
    return join(resolve(projectDir), ".graph", "skills");
  }

  /** Roots for a scope, highest precedence first: managed, then .agents, then built-in (global only). */
  private roots(scope: SkillScope, projectDir?: string): Roots {
    if (scope === "global") {
      return [
        { base: this.globalDir, source: "graphview", followLinks: false },
        ...(this.agentsGlobalDir ? [{ base: this.agentsGlobalDir, source: "agents" as const, followLinks: true }] : []),
        ...(this.builtinDir ? [{ base: this.builtinDir, source: "builtin" as const, followLinks: false }] : []),
      ];
    }
    const managed = this.projectDirRoot(projectDir!);
    const project = resolve(projectDir!);
    return [
      { base: managed, source: "graphview", followLinks: false },
      { base: join(project, ".agents", "skills"), source: "agents", followLinks: true, confine: project },
    ];
  }

  private async namesIn(root: SkillRoot): Promise<string[]> {
    try {
      const entries = await readdir(root.base, { withFileTypes: true });
      const out: string[] = [];
      for (const entry of entries) {
        if (!root.followLinks && !entry.isDirectory()) continue;
        if (!SKILL_NAME_RE.test(entry.name)) {
          warnMalformed(join(root.base, entry.name), [`invalid skill folder name "${entry.name}"`]);
          continue;
        }
        out.push(entry.name);
      }
      return out;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return [];
      throw e;
    }
  }

  /** Effective skills of one scope, highest-precedence root first, sorted by name. */
  private async collect(scope: SkillScope, projectDir?: string): Promise<Array<{ skill: SkillInput; source: SkillSource }>> {
    const roots = this.roots(scope, projectDir);
    const byName = new Map<string, { skill: SkillInput; source: SkillSource }>();
    for (const root of roots) {
      for (const name of await this.namesIn(root)) {
        if (byName.has(name)) continue;
        const skill = await readSkillFile(root, name);
        if (skill) byName.set(name, { skill, source: root.source });
      }
    }
    return [...byName.values()].sort((a, b) => a.skill.name.localeCompare(b.skill.name));
  }

  /** Skills from one scope, including their content, sorted by name (effective across sources). */
  async listScope(scope: SkillScope, projectDir?: string): Promise<Skill[]> {
    const entries = await this.collect(scope, projectDir);
    return Promise.all(entries.map(async ({ skill, source }) => ({
      ...summary(skill, scope, false, source),
      ...(source !== "builtin" && await this.hasBuiltin(skill.name) ? { overridesBuiltin: true } : {}),
      content: skill.content,
    })));
  }

  /** Summaries of one scope (no instructions body). */
  async listScopeSummaries(scope: SkillScope, projectDir?: string): Promise<SkillSummary[]> {
    return (await this.listScope(scope, projectDir)).map(({ content: _content, ...s }) => s);
  }

  /** Effective skills (project overrides global), sorted by name. */
  async list(projectDir?: string): Promise<SkillSummary[]> {
    const globals = await this.collect("global");
    const locals = projectDir === undefined ? [] : await this.collect("project", projectDir);
    const globalNames = new Set(globals.map((s) => s.skill.name));
    const byName = new Map<string, SkillSummary>();
    for (const { skill, source } of globals) byName.set(skill.name, summary(skill, "global", false, source));
    for (const { skill, source } of locals) byName.set(skill.name, summary(skill, "project", globalNames.has(skill.name), source));
    for (const s of byName.values()) if (s.source !== "builtin" && await this.hasBuiltin(s.name)) s.overridesBuiltin = true;
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Effective skills with content, sorted by name. */
  async listWithContent(projectDir?: string): Promise<Skill[]> {
    const summaries = await this.list(projectDir);
    const out: Skill[] = [];
    for (const s of summaries) {
      const skill = await this.get(s.name, projectDir);
      if (skill) out.push(skill);
    }
    return out;
  }

  /** One effective skill: project sources first, then global; managed before .agents within a scope. */
  async get(name: string, projectDir?: string): Promise<Skill | undefined> {
    if (!SKILL_NAME_RE.test(name)) return undefined;
    const scopes: Array<{ scope: SkillScope; roots: Roots }> = [];
    if (projectDir !== undefined) scopes.push({ scope: "project", roots: this.roots("project", projectDir) });
    scopes.push({ scope: "global", roots: this.roots("global") });
    let found: { scope: SkillScope; skill: SkillInput; source: SkillSource } | undefined;
    for (const { scope, roots } of scopes) {
      for (const root of roots) {
        const skill = await readSkillFile(root, name);
        if (skill) { found = { scope, skill, source: root.source }; break; }
      }
      if (found) break;
    }
    if (!found) return undefined;
    const overridden = found.scope === "project" && (await this.find("global", name)) != null;
    return {
      ...summary(found.skill, found.scope, overridden, found.source),
      ...(found.source !== "builtin" && await this.hasBuiltin(name) ? { overridesBuiltin: true } : {}),
      content: found.skill.content,
    };
  }

  /** Look up one name in a scope's roots, respecting precedence, with its source. */
  private async findWithSource(scope: SkillScope, name: string, projectDir?: string): Promise<{ skill: SkillInput; source: SkillSource } | null> {
    for (const root of this.roots(scope, projectDir)) {
      const skill = await readSkillFile(root, name);
      if (skill) return { skill, source: root.source };
    }
    return null;
  }

  /** Look up one name in a scope's roots, respecting precedence. */
  private async find(scope: SkillScope, name: string, projectDir?: string): Promise<SkillInput | null> {
    return (await this.findWithSource(scope, name, projectDir))?.skill ?? null;
  }

  /** The effective default skills of a project. Architect skills are never applied to nodes. */
  async defaults(projectDir: string): Promise<Skill[]> {
    const all = await this.listWithContent(projectDir);
    return all.filter((s) => s.default && !s.architect);
  }

  /** Effective Architect-only skills with their full bodies (the Architect loads one with load_skill on demand). */
  async architectSkills(projectDir: string): Promise<Skill[]> {
    return (await this.listWithContent(projectDir)).filter((s) => s.architect);
  }

  /** Whether a built-in skill exists with this name (used by reset/delete safeguards). */
  async hasBuiltin(name: string): Promise<boolean> {
    if (!this.builtinDir || !SKILL_NAME_RE.test(name)) return false;
    return (await readSkillFile({ base: this.builtinDir, source: "builtin", followLinks: false }, name)) !== null;
  }

  /**
   * Resolve node skills by name against a project; duplicates are removed and unknown names are warned once.
   * Use resolveWithUnknown when the caller needs the unknown names for an error message.
   */
  async resolve(names: string[], projectDir: string): Promise<Skill[]> {
    const { skills, unknown } = await this.resolveWithUnknown(names, projectDir);
    if (unknown.length) console.warn(`[graphview] unknown skill ${unknown.map((n) => JSON.stringify(n)).join(", ")}`);
    return skills;
  }

  /** Like resolve(), but returns unknown names instead of only warning about them. */
  async resolveWithUnknown(names: string[], projectDir: string): Promise<{ skills: Skill[]; unknown: string[] }> {
    if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) throw new SkillError("names must be an array of skill names");
    const skills: Skill[] = [];
    const unknown: string[] = [];
    for (const name of names) {
      if (skills.some((s) => s.name === name) || unknown.includes(name)) continue;
      const skill = await this.get(name, projectDir);
      if (skill) skills.push(skill);
      else unknown.push(name);
    }
    return { skills, unknown };
  }

  private managedBase(scope: SkillScope, projectDir?: string): string {
    if (scope !== "global" && scope !== "project") throw new SkillError("scope must be \"global\" or \"project\"");
    return scope === "global" ? this.globalDir : this.projectDirRoot(projectDir!);
  }

  private async write(scope: SkillScope, input: SkillInput, projectDir?: string, overwrite = true): Promise<Skill> {
    const checked = checkSkillInput(input);
    if (!checked.ok) throw new SkillError(checked.errors);
    const skill = checked.value;
    const base = this.managedBase(scope, projectDir);
    const dir = join(base, skill.name);
    const file = join(dir, "SKILL.md");
    // Never replace a file through a symlink (inside or outside the skills directory).
    const existingDir = await lstat(dir).catch(() => null);
    if (existingDir?.isSymbolicLink()) throw new SkillError(`skill directory "${skill.name}" is a symlink`, 409);
    const existingFile = await lstat(file).catch(() => null);
    if (existingFile?.isSymbolicLink()) throw new SkillError(`skill "${skill.name}" is a symlink`, 409);
    if (existingFile && !overwrite) throw new SkillError(`skill "${skill.name}" already exists`, 409);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeAtomic(file, formatSkillMd(skill));
    const global = scope === "global" ? null : await this.find("global", skill.name);
    return {
      ...summary(skill, scope, !!global),
      ...(await this.hasBuiltin(skill.name) ? { overridesBuiltin: true } : {}),
      content: skill.content,
    };
  }

  /** Create or replace a Graphview-managed skill in one scope. A name from .agents becomes a managed copy. */
  async save(scope: SkillScope, input: SkillInput, projectDir?: string): Promise<Skill> {
    return this.write(scope, input, projectDir);
  }

  /** Remove a skill from one scope. Missing skills are a 404; .agents skills are read-only. */
  async remove(scope: SkillScope, name: string, projectDir?: string): Promise<void> {
    const base = this.managedBase(scope, projectDir);
    if (!SKILL_NAME_RE.test(name)) throw new SkillError("bad skill name");
    const dir = join(base, name);
    const st = await lstat(dir).catch(() => null);
    if (st?.isSymbolicLink()) throw new SkillError(`skill "${name}" is a symlink; refusing to remove it`, 409);
    if (!st || !st.isDirectory()) {
      const fromReadonly = await this.findWithSource(scope, name, projectDir);
      if (fromReadonly?.source === "agents") throw new SkillError(`skill "${name}" is managed in .agents/skills; edit it there`, 409);
      if (fromReadonly || await this.hasBuiltin(name)) throw new SkillError(`skill "${name}" is built-in and read-only; edit it to save a managed copy`, 409);
      throw new SkillError(`no such ${scope} skill "${name}"`, 404);
    }
    // Refuse symlinked files or children: rm must never follow one out of the folder.
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new SkillError(`skill "${name}" contains a symlink; refusing to remove it`, 409);
    }
    await rm(dir, { recursive: true, force: true });
  }

  /** Flip the default flag of a skill. For a read-only skill, writes a managed copy in that scope. */
  async setDefault(scope: SkillScope, name: string, value: boolean, projectDir?: string): Promise<Skill> {
    if (typeof value !== "boolean") throw new SkillError("default must be a boolean");
    const current = await this.find(scope, name, projectDir);
    if (!current) throw new SkillError(`no such ${scope} skill "${name}"`, 404);
    if (value && current.architect === true) throw new SkillError("default and architect cannot both be true: an Architect skill is never applied to nodes");
    return this.write(scope, { ...current, default: value }, projectDir);
  }

  /** Flip the architect flag of a skill. For a read-only skill, writes a managed global copy. */
  async setArchitect(scope: SkillScope, name: string, value: boolean, projectDir?: string): Promise<Skill> {
    if (typeof value !== "boolean") throw new SkillError("architect must be a boolean");
    const current = await this.find(scope, name, projectDir);
    if (!current) throw new SkillError(`no such ${scope} skill "${name}"`, 404);
    if (value && current.default === true) throw new SkillError("default and architect cannot both be true: an Architect skill is never applied to nodes");
    // Architect skills are global: they apply to the Architect of every graph, not one project.
    return this.write("global", { ...current, architect: value, default: false }, projectDir);
  }

  /**
   * Remove a Graphview-managed copy so the read-only built-in (or lower-precedence source) shows again.
   * Refuses when no built-in of that name exists, or when the copied name is still managed in another scope.
   */
  async resetToBuiltin(scope: SkillScope, name: string, projectDir?: string): Promise<void> {
    if (!SKILL_NAME_RE.test(name)) throw new SkillError("bad skill name");
    if (!await this.hasBuiltin(name)) throw new SkillError(`no built-in skill "${name}"`, 404);
    const managedDir = join(this.managedBase(scope, projectDir), name);
    if (await lstat(managedDir).then((s) => s.isDirectory(), () => false)) await this.remove(scope, name, projectDir);
    // A global managed copy would still shadow the built-in even after removing a project copy.
    if (scope === "project") {
      const global = await this.findWithSource("global", name);
      if (global?.source === "graphview") await this.remove("global", name);
    }
  }

  // ---- skill proposals ---------------------------------------------------

  private proposalsPath(projectDir: string, graph: string): string {
    return skillProposalsPath(projectDir, graph);
  }

  private async readProposals(path: string): Promise<SkillProposal[]> {
    const raw = await readJson<{ proposals?: unknown }>(path).catch(() => null);
    if (!raw || !Array.isArray(raw.proposals)) return [];
    return raw.proposals.filter((p): p is SkillProposal =>
      !!p && typeof p === "object" && typeof (p as SkillProposal).id === "string" && typeof (p as SkillProposal).skill === "object");
  }

  private async writeProposals(path: string, proposals: SkillProposal[]): Promise<void> {
    if (proposals.length === 0) { await rm(path, { force: true }); return; }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeAtomic(path, `${JSON.stringify({ proposals }, null, 2)}\n`);
  }

  /** Validate and queue an Architect's skill proposal. Updates carry the previous content (including .agents skills). */
  async proposeSkill(projectDir: string, graph: string, scope: SkillScope, input: SkillInput): Promise<SkillProposal> {
    const checked = checkSkillInput(input);
    if (!checked.ok) throw new SkillError(checked.errors);
    this.managedBase(scope, projectDir);
    const previous = await this.find(scope, checked.value.name, projectDir) ?? undefined;
    const proposal: SkillProposal = {
      id: randomUUID(), graph, scope, skill: checked.value,
      kind: previous ? "update" : "create",
      ...(previous ? { previous } : {}),
      createdAt: new Date().toISOString(),
    };
    const path = this.proposalsPath(projectDir, graph);
    await this.writeProposals(path, [...(await this.readProposals(path)).filter((p) => p.skill.name !== proposal.skill.name), proposal]);
    return proposal;
  }

  /** All pending proposals for a graph, oldest first. */
  async listSkillProposals(projectDir: string, graph: string): Promise<SkillProposal[]> {
    return this.readProposals(this.proposalsPath(projectDir, graph));
  }

  /** Save a proposed skill and remove its proposal. Returns the proposal (or undefined when unknown). */
  async approveSkillProposal(projectDir: string, graph: string, id: string): Promise<SkillProposal | undefined> {
    const path = this.proposalsPath(projectDir, graph);
    const all = await this.readProposals(path);
    const proposal = all.find((p) => p.id === id);
    if (!proposal) return undefined;
    await this.save(proposal.scope, proposal.skill, projectDir);
    await this.writeProposals(path, all.filter((p) => p.id !== id));
    return proposal;
  }

  /** Drop a proposal without saving the skill. Returns false when unknown. */
  async rejectSkillProposal(projectDir: string, graph: string, id: string): Promise<boolean> {
    const path = this.proposalsPath(projectDir, graph);
    const all = await this.readProposals(path);
    if (!all.some((p) => p.id === id)) return false;
    await this.writeProposals(path, all.filter((p) => p.id !== id));
    return true;
  }
}
