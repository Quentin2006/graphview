// The Architect's durable side: its conversation id per graph, the pending proposal, and applying it.
// Applying writes .graph/<name>/graph.json only. Git history belongs to the user.
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { canonical, readJson, writeAtomic } from "./fsutil.ts";
import { validateGraph } from "../shared/validate.ts";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { ChatImage, Engine, ProposeResult } from "./engine/engine.ts";
import { extensionOf, loadAsBase64, readUpload, writeBinaryAtomic } from "./uploads.ts";
import { projectDataDir } from "./engine/paths.ts";
import type { Models } from "@earendil-works/pi-ai";
import { formatModel, type ModelRef, type SettingsService } from "./engine/settings.ts";

/** A screenshot sent in the Architect conversation: the upload id and its stable name in the graph (`shot-<n>.<ext>`). */
export interface ArchitectAttachment {
  id: string;
  mime: string;
  name: string;
}

export interface ArchitectMeta {
  conversationId: number;
  goal: string;
  model: string;
  /** Every upload sent in this conversation, in order. Apply copies them to .graph/<graph>/refs/<name>. */
  attachments?: ArchitectAttachment[];
}

export const MAX_ATTACHMENTS = 5;
const ATTACHMENT_NAME_RE = /^shot-\d+\.(png|jpg|webp|gif)$/;

/** What the proposal was built on: approving is refused if graph.json no longer matches. */
export interface ProposalBase {
  version: number;
  sha256: string | null;
}

export interface Proposal {
  graph: Graph;
  /** Human lines: added / changed / removed nodes (and edges). */
  diff: string[];
  createdAt: string;
  base: ProposalBase;
}

const graphDir = (projectDir: string, name: string) => join(projectDir, ".graph", name);
const graphJsonPath = (projectDir: string, name: string) => join(graphDir(projectDir, name), "graph.json");
// Runtime state (architect.json, proposal.json) lives OUTSIDE the project, next to the SQLite database.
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
  } catch { return []; }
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

export interface ProposeDeps {
  /** The live model list; node.model is checked against it. Omitted: node models are not checked. */
  models?: Pick<Models, "getAvailable">;
  /** The default node model becomes graph.defaultModel. Omitted or failing: the Architect's own model. */
  settings?: Pick<SettingsService, "resolveNodeModel">;
}

/** Validate and store a proposal; never write graph.json. Errors go back to the Architect. */
export function createProposeHandler(projectDir: string, log: (msg: string) => void = () => {}, deps: ProposeDeps = {}) {
  return async (conversationId: number, raw: unknown): Promise<ProposeResult> => {
    const found = (await listArchitects(projectDir)).find(([, m]) => m.conversationId === conversationId);
    if (!found) return { ok: false, text: `No graph folder owns conversation ${conversationId}; the proposal was not stored.` };
    const [name, meta] = found;
    if (!isObj(raw)) return { ok: false, text: "graph must be an object" };

    const base = await proposeBase(projectDir, name);
    let current: Graph | null = null;
    if (base.sha256 !== null) current = await readJson<Graph>(graphJsonPath(projectDir, name)).catch(() => null);
    const candidate: Record<string, unknown> = { ...raw };
    if (typeof candidate.name === "string" && candidate.name !== name) {
      return { ok: false, text: `The graph name must be exactly "${name}", not "${candidate.name}".` };
    }
    candidate.name = name;
    candidate.version = (current?.version ?? 0) + 1; // the app owns the version
    let nodeDefault = meta.model;
    if (deps.settings) {
      try { nodeDefault = formatModel(await deps.settings.resolveNodeModel()); } catch { /* keep the Architect's model */ }
    }
    candidate.defaultModel = nodeDefault;
    if (deps.models && Array.isArray(candidate.nodes)) {
      const available = (await deps.models.getAvailable().catch(() => [])).map((m) => `${m.provider}/${m.id}`);
      const problems: string[] = [];
      for (const n of candidate.nodes) {
        if (!isObj(n) || n.model === undefined || typeof n.model !== "string") continue; // other shapes: validateGraph reports them
        if (!available.includes(n.model)) problems.push(`node "${String(n.id)}": model "${n.model}" is not one of the available models`);
      }
      if (problems.length) {
        return {
          ok: false,
          text: `The graph was rejected. Fix every error and call propose_graph again:\n- ${problems.join("\n- ")}\nAvailable models: ${available.length ? available.join(", ") : "(none)"}. Omit "model" on a node to use the default.`,
        };
      }
    }
    if (candidate.parallelCap === undefined) candidate.parallelCap = 2;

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

/** graph.json content at propose time, as { version, sha256 }; null hash means no graph.json yet. */
async function proposeBase(projectDir: string, name: string): Promise<ProposalBase> {
  const raw = await readFile(graphJsonPath(projectDir, name), "utf8").catch(() => null);
  if (raw === null) return { version: 0, sha256: null };
  let version = 0;
  try { version = (JSON.parse(raw) as Graph).version ?? 0; } catch { /* unreadable graph.json still gets a hash */ }
  return { version, sha256: createHash("sha256").update(raw).digest("hex") };
}

export interface ApplyResult {
  graph: Graph;
  /** Present when the Architect conversation has screenshots: where they went. Failures never fail the apply. */
  refs?: { saved: string[]; problems: string[] };
}

export type ApplyOutcome =
  | { ok: false; status: 409; error: string }
  | { ok: true; result: ApplyResult };

/**
 * Apply the pending proposal: refuse if graph.json changed since the proposal was made, write it
 * atomically, drop the proposal and tell the Architect. Callers serialize per graph.
 */
export async function applyProposal(
  projectDir: string, name: string, engine: Engine | null, log: (msg: string) => void = (m) => console.warn(m),
): Promise<ApplyOutcome> {
  const proposal = await readProposal(projectDir, name);
  if (!proposal) return { ok: false, status: 409, error: "no pending proposal" };
  const base = await proposeBase(projectDir, name);
  if (base.sha256 !== (proposal.base?.sha256 ?? null)) {
    return { ok: false, status: 409, error: "graph changed since this proposal — ask the Architect to re-propose" };
  }
  const graph = proposal.graph;
  await mkdir(graphDir(projectDir, name), { recursive: true });
  await writeAtomic(graphJsonPath(projectDir, name), JSON.stringify(graph, null, 2) + "\n");
  await rm(proposalPath(projectDir, name), { force: true });
  const meta = await readArchitect(projectDir, name);
  let refs: ApplyResult["refs"];
  if (meta?.attachments?.length) {
    refs = await saveRefs(projectDir, name, meta.attachments, log);
  }
  if (meta && engine) {
    let message = `Proposal saved as v${graph.version}. Review your git diff and commit when you're ready.`;
    if (refs?.saved.length) message += ` Reference screenshots are in the project: ${refs.saved.join(", ")}.`;
    if (refs?.problems.length) message += ` Some screenshots could not be saved (${refs.problems.join("; ")}); the node prompts must then describe them in words.`;
    await engine.note(meta.conversationId, message).catch(() => {});
  }
  return { ok: true, result: { graph, ...(refs ? { refs } : {}) } };
}

/**
 * Copy the conversation's screenshots to <project>/.graph/<graph>/refs/<name>: mkdir -p, atomic writes, never overwriting
 * a different file. This is the only thing besides graph.json that Apply writes. Failures are collected, not thrown.
 */
async function saveRefs(projectDir: string, name: string, attachments: readonly ArchitectAttachment[], log: (msg: string) => void) {
  const saved: string[] = [];
  const problems: string[] = [];
  const refsDir = join(graphDir(projectDir, name), "refs");
  const rel = (n: string) => `.graph/${name}/refs/${n}`;
  try {
    await mkdir(refsDir, { recursive: true });
    // refs/ must be a real folder inside the graph folder, never a link out of it
    const realRefs = await realpath(refsDir);
    const realGraph = await realpath(graphDir(projectDir, name));
    if (dirname(realRefs) !== realGraph) throw new Error("refs is not a plain folder of the graph");
  } catch (e) {
    log(`graph "${name}": cannot prepare the refs folder: ${(e as Error).message}`);
    return { saved, problems: [`cannot prepare .graph/${name}/refs: ${(e as Error).message}`] };
  }
  for (const att of attachments) {
    try {
      if (!ATTACHMENT_NAME_RE.test(att.name)) throw new Error("invalid attachment name");
      const dest = join(refsDir, att.name);
      const up = await readUpload(projectDir, att.id);
      if (!up) {
        log(`graph "${name}": upload ${att.id} (${att.name}) is missing; not saved`);
        problems.push(`${att.name}: the uploaded file is missing`);
        continue;
      }
      const existing = await lstat(dest).catch(() => null);
      if (existing) {
        const same = existing.isFile() && existing.size === up.bytes.length && Buffer.compare(await readFile(dest), Buffer.from(up.bytes)) === 0;
        if (same) saved.push(rel(att.name));
        else problems.push(`${att.name}: a different file already exists at ${rel(att.name)}; left untouched`);
        continue;
      }
      await writeBinaryAtomic(dest, up.bytes, 0o644);
      saved.push(rel(att.name));
    } catch (e) {
      log(`graph "${name}": could not save ${att.name}: ${(e as Error).message}`);
      problems.push(`${att.name}: ${(e as Error).message}`);
    }
  }
  return { saved, problems };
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

/**
 * Forget a graph's runtime side: engine data (Architect turn, run state, node sessions) and the state folder
 * (architect.json, proposal.json). Only ever removes <dataDir>/graphs/<name>; callers validate `name` first.
 */
export async function deleteGraphState(projectDir: string, name: string, engine: Engine | null): Promise<void> {
  const meta = await readArchitect(projectDir, name).catch(() => null);
  if (engine) await engine.forgetGraph(name, meta && typeof meta.conversationId === "number" ? meta.conversationId : null);
  const root = join(projectDataDir(projectDir), "graphs");
  const dir = stateGraphDir(projectDir, name);
  if (dirname(dir) !== root || basename(dir) !== name) throw new Error("refusing to delete outside the graph state folder");
  await rm(dir, { recursive: true, force: true });
}

/**
 * Record the uploads of a chat message in architect.json (stable names `shot-<n>.<ext>`, n per graph across messages),
 * tell the Architect where each will be saved, and load the bytes for the model. Callers serialize per graph.
 */
async function attachUploads(projectDir: string, name: string, meta: ArchitectMeta, ids: readonly string[], engine: Engine): Promise<{ meta: ArchitectMeta; images: ChatImage[] }> {
  const images = await loadAsBase64(projectDir, ids);
  const known = [...(meta.attachments ?? [])];
  let n = known.reduce((max, a) => Math.max(max, Number(/^shot-(\d+)\./.exec(a.name)?.[1] ?? 0)), 0);
  const announced: ArchitectAttachment[] = [];
  for (const img of images) {
    let att = known.find((a) => a.id === img.id);
    if (!att) {
      att = { id: img.id, mime: img.mime, name: `shot-${++n}.${extensionOf(img.mime)}` };
      known.push(att);
    }
    announced.push(att);
  }
  const next: ArchitectMeta = { ...meta, attachments: known };
  if (known.length !== (meta.attachments?.length ?? 0)) await writeArchitect(projectDir, name, next);
  for (const att of announced) {
    const base = att.name.replace(/\.[a-z]+$/, "");
    await engine.note(
      meta.conversationId,
      `Screenshot ${base} is attached below. After the user applies a proposal it is saved at .graph/${name}/refs/${att.name} in the project; node agents can look at image files with their read tool when their model supports images, so cite that path in the prompts of the nodes that build or verify the UI, AND still transcribe the key details in words.`,
    ).catch(() => {});
  }
  return { meta: next, images };
}

/** One chat message to the Architect, with optional screenshots (upload ids that exist). Callers serialize per graph. */
export async function sendArchitectMessage(projectDir: string, name: string, meta: ArchitectMeta, text: string, uploadIds: readonly string[], engine: Engine): Promise<void> {
  if (!uploadIds.length) return engine.sendMessage(meta.conversationId, text);
  const { images } = await attachUploads(projectDir, name, meta, uploadIds, engine);
  await engine.sendMessage(meta.conversationId, text, images);
}

/** A new graph's first Architect, created before any graph.json exists. `attachments` are upload ids sent with the goal. */
export async function createArchitectForGraph(
  projectDir: string, name: string, goal: string, model: ModelRef, engine: Engine, attachments: readonly string[] = [],
): Promise<ArchitectMeta> {
  const conversationId = await engine.createArchitect({ graphName: name, model });
  const meta: ArchitectMeta = { conversationId, goal, model: formatModel(model) };
  await writeArchitect(projectDir, name, meta);
  await sendArchitectMessage(projectDir, name, meta, goal, attachments, engine);
  return (await readArchitect(projectDir, name)) ?? meta;
}
