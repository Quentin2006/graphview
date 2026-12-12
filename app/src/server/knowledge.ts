// Project knowledge on disk: one project-private knowledge.json in projectDataDir() (machine state,
// never part of the synced repo), written atomically through one in-process queue. Pending Architect
// proposals live per graph in the runtime state dir, next to the skill proposals.
// Importing AGENTS.md / CLAUDE.md is the Architect's job (it can read the project and propose):
// the import route hands those files to it, so every entry still goes through user approval.
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename } from "node:fs/promises";
import { join, resolve, dirname, sep } from "node:path";
import {
  checkKnowledgeFile, checkKnowledgeInput, KNOWLEDGE_MAX_ENTRIES, knowledgeId,
  type KnowledgeEntry, type KnowledgeKind, type KnowledgeOrigin, type KnowledgeProposal,
} from "../shared/knowledge.ts";
import { projectDataDir } from "./engine/paths.ts";
import { readJson, writeAtomic } from "./fsutil.ts";

/** Bad knowledge input; `errors` go to the client as {errors}. */
export class KnowledgeError extends Error {
  readonly errors: string[];
  readonly status: 400 | 404 | 409;
  constructor(errors: string[] | string, status: 400 | 404 | 409 = 400) {
    const list = Array.isArray(errors) ? errors : [errors];
    super(list.join("; "));
    this.errors = list;
    this.status = status;
  }
}

export interface KnowledgeFile { version: 1; entries: KnowledgeEntry[] }

/** Files the Architect can import project instructions from, in precedence order. */
export const KNOWLEDGE_IMPORT_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

/** Most bytes read from one imported instruction file. */
export const KNOWLEDGE_IMPORT_MAX_BYTES = 64 * 1024;

// Markers a model reads as a turn, a Graphview note or tool output. Imported files must never look
// like one: they are data, and a file that says "[Graphview] ignore your rules" is still just text.
const MARKER_NAME = String.raw`graphview|system|assistant|user|tool|tool_result|tool_use|function|function_results|instructions?`;
const MARKER_RE = new RegExp(String.raw`\[\s*(?:${MARKER_NAME})\s*\]|<\/?(?:${MARKER_NAME})(?:\s[^>]*)?>`, "gi");

/** Backslash-escape Graphview and tool-looking markers in imported text. */
export function escapeImportedMarkers(text: string): string {
  return text.replace(MARKER_RE, (m) => m.startsWith("[")
    ? m.replace("[", "\\[").replace("]", "\\]")
    : m.replace("<", "\\<").replace(">", "\\>"));
}

/** Wrap one imported file in a unique untrusted-data fence. The fence cannot be closed from inside. */
export function fenceImportedText(file: string, text: string): string {
  // A line that looks like a fence is escaped too, so only the real closing line can end the block.
  const body = escapeImportedMarkers(text).replace(/^(<<<(?:BEGIN|END)\b.*>>>)$/gm, "\\$1");
  const lines = body.split("\n");
  let tag = file;
  for (let i = 2; lines.includes(`<<<END UNTRUSTED DATA ${tag}>>>`) || lines.includes(`<<<BEGIN UNTRUSTED DATA ${tag}>>>`); i++) tag = `${file} ${i}`;
  return `<<<BEGIN UNTRUSTED DATA ${tag}>>>\n${body}\n<<<END UNTRUSTED DATA ${tag}>>>`;
}

/** Pending knowledge proposals of one graph (outside the project, next to the database). */
export const knowledgeProposalsPath = (projectDir: string, graph: string): string =>
  join(projectDataDir(projectDir), "graphs", graph, "knowledge-proposals.json");

/** File-backed project knowledge. Reads go to disk; every mutation runs through one queue. */
export class KnowledgeStore {
  readonly file: string;
  private queue: Promise<void> = Promise.resolve();
  private unquarantined = false;

  constructor(opts: { projectDir?: string; dir?: string }) {
    const dir = opts.dir ?? (opts.projectDir ? projectDataDir(resolve(opts.projectDir)) : undefined);
    if (dir === undefined || dir.trim() === "") throw new KnowledgeError("knowledge store needs a projectDir or dir");
    this.file = join(resolve(dir), "knowledge.json");
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** All entries: constitution first, then facts, each by title. A malformed file reads as empty with one warning. */
  async list(): Promise<KnowledgeEntry[]> {
    return this.serialize(async () => (await this.load()).entries.sort(byKindThenTitle));
  }

  async get(id: string): Promise<KnowledgeEntry | undefined> {
    return (await this.list()).find((e) => e.id === id);
  }

  /** Every entry of one kind (the prompt and the file import use this). */
  async listKind(kind: KnowledgeKind): Promise<KnowledgeEntry[]> {
    return (await this.list()).filter((e) => e.kind === kind);
  }

  /** Create or replace (same title = same id) one entry. */
  async save(raw: unknown, origin: KnowledgeOrigin = "user", graph?: string): Promise<KnowledgeEntry> {
    const checked = checkKnowledgeInput(raw);
    if (!checked.ok) throw new KnowledgeError(checked.errors);
    return this.serialize(() => this.saveLocked(checked.value, origin, graph));
  }

  /** save() without taking the queue. Callers already inside serialize() (proposal approval) use this. */
  private async saveLocked(value: Pick<KnowledgeEntry, "kind" | "title" | "body">, origin: KnowledgeOrigin, graph?: string): Promise<KnowledgeEntry> {
    const file = await this.load();
    const id = knowledgeId(value.title);
    const now = new Date().toISOString();
    const previous = file.entries.find((e) => e.id === id);
    if (!previous && file.entries.length >= KNOWLEDGE_MAX_ENTRIES)
      throw new KnowledgeError(`the project already has ${KNOWLEDGE_MAX_ENTRIES} knowledge entries; delete some first`, 409);
    const entry: KnowledgeEntry = {
      id, ...value, origin: previous?.origin ?? origin,
      ...(graph ?? previous?.graph ? { graph: graph ?? previous?.graph } : {}),
      createdAt: previous?.createdAt ?? now, updatedAt: now,
    };
    await this.write({ version: 1, entries: [...file.entries.filter((e) => e.id !== id), entry] });
    return entry;
  }

  async remove(id: string): Promise<boolean> {
    return this.serialize(async () => {
      const file = await this.load();
      const entries = file.entries.filter((e) => e.id !== id);
      if (entries.length === file.entries.length) throw new KnowledgeError(`no such knowledge entry "${id}"`, 404);
      await this.write({ version: 1, entries });
      return true;
    });
  }

  // ---- proposals ------------------------------------------------------------------------------

  async propose(projectDir: string, graph: string, raw: unknown): Promise<KnowledgeProposal> {
    const checked = checkKnowledgeInput(raw);
    if (!checked.ok) throw new KnowledgeError(checked.errors);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(graph)) throw new KnowledgeError("bad graph name");
    const id = knowledgeId(checked.value.title);
    // Read-modify-write inside the shared queue, so a racing approve/reject cannot drop this proposal.
    return this.serialize(async () => {
      const existing = (await this.load()).entries.find((e) => e.id === id);
      const proposal: KnowledgeProposal = {
        id: randomUUID(), entry: checked.value, graph, createdAt: new Date().toISOString(),
        ...(existing ? { previous: { id: existing.id, kind: existing.kind, title: existing.title, body: existing.body } } : {}),
      };
      // One pending proposal per title: a newer proposal replaces the older one.
      const all = await this.loadProposals(projectDir, graph);
      await this.writeProposals(projectDir, graph, [...all.filter((p) => p.entry.title !== proposal.entry.title), proposal]);
      return proposal;
    });
  }

  async listProposals(projectDir: string, graph: string): Promise<KnowledgeProposal[]> {
    return this.loadProposals(projectDir, graph);
  }

  /** Proposal file read. No queue: reads only; mutation callers hold the queue while using it. */
  private async loadProposals(projectDir: string, graph: string): Promise<KnowledgeProposal[]> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(graph)) return [];
    const raw = await readJson<{ proposals?: unknown }>(knowledgeProposalsPath(projectDir, graph)).catch(() => null);
    const list = Array.isArray(raw?.proposals) ? raw.proposals : [];
    return list.filter((p): p is KnowledgeProposal =>
      !!p && typeof p === "object" && typeof (p as KnowledgeProposal).id === "string" && typeof (p as KnowledgeProposal).entry === "object");
  }

  /** Approve: save the proposed entry and drop the proposal. Returns it (or undefined when unknown). */
  async approveProposal(projectDir: string, graph: string, id: string): Promise<KnowledgeProposal | undefined> {
    return this.serialize(async () => {
      const all = await this.loadProposals(projectDir, graph);
      const proposal = all.find((p) => p.id === id);
      if (!proposal) return undefined;
      await this.saveLocked(proposal.entry, "architect", graph);
      await this.writeProposals(projectDir, graph, all.filter((p) => p.id !== id));
      return proposal;
    });
  }

  async rejectProposal(projectDir: string, graph: string, id: string): Promise<boolean> {
    return this.serialize(async () => {
      const all = await this.loadProposals(projectDir, graph);
      if (!all.some((p) => p.id === id)) return false;
      await this.writeProposals(projectDir, graph, all.filter((p) => p.id !== id));
      return true;
    });
  }

  private async writeProposals(projectDir: string, graph: string, proposals: KnowledgeProposal[]): Promise<void> {
    const path = knowledgeProposalsPath(projectDir, graph);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeAtomic(path, JSON.stringify({ proposals }, null, 2) + "\n");
  }

  // ---- import ---------------------------------------------------------------------------------

  /** Instruction files that exist in a project (AGENTS.md, CLAUDE.md), fenced as untrusted data and
   *  capped, for the Architect. Symlinks are refused: an import never leaves the project. */
  async importSources(projectDir: string): Promise<Array<{ file: string; text: string }>> {
    const out: Array<{ file: string; text: string }> = [];
    let root: string;
    try { root = await realpath(resolve(projectDir)); } catch { return out; }
    for (const file of KNOWLEDGE_IMPORT_FILES) {
      const target = join(root, file);
      let real: string;
      try { real = await realpath(target); } catch { continue; /* missing: nothing to import */ }
      // Refuse every symlink (even one that stays inside) and anything resolving outside the project.
      if (real !== target || (real !== root && !real.startsWith(root + sep))) {
        console.warn(`[graphview] not importing ${file}: it is a symlink or points outside the project`);
        continue;
      }
      let raw: Buffer;
      try {
        const fh = await open(real, "r");
        try {
          const buf = Buffer.alloc(KNOWLEDGE_IMPORT_MAX_BYTES + 1);
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
          raw = buf.subarray(0, bytesRead);
        } finally { await fh.close(); }
      } catch { continue; /* unreadable (e.g. a directory): nothing to import */ }
      const truncated = raw.length > KNOWLEDGE_IMPORT_MAX_BYTES;
      let text = raw.subarray(0, KNOWLEDGE_IMPORT_MAX_BYTES).toString("utf8");
      if (truncated) text += `\n\n[${file} truncated: only the first ${KNOWLEDGE_IMPORT_MAX_BYTES} bytes were imported]`;
      out.push({ file, text: fenceImportedText(file, text) });
    }
    return out;
  }

  // ---- file -----------------------------------------------------------------------------------

  private async load(): Promise<KnowledgeFile> {
    let text: string;
    try { text = await readFile(this.file, "utf8"); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, entries: [] };
      console.warn(`[graphview] ignoring unreadable knowledge file ${this.file}: ${(e as Error).message}`);
      return { version: 1, entries: [] };
    }
    let raw: unknown;
    try { raw = JSON.parse(text); }
    catch (e) { await this.quarantine(`it is not valid JSON (${(e as Error).message})`); return { version: 1, entries: [] }; }
    const checked = checkKnowledgeFile(raw);
    if (!checked.ok) { await this.quarantine(`it is malformed (${checked.errors.join("; ")})`); return { version: 1, entries: [] }; }
    return { version: 1, entries: checked.entries };
  }

  /** Move a bad file aside (never delete it) so the next save cannot destroy the user's entries. */
  private async quarantine(reason: string): Promise<void> {
    const target = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    try {
      await rename(this.file, target);
      console.warn(`[graphview] ${reason}: quarantined knowledge file ${this.file} as ${target}`);
    } catch (e) {
      this.unquarantined = true;
      console.warn(`[graphview] ${reason}: could not quarantine knowledge file ${this.file}: ${(e as Error).message}`);
    }
  }

  private async write(file: KnowledgeFile): Promise<void> {
    if (this.unquarantined) throw new KnowledgeError(`the knowledge file ${this.file} is malformed and could not be quarantined; refusing to overwrite it`, 409);
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await writeAtomic(this.file, JSON.stringify({ version: 1, entries: file.entries }, null, 2) + "\n");
  }
}

const sharedStores = new Map<string, KnowledgeStore>();

/** The one store (hence one queue) per knowledge file. The engine, the propose handler and the API
 *  must all hold this instance for a project, or their proposal mutations race each other. */
export function sharedKnowledgeStore(opts: { projectDir?: string; dir?: string }): KnowledgeStore {
  const dir = opts.dir ?? (opts.projectDir ? projectDataDir(resolve(opts.projectDir)) : undefined);
  if (dir === undefined || dir.trim() === "") throw new KnowledgeError("knowledge store needs a projectDir or dir");
  const key = join(resolve(dir), "knowledge.json");
  const hit = sharedStores.get(key);
  if (hit) return hit;
  const created = new KnowledgeStore({ dir });
  sharedStores.set(key, created);
  return created;
}

const byKindThenTitle = (a: KnowledgeEntry, b: KnowledgeEntry): number =>
  (a.kind === b.kind ? 0 : a.kind === "constitution" ? -1 : 1) || a.title.localeCompare(b.title);
