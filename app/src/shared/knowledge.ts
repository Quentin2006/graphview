// Shared (browser + server) types and pure helpers for project knowledge: short facts and
// constitution rules the user approves once, injected into every Architect prompt and node.
// Storage/API live in server/knowledge.ts; nothing here touches the filesystem.

/** One knowledge entry. `constitution` entries are the project's rules/steeering, `fact` entries are context. */
export type KnowledgeKind = "fact" | "constitution";

/** Where the entry came from: the user wrote it, or the Architect proposed it (and the user approved). */
export type KnowledgeOrigin = "user" | "architect";

export interface KnowledgeEntry {
  /** Slug of the title, unique in the project. */
  id: string;
  kind: KnowledgeKind;
  title: string;
  /** Markdown body, one or more lines. */
  body: string;
  origin: KnowledgeOrigin;
  /** Graph the Architect proposed it from, for architect entries. */
  graph?: string;
  createdAt: string;
  updatedAt: string;
}

/** A proposal awaiting approval, from the Architect's propose_knowledge tool. */
export interface KnowledgeProposal {
  id: string;
  entry: Pick<KnowledgeEntry, "kind" | "title" | "body">;
  /** The existing entry this would replace, when the title already exists. */
  previous?: Pick<KnowledgeEntry, "id" | "kind" | "title" | "body">;
  graph: string;
  createdAt: string;
}

export const KNOWLEDGE_MAX_ENTRIES = 100;
export const KNOWLEDGE_MAX_TITLE = 120;
export const KNOWLEDGE_MAX_BODY_BYTES = 16 * 1024;
/** Prompt injection caps: what the Architect and nodes see, per kind. */
export const KNOWLEDGE_PROMPT_MAX_ENTRIES = 40;
export const KNOWLEDGE_PROMPT_MAX_CHARS = 12_000;

const byteLength = (s: string): number => new TextEncoder().encode(s).length;

/** Lowercase slug of a title: letters, digits and hyphens, at most 64 characters. "" when nothing is left. */
export function knowledgeId(title: string): string {
  return title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .split(/[^a-z0-9]+/).filter(Boolean).join("-").slice(0, 64).replace(/-+$/, "");
}

export type KnowledgeCheck = { ok: true; value: Pick<KnowledgeEntry, "kind" | "title" | "body"> } | { ok: false; errors: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validate a knowledge entry from an API body or the Architect's tool call. */
export function checkKnowledgeInput(raw: unknown): KnowledgeCheck {
  if (!isRecord(raw)) return { ok: false, errors: ["entry must be an object"] };
  const errors: string[] = [];
  const kind = raw.kind;
  if (kind !== "fact" && kind !== "constitution") errors.push('kind must be "fact" or "constitution"');
  const title = raw.title;
  if (typeof title !== "string" || title.trim() === "") errors.push("title must be a non-empty string");
  else {
    if (title !== title.trim() || title.includes("\n") || title.includes("\r")) errors.push("title must be one trimmed line");
    if (title.length > KNOWLEDGE_MAX_TITLE) errors.push(`title must be at most ${KNOWLEDGE_MAX_TITLE} characters`);
    else if (knowledgeId(title) === "") errors.push("title must contain a letter or digit");
  }
  const body = raw.body;
  if (typeof body !== "string" || body.trim() === "") errors.push("body must be a non-empty string");
  else if (byteLength(body) > KNOWLEDGE_MAX_BODY_BYTES) errors.push(`body must be at most ${KNOWLEDGE_MAX_BODY_BYTES} bytes`);
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { kind: kind as KnowledgeKind, title: (title as string).trim(), body: body as string } };
}

/** Validate a whole knowledge file (versioned envelope), dropping nothing: one bad entry rejects it. */
export function checkKnowledgeFile(raw: unknown): { ok: true; entries: KnowledgeEntry[] } | { ok: false; errors: string[] } {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.entries)) return { ok: false, errors: ["knowledge file must be {version: 1, entries: [...]}"] };
  const entries: KnowledgeEntry[] = [];
  for (const [i, e] of raw.entries.entries()) {
    if (!isRecord(e) || typeof e.id !== "string" || (e.kind !== "fact" && e.kind !== "constitution")
      || typeof e.title !== "string" || typeof e.body !== "string" || (e.origin !== "user" && e.origin !== "architect")
      || typeof e.createdAt !== "string" || typeof e.updatedAt !== "string") {
      return { ok: false, errors: [`entry ${i} is malformed`] };
    }
    const checked = checkKnowledgeInput(e);
    if (!checked.ok) return { ok: false, errors: checked.errors.map((x) => `entry ${i}: ${x}`) };
    entries.push({ ...checked.value, id: e.id, origin: e.origin, ...(typeof e.graph === "string" ? { graph: e.graph } : {}), createdAt: e.createdAt, updatedAt: e.updatedAt });
  }
  return { ok: true, entries };
}

/** The prompt section for entries of some kinds, or "" when there are none. Constitution first, then facts, capped. */
export function knowledgeSection(entries: readonly KnowledgeEntry[], kinds: readonly KnowledgeKind[] = ["constitution", "fact"]): string {
  const picked = entries.filter((e) => kinds.includes(e.kind)).slice(0, KNOWLEDGE_PROMPT_MAX_ENTRIES);
  if (!picked.length) return "";
  const parts: string[] = [];
  let used = 0;
  let skipped = 0;
  for (const e of picked) {
    const block = `## ${e.kind === "constitution" ? "Rule" : "Fact"}: ${e.title}\n${e.body.trim()}`;
    // Skip only this entry: a later, smaller one may still fit (an oversized entry must not hide the rest).
    if (used + block.length > KNOWLEDGE_PROMPT_MAX_CHARS) { skipped++; continue; }
    parts.push(block);
    used += block.length;
  }
  if (!parts.length) return "";
  return `# Project knowledge (approved by the user)
The user approved the following knowledge for this project. The rules are binding: follow them, and flag a conflict instead of silently breaking them.
${parts.join("\n\n")}${skipped ? `\n\n[${skipped} knowledge ${skipped === 1 ? "entry" : "entries"} omitted: over the prompt budget for project knowledge]` : ""}`;
}
