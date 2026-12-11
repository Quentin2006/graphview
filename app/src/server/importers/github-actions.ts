import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import type { Graph, GraphNode } from "../../shared/types.ts";
import { validateGraph } from "../../shared/validate.ts";
import { sanitizeName, unreservedSlug } from "../engine/titles.ts";
import { buildPrompt, goalFor, handoffPath, hardenSource, redactText, SOURCE_CAPS, truncate, uniqueSlug } from "./common.ts";
import { ReportBuilder } from "./report.ts";
import type { ConversionResult, ConvertOptions } from "./types.ts";

const FORMAT = "github-actions" as const;
const MAX_BYTES = 2 * 1024 * 1024;
/** yaml's default: enough for ordinary anchor reuse, still bounded for alias bombs. */
const MAX_ALIASES = 100;
const rec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => typeof v === "string" ? v : "";
const stringify = (v: unknown): string => typeof v === "string" ? v : JSON.stringify(v) ?? String(v);
const secretKey = (s: string): boolean => /secret|token|password|passwd|credential|private.?key|api.?key/i.test(s);
const redactValue = (s: string): string => redactText(s).replace(/\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g, "[configure secret $1 in Graphview]");
/**
 * The first duplicate mapping key, found in one pass over the composed tree. yaml's own
 * uniqueKeys check compares each key against every earlier pair (quadratic on big maps).
 * Matches its equality: scalar keys by value, other keys only by node identity. Aliases are
 * not resolved, so an alias bomb cannot fan this walk out.
 */
function duplicateKey(node: unknown): string | null {
  if (isMap(node)) {
    const seen = new Set<string>();
    for (const { key, value } of node.items) {
      if (isScalar(key)) {
        const id = typeof key.value + "\u0000" + String(key.value);
        if (seen.has(id)) return String(key.value);
        seen.add(id);
      }
      const found = duplicateKey(key) ?? duplicateKey(value);
      if (found !== null) return found;
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      const found = duplicateKey(item);
      if (found !== null) return found;
    }
  }
  return null;
}
function safe(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(safe);
  if (!rec(v)) return typeof v === "string" ? redactValue(v) : v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, secretKey(k) ? "[secret: " + k + "]" : safe(x)]));
}

export function convertGithubActions(text: string, options: ConvertOptions = {}): ConversionResult {
  const report = new ReportBuilder();
  const blocked = (errors: string[], code = "import-blocked"): ConversionResult => {
    errors.forEach(e => report.error(code, "", e));
    return { format: FORMAT, graph: null, errors, report: report.build() };
  };
  if (Buffer.byteLength(text, "utf8") > MAX_BYTES) return blocked(["the workflow exceeds the 2 MiB parser limit"]);
  // parseDocument stops at the second document, unlike parseAllDocuments, which keeps every parsed
  // document in memory before the single-document check can reject the input.
  let doc;
  // uniqueKeys stays off: its check is quadratic on large maps, and duplicateKey below is linear.
  try { doc = parseDocument(text, { uniqueKeys: false, prettyErrors: false }); }
  catch (e) { return blocked(["the GitHub Actions workflow is not valid YAML: " + (e as Error).message]); }
  if (doc.errors.some(e => e.code === "MULTIPLE_DOCS")) return blocked(["the GitHub Actions workflow must contain exactly one YAML document"]);
  if (doc.errors.length) return blocked(["the GitHub Actions workflow is not valid YAML: " + doc.errors[0]!.message]);
  const duplicate = duplicateKey(doc.contents);
  if (duplicate !== null) return blocked(["the GitHub Actions workflow is not valid YAML: duplicate key \"" + duplicate + "\""]);
  let parsed: unknown;
  try { parsed = doc.toJS({ maxAliasCount: MAX_ALIASES }); }
  catch (e) { return blocked(["the GitHub Actions workflow could not be expanded safely: " + (e as Error).message]); }
  if (!rec(parsed)) return blocked(["the GitHub Actions workflow must be an object"]);
  const hardened = hardenSource(parsed);
  if (hardened.droppedKeys) report.warning("dropped-unsafe-key", "", hardened.droppedKeys + " unsafe object key(s) were ignored");
  if (hardened.problem) return blocked([hardened.problem]);
  const wf = hardened.value as Record<string, unknown>;
  if (!rec(wf.jobs)) return blocked(["the GitHub Actions workflow must have a jobs object"]);
  const jobs = Object.entries(wf.jobs);
  if (!jobs.length) return blocked(["the workflow has no executable jobs"]);
  if (jobs.length > SOURCE_CAPS.maxNodes) return blocked(["the workflow exceeds the 200 job limit"]);
  const ids = new Set(jobs.map(([id]) => id)), taken = new Set<string>(), idByJob = new Map<string, string>();
  const nodes: GraphNode[] = [], edges: Graph["edges"] = [];
  for (const [jobId, raw] of jobs) {
    if (!rec(raw)) { report.warning("invalid-job", jobId, "job is not an object and was skipped"); continue; }
    const id = uniqueSlug(jobId, taken, 63); idByJob.set(jobId, id);
    const name = str(raw.name).trim() || jobId, notes: string[] = [], lines: string[] = [];
    if (typeof raw.uses === "string") {
      notes.push("Reusable workflow " + raw.uses + " was not fetched; review its steps manually.");
      report.warning("reusable-workflow-not-fetched", jobId, "reusable workflow was represented by a stub agent");
    }
    const steps = Array.isArray(raw.steps) ? raw.steps : [];
    for (const [i, step] of steps.entries()) {
      if (!rec(step)) continue;
      const label = str(step.name).trim() || "step " + (i + 1);
      if (step.uses !== undefined) {
        const uses = str(step.uses); lines.push(label + ": uses " + uses);
        if (rec(step.with)) lines.push("  with: " + JSON.stringify(safe(step.with)));
        if (/^actions\/checkout(?:@|$)/.test(uses)) report.info("checkout-not-needed", jobId, "actions/checkout was noted; Graphview lanes already clone the repository");
        if (/^actions\/setup-/i.test(uses)) { notes.push(label + " uses " + uses + "; runtime setup may need manual configuration."); report.warning("setup-action-not-imported", jobId, "setup action retained as a note"); }
      }
      if (step.run !== undefined) lines.push(label + " (" + (str(step.shell) || "default shell") + "):\n" + redactValue(str(step.run)));
      if (step["working-directory"] !== undefined) lines.push("  working-directory: " + stringify(step["working-directory"]));
      if (rec(step.env)) lines.push("  env names: " + Object.keys(step.env).join(", ") + "; values: " + JSON.stringify(safe(step.env)));
      if (step.if !== undefined) { lines.push("  if: " + stringify(step.if)); report.warning("step-if-note", jobId, "step if condition retained as a note"); }
    }
    if (steps.length) report.info("collapsed-steps", jobId, steps.length + " step(s) collapsed into this job prompt");
    if (raw.if !== undefined) { notes.push("Job condition: " + stringify(raw.if)); report.warning("job-if-note", jobId, "job if condition is a note, not executable routing"); }
    for (const key of ["continue-on-error", "timeout-minutes", "permissions", "concurrency", "artifacts", "container", "services", "strategy"]) {
      if (raw[key] === undefined) continue;
      notes.push(key + ": " + JSON.stringify(safe(raw[key])));
      const warning = ["container", "services", "strategy"].includes(key);
      report[warning ? "warning" : "info"](key === "strategy" ? "matrix-not-expanded" : key + "-not-imported", jobId, key + " retained as a prompt note");
    }
    if (rec(raw.env)) notes.push("Job env names: " + Object.keys(raw.env).join(", ") + "; values: " + JSON.stringify(safe(raw.env)));
    nodes.push({ id, title: truncate(redactText(name), 120) || id,
      prompt: buildPrompt({ format: "GitHub Actions", source: name, type: str(raw.uses) || "job", parameters: { steps: lines.join("\n"), notes: notes.join("\n") }, handoff: handoffPath(id) }),
      input: { files: [] }, output: { files: [handoffPath(id)], summary: true } });
  }
  if (!nodes.length) return blocked(["the workflow has no executable jobs"]);
  for (const [jobId, raw] of jobs) {
    if (!idByJob.has(jobId) || !rec(raw)) continue;
    const needs = typeof raw.needs === "string" ? [raw.needs] : Array.isArray(raw.needs) ? raw.needs : [];
    for (const need of new Set(needs)) {
      if (typeof need !== "string" || !ids.has(need) || !idByJob.has(need)) { report.warning("unknown-need", jobId, "unknown dependency " + String(need) + " was dropped"); continue; }
      edges.push({ from: idByJob.get(need)!, to: idByJob.get(jobId)!, label: "handoff from " + idByJob.get(need)! });
    }
  }
  if (edges.length > SOURCE_CAPS.maxEdges) return blocked(["the workflow exceeds the 2000 dependency limit"]);
  const adj = new Map(nodes.map(n => [n.id, [] as string[]]));
  for (const e of edges) adj.get(e.from)!.push(e.to);
  const active = new Set<string>(), done = new Set<string>();
  const visit = (id: string): boolean => { if (active.has(id)) return true; if (done.has(id)) return false; active.add(id); for (const to of adj.get(id) ?? []) if (visit(to)) return true; active.delete(id); done.add(id); return false; };
  if ([...adj.keys()].some(visit)) return blocked(["the workflow needs dependencies contain a cycle"], "needs-cycle");
  const parents = new Map(nodes.map(n => [n.id, edges.filter(e => e.to === n.id).map(e => e.from)]));
  for (const node of nodes) node.input.files = [...new Set(parents.get(node.id) ?? [])].map(handoffPath);
  const on = wf.on ?? wf["true"];
  const triggers = on === undefined ? [] : [typeof on === "string" ? on : Array.isArray(on) ? on.join(", ") : Object.keys(rec(on) ? on : {}).join(", ")].filter(Boolean);
  const source = str(wf.name).trim() || (options.fileName ? options.fileName.replace(/\.[^.]+$/, "") : "GitHub Actions workflow");
  const graph: Graph = { name: unreservedSlug(sanitizeName(source) || "github-actions-workflow"), goal: goalFor("GitHub Actions", source, triggers), version: 1, nodes, edges };
  report.count({ source: jobs.length, mapped: nodes.length, dropped: jobs.length - nodes.length, synthetic: 0 });
  const checked = validateGraph(graph);
  if (!checked.ok) { report.error("invalid-graph", "", "the converted graph failed validation"); return { format: FORMAT, graph, errors: checked.errors, report: report.build() }; }
  return { format: FORMAT, graph, errors: [], report: report.build() };
}
