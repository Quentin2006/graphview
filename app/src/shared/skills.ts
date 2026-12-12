// Shared (browser + server) types and pure helpers for graph skills. No file I/O here.
// A skill is a folder containing SKILL.md: YAML-ish frontmatter plus markdown instructions.

/** Where a skill is stored. Project skills override global skills with the same name. */
export type SkillScope = "global" | "project";

/** Where a skill's instructions come from. Built-in skills ship with the app. */
export type SkillSource = "graphview" | "agents" | "builtin";

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Instructions body limit, bytes (64 KB). */
export const SKILL_MAX_BODY_BYTES = 64 * 1024;
export const SKILL_MAX_DESCRIPTION = 300;

export interface SkillInput {
  name: string;
  /** One line, at most 300 characters. */
  description: string;
  /** Applied to every agent and join node of every graph. Default false. */
  default?: boolean;
  /** Listed in the Architect's prompt and loaded on demand with load_skill. Default false; mutually exclusive with default. */
  architect?: boolean;
  /** Markdown instructions. */
  content: string;
}

/** A skill as stored/returned, without the instructions body. */
export interface SkillSummary {
  name: string;
  description: string;
  default: boolean;
  /** Architect-only skill: listed in the Architect's prompt, never applied to nodes. Default false. */
  architect?: boolean;
  scope: SkillScope;
  /** True when a project skill replaces a global skill of the same name. */
  overridesGlobal?: boolean;
  /** True when a managed/read-only copy hides a built-in skill of the same name. */
  overridesBuiltin?: boolean;
  /** "agents" for read-only skills from .agents/skills, "builtin" for shipped skills; managed skills use "graphview". */
  source?: SkillSource;
}

export interface Skill extends SkillSummary {
  /** Markdown instructions. */
  content: string;
}

/** A skill awaiting the user's approval, stored per graph in the runtime state dir. */
export interface SkillProposal {
  id: string;
  graph: string;
  scope: SkillScope;
  skill: SkillInput;
  kind: "create" | "update";
  /** The previous content in that scope, for updates. */
  previous?: SkillInput;
  createdAt: string;
}

export type SkillCheck = { ok: true; value: SkillInput } | { ok: false; errors: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const byteLength = (s: string): number => new TextEncoder().encode(s).length;

/** Validate a SkillInput from an API body or a parsed SKILL.md. */
export function checkSkillInput(raw: unknown): SkillCheck {
  if (!isRecord(raw)) return { ok: false, errors: ["skill must be an object"] };
  const errors: string[] = [];
  const name = raw.name;
  if (typeof name !== "string" || !SKILL_NAME_RE.test(name)) {
    errors.push("name must match ^[a-z0-9][a-z0-9-]{0,63}$");
  }
  const description = raw.description;
  if (typeof description !== "string" || description.trim() === "") {
    errors.push("description must be a non-empty string");
  } else {
    if (description.includes("\n") || description.includes("\r")) errors.push("description must be a single line");
    if (description.length > SKILL_MAX_DESCRIPTION) errors.push(`description must be at most ${SKILL_MAX_DESCRIPTION} characters`);
  }
  if (raw.default !== undefined && typeof raw.default !== "boolean") errors.push("default must be a boolean");
  if (raw.architect !== undefined && typeof raw.architect !== "boolean") errors.push("architect must be a boolean");
  if (raw.default === true && raw.architect === true) errors.push("default and architect cannot both be true: an Architect skill is never applied to nodes");
  const content = raw.content;
  if (typeof content !== "string") errors.push("content must be a string");
  else if (byteLength(content) > SKILL_MAX_BODY_BYTES) errors.push(`content must be at most ${SKILL_MAX_BODY_BYTES} bytes`);
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: {
    name: name as string,
    description: description as string,
    ...(raw.default !== undefined ? { default: raw.default as boolean } : {}),
    ...(raw.architect !== undefined ? { architect: raw.architect as boolean } : {}),
    content: content as string,
  } };
}

// ---- tiny tolerant frontmatter -------------------------------------------
/** Strip one layer of quotes from a YAML-ish scalar, and resolve the usual escapes. */
function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\nrt])/g, (_m, c: string) =>
      c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c);
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

/** Quote a scalar when a bare YAML value would change its meaning. */
function quote(value: string): string {
  if (value === "" || /^[\s'">!&*?|@`{}\[\],#-]/.test(value) || /[\s:#]/.test(value) ||
      /^-+$/.test(value) || /^(true|false|null|~|yes|no|on|off)$/i.test(value) ||
      /^[\d.]+$/.test(value) || /["\n\r\\]/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

export type ParsedSkillMd = { input: SkillInput; errors: string[] };

/** Fold a YAML block scalar (`>` or `|`, with optional chomping indicator) into one line. */
function foldBlockScalar(lines: string[], start: number, end: number): { value: string; next: number } {
  const indicator = lines[start]!.trim();
  const folded = indicator.startsWith("|");
  const parts: string[] = [];
  let i = start + 1;
  let indent = -1;
  for (; i < end; i++) {
    const line = lines[i]!;
    if (line.trim() === "") { parts.push(""); continue; }
    const spaces = /^ */.exec(line)![0].length;
    if (indent === -1) indent = spaces;
    if (spaces < indent) break;
    parts.push(line.slice(indent));
  }
  const value = folded ? parts.join("\n") : parts.join(" ").replace(/ +/g, " ").trim();
  return { value: unquote(value), next: i };
}

/**
 * Parse SKILL.md: `---` on its own line opens and closes the frontmatter.
 * Unknown keys are ignored; scalar values and YAML block scalars are supported.
 * `relaxed` (used for skills from .agents/skills) collapses whitespace in
 * descriptions and truncates over-long ones instead of rejecting the skill.
 * Missing/invalid required fields are returned as errors.
 */
export function parseSkillMd(text: string, relaxed = false): ParsedSkillMd {
  const lines = text.split(/\r?\n/);
  const values: Record<string, unknown> = {};
  let body = text;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
    if (end > 0) {
      for (let i = 1; i < end; i++) {
        const line = lines[i]!;
        const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
        if (!m) continue;
        const raw = m[2]!.trim();
        if (/^[|>][-+]?$/.test(raw)) {
          const block = foldBlockScalar(lines, i, end);
          values[m[1]!] = block.value;
          i = block.next - 1;
        } else if (raw === "true" || raw === "false") values[m[1]!] = raw === "true";
        else values[m[1]!] = unquote(raw);
      }
      body = lines.slice(end + 1).join("\n").replace(/^\n/, "");
    }
  }
  if (relaxed && typeof values.description === "string") {
    const desc = values.description.replace(/\s+/g, " ").trim();
    values.description = desc.length > SKILL_MAX_DESCRIPTION ? `${desc.slice(0, SKILL_MAX_DESCRIPTION - 1).trimEnd()}…` : desc;
  }
  const checked = checkSkillInput({
    name: values.name, description: values.description,
    ...(values.default !== undefined ? { default: values.default } : {}),
    ...(values.architect !== undefined ? { architect: values.architect } : {}),
    content: body,
  });
  return checked.ok ? { input: checked.value, errors: [] } : { input: { name: "", description: "", content: "" }, errors: checked.errors };
}

/** Serialize a skill to SKILL.md (frontmatter plus body), with values quoted when needed. */
export function formatSkillMd(input: SkillInput): string {
  const checked = checkSkillInput(input);
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  const s = checked.value;
  return [
    "---",
    `name: ${quote(s.name)}`,
    `description: ${quote(s.description)}`,
    `default: ${s.default === true}`,
    `architect: ${s.architect === true}`,
    "---",
  ].join("\n") + "\n" + s.content;
}

/**
 * Distinct known skill names written as `@name` in a text. A word boundary is required before `@`;
 * the name ends at the first character outside [a-z0-9-].
 */
export function findSkillMentions(text: string, known: string[]): string[] {
  const names = new Set(known.filter((n) => SKILL_NAME_RE.test(n)));
  const found: string[] = [];
  const re = /(^|[^A-Za-z0-9_])@([a-z0-9][a-z0-9-]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = m[2]!;
    if (names.has(name) && !found.includes(name)) found.push(name);
  }
  return found;
}
