// The Architect's durable side: its conversation id per graph, the pending proposal, and applying it.
// Applying writes .graph/<name>/graph.json only. Git history belongs to the user.
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { canonical, readJson, writeAtomic } from "./fsutil.ts";
import { withGraphLock } from "./graphlock.ts";
import { runSettings } from "./engine/settings.ts";
import { validateGraph } from "../shared/validate.ts";
import { diffGraph, diffSummaryLines } from "../shared/graphdiff.ts";
import { checkSkillInput, findSkillMentions, SKILL_NAME_RE } from "../shared/skills.ts";
import { classify } from "./engine/run.ts";
import type { LibraryEntry, LibraryKind, LibraryOrigin } from "../shared/library.ts";
import { librarySecretProblem, type LibraryStore } from "./library.ts";
import { SkillStore } from "./skills.ts";
import type { Graph, GraphEdge, GraphNode } from "../shared/types.ts";
import { validateSpec, type ProjectSpec } from "../shared/spec.ts";
import type { ChatImage, Engine, ProposeResult } from "./engine/engine.ts";
import { extensionOf, loadAsBase64, readUpload, writeBinaryAtomic } from "./uploads.ts";
import { projectDataDir, projectId } from "./engine/paths.ts";
import { notifyDefault } from "./push.ts";
import { pushEventUrl, type PushEvent } from "../shared/push.ts";
import type { Models } from "@earendil-works/pi-ai";
import { formatModel, parseModel, type ModelRef, type SettingsService } from "./engine/settings.ts";
import type { LiveRunState } from "../shared/runstate.ts";
import { capReport, formatNode } from "./engine/inspect.ts";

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
  specFirst?: boolean;
  /** Every upload sent in this conversation, in order. Apply copies them to .graph/<graph>/refs/<name>. */
  attachments?: ArchitectAttachment[];
}

/** Screenshots per Architect message: the global run setting `maxAttachments`, read when used. */
export const maxAttachments = (): number => runSettings().maxAttachments;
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
const specProposalPath = (projectDir: string, name: string) => join(graphDir(projectDir, name), "spec-proposal.json");
const specPath = (projectDir: string, name: string) => join(graphDir(projectDir, name), "spec.json");
// Child Architects live one level below the parent graph's state dir: listArchitectNames never sees them as graphs.
const childStateDir = (projectDir: string, name: string, nodeId: string) => join(stateGraphDir(projectDir, name), "subgraphs", nodeId);
const childMetaPath = (projectDir: string, name: string, nodeId: string) => join(childStateDir(projectDir, name, nodeId), "architect.json");

export const readArchitect = (projectDir: string, name: string) => readJson<ArchitectMeta>(metaPath(projectDir, name));
export const readProposal = (projectDir: string, name: string) => readJson<Proposal>(proposalPath(projectDir, name));
export const readChildArchitect = (projectDir: string, name: string, nodeId: string) => readJson<ArchitectMeta>(childMetaPath(projectDir, name, nodeId));
export const readSpecProposal = (projectDir: string, name: string) => readJson<ProjectSpec>(specProposalPath(projectDir, name));
export const readSpec = (projectDir: string, name: string) => readJson<ProjectSpec>(specPath(projectDir, name));

// Lock order everywhere: graph lock (withGraphLock) -> spec-proposal lock -> proposal lock.
// propose_spec takes ONLY the spec-proposal lock: DELETE holds the graph lock while aborting the
// Architect (deleteGraphState's forgetGraph waits for the in-flight propose_spec), so propose_spec
// waiting on the graph lock would deadlock the delete. Spec approve/reject take graph -> spec (their
// nested propose_graph then takes proposal); apply/discard take graph -> proposal; deleteGraphState
// forgets the engine first, then takes spec -> proposal. Never take spec before graph, or either
// while holding proposal.
const specProposalOps = new Map<string, Promise<unknown>>();
export function withSpecProposalLock<T>(projectDir: string, name: string, fn: () => Promise<T>): Promise<T> {
  const key = `${projectDir}\0${name}`;
  const run = (specProposalOps.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  specProposalOps.set(key, run);
  return run.finally(() => { if (specProposalOps.get(key) === run) specProposalOps.delete(key); });
}

/**
 * Delete spec-proposal.json only when it still holds exactly the spec the caller acted on.
 * Callers (spec approve/reject) hold the spec-proposal lock across their read-compare-delete;
 * this exact-match guard also protects against a write that bypassed that lock (e.g. hand edit).
 * Returns false (file left in place) when the on-disk spec differs or is gone/unreadable.
 */
export async function deleteSpecProposalIfUnchanged(projectDir: string, name: string, expected: unknown): Promise<boolean> {
  const current = await readSpecProposal(projectDir, name).catch(() => null);
  if (current === null || JSON.stringify(current) !== JSON.stringify(expected)) return false;
  await rm(specProposalPath(projectDir, name), { force: true });
  return true;
}

/** Save the Architect's spec as a pending, user-approval-required project artifact. */
export function createProposeSpecHandler(projectDir: string) {
  return async (conversationId: number, raw: unknown): Promise<ProposeResult> => {
    const found = (await listArchitects(projectDir)).find(([, m]) => m.conversationId === conversationId);
    if (!found) return { ok: false, text: "No graph owns this Architect conversation." };
    const [name, meta] = found;
    if (!meta.specFirst) return { ok: false, text: "Spec-first mode is disabled for this graph." };
    const errors = validateSpec(raw);
    if (errors.length) return { ok: false, text: `The spec was rejected. Fix these errors and call propose_spec again:\n- ${errors.join("\n- ")}` };
    // Dedicated spec-proposal lock (approve/reject hold it inside the graph lock around their
    // read-compare-delete): a write can no longer land in that window, and this never waits on
    // the graph lock DELETE holds while aborting this conversation (see lock order above).
    // (Not withProposalLock: approve calls the graph propose handler, which takes that lock itself.)
    return withSpecProposalLock(projectDir, name, async (): Promise<ProposeResult> => {
      const current = await readArchitect(projectDir, name);
      if (!current?.specFirst) return { ok: false, text: "Spec-first mode is disabled for this graph." };
      await writeAtomic(specProposalPath(projectDir, name), JSON.stringify(raw, null, 2) + "\n");
      return { ok: true, text: "spec saved for review. Wait for the user to approve or reject it before proposing a graph." };
    });
  };
}

/**
 * The pending proposal for a decision path (apply, discard, run), with a corrupt proposal.json reported
 * as an error instead of thrown: a hand-edited or truncated file must be a clean refusal or a discard,
 * never an unhandled 500.
 */
export async function readProposalChecked(projectDir: string, name: string): Promise<{ proposal: Proposal | null; error: string | null }> {
  try {
    return { proposal: await readProposal(projectDir, name), error: null };
  } catch (e) {
    return { proposal: null, error: (e as Error).message };
  }
}

export async function writeArchitect(projectDir: string, name: string, meta: ArchitectMeta): Promise<void> {
  await mkdir(stateGraphDir(projectDir, name), { recursive: true, mode: 0o700 });
  await writeAtomic(metaPath(projectDir, name), JSON.stringify(meta, null, 2) + "\n");
}

export async function writeChildArchitect(projectDir: string, name: string, nodeId: string, meta: ArchitectMeta): Promise<void> {
  await mkdir(childStateDir(projectDir, name, nodeId), { recursive: true, mode: 0o700 });
  await writeAtomic(childMetaPath(projectDir, name, nodeId), JSON.stringify(meta, null, 2) + "\n");
}

/** Every child Architect of one graph, as [subgraph node id, meta]. */
export async function listChildArchitects(projectDir: string, name: string): Promise<Array<[string, ArchitectMeta]>> {
  const out: Array<[string, ArchitectMeta]> = [];
  let dirs;
  try { dirs = await readdir(join(stateGraphDir(projectDir, name), "subgraphs"), { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const meta = await readChildArchitect(projectDir, name, d.name).catch(() => null);
    if (meta && typeof meta.conversationId === "number") out.push([d.name, meta]);
  }
  return out;
}

// One in-process creation per (project, graph, node): a raise and a chat open can race, and the
// meta file is written only after the conversation exists.
const childCreations = new Map<string, Promise<ArchitectMeta | null>>();

/**
 * The subgraph node a qualified design id names ("sub" or "sub--inner"), matched by exact qualified id while
 * descending the inline child graphs. Node ids may themselves contain "--", so the id is never split.
 * Two design ids can qualify to the same string: the shallowest wins, like flattenGraph.
 */
export function subgraphNodeOf(graph: Graph, nodeId: string): GraphNode | undefined {
  const found: Array<{ node: GraphNode; depth: number }> = [];
  const walk = (g: Graph, prefix: string, depth: number): void => {
    for (const n of g.nodes) {
      if (!n.subgraph) continue;
      const qualified = prefix + n.id;
      if (qualified === nodeId) found.push({ node: n, depth });
      walk(n.subgraph.graph, qualified + "--", depth + 1);
    }
  };
  walk(graph, "", 1);
  return found.sort((a, b) => a.depth - b.depth)[0]?.node;
}

/**
 * Lazy, idempotent child Architect: the meta file is the durable check, the promise map prevents
 * double creation in one process. The goal is the child graph's goal, the subgraph node's prompt
 * and one line of parent context; the model defaults to the parent Architect's.
 */
export function ensureSubgraphArchitect(
  projectDir: string, name: string, nodeId: string, engine: Pick<Engine, "createArchitect">,
): Promise<ArchitectMeta | null> {
  const key = `${projectDir}\0${name}\0${nodeId}`;
  const running = childCreations.get(key);
  if (running) return running;
  const run = (async (): Promise<ArchitectMeta | null> => {
    const existing = await readChildArchitect(projectDir, name, nodeId).catch(() => null);
    if (existing) return existing;
    const graph = await readJson<Graph>(graphJsonPath(projectDir, name)).catch(() => null);
    const node = graph ? subgraphNodeOf(graph, nodeId) : undefined;
    if (!graph || !node?.subgraph) return null;
    const parent = await readArchitect(projectDir, name).catch(() => null);
    const model = parent?.model ?? graph.defaultModel;
    if (!model) return null;
    const goal = [
      node.subgraph.graph.goal,
      node.prompt,
      `This subgraph is node "${nodeId}" of graph "${name}"; the parent Architect handles the rest of that graph.`,
    ].filter((s) => s.trim() !== "").join("\n\n");
    const conversationId = await engine.createArchitect({ graphName: name, model: parseModel(model), subgraph: { node: nodeId, goal } });
    const meta: ArchitectMeta = { conversationId, goal, model };
    await writeChildArchitect(projectDir, name, nodeId, meta);
    return meta;
  })().catch(() => null).finally(() => { childCreations.delete(key); });
  childCreations.set(key, run);
  return run;
}

/** Every graph that has Architect state, names only: the graph list needs no meta read (drafts included). */
export async function listArchitectNames(projectDir: string): Promise<string[]> {
  try {
    return (await readdir(join(projectDataDir(projectDir), "graphs"), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { return []; }
}

/** Every graph that has an Architect, as [name, meta], derived from the data dir (drafts included). */
export async function listArchitects(projectDir: string): Promise<Array<[string, ArchitectMeta]>> {
  const out: Array<[string, ArchitectMeta]> = [];
  for (const name of await listArchitectNames(projectDir)) {
    const meta = await readArchitect(projectDir, name).catch(() => null);
    if (meta && typeof meta.conversationId === "number") out.push([name, meta]);
  }
  return out;
}

/** The Architect-side state files of one graph (meta, proposal), for cache invalidation. */
export function architectStatePaths(projectDir: string, name: string): string[] {
  return [metaPath(projectDir, name), proposalPath(projectDir, name)];
}

// ---- diff -----------------------------------------------------------------
/** Human lines for a proposal: node/edge changes, including changed fields such as `skills`. */
export function diffGraphs(oldGraph: Graph | null, next: Graph): string[] {
  return diffSummaryLines(diffGraph(oldGraph, next));
}

// ---- propose_graph --------------------------------------------------------
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface ProposeDeps {
  /** Internal spec-approval route only: it has validated the pending spec before compiling its graph. */
  specApproval?: boolean;
  /** The live model list; node.model is checked against it. Omitted: node models are not checked. */
  models?: Pick<Models, "getAvailable">;
  /** The default node model becomes graph.defaultModel. Omitted or failing: the Architect's own model. */
  settings?: Pick<SettingsService, "resolveNodeModel">;
  /** When provided, node.skills names are checked against this store before a proposal is stored. */
  skills?: Pick<SkillStore, "list" | "listWithContent">;
  /** Canonical-event sink for a stored graph proposal (design _11 PR2 seam 6); defaults to the file-backed notifier. */
  onNotify?: (event: PushEvent) => void | Promise<void>;
}

/**
 * Check a candidate graph the way propose_graph does: name, app-owned version/defaultModel, node models and skills,
 * then validateGraph. `tool` names the tool the error text tells the Architect to call again.
 */
async function checkCandidate(
  projectDir: string, name: string, raw: Record<string, unknown>, current: Graph | null, nodeDefault: string, deps: ProposeDeps, tool: string,
): Promise<{ ok: true; graph: Graph } | { ok: false; text: string }> {
  const candidate: Record<string, unknown> = { ...raw };
  if (typeof candidate.name === "string" && candidate.name !== name) {
    return { ok: false, text: `The graph name must be exactly "${name}", not "${candidate.name}".` };
  }
  candidate.name = name;
  candidate.version = (current?.version ?? 0) + 1; // the app owns the version
  if (nodeDefault) candidate.defaultModel = nodeDefault;
  else delete candidate.defaultModel;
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
        text: `The graph was rejected. Fix every error and call ${tool} again:\n- ${problems.join("\n- ")}\nAvailable models: ${available.length ? available.join(", ") : "(none)"}. Omit "model" on a node to use the default.`,
      };
    }
  }

  if (deps.skills && Array.isArray(candidate.nodes)) {
    const summaries = await deps.skills.list(projectDir).catch(() => []);
    const names = summaries.map((s) => s.name);
    const architectNames = new Set(summaries.filter((s) => s.architect).map((s) => s.name));
    const problems: string[] = [];
    for (const n of candidate.nodes) {
      if (!isObj(n) || n.skills === undefined) continue;
      if (!Array.isArray(n.skills)) continue; // validateGraph reports bad shapes
      for (const s of n.skills) {
        if (typeof s !== "string") continue;
        if (!names.includes(s)) problems.push(`node "${String(n.id)}": unknown skill "${s}"`);
        else if (architectNames.has(s)) problems.push(`node "${String(n.id)}": skill "${s}" is Architect-only; it cannot be put in node.skills`);
      }
    }
    if (problems.length) {
      return { ok: false, text: `The graph was rejected. Fix every error and call ${tool} again:\n- ${problems.join("\n- ")}\nAvailable skills: ${names.length ? names.join(", ") : "(none)"}.` };
    }
  }

  const result = validateGraph(candidate);
  if (!result.ok) {
    return { ok: false, text: `The graph was rejected. Fix every error and call ${tool} again:\n- ${result.errors.join("\n- ")}` };
  }
  return { ok: true, graph: result.graph };
}

// One queue per (project, graph) for every proposal.json mutation (propose / apply / discard /
// delete-state): an apply can no longer delete a proposal stored after it read the pending one,
// and a discard can no longer report discarding a proposal it never saw. Module-level so every
// handler instance for the same projectDir shares it. The app's HTTP `keyed` lock still wraps
// apply/discard for its other ops (PUT, delete, ...); this lock is what the engine-side propose
// handler, which never enters `keyed`, must take.
const proposalOps = new Map<string, Promise<unknown>>();
function withProposalLock<T>(projectDir: string, name: string, fn: () => Promise<T>): Promise<T> {
  const key = `${projectDir}\0${name}`;
  const run = (proposalOps.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  proposalOps.set(key, run);
  return run.finally(() => { if (proposalOps.get(key) === run) proposalOps.delete(key); });
}

/** Validate and store a proposal; never write graph.json. Errors go back to the Architect. */
export function createProposeHandler(projectDir: string, log: (msg: string) => void = () => {}, deps: ProposeDeps = {}) {
  return async (conversationId: number, raw: unknown): Promise<ProposeResult> => {
    const found = (await listArchitects(projectDir)).find(([, m]) => m.conversationId === conversationId);
    if (!found) return { ok: false, text: `No graph folder owns conversation ${conversationId}; the proposal was not stored.` };
    const [name] = found;
    if (!isObj(raw)) return { ok: false, text: "graph must be an object" };

    return withProposalLock(projectDir, name, async () => {
      // Re-check inside the lock: the graph's state may have been deleted while we queued.
      const meta = await readArchitect(projectDir, name);
      if (!meta) return { ok: false, text: `No graph folder owns conversation ${conversationId}; the proposal was not stored.` };
      if (meta.specFirst && !deps.specApproval && !(await readSpec(projectDir, name).catch(() => null))) {
        return { ok: false, text: "Spec-first mode requires an approved spec.json before proposing a graph. Ask the user to approve the pending spec first." };
      }
      // One read for both: a PUT between two reads would store a proposal whose base is already stale.
      const { base, current } = await readGraphAndBase(projectDir, name);
      let nodeDefault = meta.model;
      if (deps.settings) {
        try { nodeDefault = formatModel(await deps.settings.resolveNodeModel()); } catch { /* keep the Architect's model */ }
      }
      const checked = await checkCandidate(projectDir, name, raw, current, nodeDefault, deps, "propose_graph");
      if (!checked.ok) return checked;
      const graph = checked.graph;
      const diff = diffGraphs(current, graph);
      const proposal: Proposal = { graph, diff, createdAt: new Date().toISOString(), base };
      await writeAtomic(proposalPath(projectDir, name), JSON.stringify(proposal, null, 2) + "\n");
      log(`proposal stored for "${name}" v${graph.version}: ${graph.nodes.length} nodes`);
      // Proposal stored (design _11 seam 6): fire-and-forget needs-you; the proposal file is
      // the durable record, so a lost push is recovered by opening the app (no ledger/sweep).
      try {
        void Promise.resolve((deps.onNotify ?? notifyDefault)({
          id: `${name}:proposal:${proposal.createdAt}`, kind: "needs-you" as const,
          projectId: projectId(projectDir), graph: name,
          title: "Graphview: proposal waiting", body: `${graph.nodes.length} nodes proposed for ${name}.`,
          url: pushEventUrl({ projectId: projectId(projectDir), graph: name }), at: proposal.createdAt,
        })).catch(() => {});
      } catch { /* a notify failure never fails the stored proposal */ }
      return { ok: true, text: `proposal shown to the user (v${graph.version}, ${graph.nodes.length} nodes, ${graph.edges.length} edges). The user decides whether to apply it; do not propose again until they reply.` };
    });
  };
}

export interface EditGraphResult extends ProposeResult {
  /** On success: the stored graph and its diff against the previous one. */
  graph?: Graph;
  diff?: string[];
}

/**
 * Architect edit_graph: a complete updated graph, checked like propose_graph, that may NOT change the goal, written to
 * graph.json at once (no user Apply). The goal, name, version and default model stay under the app's control. The
 * caller (the engine) then syncs the running graph.
 */
export function createEditGraphHandler(projectDir: string, log: (msg: string) => void = () => {}, deps: ProposeDeps = {}) {
  return async (graphName: string, raw: unknown): Promise<EditGraphResult> => {
    const meta = await readArchitect(projectDir, graphName);
    if (meta?.specFirst && !(await readSpec(projectDir, graphName).catch(() => null))) {
      return { ok: false, text: "Spec-first mode requires an approved spec.json before editing the graph. Ask the user to approve the pending spec first." };
    }
    if (!isObj(raw)) return { ok: false, text: "graph must be an object" };
    const current = await readJson<Graph>(graphJsonPath(projectDir, graphName)).catch(() => null);
    if (!current) return { ok: false, text: `Graph "${graphName}" has no applied graph.json yet: edit_graph changes a graph that was applied. Use propose_graph.` };
    if (typeof raw.goal !== "string" || raw.goal !== current.goal) {
      return { ok: false, text: "edit_graph may not change the graph's goal. Send the complete graph with the goal exactly as it is now (read .graph/" + graphName + "/graph.json); to change the goal, use propose_graph and the user's Apply." };
    }
    const checked = await checkCandidate(projectDir, graphName, raw, current, current.defaultModel ?? "", deps, "edit_graph");
    if (!checked.ok) return checked;
    // Final read+CAS+write under the shared per-graph lock (the same one PUT/Apply take in app.ts): the body
    // was built from `current`, so if the file moved since that read, writing it would silently drop the
    // other writer's changes. Refuse instead and let the Architect re-read and call edit_graph again.
    const versionOf = (g: Graph | null) => (g && Number.isInteger(g.version) && g.version >= 1 ? g.version : 1);
    return withGraphLock(projectDir, graphName, async (): Promise<EditGraphResult> => {
      const onDisk = await readJson<Graph>(graphJsonPath(projectDir, graphName)).catch(() => null);
      if (!onDisk || versionOf(onDisk) !== versionOf(current)) {
        return { ok: false, text: `graph "${graphName}" changed since you read it (you read v${versionOf(current)}, it is now v${onDisk ? versionOf(onDisk) : "missing"}): your edit was not applied. Re-read .graph/${graphName}/graph.json and call edit_graph again with the complete updated graph.` };
      }
      const graph = { ...checked.graph, version: versionOf(current) + 1 };
      const diff = diffGraphs(onDisk, graph);
      await writeAtomic(graphJsonPath(projectDir, graphName), JSON.stringify(graph, null, 2) + "\n");
      log(`graph "${graphName}" edited by the Architect: v${graph.version}`);
      return { ok: true, text: `graph edited (v${graph.version}, ${graph.nodes.length} nodes, ${graph.edges.length} edges)`, graph, diff };
    });
  };
}

// ---- apply / discard ------------------------------------------------------

/** graph.json and its { version, sha256 } base from a single read; null hash means no graph.json yet. */
async function readGraphAndBase(projectDir: string, name: string): Promise<{ base: ProposalBase; current: Graph | null }> {
  const raw = await readFile(graphJsonPath(projectDir, name), "utf8").catch(() => null);
  if (raw === null) return { base: { version: 0, sha256: null }, current: null };
  let current: Graph | null = null;
  let version = 0;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isObj(parsed)) { current = parsed as unknown as Graph; version = current.version ?? 0; }
  } catch { /* unreadable graph.json still gets a hash */ }
  return { base: { version, sha256: createHash("sha256").update(raw).digest("hex") }, current };
}

async function proposeBase(projectDir: string, name: string): Promise<ProposalBase> {
  return (await readGraphAndBase(projectDir, name)).base;
}

export interface ApplyResult {
  graph: Graph;
  /** Present when the Architect conversation has screenshots: where they went. Failures never fail the apply. */
  refs?: { saved: string[]; problems: string[] };
}

export type ApplyOutcome =
  | { ok: false; status: 400 | 409; error: string }
  | { ok: true; result: ApplyResult };

/**
 * Apply the pending proposal: refuse if graph.json changed since the proposal was made, write it
 * atomically, drop the proposal and tell the Architect. Serialized per graph (see withProposalLock)
 * so a concurrent propose cannot be deleted by the `rm` below.
 */
export function applyProposal(
  projectDir: string, name: string, engine: Engine | null, log: (msg: string) => void = (m) => console.warn(m),
): Promise<ApplyOutcome> {
  return withProposalLock(projectDir, name, () => applyProposalLocked(projectDir, name, engine, log));
}

async function applyProposalLocked(
  projectDir: string, name: string, engine: Engine | null, log: (msg: string) => void = (m) => console.warn(m),
): Promise<ApplyOutcome> {
  const { proposal, error } = await readProposalChecked(projectDir, name);
  if (error) return { ok: false, status: 400, error: `proposal is invalid: ${error}` };
  if (!proposal) return { ok: false, status: 409, error: "no pending proposal" };
  const base = await proposeBase(projectDir, name);
  if (base.sha256 !== (proposal.base?.sha256 ?? null)) {
    return { ok: false, status: 409, error: "graph changed since this proposal — ask the Architect to re-propose" };
  }
  // A hand-edited/corrupt proposal.json must not persist silently: re-validate here (after the sha check,
  // before any write) and refuse, leaving the proposal in place for discard/retry and graph.json untouched.
  if (proposal.graph?.name !== name) {
    return { ok: false, status: 400, error: `proposal is invalid:\n- graph name must be "${name}", not "${String(proposal.graph?.name)}"` };
  }
  const checked = validateGraph(proposal.graph);
  if (!checked.ok) {
    return { ok: false, status: 400, error: `proposal is invalid:\n- ${checked.errors.join("\n- ")}` };
  }
  const graph = checked.graph;
  await mkdir(graphDir(projectDir, name), { recursive: true });
  await writeAtomic(graphJsonPath(projectDir, name), JSON.stringify(graph, null, 2) + "\n");
  await rm(proposalPath(projectDir, name), { force: true });
  // Mirror PUT /graphs/:name and edit_graph: reconcile the run with the new node set — added nodes get
  // records so the scheduler starts them, removed nodes lose theirs (and their inbox items). No-op without a run.
  await engine?.run?.syncGraph?.(name);
  const meta = await readArchitect(projectDir, name);
  let refs: ApplyResult["refs"];
  if (meta?.attachments?.length) {
    refs = await saveRefs(projectDir, name, meta.attachments, log);
  }
  if (meta && engine) {
    let message = `Proposal saved as v${graph.version}. Review your git diff and commit when you're ready.`;
    if (refs?.saved.length) {
      // Cite the canonical project path: lane containers mount refs at the real path, not a symlinked alias.
      const citedDir = await realpath(projectDir).catch(() => projectDir);
      message += ` Reference screenshots are in the project: ${refs.saved.map((r) => join(citedDir, r)).join(", ")}. Cite those absolute paths in node prompts: nodes run in lane clones, not the project folder.`;
    }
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

/** Drop the pending proposal and tell the Architect, which may then re-plan. Serialized per graph. */
export function discardProposal(projectDir: string, name: string, engine: Engine | null): Promise<boolean> {
  return withProposalLock(projectDir, name, () => discardProposalLocked(projectDir, name, engine));
}

async function discardProposalLocked(projectDir: string, name: string, engine: Engine | null): Promise<boolean> {
  const { proposal, error } = await readProposalChecked(projectDir, name);
  // A corrupt proposal is still pending state the user must be able to drop: delete the file too.
  if (!proposal && !error) return false;
  await rm(proposalPath(projectDir, name), { force: true });
  const meta = await readArchitect(projectDir, name);
  if (meta && engine) {
    await engine.notify(meta.conversationId, `The user discarded your proposal${proposal?.graph ? ` (v${proposal.graph.version})` : ""}. Ask what to change, or propose an updated graph.`).catch(() => {});
  }
  return true;
}

/**
 * Forget a graph's runtime side: engine data (Architect turn, run state, node sessions) and the state folder
 * (architect.json, proposal.json). Only ever removes <dataDir>/graphs/<name>; callers validate `name` first.
 */
export async function deleteGraphState(projectDir: string, name: string, engine: Engine | null): Promise<void> {
  const meta = await readArchitect(projectDir, name).catch(() => null);
  // Forget the engine side outside the spec/proposal locks: aborting the Architect conversation waits
  // for an in-flight propose/propose_spec tool call that may itself be queued on those locks.
  if (engine) await engine.forgetGraph(name, meta && typeof meta.conversationId === "number" ? meta.conversationId : null);
  // Spec lock outermost (lock order above): a propose_spec queued after the abort re-reads the
  // architect meta inside it and refuses instead of recreating state we are removing.
  await withSpecProposalLock(projectDir, name, () => withProposalLock(projectDir, name, async () => {
    const root = join(projectDataDir(projectDir), "graphs");
    const dir = stateGraphDir(projectDir, name);
    if (dirname(dir) !== root || basename(dir) !== name) throw new Error("refusing to delete outside the graph state folder");
    await rm(dir, { recursive: true, force: true });
  }));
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
  // Canonical project path: the refs mount inside lane containers is at the real path.
  const citedDir = await realpath(projectDir).catch(() => projectDir);
  for (const att of announced) {
    const base = att.name.replace(/\.[a-z]+$/, "");
    await engine.note(
      meta.conversationId,
      `Screenshot ${base} is attached below. After the user applies a proposal it is saved at .graph/${name}/refs/${att.name} in the project (absolute: ${join(citedDir, ".graph", name, "refs", att.name)}); node agents can look at image files with their read tool when their model supports images, so cite the absolute path in the prompts of the nodes that build or verify the UI, AND still transcribe the key details in words.`,
    ).catch(() => {});
  }
  return { meta: next, images };
}

const head = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The compact note for nodes the user referenced in a chat message: each node's block (status, live output
 *  files, clipped summary/failure) plus its declared input/output files, and the edges among them. No prompts. */
function referencedNodesNote(graph: Graph, live: LiveRunState | null, ids: readonly string[]): string | null {
  const wanted = new Set(ids);
  const nodes = graph.nodes.filter((n) => wanted.has(n.id));
  if (!nodes.length) return null; // every referenced node vanished — no empty stub note
  const blocks = nodes.map((n) =>
    [
      formatNode(n, live?.nodes[n.id], false),
      `inputFiles: ${head(n.input.files.join(", ") || "(none)", 2_000)}`,
      `declaredOutputFiles: ${head(n.output.files.join(", ") || "(none)", 2_000)}`,
    ].join("\n"),
  );
  const edges = graph.edges.filter((e) => wanted.has(e.from) && wanted.has(e.to));
  const edgeLines = [
    "edges among referenced nodes:",
    ...(edges.length ? edges.map((e) => `- ${e.from} -> ${e.to}${e.label ? `: ${e.label}` : ""}`) : ["(none)"]),
  ];
  return capReport([`[the user referenced node(s): ${nodes.map((n) => n.id).join(", ")}]`, "", ...blocks.flatMap((b) => [b, ""]), ...edgeLines].join("\n"));
}

/**
 * One chat message to the Architect, with optional screenshots (upload ids that exist). Callers serialize per graph.
 * Known @skill mentions are added as notes BEFORE the message so the Architect sees their content on its next turn.
 * Referenced node ids are likewise expanded into ONE note (built here from graph.json + the live run view) beforehand.
 * `mode: "interrupt"` is threaded to the engine (notes still go out first); the engine's result is returned.
 */
export async function sendArchitectMessage(
  projectDir: string, name: string, meta: ArchitectMeta, text: string, uploadIds: readonly string[], engine: Engine,
  skills?: Pick<SkillStore, "list" | "get">,
  nodeIds?: readonly string[],
  mode: "queue" | "interrupt" = "queue",
): Promise<{ ok: true; queued?: boolean }> {
  if (skills) {
    const known = (await skills.list(projectDir).catch(() => [])).map((s) => s.name);
    for (const skillName of findSkillMentions(text, known)) {
      const skill = await skills.get(skillName, projectDir).catch(() => undefined);
      if (!skill) continue;
      await engine.note(meta.conversationId, `[the user referenced skill @${skill.name} (${skill.scope})]\n${skill.description}\n\n${skill.content}`).catch(() => {});
    }
  }
  if (nodeIds?.length) {
    const graph = await readJson<Graph>(graphJsonPath(projectDir, name)).catch(() => null);
    if (graph) {
      const live = (await engine.run?.runView(name).catch(() => null)) ?? null;
      const note = referencedNodesNote(graph, live, nodeIds);
      if (note) await engine.note(meta.conversationId, note).catch(() => {});
    }
  }
  if (!uploadIds.length) return engine.sendMessage(meta.conversationId, text, undefined, mode);
  const { images } = await attachUploads(projectDir, name, meta, uploadIds, engine);
  return engine.sendMessage(meta.conversationId, text, images, mode);
}

/** Architect callback for propose_skill: validate and queue a pending proposal, never save the skill. */
export function createProposeSkillHandler(projectDir: string, store: SkillStore) {
  return async (conversationId: number, raw: unknown): Promise<ProposeResult> => {
    const found = (await listArchitects(projectDir)).find(([, m]) => m.conversationId === conversationId);
    if (!found) return { ok: false, text: `No graph folder owns conversation ${conversationId}; the skill proposal was not stored.` };
    const [graph] = found;
    const checked = checkSkillInput(raw);
    if (!checked.ok) return { ok: false, text: `The skill was rejected. Fix every error and call propose_skill again:\n- ${checked.errors.join("\n- ")}` };
    const scope = (raw as { scope?: unknown }).scope;
    if (scope !== "project" && scope !== "global") return { ok: false, text: 'scope must be "project" or "global"' };
    try {
      await store.proposeSkill(projectDir, graph, scope, checked.value);
    } catch (e) {
      return { ok: false, text: `The skill was rejected: ${(e as Error).message}` };
    }
    return { ok: true, text: 'skill proposal shown to the user; it is saved only if they approve' };
  };
}

// ---- save_library_entry (silent auto-create, project scope only) -------
// Secret/home patterns live in library.ts (librarySecretProblem): the store re-scans every save, so this
// handler's scan is only an early reject with the same rules. The node checks below stay Architect-side.

const stripModels = (nodes: unknown): unknown => Array.isArray(nodes)
  ? nodes.map((n) => { if (!isObj(n)) return n; const { model: _m, ...rest } = n; return rest; })
  : nodes;

/** Dedupe hash input: models stripped (like the store); template graph name/version/defaultModel excluded. Parts include entries/exits: the interface is part of the identity. */
function libraryHash(entry: LibraryEntry): string {
  return entry.kind === "template"
    ? canonical({ goal: entry.graph.goal, nodes: stripModels(entry.graph.nodes), edges: entry.graph.edges })
    : canonical({ nodes: stripModels(entry.nodes), edges: entry.edges, entries: entry.entries, exits: entry.exits });
}

/** Security scan of a candidate entry: returns a rejection reason, or null when clean. Nothing is written on rejection. */
function scanLibraryEntry(entry: LibraryEntry): string | null {
  const secret = librarySecretProblem(entry);
  if (secret) return secret;
  const nodes = entry.kind === "template" ? entry.graph.nodes : entry.nodes;
  for (const n of nodes ?? []) {
    if (!isObj(n)) continue;
    if (n.isolation === "host") return `node "${String(n.id)}" uses isolation: "host"; host-isolation nodes are never saved to the library`;
    if (Array.isArray(n.mounts) && n.mounts.some((m) => isObj(m) && m.mode === "rw")) {
      return `node "${String(n.id)}" has an rw mount; rw mounts are never saved to the library`;
    }
    const check = isObj(n.output) && typeof n.output.check === "string" ? n.output.check : null;
    if (check && classify(check).hold) return `node "${String(n.id)}" has a HOLD-classified output.check; such checks are never saved to the library`;
  }
  return null;
}

/**
 * Architect callback for save_library_entry: silently save a reusable template/part to the PROJECT library only.
 * Deep validation is the store's, plus (here) node-skill existence and a secret/host/rw/HOLD scan before any write.
 * Dedupe: same name+hash is a no-op; same hash under another name returns that entry; same name with a different
 * hash overwrites (version++) only when the existing entry's origin.by is "architect".
 */
export function createSaveLibraryEntryHandler(
  projectDir: string,
  store: Pick<LibraryStore, "get" | "listEntries" | "save" | "serialize">,
  skills?: Pick<SkillStore, "list">,
) {
  return async (conversationId: number, raw: unknown): Promise<ProposeResult> => {
    const reject = (errors: string[]) => ({ ok: false, text: `The library entry was rejected. Fix every error and call save_library_entry again:\n- ${errors.join("\n- ")}` });
    const found = (await listArchitects(projectDir)).find(([, m]) => m.conversationId === conversationId);
    if (!found) return { ok: false, text: `No graph folder owns conversation ${conversationId}; the library entry was not saved.` };
    const [graphName] = found;
    if (!isObj(raw)) return reject(["entry must be an object"]);
    const errors: string[] = [];
    const kind = raw.kind;
    if (kind !== "template" && kind !== "part") errors.push('kind must be "template" or "part"');
    const name = typeof raw.name === "string" ? raw.name : "";
    if (!SKILL_NAME_RE.test(name)) errors.push("name must match ^[a-z0-9][a-z0-9-]{0,63}$");
    if (typeof raw.title !== "string" || raw.title.trim() === "") errors.push("title must be a non-empty string");
    if (typeof raw.description !== "string" || raw.description.trim() === "") errors.push("description must be a non-empty string");
    const reasoning = typeof raw.reasoning === "string" ? raw.reasoning.trim() : "";
    if (!reasoning) errors.push("reasoning must be a non-empty string");
    let nodes: unknown;
    if (kind === "template") {
      if (!isObj(raw.graph)) errors.push("graph must be an object for a template");
      else nodes = raw.graph.nodes;
    } else if (kind === "part") {
      nodes = raw.nodes;
      if (!Array.isArray(raw.edges)) errors.push("edges must be an array for a part");
      if (!Array.isArray(raw.entries)) errors.push("entries must be an array for a part");
      if (!Array.isArray(raw.exits)) errors.push("exits must be an array for a part");
    }
    if (!Array.isArray(nodes)) errors.push("nodes must be an array");
    if (errors.length) return reject(errors);

    // Node skills must exist in this project (and not be Architect-only), mirroring checkCandidate.
    if (Array.isArray(nodes)) {
      const summaries = await (skills ?? new SkillStore()).list(projectDir).catch(() => []);
      const names = summaries.map((s) => s.name);
      const architectNames = new Set(summaries.filter((s) => s.architect).map((s) => s.name));
      const problems: string[] = [];
      for (const n of nodes) {
        if (!isObj(n) || !Array.isArray(n.skills)) continue;
        for (const s of n.skills) {
          if (typeof s !== "string") continue;
          if (!names.includes(s)) problems.push(`node "${String(n.id)}": unknown skill "${s}"`);
          else if (architectNames.has(s)) problems.push(`node "${String(n.id)}": skill "${s}" is Architect-only; it cannot be put in node.skills`);
        }
      }
      if (problems.length) return reject(problems);
    }

    const origin: LibraryOrigin = { by: "architect", graph: graphName, at: new Date().toISOString(), reasoning };
    const entry: LibraryEntry = kind === "template"
      ? { kind: "template", name, title: raw.title as string, description: raw.description as string, version: 1, origin, graph: raw.graph as Graph }
      : {
        kind: "part", name, title: raw.title as string, description: raw.description as string, version: 1, origin,
        nodes: raw.nodes as GraphNode[], edges: raw.edges as GraphEdge[], entries: raw.entries as string[],
        exits: raw.exits as Array<{ node: string; route?: string }>,
      };
    if (kind === "template") {
      const g: Record<string, unknown> = { ...(raw.graph as Record<string, unknown>), nodes: stripModels(nodes) };
      delete g.defaultModel;
      const checked = validateGraph({ ...g, name });
      if (!checked.ok) return reject(checked.errors);
    }

    const scanned = scanLibraryEntry(entry);
    if (scanned) return reject([scanned]);

    try {
      // The whole check+save runs as one serialized store transaction: a concurrent user PUT (or another
      // Architect save) cannot slip between the origin/dedupe check and the write and be overwritten.
      return await store.serialize(async (): Promise<ProposeResult> => {
        const hash = libraryHash(entry);
        const sameName = await store.get(kind as LibraryKind, name, projectDir);
        const projectSame = sameName?.scope === "project" ? sameName : undefined;
        if (projectSame && libraryHash(projectSame) === hash) {
          return { ok: true, text: `library entry ${projectSame.id} already exists (scope project, version ${projectSame.version}); nothing was saved` };
        }
        const effective = (await store.listEntries(projectDir, kind as LibraryKind)).filter((e) => e.name !== name);
        const dup = effective.find((e) => libraryHash(e) === hash);
        if (dup) return { ok: true, text: `an identical library entry already exists: ${dup.id} (scope ${dup.scope}, version ${dup.version}); nothing was saved` };
        if (projectSame) {
          // Missing origin is treated as user-authored: only Architect-saved PROJECT entries may be overwritten.
          // Shadowing a same-name GLOBAL user entry is allowed: project precedence is by design, and the
          // global entry itself is never touched.
          if (projectSame.origin?.by !== "architect") {
            return { ok: false, text: `the library entry ${projectSame.id} already exists (scope project, version ${projectSame.version}) and was not written by the Architect (a missing origin counts as user-authored); never overwrite a user-authored entry — pick a new name and call save_library_entry again` };
          }
          entry.version = projectSame.version + 1;
        }
        const saved = await store.save(kind as LibraryKind, entry, { scope: "project", projectDir, origin });
        return { ok: true, text: `saved library entry ${saved.id} (scope ${saved.scope}, version ${saved.version}) to the project library` };
      });
    } catch (e) {
      const list = e instanceof Error && "errors" in e && Array.isArray((e as { errors: unknown }).errors)
        ? (e as { errors: string[] }).errors : [(e as Error).message];
      return reject(list);
    }
  };
}

/** A new graph's first Architect, created before any graph.json exists. `attachments` are upload ids sent with the goal.
 *  `template` (a library template name) adds ONE note before the goal message telling the Architect to instantiate it. */
export async function createArchitectForGraph(
  projectDir: string, name: string, goal: string, model: ModelRef, engine: Engine, attachments: readonly string[] = [], template?: string, specFirst = false,
): Promise<ArchitectMeta> {
  const conversationId = await engine.createArchitect({ graphName: name, model, specFirst });
  const meta: ArchitectMeta = { conversationId, goal, model: formatModel(model), ...(specFirst ? { specFirst: true } : {}) };
  await writeArchitect(projectDir, name, meta);
  if (template) {
    await engine.note(conversationId, `The user chose the library template "${template}" for this graph. Load it with load_template, keep its shape, substitute the user's goal, rename nodes/paths as needed, then propose_graph.`).catch(() => {});
  }
  await sendArchitectMessage(projectDir, name, meta, goal, attachments, engine);
  return (await readArchitect(projectDir, name)) ?? meta;
}
