// Shared (browser + server) types and pure helpers for the graph library:
// reusable templates (whole graphs) and parts (subgraph fragments with entries/exits).
// Storage/API live in server/library.ts; this file only validates the envelope.
import { SKILL_MAX_DESCRIPTION, SKILL_NAME_RE } from "./skills.ts";
import type { Graph, GraphEdge, GraphNode, SubgraphExit } from "./types.ts";

export type LibraryKind = "template" | "part";
export type LibraryScope = "global" | "project";
/** "graphview" for managed (user-saved) entries, "builtin" for shipped seeds. */
export type LibrarySource = "graphview" | "builtin";

export const LIBRARY_MAX_TITLE = 120;
export const LIBRARY_MAX_DESCRIPTION = SKILL_MAX_DESCRIPTION;
export const LIBRARY_MAX_NODES = 50;
/** Serialized entry size cap, bytes (256 KB). */
export const LIBRARY_MAX_BYTES = 256 * 1024;

/** A part exit is the same shape as a subgraph exit (kept as an alias to avoid a types→library cycle). */
export type PartExit = SubgraphExit;

/** Who saved an entry. Absent origin (entries saved before this field existed) is treated as user-authored. */
export interface LibraryOrigin {
  by: "architect" | "user";
  /** Current graph name the Architect saved it from. */
  graph?: string;
  /** ISO timestamp of the save. */
  at?: string;
  reasoning?: string;
}

export interface TemplateEntry {
  kind: "template";
  name: string;
  title: string;
  description: string;
  version: number;
  origin?: LibraryOrigin;
  /** Stored graph; its `name` is a placeholder (renamed to the entry name when validated/instantiated). */
  graph: Graph;
}

export interface PartEntry {
  kind: "part";
  name: string;
  title: string;
  description: string;
  version: number;
  origin?: LibraryOrigin;
  nodes: GraphNode[];
  edges: GraphEdge[];
  entries: string[];
  exits: PartExit[];
}

export type LibraryEntry = TemplateEntry | PartEntry;

/** An entry as stored/returned, without its graph/nodes payload. `id` is `<kind>:<name>`. */
export interface LibrarySummary {
  kind: LibraryKind;
  name: string;
  id: string;
  title: string;
  description: string;
  version: number;
  scope: LibraryScope;
  source: LibrarySource;
  /** True when a project entry replaces a global entry of the same id. */
  overridesGlobal?: boolean;
  /** True when a managed entry hides a built-in entry of the same id. */
  overridesBuiltin?: boolean;
  origin?: LibraryOrigin;
}

export type LibraryEntryWithMeta = LibraryEntry & {
  id: string;
  scope: LibraryScope;
  source: LibrarySource;
  overridesGlobal?: boolean;
  overridesBuiltin?: boolean;
};

export const libraryId = (kind: LibraryKind, name: string): string => `${kind}:${name}`;

export const isLibraryKind = (v: unknown): v is LibraryKind => v === "template" || v === "part";

/** Parse `<kind>:<name>`, or null when malformed. */
export function parseLibraryId(id: unknown): { kind: LibraryKind; name: string } | null {
  if (typeof id !== "string") return null;
  const i = id.indexOf(":");
  if (i <= 0) return null;
  const kind = id.slice(0, i), name = id.slice(i + 1);
  return isLibraryKind(kind) && SKILL_NAME_RE.test(name) ? { kind, name } : null;
}

export function librarySummary(
  entry: LibraryEntry, scope: LibraryScope, source: LibrarySource,
  flags: { overridesGlobal?: boolean; overridesBuiltin?: boolean } = {},
): LibrarySummary {
  return {
    kind: entry.kind, name: entry.name, id: libraryId(entry.kind, entry.name),
    title: entry.title, description: entry.description, version: entry.version, scope, source,
    ...(flags.overridesGlobal ? { overridesGlobal: true } : {}),
    ...(flags.overridesBuiltin ? { overridesBuiltin: true } : {}),
    ...(entry.origin ? { origin: entry.origin } : {}),
  };
}

export type LibraryEntryCheck = { ok: true; value: LibraryEntry } | { ok: false; errors: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const byteLength = (s: string): number => new TextEncoder().encode(s).length;

/**
 * Validate the envelope of a library entry (name/title/description/version, size and node caps).
 * Deep graph validation is the store's job: templates go through validateGraph, parts through
 * checkShape + validatePart (see server/library.ts), so this stays cheap enough for listings.
 */
export function checkLibraryEntry(raw: unknown): LibraryEntryCheck {
  if (!isRecord(raw)) return { ok: false, errors: ["entry must be an object"] };
  const errors: string[] = [];
  try {
    if (byteLength(JSON.stringify(raw)) > LIBRARY_MAX_BYTES) errors.push(`entry must be at most ${LIBRARY_MAX_BYTES} bytes serialized`);
  } catch { errors.push("entry must be JSON-serializable"); }
  const kind = raw.kind;
  if (!isLibraryKind(kind)) errors.push('kind must be "template" or "part"');
  const name = raw.name;
  if (typeof name !== "string" || !SKILL_NAME_RE.test(name)) errors.push("name must match ^[a-z0-9][a-z0-9-]{0,63}$");
  const title = raw.title;
  if (typeof title !== "string" || title.trim() === "") errors.push("title must be a non-empty string");
  else if (title.length > LIBRARY_MAX_TITLE) errors.push(`title must be at most ${LIBRARY_MAX_TITLE} characters`);
  const description = raw.description;
  if (typeof description !== "string" || description.trim() === "") errors.push("description must be a non-empty string");
  else {
    if (description.includes("\n") || description.includes("\r")) errors.push("description must be a single line");
    if (description.length > LIBRARY_MAX_DESCRIPTION) errors.push(`description must be at most ${LIBRARY_MAX_DESCRIPTION} characters`);
  }
  const version = raw.version;
  if (!Number.isInteger(version) || (version as number) < 1) errors.push("version must be a positive integer");
  let origin: LibraryOrigin | undefined;
  if (raw.origin !== undefined) {
    const o = raw.origin;
    if (!isRecord(o) || (o.by !== "architect" && o.by !== "user")
      || ["graph", "at", "reasoning"].some((k) => o[k] !== undefined && typeof o[k] !== "string")) {
      errors.push('origin must be { by: "architect" | "user", graph?, at?, reasoning? }');
    } else {
      origin = {
        by: o.by as LibraryOrigin["by"],
        ...(typeof o.graph === "string" ? { graph: o.graph } : {}),
        ...(typeof o.at === "string" ? { at: o.at } : {}),
        ...(typeof o.reasoning === "string" ? { reasoning: o.reasoning } : {}),
      };
    }
  }
  if (!isLibraryKind(kind) || errors.length) return { ok: false, errors };

  if (kind === "template") {
    const graph = raw.graph;
    if (!isRecord(graph)) errors.push("graph must be an object");
    else if (!Array.isArray(graph.nodes)) errors.push("graph.nodes must be an array");
    else if (graph.nodes.length > LIBRARY_MAX_NODES) errors.push(`graph must have at most ${LIBRARY_MAX_NODES} nodes`);
    if (errors.length) return { ok: false, errors };
    return { ok: true, value: { kind, name: name as string, title: title as string, description: description as string, version: version as number, ...(origin ? { origin } : {}), graph: graph as unknown as Graph } };
  }

  const nodes = raw.nodes, edges = raw.edges, entries = raw.entries, exits = raw.exits;
  if (!Array.isArray(nodes)) errors.push("nodes must be an array");
  else if (nodes.length > LIBRARY_MAX_NODES) errors.push(`part must have at most ${LIBRARY_MAX_NODES} nodes`);
  if (!Array.isArray(edges)) errors.push("edges must be an array");
  if (!Array.isArray(entries) || entries.some((e) => typeof e !== "string")) errors.push("entries must be an array of node ids");
  if (!Array.isArray(exits) || exits.some((e) => !isRecord(e) || typeof e.node !== "string" || e.node === "" || (e.route !== undefined && typeof e.route !== "string")))
    errors.push("exits must be an array of { node, route? } objects");
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: {
    kind, name: name as string, title: title as string, description: description as string, version: version as number,
    ...(origin ? { origin } : {}),
    nodes: nodes as GraphNode[], edges: edges as GraphEdge[], entries: entries as string[],
    exits: (exits as Array<{ node: string; route?: string }>).map((e) => ({ node: e.node, ...(e.route !== undefined ? { route: e.route } : {}) })),
  } };
}
