// n8n workflow JSON -> Graphview Graph. Pure and deterministic: no disk, engine or network.
// Executable nodes become agents; if/switch/filter nodes with at least two wired outputs become
// conditions; triggers and sticky notes fold into the goal; disabled nodes are spliced away;
// cycle back-edges are dropped (loops are not converted in v1).
import type { ConditionRoute, Graph, GraphEdge, GraphNode } from "../../shared/types.ts";
import { validateGraph } from "../../shared/validate.ts";
import { sanitizeName, unreservedSlug } from "../engine/titles.ts";
import { buildPrompt, goalFor, handoffPath, hardenSource, redactText, SOURCE_CAPS, truncate, uniqueSlug } from "./common.ts";
import { ReportBuilder } from "./report.ts";
import type { ConversionResult, ConvertOptions } from "./types.ts";

const FORMAT = "n8n" as const;
const STICKY = "n8n-nodes-base.stickyNote";
const CONDITION_TYPES = new Set(["n8n-nodes-base.if", "n8n-nodes-base.switch", "n8n-nodes-base.filter"]);
const TRIGGER_TYPES = new Set([
  "n8n-nodes-base.webhook", "n8n-nodes-base.cron", "n8n-nodes-base.interval",
  "n8n-nodes-base.start", "n8n-nodes-base.formTrigger",
]);
const isTriggerType = (type: string): boolean => /trigger$/i.test(type) || TRIGGER_TYPES.has(type);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

interface SourceNode { name: string; type: string; params: unknown; disabled: boolean; raw: Record<string, unknown>; }
interface RawEdge { from: string; to: string; output: number; }
interface NodePlan { id: string; source: SourceNode; kind: "agent" | "condition"; routes: ConditionRoute[]; routeOf: Map<number, string>; }
interface PlannedEdge { from: string; to: string; route?: string; }

/** Indices of `main` outputs that have at least one connection, in ascending order. */
function wiredOutputs(connections: Record<string, unknown>, name: string): number[] {
  const conn = connections[name];
  if (!isRecord(conn) || !Array.isArray(conn.main)) return [];
  const wired: number[] = [];
  (conn.main as unknown[]).forEach((list, i) => { if (Array.isArray(list) && list.length) wired.push(i); });
  return wired;
}

/** Route names for a condition: true/false for if/filter, out-n (or fallback) for switch. */
function routesFor(node: SourceNode, wired: number[]): { routes: ConditionRoute[]; routeOf: Map<number, string> } {
  const routes: ConditionRoute[] = [];
  const routeOf = new Map<number, string>();
  const taken = new Set<string>();
  const params = isRecord(node.params) ? node.params : {};
  const fallback = isRecord(params.options) && typeof params.options.fallbackOutput === "number" ? params.options.fallbackOutput : undefined;
  wired.forEach((output) => {
    let raw: string;
    let description: string;
    if (node.type === "n8n-nodes-base.switch") {
      raw = output === fallback ? "fallback" : `out-${output + 1}`;
      description = output === fallback ? "No rule matched (fallback output)" : `Switch output ${output + 1} matched`;
    } else {
      raw = output === 0 ? "true" : output === 1 ? "false" : `out-${output + 1}`;
      description = output === 0 ? "The condition was true" : output === 1 ? "The condition was false" : `Output ${output + 1} was chosen`;
    }
    const name = uniqueSlug(raw, taken, 32);
    routeOf.set(output, name);
    routes.push({ name, description });
  });
  return { routes, routeOf };
}

/** Convert one n8n workflow export. */
export function convertN8n(text: string, options: ConvertOptions = {}): ConversionResult {
  const report = new ReportBuilder();
  const blocked = (errors: string[], code = "import-blocked"): ConversionResult => {
    for (const e of errors) report.error(code, "", e);
    return { format: FORMAT, graph: null, errors, report: report.build() };
  };

  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (e) { return blocked([`the n8n workflow is not valid JSON: ${(e as Error).message}`]); }
  if (!isRecord(parsed)) return blocked(["the n8n workflow must be a JSON object"]);
  const hard = hardenSource(parsed);
  if (hard.droppedKeys) report.warning("dropped-unsafe-key", "", `${hard.droppedKeys} unsafe object key(s) (__proto__/constructor/prototype) were ignored`);
  if (hard.problem) return blocked([hard.problem]);
  const wf = hard.value as Record<string, unknown>;
  if (!Array.isArray(wf.nodes)) return blocked(["the n8n workflow must have a nodes array"]);
  if (!isRecord(wf.connections)) return blocked(["the n8n workflow must have a connections object"]);
  if (wf.nodes.length > SOURCE_CAPS.maxNodes) return blocked([`the workflow has ${wf.nodes.length} nodes; the limit is ${SOURCE_CAPS.maxNodes}`]);
  const connections = wf.connections;

  // ---- source nodes ------------------------------------------------------
  const sources: SourceNode[] = [];
  const names = new Set<string>();
  const duplicates: string[] = [];
  for (const [i, raw] of wf.nodes.entries()) {
    if (!isRecord(raw)) return blocked([`nodes[${i}] is not an object`]);
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) return blocked([`nodes[${i}] has no name`]);
    if (names.has(name)) { duplicates.push(`duplicate n8n node name "${name}"`); continue; }
    names.add(name);
    sources.push({
      name,
      type: typeof raw.type === "string" ? raw.type : "",
      params: raw.parameters,
      disabled: raw.disabled === true,
      raw,
    });
  }
  if (duplicates.length) return blocked(duplicates, "duplicate-node-name");
  const byName = new Map(sources.map((n) => [n.name, n]));

  // ---- connections -------------------------------------------------------
  const rawEdges: RawEdge[] = [];
  const ignoredKinds = new Set<string>();
  for (const [from, conn] of Object.entries(connections)) {
    if (!isRecord(conn)) continue;
    for (const [kind, outputs] of Object.entries(conn)) {
      if (kind !== "main") {
        if (byName.has(from) && !ignoredKinds.has(kind)) {
          ignoredKinds.add(kind);
          report.info("connection-kind-ignored", from, `connections of kind "${kind}" are not imported`);
        }
        continue;
      }
      if (!Array.isArray(outputs)) continue;
      outputs.forEach((list, output) => {
        if (!Array.isArray(list)) return;
        for (const target of list) {
          if (!isRecord(target) || typeof target.node !== "string") continue;
          if (!byName.has(target.node)) {
            report.warning("edge-unknown-target", from, `connection to unknown node "${target.node}" was dropped`);
            continue;
          }
          rawEdges.push({ from, to: target.node, output });
        }
      });
    }
  }
  if (rawEdges.length > SOURCE_CAPS.maxEdges) return blocked([`the workflow has ${rawEdges.length} connections; the limit is ${SOURCE_CAPS.maxEdges}`]);

  // ---- classify ----------------------------------------------------------
  const plans = new Map<string, NodePlan>();
  const idTaken = new Set<string>();
  const triggerNames: string[] = [];
  const stickyNotes: string[] = [];
  for (const n of sources) {
    if (n.type === STICKY) {
      report.info("sticky-note", n.name, "sticky note folded into the graph goal");
      if (isRecord(n.params) && typeof n.params.content === "string") stickyNotes.push(n.params.content);
      continue;
    }
    if (isTriggerType(n.type)) {
      report.info("dropped-trigger", n.name, "trigger inputs are listed in the graph goal; the imported graph starts manually");
      triggerNames.push(n.name);
      continue;
    }
    if (n.disabled && !options.includeDisabled) {
      report.warning("dropped-disabled", n.name, "the disabled node was dropped and its connections spliced");
      continue;
    }
    if (n.type && !n.type.startsWith("n8n-nodes-base."))
      report.warning("unsupported-type", n.name, `unknown node type "${n.type}" was converted to a generic agent`);
    if (n.raw.onError !== undefined)
      report.warning("on-error-ignored", n.name, "the node's error handling was not imported");
    if (isRecord(n.raw.credentials) && Object.keys(n.raw.credentials).length)
      report.info("credentials-not-imported", n.name, `credentials (${Object.keys(n.raw.credentials).join(", ")}) were not imported; configure them in Graphview`);
    if (/\{\{[\s\S]*?\}\}/.test(JSON.stringify(n.params ?? {})))
      report.warning("unresolved-expression", n.name, "n8n expressions were kept as text and are not resolved");

    const wired = wiredOutputs(connections, n.name);
    const isCondition = CONDITION_TYPES.has(n.type) && wired.length >= 2;
    const id = uniqueSlug(n.name, idTaken, 63);
    const { routes, routeOf } = isCondition ? routesFor(n, wired) : { routes: [], routeOf: new Map<number, string>() };
    plans.set(n.name, { id, source: n, kind: isCondition ? "condition" : "agent", routes, routeOf });
  }
  if (wf.pinData !== undefined) report.info("pinned-data-ignored", "", "pinned data was not imported");
  if (wf.staticData !== undefined) report.info("static-data-ignored", "", "static data was not imported");
  if (!plans.size) return blocked(["the workflow has no executable nodes"]);

  // ---- edges, splicing disabled nodes ------------------------------------
  const enabled = new Set(plans.keys());
  const splicedConditions = new Set<string>();
  const outgoing = new Map<string, RawEdge[]>();
  for (const e of rawEdges) {
    if (!outgoing.has(e.from)) outgoing.set(e.from, []);
    outgoing.get(e.from)!.push(e);
  }
  /** Enabled reachable targets of `start`, walking through disabled nodes. */
  const resolveTargets = (start: string): string[] => {
    const found: string[] = [];
    const seen = new Set<string>();
    const queue = [start];
    while (queue.length) {
      const name = queue.shift()!;
      if (seen.has(name)) continue;
      seen.add(name);
      if (enabled.has(name)) { found.push(name); continue; }
      const node = byName.get(name);
      if (!node || node.type === STICKY || isTriggerType(node.type)) continue;
      if (CONDITION_TYPES.has(node.type) && !splicedConditions.has(name)) {
        splicedConditions.add(name);
        report.warning("disabled-condition-spliced", name, "a condition was dropped, so its routes become plain edges");
      }
      for (const e of outgoing.get(name) ?? []) queue.push(e.to);
    }
    return found;
  };
  const planned: PlannedEdge[] = [];
  for (const e of rawEdges) {
    if (!enabled.has(e.from)) continue;
    const plan = plans.get(e.from)!;
    const route = plan.kind === "condition" ? plan.routeOf.get(e.output) : undefined;
    if (plan.kind === "condition" && route === undefined) continue; // an output with no route
    for (const toName of resolveTargets(e.to)) {
      const to = plans.get(toName)!.id;
      if (to === plan.id) { report.warning("dropped-self-edge", plan.id, `connection ${plan.id} → ${to} became a self-edge and was dropped`); continue; }
      planned.push({ from: plan.id, to, ...(route !== undefined ? { route } : {}) });
    }
  }

  // ---- drop cycle back-edges, collapse duplicates -------------------------
  const adjacency = new Map<string, PlannedEdge[]>();
  for (const id of [...plans.values()].map((p) => p.id)) adjacency.set(id, []);
  for (const e of planned) adjacency.get(e.from)!.push(e);
  const state = new Map<string, 1 | 2>();
  const back = new Set<PlannedEdge>();
  const visit = (id: string): void => {
    state.set(id, 1);
    for (const e of adjacency.get(id) ?? []) {
      const s = state.get(e.to);
      if (s === 1) {
        back.add(e);
        report.warning("dropped-cycle-edge", id, `edge ${id} → ${e.to} closes a cycle; loops are not converted in v1`);
      } else if (s === undefined) visit(e.to);
    }
    state.set(id, 2);
  };
  for (const id of adjacency.keys()) if (!state.has(id)) visit(id);
  const kept: PlannedEdge[] = [];
  const seenEdges = new Set<string>();
  for (const e of planned) {
    if (back.has(e)) continue;
    const key = `${e.from}\0${e.to}`;
    if (seenEdges.has(key)) { report.warning("duplicate-edge", e.from, `duplicate edge ${e.from} → ${e.to} was collapsed`); continue; }
    seenEdges.add(key);
    kept.push(e);
  }

  // ---- conditions need an agent/condition parent -------------------------
  const parentsOf = new Map<string, string[]>();
  for (const e of kept) {
    if (!parentsOf.has(e.to)) parentsOf.set(e.to, []);
    parentsOf.get(e.to)!.push(e.from);
  }
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const queue = [from];
    while (queue.length) {
      const name = queue.shift()!;
      if (name === to) return true;
      if (seen.has(name)) continue;
      seen.add(name);
      for (const e of outgoing.get(name) ?? []) queue.push(e.to);
    }
    return false;
  };
  interface Synthetic { id: string; title: string; prompt: string; }
  const synthetic: Synthetic[] = [];
  const planIds = new Set([...plans.values()].map((p) => p.id));
  for (const plan of [...plans.values()].filter((p) => p.kind === "condition")) {
    const parents = parentsOf.get(plan.id) ?? [];
    if (parents.some((p) => planIds.has(p))) continue; // agent or condition parent already
    const trigger = triggerNames.find((t) => reaches(t, plan.source.name));
    const base = trigger ?? "start";
    const id = uniqueSlug(base, idTaken, 63);
    synthetic.push({
      id,
      title: truncate(redactText(trigger ? `${trigger} start` : "Start"), 120) || id,
      prompt: buildPrompt({ format: FORMAT, source: trigger ?? "start", type: "trigger", parameters: {}, handoff: handoffPath(id) }),
    });
    kept.push({ from: id, to: plan.id });
    report.warning("condition-without-parent", plan.source.name, `no agent feeds this condition; a start handoff node "${id}" was added`);
  }

  // ---- graph -------------------------------------------------------------
  const nodes: GraphNode[] = [];
  for (const plan of plans.values()) {
    const id = plan.id;
    const title = truncate(redactText(plan.source.name), 120) || id;
    if (plan.kind === "condition") {
      nodes.push({
        id, title,
        prompt: buildPrompt({ format: FORMAT, source: plan.source.name, type: plan.source.type, parameters: plan.source.params, routes: plan.routes }),
        input: { files: [] },
        output: { files: [], summary: true },
        kind: "condition",
        condition: { routes: plan.routes },
      });
    } else {
      nodes.push({
        id, title,
        prompt: buildPrompt({ format: FORMAT, source: plan.source.name, type: plan.source.type, parameters: plan.source.params, handoff: handoffPath(id) }),
        input: { files: [] },
        output: { files: [handoffPath(id)], summary: true },
      });
    }
  }
  for (const s of synthetic) {
    nodes.push({ id: s.id, title: s.title, prompt: s.prompt, input: { files: [] }, output: { files: [handoffPath(s.id)], summary: true } });
  }
  const edges: GraphEdge[] = kept.map((e) => ({
    from: e.from,
    to: e.to,
    label: e.route !== undefined ? `route ${e.route}` : `handoff from ${e.from}`,
    ...(e.route !== undefined ? { route: e.route } : {}),
  }));

  // Inputs: the handoffs of the nearest upstream agent ancestors (conditions produce nothing).
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const parents = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of edges) parents.get(e.to)!.push(e.from);
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  for (const n of nodes) {
    if ((n.kind ?? "agent") !== "agent") continue;
    const nearest = new Set<string>();
    const seen = new Set<string>([n.id]);
    const stack = [...(parents.get(n.id) ?? [])];
    while (stack.length) {
      const p = stack.pop()!;
      if (seen.has(p)) continue;
      seen.add(p);
      const pn = byId.get(p)!;
      if ((pn.kind ?? "agent") === "agent") nearest.add(p);
      else stack.push(...(parents.get(p) ?? []));
    }
    n.input.files = [...nearest].sort((a, b) => order.get(a)! - order.get(b)!).map(handoffPath);
  }

  const sourceName = typeof wf.name === "string" && wf.name.trim()
    ? wf.name.trim()
    : options.fileName ? options.fileName.replace(/\.[^.]+$/, "") : "n8n workflow";
  const graph: Graph = {
    name: unreservedSlug(sanitizeName(sourceName) || "n8n-workflow"),
    goal: goalFor(FORMAT, sourceName, triggerNames, stickyNotes.join("\n")),
    version: 1,
    nodes,
    edges,
  };
  report.count({ source: sources.length, mapped: plans.size, dropped: sources.length - plans.size, synthetic: synthetic.length });

  const checked = validateGraph(graph);
  if (!checked.ok) {
    report.error("invalid-graph", "", "the converted graph failed validation");
    return { format: FORMAT, graph, errors: checked.errors, report: report.build() };
  }
  return { format: FORMAT, graph, errors: [], report: report.build() };
}
