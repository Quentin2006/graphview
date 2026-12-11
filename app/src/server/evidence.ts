// Browser-verification evidence: screenshots live beside the graph's runtime state, OUTSIDE the repo and the lane,
// so they never enter a lane commit and the agent cannot tamper with them. Metadata stays in run state.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { projectDataDir } from "./engine/paths.ts";
import { GRAPH_NAME_RE } from "./engine/titles.ts";
import { sniffImage, writeBinaryAtomic, type ImageMime } from "./uploads.ts";

/** Evidence ids are uuids; this is the only form any path join accepts. */
export const EVIDENCE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Screenshots are always PNG (the browser capture format), never another image type. */
const EVIDENCE_EXT = "png";

/** <projectDataDir>/graphs/<graph>/evidence: deleted with the graph's state dir. */
export function evidenceDir(projectDir: string, graph: string): string {
  if (!GRAPH_NAME_RE.test(graph)) throw new Error(`bad graph name ${JSON.stringify(graph)}`);
  return join(projectDataDir(projectDir), "graphs", graph, "evidence");
}

export interface StoredEvidence { id: string; mime: ImageMime; bytes: Uint8Array; path: string }

/**
 * Validate the screenshot by magic bytes and store it atomically (dir 0700, file 0600).
 * The caller commits the run-state record only after this resolves, so a record never names a missing file.
 */
export async function writeEvidence(projectDir: string, graph: string, bytes: Uint8Array): Promise<{ id: string; mime: ImageMime; path: string }> {
  const mime = sniffImage(bytes);
  if (mime !== "image/png") throw new Error("evidence must be a PNG screenshot");
  const dir = evidenceDir(projectDir, graph);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  const id = randomUUID();
  const path = join(dir, `${id}.${EVIDENCE_EXT}`);
  await writeBinaryAtomic(path, bytes);
  return { id, mime, path };
}

/** The stored evidence, or null when the id is malformed, unknown or no longer a PNG. */
export async function readEvidence(projectDir: string, graph: string, id: string): Promise<StoredEvidence | null> {
  if (typeof id !== "string" || !EVIDENCE_ID_RE.test(id)) return null;
  const path = join(evidenceDir(projectDir, graph), `${id}.${EVIDENCE_EXT}`);
  try {
    const st = await stat(path);
    if (!st.isFile()) return null;
    const bytes = new Uint8Array(await readFile(path));
    const mime = sniffImage(bytes);
    if (mime !== "image/png") return null;
    return { id, mime, bytes, path };
  } catch {
    return null;
  }
}

/** Unlink the evidence a node's retention just evicted. Ids are validated; anything else is ignored. */
export async function pruneNodeEvidence(projectDir: string, graph: string, evicted: readonly string[]): Promise<string[]> {
  const dir = evidenceDir(projectDir, graph);
  const removed: string[] = [];
  for (const id of evicted) {
    if (!EVIDENCE_ID_RE.test(id)) continue;
    try {
      await unlink(join(dir, `${id}.${EVIDENCE_EXT}`));
      removed.push(id);
    } catch { /* already gone */ }
  }
  return removed;
}

/** Startup sweep: unlink every evidence file no committed record references (crash orphans, never a live capture). */
export async function sweepOrphanEvidence(projectDir: string, graph: string, referenced: ReadonlySet<string>): Promise<string[]> {
  const dir = evidenceDir(projectDir, graph);
  let names: string[];
  try { names = await readdir(dir); } catch { return []; }
  const removed: string[] = [];
  for (const name of names) {
    const suffix = `.${EVIDENCE_EXT}`;
    const id = name.endsWith(suffix) ? name.slice(0, -suffix.length) : "";
    if (!EVIDENCE_ID_RE.test(id) || referenced.has(id)) continue;
    try {
      await unlink(join(dir, name));
      removed.push(id);
    } catch { /* raced with a reader or an eviction */ }
  }
  return removed;
}
