// Per-graph revision history in the project data dir (<dataRoot>/<projectId>/graphs/<name>/revisions.json),
// next to architect.json/proposal.json. Bounded (last 100) and written atomically via writeAtomic.
// History is append-only: restore writes graph.json plus a NEW revision, never rewrites old ones.
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { canonical, readJson, writeAtomic } from "./fsutil.ts";
import { projectDataDir } from "./engine/paths.ts";
import { MAX_GRAPH_REVISIONS, type GraphRevision, type GraphRevisionMeta, type GraphRevisionPin, type GraphRevisionSource } from "../shared/graph-revisions.ts";
import type { Graph } from "../shared/types.ts";

export const graphHash = (graph: Graph): string => createHash("sha256").update(canonical(graph)).digest("hex");

const revisionsPath = (projectDir: string, name: string) => join(projectDataDir(projectDir), "graphs", name, "revisions.json");

interface RevisionFile { revisions: GraphRevision[] }

async function readFile_(projectDir: string, name: string): Promise<GraphRevision[]> {
  const raw = await readJson<RevisionFile>(revisionsPath(projectDir, name)).catch(() => null);
  if (!raw || !Array.isArray(raw.revisions)) return [];
  return raw.revisions.filter((r) => r && typeof r.hash === "string" && r.graph && typeof r.graph === "object");
}

/** All kept revisions, oldest first. A missing/corrupt file reads as empty (backfilled on next save/list). */
export const listGraphRevisions = (projectDir: string, name: string): Promise<GraphRevision[]> => readFile_(projectDir, name);

export const revisionMeta = ({ graph: _graph, ...meta }: GraphRevision): GraphRevisionMeta => meta;

export async function getGraphRevision(projectDir: string, name: string, id: string): Promise<GraphRevision | null> {
  return (await readFile_(projectDir, name)).find((r) => r.id === id || r.hash === id) ?? null;
}

/**
 * Append a revision for a graph just written to graph.json. No-op (same content as the latest)
 * returns the latest revision. Assumes the caller holds the per-graph lock, like other graph.json writers.
 */
export async function recordGraphRevision(
  projectDir: string, name: string, graph: Graph, source: GraphRevisionSource,
  opts: { restoredFrom?: string; at?: string } = {},
): Promise<GraphRevision> {
  const hash = graphHash(graph);
  const revisions = await readFile_(projectDir, name);
  const latest = revisions.at(-1);
  if (latest?.hash === hash && !opts.restoredFrom) return latest;
  const revision: GraphRevision = {
    id: hash, hash, version: graph.version ?? 0, at: opts.at ?? new Date().toISOString(), source,
    ...(opts.restoredFrom ? { restoredFrom: opts.restoredFrom } : {}), graph,
  };
  const next = [...revisions, revision].slice(-MAX_GRAPH_REVISIONS);
  await mkdir(join(projectDataDir(projectDir), "graphs", name), { recursive: true, mode: 0o700 });
  await writeAtomic(revisionsPath(projectDir, name), JSON.stringify({ revisions: next }, null, 2) + "\n");
  return revision;
}

/** The current graph as a revision, appending one when history does not end with it (pre-B13 graphs, hand edits, a crash between graph.json and history). */
export async function ensureGraphRevision(projectDir: string, name: string, graph: Graph, source: GraphRevisionSource = "user"): Promise<GraphRevision> {
  return recordGraphRevision(projectDir, name, graph, source);
}

export const pinForRevision = (rev: GraphRevision): GraphRevisionPin => ({
  hash: rev.hash, revisionId: rev.id, version: rev.version, at: rev.at,
});
