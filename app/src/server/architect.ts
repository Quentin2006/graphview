// The Architect's durable side: its conversation id per graph, the pending proposal, and applying it.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { canonical, readJson, writeAtomic } from "./fsutil.ts";
import { validateGraph } from "../shared/validate.ts";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { Engine, ProposeResult } from "./engine/engine.ts";
import { projectDataDir } from "./engine/paths.ts";
import { formatModel, type ModelRef } from "./engine/settings.ts";

export interface ArchitectMeta {
  conversationId: number;
  goal: string;
  /** provider/modelId, so the header can show the model before graph.json exists. */
  model: string;
}

/** What the proposal was built on: approving is refused if graph.json no longer matches. */
export interface ProposalBase {
  version: number;
  /** sha256 of graph.json at propose time, or null when no graph.json existed yet. */
  hash: string | null;
}

export interface Proposal {
  graph: Graph;
  /** Human lines: added / changed / removed nodes (and edges). */
  diff: string[];
  createdAt: string;
  base: ProposalBase;
  /** Computed at read time from live run state: consumers that would go stale if applied. */
  stale?: string[];
  rerun?: string[];
}

const graphDir = (projectDir: string, name: string) => join(projectDir, ".graph", name);
const graphJsonPath = (projectDir: string, name: string) => join(graphDir(projectDir, name), "graph.json");
// Runtime state (architect.json, proposal.json) lives OUTSIDE the project, next to the SQLite database,
// under the same per-project data dir — the project holds only .graph/<name>/graph.json.
const stateGraphDir = (projectDir: string, name: string) => join(projectDataDir(projectDir), "graphs", name);
const metaPath = (projectDir: string, name: string) => join(stateGraphDir(projectDir, name), "architect.json");
const proposalPath = (projectDir: string, name: string) => join(stateGraphDir(projectDir, name), "proposal.json");

export const readArchitect = (projectDir: string, name: string) => readJson<ArchitectMeta>(metaPath(projectDir, name));
export const readProposal = (projectDir: string, name: string) => readJson<Proposal>(proposalPath(projectDir, name));

export async function writeArchitect(projectDir: string, name: string, meta: ArchitectMeta): Promise<void> {
  await mkdir(stateGraphDir(projectDir, name), { recursive: true, mode: 0o700 });
  await writeAtomic(metaPath(projectDir, name), JSON.stringify(meta, null, 2) + "\n");
}

/** Every graph that has an Architect, as [name, meta], derived from the data dir (drafts included). */
export async function listArchitects(projectDir: string): Promise<Array<[string, ArchitectMeta]>> {
  let names: string[] = [];
  try {
    names = (await readdir(join(projectDataDir(projectDir), "graphs"), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const out: Array<[string, ArchitectMeta]> = [];
  for (const name of names) {
    const meta = await readArchitect(projectDir, name).catch(() => null);
    if (meta && typeof meta.conversationId === "number") out.push([name, meta]);
  }
  return out;
}

// ---- diff -----------------------------------------------------------------
function nodeChanged(a: GraphNode, b: GraphNode): string[] {
  const out: string[] = [];
  if (a.title !== b.title) out.push("title");
  if (a.prompt !== b.prompt) out.push("prompt");
  if (a.checkpoint !== b.checkpoint) out.push("checkpoint");
  if (canonical(a.input) !== canonical(b.input)) out.push("input");
  if (canonical(a.output) !== canonical(b.output)) out.push("output");
  if (a.model !== b.model) out.push("model");
  return out;
}

export function diffGraphs(oldGraph: Graph | null, next: Graph): string[] {
  const lines: string[] = [];
  const old = new Map((oldGraph?.nodes ?? []).map((n) => [n.id, n]));
  for (const n of next.nodes) {
    const prev = old.get(n.id);
    if (!prev) lines.push(`+ node "${n.id}" — ${n.title}`);
    else {
      const changed = nodeChanged(prev, n);
      if (changed.length) lines.push(`~ node "${n.id}" (${changed.join(", ")})`);
    }
  }
  for (const n of old.values()) if (!next.nodes.some((x) => x.id === n.id)) lines.push(`- node "${n.id}" — ${n.title}`);
  const edgeKey = (e: { from: string; to: string; label: string }) => `${e.from}→${e.to}: ${e.label}`;
  const oldEdges = new Set((oldGraph?.edges ?? []).map(edgeKey));
  const nextEdges = new Set(next.edges.map(edgeKey));
  for (const e of nextEdges) if (!oldEdges.has(e)) lines.push(`+ edge ${e}`);
  for (const e of oldEdges) if (!nextEdges.has(e)) lines.push(`- edge ${e}`);
  if (!lines.length) lines.push("(no changes)");
  return lines;
}

// ---- propose_graph --------------------------------------------------------
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The `onPropose` callback for the engine: validate against the current graph, store a pending proposal, never write
 * graph.json. Errors go back to the Architect as the tool result.
 */
export function createProposeHandler(projectDir: string, log: (msg: string) => void = () => {}) {
  return async (conversationId: number, raw: unknown): Promise<ProposeResult> => {
    const found = (await listArchitects(projectDir)).find(([, m]) => m.conversationId === conversationId);
    if (!found) return { ok: false, text: `No graph folder owns conversation ${conversationId}; the proposal was not stored.` };
    const [name, meta] = found;
    if (!isObj(raw)) return { ok: false, text: "graph must be an object" };

    const base = await proposeBase(projectDir, name);
    let current: Graph | null = null;
    if (base.hash !== null) current = await readJson<Graph>(graphJsonPath(projectDir, name)).catch(() => null);
    const candidate: Record<string, unknown> = { ...raw };
    if (typeof candidate.name === "string" && candidate.name !== name) {
      return { ok: false, text: `The graph name must be exactly "${name}", not "${candidate.name}".` };
    }
    candidate.name = name;
    candidate.version = (current?.version ?? 0) + 1; // the app owns the version
    candidate.defaultModel = meta.model;
    if (candidate.parallelCap === undefined) candidate.parallelCap = 3;

    const result = validateGraph(candidate);
    if (!result.ok) {
      return { ok: false, text: `The graph was rejected. Fix every error and call propose_graph again:\n- ${result.errors.join("\n- ")}` };
    }
    const graph = result.graph;
    const diff = diffGraphs(current, graph);
    const proposal: Proposal = { graph, diff, createdAt: new Date().toISOString(), base };
    await writeAtomic(proposalPath(projectDir, name), JSON.stringify(proposal, null, 2) + "\n");
    log(`proposal stored for "${name}" v${graph.version}: ${graph.nodes.length} nodes`);
    return { ok: true, text: `proposal shown to the user (v${graph.version}, ${graph.nodes.length} nodes, ${graph.edges.length} edges). The user decides whether to apply it; do not propose again until they reply.` };
  };
}

// ---- apply / discard ------------------------------------------------------
async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: 4 * 1024 * 1024, timeout: 20_000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout ?? ""}${stderr ?? ""}`.trim() || String(err?.message ?? "") });
    });
  });
}

/** Commit ONLY the graph file. A project that is not a git repo is not an error: the graph is still saved. */
export async function commitGraphFile(projectDir: string, name: string, version: number): Promise<{ committed: boolean; reason?: string }> {
  const rel = `.graph/${name}/graph.json`;
  const top = await git(projectDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!top.ok || top.out.trim() !== "true") return { committed: false, reason: "not a git repository — graph saved without a commit" };
  const added = await git(projectDir, ["add", "--", rel]);
  if (!added.ok) return { committed: false, reason: `graph saved but git add failed: ${added.out.split("\n")[0]}` };
  const c = await git(projectDir, ["commit", "-m", `graphview: ${name} v${version}`, "--", rel]);
  if (!c.ok) {
    if (/nothing to commit|no changes added/i.test(c.out)) return { committed: false, reason: "graph saved; nothing to commit" };
    return { committed: false, reason: `graph saved but git commit failed: ${c.out.split("\n")[0]}` };
  }
  return { committed: true };
}

export interface ApplyResult {
  graph: Graph;
  committed: boolean;
  reason?: string;
}

export type ApplyOutcome =
  | { ok: false; status: 409; error: string }
  | { ok: true; result: ApplyResult };

/** graph.json content at propose time, as { version, sha256 }; null hash means no graph.json yet. */
async function proposeBase(projectDir: string, name: string): Promise<ProposalBase> {
  const raw = await readFile(graphJsonPath(projectDir, name), "utf8").catch(() => null);
  if (raw === null) return { version: 0, hash: null };
  let version = 0;
  try { version = (JSON.parse(raw) as Graph).version ?? 0; } catch { /* unreadable graph.json still gets a hash */ }
  return { version, hash: createHash("sha256").update(raw).digest("hex") };
}

/**
 * Apply the pending proposal: re-read graph.json and refuse if it changed since the proposal was made
 * (someone edited the design meanwhile), write it atomically, commit only that file, drop the proposal,
 * tell the Architect. Callers must serialize per graph so only one approve lands.
 */
export async function applyProposal(projectDir: string, name: string, engine: Engine | null): Promise<ApplyOutcome> {
  const proposal = await readProposal(projectDir, name);
  if (!proposal) return { ok: false, status: 409, error: "no pending proposal" };
  const base = await proposeBase(projectDir, name);
  if (base.hash !== (proposal.base?.hash ?? null)) {
    return { ok: false, status: 409, error: "graph changed since this proposal — ask the Architect to re-propose" };
  }
  const graph = proposal.graph;
  // Work out the blast radius BEFORE graph.json changes, then apply the edit and trigger the re-runs.
  const impact = engine ? await engine.run.previewStale(name, graph).catch(() => ({ rerun: [], stale: [] })) : { rerun: [], stale: [] };
  await mkdir(graphDir(projectDir, name), { recursive: true });
  await writeAtomic(graphJsonPath(projectDir, name), JSON.stringify(graph, null, 2) + "\n");
  const commit = await commitGraphFile(projectDir, name, graph.version);
  await rm(proposalPath(projectDir, name), { force: true });
  const meta = await readArchitect(projectDir, name);
  if (meta && engine) {
    await engine.note(meta.conversationId, `Proposal approved and saved as v${graph.version}${commit.committed ? " (committed to git)" : ` (${commit.reason})`}.`).catch(() => {});
  }
  if (engine && impact.rerun.length) {
    const changed = await engine.run.applyGraphChange(name, graph, impact);
    if (!changed.ok) {
      if (meta && engine) await engine.note(meta.conversationId, `Could not re-run the changed nodes: ${changed.error}`).catch(() => {});
      return { ok: false, status: 409, error: `graph saved, but the stale re-run could not start: ${changed.error}` };
    }
  }
  return { ok: true, result: { graph, committed: commit.committed, reason: commit.reason } };
}

/** Drop the pending proposal and tell the Architect, which may then re-plan. */
export async function discardProposal(projectDir: string, name: string, engine: Engine | null): Promise<boolean> {
  const proposal = await readProposal(projectDir, name);
  if (!proposal) return false;
  await rm(proposalPath(projectDir, name), { force: true });
  const meta = await readArchitect(projectDir, name);
  if (meta && engine) {
    await engine.notify(meta.conversationId, `The user discarded your proposal${proposal.graph ? ` (v${proposal.graph.version})` : ""}. Ask what to change, or propose an updated graph.`).catch(() => {});
  }
  return true;
}

/** A new graph's first Architect, created before any graph.json exists. */
export async function createArchitectForGraph(projectDir: string, name: string, goal: string, model: ModelRef, engine: Engine): Promise<ArchitectMeta> {
  const conversationId = await engine.createArchitect({ graphName: name, model });
  const meta: ArchitectMeta = { conversationId, goal, model: formatModel(model) };
  await writeArchitect(projectDir, name, meta);
  await engine.sendMessage(conversationId, goal);
  return meta;
}
