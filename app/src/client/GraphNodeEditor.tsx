import { useEffect, useRef, useState } from "react";
import type { Graph, GraphEdge, GraphNode, JoinSpec } from "../shared/types.ts";
import type { SkillSummary } from "../shared/skills.ts";
import { nodeKind, effectiveRuntime, validateGraph } from "../shared/validate.ts";
import { diffGraph, diffGraphAccess, type FieldChange, type GraphDiff } from "../shared/graphdiff.ts";
import { ApiError, type ProjectApi } from "./api.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { RUNTIME_IDS, RUNTIME_LABELS, type RuntimeId } from "../shared/runtime.ts";
import { getSettings, type ModelOption } from "./settingsApi.ts";
import { AccessList, EdgeChanges, FieldList } from "./ProposalDiff.tsx";
import { kindLabel } from "./kinds.ts";
import { accessFlags, diffCountsText } from "./proposalDiff.ts";
import { createDraftPersist, type DraftPersist } from "./draftPersist.ts";
import { edgeForGraph, shapeIncident } from "./editorDraft.ts";
import "./proposal-diff.css";

const lines = (xs: string[]): string[] => xs.map((s) => s.trim()).filter(Boolean);

/* Editor draft persistence: `graphview:draft:editor:<graphKey>:<nodeId>`, JSON {draft, incident}.
   Restored drafts re-run cleanDraft + validateGraph on save exactly as a fresh edit does. */
const EDITOR_DRAFT_CAP = 100_000;
const editorDraftKey = (graphKey: string, nodeId: string) => `graphview:draft:editor:${graphKey}:${nodeId}`;
function lsEditorRemove(key: string) { try { localStorage.removeItem(key); } catch { /* storage unavailable */ } }
const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Read and shape-check a saved editor draft; invalid JSON/shape is pruned and yields null. */
function readEditorDraft(key: string, node: GraphNode, origIncident: GraphEdge[]): { draft: GraphNode; incident: GraphEdge[] } | null {
  let raw: string | null = null;
  try { raw = localStorage.getItem(key); } catch { return null; }
  if (raw === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { lsEditorRemove(key); return null; }
  if (!isPlainObj(parsed) || !isPlainObj(parsed.draft) || parsed.draft.id !== node.id) { lsEditorRemove(key); return null; }
  const draft: GraphNode = { ...structuredClone(node), ...(parsed.draft as Partial<GraphNode>), id: node.id };
  const d = draft as unknown as Record<string, unknown>;
  // Fields the form renders directly must keep the node's shapes when the saved ones are garbled.
  if (!isPlainObj(d.input) || !Array.isArray((d.input as Record<string, unknown>).files)) d.input = structuredClone(node.input);
  if (!isPlainObj(d.output) || !Array.isArray((d.output as Record<string, unknown>).files)) d.output = structuredClone(node.output);
  if (d.condition !== undefined && !isPlainObj(d.condition)) delete d.condition;
  if (isPlainObj(d.condition) && !Array.isArray((d.condition as Record<string, unknown>).routes)) delete d.condition;
  if (d.join !== undefined && !isPlainObj(d.join)) delete d.join;
  const incident = shapeIncident(parsed.incident, origIncident);
  return { draft, incident };
}

/**
 * Draft as it will be sent: blank file lines dropped, kind-forced fields applied (per validate.ts).
 * Fields the form does not render but the validator allows for the kind are restored verbatim from
 * `orig` (milestone prompt: any string on non-agent; output.check on milestone/join: only condition
 * forbids it; output.summary: never rendered). Fields the validator forbids for the kind (skills/
 * mounts on milestone/condition, check on condition, model/isolation off their kinds) stay dropped —
 * the review diff shows those removals.
 */
function cleanDraft(draft: GraphNode, orig?: GraphNode): GraphNode {
  const d = structuredClone(draft);
  const kind = nodeKind(d);
  if (typeof d.title === "string") d.title = d.title.trim();
  if (typeof d.prompt === "string") d.prompt = d.prompt.trim();
  d.input = { ...d.input, files: lines(Array.isArray(d.input?.files) ? d.input.files : []) };
  d.output = { ...d.output, files: kind === "condition" || kind === "milestone" ? [] : lines(Array.isArray(d.output?.files) ? d.output.files : []) };
  if (kind === "milestone") delete d.model;
  if (orig?.output) {
    if ("summary" in orig.output) d.output.summary = orig.output.summary;
    if (kind === "milestone" && typeof orig.prompt === "string") d.prompt = orig.prompt;
    if (kind === "milestone" || kind === "join") {
      if ("check" in orig.output) d.output.check = orig.output.check; else delete d.output.check;
    }
  }
  if (kind === "condition") {
    delete d.output.check;
    if (d.condition) d.condition = {
      routes: (Array.isArray(d.condition.routes) ? d.condition.routes : []).map((r) => ({ name: r?.name ?? "", description: r?.description ?? "" })),
      ...(d.condition.default ? { default: d.condition.default } : {}),
    };
  }
  if (kind === "agent" && typeof d.output.check === "string") {
    const check = d.output.check.trim();
    if (check) d.output.check = check; else delete d.output.check;
  }
  if (kind !== "agent") delete d.isolation;
  if (kind !== "agent") delete d.when;
  // Skills/mounts/secrets are agent+join only (validate.ts); dedupe skills, trim mounts, drop empty rows/fields.
  if (kind !== "agent" && kind !== "join") { delete d.skills; delete d.mounts; delete d.secrets; }
  else {
    const skills = [...new Set((Array.isArray(d.skills) ? d.skills : []).map((s) => s.trim()).filter(Boolean))];
    if (skills.length) d.skills = skills; else delete d.skills;
    const mounts = (Array.isArray(d.mounts) ? d.mounts : [])
      .map((m) => ({ path: (m?.path ?? "").trim(), mode: m?.mode === "rw" ? "rw" as const : "ro" as const, why: (m?.why ?? "").trim() }))
      .filter((m) => m.path || m.why);
    if (mounts.length) d.mounts = mounts; else delete d.mounts;
    const secrets = [...new Set((Array.isArray(d.secrets) ? d.secrets : []).map((s) => s.trim()).filter(Boolean))];
    if (secrets.length) d.secrets = secrets; else delete d.secrets;
  }
  if (typeof d.model === "string" && !d.model.trim()) delete d.model;
  if (kind === "join" && d.join) {
    if (typeof d.join.criteria === "string") d.join.criteria = d.join.criteria.trim();
    if (d.join.mode === "merge-all") { delete d.join.pickBy; delete d.join.criteria; }
    else if (d.join.pickBy === "user") delete d.join.criteria;
  }
  return d;
}

/**
 * Expand input/output object changes into subfield changes for the review FieldList: its list
 * rendering drops a check-only output change (or shows only the before object), so files/check/
 * summary each become a change with correct before → after. A null check reads as absent.
 */
function previewFieldChanges(changes: FieldChange[]): FieldChange[] {
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  return changes.flatMap((c) => {
    if (c.field !== "output" && c.field !== "input") return [c];
    const b = (c.before ?? {}) as { files?: string[]; check?: string | null; summary?: unknown };
    const a = (c.after ?? {}) as { files?: string[]; check?: string | null; summary?: unknown };
    const out: FieldChange[] = [];
    if (!same(b.files, a.files)) out.push({ field: c.field, before: b.files, after: a.files });
    if (c.field === "output" && !same(b.check ?? undefined, a.check ?? undefined))
      out.push({ field: "check", before: b.check ?? undefined, after: a.check ?? undefined });
    if (c.field === "output" && !same(b.summary, a.summary)) out.push({ field: "summary", before: b.summary, after: a.summary });
    return out.length ? out : [c];
  });
}

/**
 * MVP human editor for one node: edits a local clone, validates the whole graph locally on save,
 * then PUTs it via `client.putGraph`. `onSaved` must refetch (the PUT response's live state is the
 * pre-write view). Edges incident to this node are edited here (see `incident` below); skills and
 * mounts too, on agent/join nodes only. Save is two-step: validate + diff preview, then confirm.
 */
export function GraphNodeEditor({ client, graph, node, models, locked = false, onSaved, onCancel, graphKey }: {
  client: ProjectApi; graph: Graph; node: GraphNode; models: ModelOption[];
  /** The run started while editing: fields and Save are disabled (the server also 409s). */
  locked?: boolean;
  onSaved: () => void; onCancel: () => void;
  /** `<projectId>/<graphName>` for draft persistence; falls back to the graph name. */
  graphKey?: string;
}) {
  // Every edge touching this node (original order); all other edges are preserved untouched.
  const origIncident = graph.edges.filter((e) => e.from === node.id || e.to === node.id).map((e) => ({ ...e }));
  const editDraftKey = editorDraftKey(graphKey ?? graph.name, node.id);
  const [initial] = useState(() => readEditorDraft(editDraftKey, node, origIncident) ?? { draft: structuredClone(node), incident: origIncident });
  const [draft, setDraft] = useState<GraphNode>(initial.draft);
  const [incident, setIncident] = useState<GraphEdge[]>(initial.incident);
  const pristineRef = useRef(JSON.stringify({ draft: structuredClone(node), incident: origIncident }));
  // Persist edits debounced (skipped past the cap); back to pristine clears the saved draft.
  const persistDraft = useRef<DraftPersist | null>(null);
  if (!persistDraft.current) persistDraft.current = createDraftPersist((k, v) => {
    try { localStorage.setItem(k, v); } catch { /* storage unavailable */ }
  });
  useEffect(() => {
    const payload = JSON.stringify({ draft, incident });
    if (payload === pristineRef.current) { persistDraft.current!.cancel(); lsEditorRemove(editDraftKey); return; }
    if (payload.length > EDITOR_DRAFT_CAP) { persistDraft.current!.cancel(); return; }
    persistDraft.current!.schedule(editDraftKey, payload);
  }, [editDraftKey, draft, incident]);
  // Selecting another node remounts the editor: write the pending edit instead of dropping it.
  useEffect(() => () => persistDraft.current!.flush(), [editDraftKey]);
  // Cancel the pending write too: discarding or saving must not be undone by the unmount flush.
  const clearDraft = () => { persistDraft.current!.cancel(); lsEditorRemove(editDraftKey); };
  /** Discarding the edit (Cancel button or Esc) also discards its persisted draft. */
  const cancel = () => { clearDraft(); onCancel(); };
  // Live graph updates replace the graph/node props while this editor stays mounted.
  // With no edits yet (draft still pristine, incl. no restored LS draft), resync to the
  // new prop instead of editing the stale snapshot forever; dirty drafts are kept
  // (the Confirm-time version check below recomputes their preview).
  const prevPropsRef = useRef({ graph, node });
  useEffect(() => {
    const prev = prevPropsRef.current;
    if (prev.graph === graph && prev.node === node) return;
    prevPropsRef.current = { graph, node };
    if (JSON.stringify({ draft, incident }) !== pristineRef.current) return;
    const freshNode = graph.nodes.find((n) => n.id === node.id) ?? node;
    const freshIncident = graph.edges.filter((e) => e.from === node.id || e.to === node.id).map((e) => ({ ...e }));
    const freshDraft = structuredClone(freshNode);
    pristineRef.current = JSON.stringify({ draft: freshDraft, incident: freshIncident });
    setDraft(freshDraft);
    setIncident(freshIncident);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, node]);
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  /** `version` is the graph version the snapshot was diffed against; a mismatch at Confirm recomputes. */
  const [preview, setPreview] = useState<{ diff: GraphDiff; draftGraph: Graph; version: number } | null>(null);
  const composingRef = useRef(false);
  const errorRef = useRef<HTMLUListElement>(null);
  const previewRef = useRef<HTMLElement>(null);
  // Failed save: bring the (sticky-footer) error summary into view; successful Save: the review.
  useEffect(() => { if (errors.length) errorRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }); }, [errors]);
  useEffect(() => { if (preview) previewRef.current?.scrollIntoView?.({ block: "start", behavior: "smooth" }); }, [preview]);
  // Add-edge row (direction via select — the minimal choice).
  const [newDir, setNewDir] = useState<"in" | "out">("out");
  const [newCounterpart, setNewCounterpart] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [newFork, setNewFork] = useState(false);
  const [newRoute, setNewRoute] = useState(() =>
    nodeKind(node) === "condition" ? node.condition?.routes?.[0]?.name ?? "" : "");
  // Effective skills for this project (project overrides global), self-loaded like ArchitectPanel's
  // mentions. Architect-only skills are never offered: they cannot go in node.skills.
  const [allSkills, setAllSkills] = useState<SkillSummary[]>([]);
  const [skillsLoaded, setSkillsLoaded] = useState(false);
  useEffect(() => {
    let dead = false;
    client.skills().then((skills) => {
      if (dead) return;
      setAllSkills(skills);
      setSkillsLoaded(true);
    }).catch(() => { if (!dead) setSkillsLoaded(true); /* selected names still render below */ });
    return () => { dead = true; };
  }, [client]);
  // The settings' default runtime is the last level of the effective runtime (node -> graph -> settings -> pi).
  const [settingsRuntime, setSettingsRuntime] = useState<RuntimeId | undefined>();
  useEffect(() => {
    const ac = new AbortController();
    getSettings(ac.signal).then((s) => setSettingsRuntime(s.defaultNodeRuntime)).catch(() => { /* keep pi */ });
    return () => ac.abort();
  }, []);
  const kind = nodeKind(draft);
  const errText = errors.join(" ").toLowerCase();
  const titleInvalid = errText.includes("title");
  const promptInvalid = errText.includes("prompt");
  const inputInvalid = errText.includes("input");
  const outputInvalid = errText.includes("output");
  const selectedSkills = Array.isArray(draft.skills) ? draft.skills : [];
  const offeredSkills = allSkills.filter((s) => !s.architect);
  const offeredNames = new Set(offeredSkills.map((s) => s.name));
  /** Selected names with no offerable row (architect-only or deleted skills): shown checked so they are never silently dropped. */
  const orphanSkills = selectedSkills.filter((s) => !offeredNames.has(s));
  const mounts = Array.isArray(draft.mounts) ? draft.mounts : [];
  const secrets = Array.isArray(draft.secrets) ? draft.secrets : [];
  const routes = Array.isArray(draft.condition?.routes) ? draft.condition.routes : [];
  /** Route names this condition's incident edges still use — those routes cannot be removed. */
  const usedRoutes = new Set(incident.filter((e) => e.from === node.id && e.route).map((e) => e.route));

  // Any draft change (node fields, edge rows, add row) invalidates a shown preview.
  const invalidate = () => setPreview(null);
  const editDraft = (fn: (d: GraphNode) => GraphNode) => { invalidate(); setDraft(fn); };
  const editEdge = (i: number, patch: Partial<GraphEdge>) => {
    invalidate();
    setIncident((es) => es.map((e, j) => (j === i ? { ...e, ...patch } : e)));
  };

  const others = graph.nodes.filter((n) => n.id !== node.id);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const incomingCount = incident.filter((e) => e.to === node.id && e.from !== node.id).length;
  /** What the node inherits when it has no runtime of its own: graph -> settings -> pi. */
  const inheritedRuntime: RuntimeId = graph.defaultRuntime ?? settingsRuntime ?? "pi";
  /** The runtime the node actually runs with (matches the engine): node -> graph -> settings -> pi. */
  const runtime = effectiveRuntime(draft, graph, settingsRuntime);
  const externalRuntime = runtime !== "pi";
  /** Advanced disclosure starts open iff a runtime field is already non-default at mount. */
  const [advOpen, setAdvOpen] = useState(() =>
    draft.isolation === "host" || !!draft.model?.trim() || draft.when === "settled" || (!!draft.runtime && draft.runtime !== "pi") || (!!graph.defaultRuntime && graph.defaultRuntime !== "pi")
    || (Array.isArray(draft.skills) && draft.skills.length > 0)
    || (Array.isArray(draft.mounts) && draft.mounts.length > 0)
    || (Array.isArray(draft.secrets) && draft.secrets.length > 0));
  const usedIn = new Set(incident.filter((e) => e.to === node.id).map((e) => e.from));
  const usedOut = new Set(incident.filter((e) => e.from === node.id).map((e) => e.to));
  /** Declared route names of `src` (the draft node when it is the source, else the graph node). */
  const routeNamesOf = (src?: GraphNode): string[] =>
    src && nodeKind(src) === "condition" ? (Array.isArray(src.condition?.routes) ? src.condition.routes : []).map((r) => r?.name ?? "").filter(Boolean) : [];
  const sourceOf = (e: GraphEdge): GraphNode | undefined =>
    e.from === node.id ? draft : byId.get(e.from);

  const setCounterpart = (i: number, dir: "in" | "out", counterpart: string) => {
    const e = incident[i]!;
    const patch: Partial<GraphEdge> = dir === "out" ? { to: counterpart } : { from: counterpart };
    const src = dir === "out" ? draft : byId.get(counterpart);
    const names = routeNamesOf(src);
    if (names.length) {
      if (!names.includes(e.route ?? "")) patch.route = names[0];
      patch.fork = undefined; // an edge leaving a condition may not be a fork edge
    } else patch.route = undefined;
    editEdge(i, patch);
  };

  const addSource = newDir === "out" ? draft : byId.get(newCounterpart);
  const addRoutes = routeNamesOf(addSource);
  const addIsCond = addRoutes.length > 0 || (!!addSource && nodeKind(addSource) === "condition");
  const usedForNew = newDir === "out" ? usedOut : usedIn;

  const changeNewDir = (dir: "in" | "out") => {
    invalidate();
    setNewDir(dir); setNewCounterpart(""); setNewFork(false);
    setNewRoute(dir === "out" ? draft.condition?.routes?.[0]?.name ?? "" : "");
  };
  const changeNewCounterpart = (v: string) => {
    invalidate(); setNewCounterpart(v);
    if (newDir === "in") {
      setNewRoute(routeNamesOf(byId.get(v))[0] ?? "");
      if (byId.get(v) && nodeKind(byId.get(v)!) === "condition") setNewFork(false);
    }
  };
  const addEdge = () => {
    if (!newCounterpart || usedForNew.has(newCounterpart)) return;
    invalidate();
    const e: GraphEdge = newDir === "out"
      ? { from: node.id, to: newCounterpart, label: newLabel }
      : { from: newCounterpart, to: node.id, label: newLabel };
    if (addIsCond && newRoute) e.route = newRoute;
    if (newFork && !addIsCond) e.fork = true;
    setIncident((es) => [...es, e]);
    setNewCounterpart(""); setNewLabel(""); setNewFork(false);
    setNewRoute(newDir === "out" ? draft.condition?.routes?.[0]?.name ?? "" : "");
  };

  /** Draft graph as sent: non-incident edges preserved in order, then the edited incident edges. */
  const buildGraph = (): Graph => {
    const cleaned = cleanDraft(draft, node);
    // External runtimes are container-only: the isolation select is disabled and shows Container,
    // so the saved node must match it (validate.ts rejects the combination anyway).
    if (effectiveRuntime(cleaned, graph, settingsRuntime) !== "pi") delete cleaned.isolation;
    const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
    nodes.set(cleaned.id, cleaned);
    const toEdge = (e: GraphEdge): GraphEdge => edgeForGraph(e, nodes.get(e.from));
    return {
      ...graph,
      nodes: graph.nodes.map((n) => (n.id === cleaned.id ? cleaned : n)),
      edges: [
        ...graph.edges.filter((e) => e.from !== node.id && e.to !== node.id),
        ...incident.map(toEdge),
      ],
    };
  };

  const save = async () => {
    if (locked || saving) return;
    // Friendly blank-field errors instead of the validator's "prompt must be a string" (prompt is
    // only validator-required on agent nodes; title on every kind).
    const localErrors: string[] = [];
    if (typeof draft.title !== "string" || !draft.title.trim()) localErrors.push("Title can't be blank");
    if (kind === "agent" && (typeof draft.prompt !== "string" || !draft.prompt.trim())) localErrors.push("Prompt can't be blank");
    if (localErrors.length) { setErrors(localErrors); setPreview(null); return; }
    const draftGraph = buildGraph();
    const result = validateGraph(draftGraph, { defaultRuntime: settingsRuntime });
    if (!result.ok) { setErrors(result.errors); setPreview(null); return; }
    setErrors([]);
    setPreview({ draftGraph, diff: diffGraph(graph, draftGraph), version: graph.version });
  };

  const confirmSave = async () => {
    if (locked || saving || !preview) return;
    // External change since the preview: recompute against the current graph instead
    // of PUTting the stale snapshot (the server CAS 409 still backstops the race).
    if (preview.version !== graph.version) { setPreview(null); void save(); return; }
    setSaving(true); setErrors([]);
    try { await client.putGraph(graph.name, preview.draftGraph); clearDraft(); onSaved(); }
    catch (e) { setErrors(e instanceof ApiError ? e.errors : [String(e)]); /* stay in Review on failure: preview snapshot + scroll preserved for retry */ }
    finally { setSaving(false); }
  };

  const edgeRow = (e: GraphEdge, i: number, dir: "in" | "out") => {
    const counterpart = dir === "out" ? e.to : e.from;
    const used = dir === "out" ? usedOut : usedIn;
    const src = sourceOf(e);
    const srcRoutes = routeNamesOf(src);
    const isCond = !!src && nodeKind(src) === "condition";
    return (
      <div className="edge-row" key={i}>
        <select aria-label={dir === "in" ? "Incoming from" : "Outgoing to"} value={counterpart}
          onChange={(ev) => setCounterpart(i, dir, ev.target.value)}>
          {counterpart && !others.some((o) => o.id === counterpart)
            ? <option value={counterpart}>{byId.get(counterpart)?.title ? `${byId.get(counterpart)!.title} (${counterpart})` : counterpart}</option> : null}
          {others.map((o) => (
            <option key={o.id} value={o.id} disabled={used.has(o.id) && o.id !== counterpart}>{o.title} ({o.id})</option>
          ))}
        </select>
        <input className="txt" aria-label="Edge label" placeholder="label" value={e.label}
          onChange={(ev) => editEdge(i, { label: ev.target.value })} />
        <label className="edge-fork"><input type="checkbox" checked={e.fork ?? false} disabled={isCond || e.on === "failure"}
          onChange={(ev) => editEdge(i, { fork: ev.target.checked ? true : undefined })} />Fork</label>
        <select aria-label="Edge outcome" value={e.on ?? ""}
          onChange={(ev) => editEdge(i, ev.target.value === "failure" ? { on: "failure", fork: undefined, route: undefined } : { on: undefined })}>
          <option value="">On success</option>
          <option value="failure">On failure</option>
        </select>
        {isCond && e.on !== "failure" && (
          <select aria-label="Route" value={e.route ?? ""}
            onChange={(ev) => editEdge(i, { route: ev.target.value || undefined })}>
            <option value="">(no route)</option>
            {srcRoutes.map((r) => <option key={r} value={r}>{r}</option>)}
            {e.route && !srcRoutes.includes(e.route) ? <option value={e.route}>{e.route}</option> : null}
          </select>
        )}
        <button type="button" className="sm" aria-label={`Delete edge to ${byId.get(e.to)?.title ?? e.to}`} onClick={() => { invalidate(); setIncident((es) => es.filter((_, j) => j !== i)); }}>Delete</button>
      </div>
    );
  };

  const previewNode = preview?.diff.nodes.find((n) => n.id === node.id);
  const previewChanges = previewNode ? previewFieldChanges(previewNode.changes) : [];
  const previewFlags = preview ? diffGraphAccess(preview.diff).flatMap(accessFlags) : [];

  return (
    <form className="node-edit" onSubmit={(e) => { e.preventDefault(); if (!composingRef.current) void save(); }}
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={() => { composingRef.current = false; }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || saving || e.defaultPrevented) return;
        // A popup/modal above the editor (model picker, mention list, lightbox, palette, settings) owns Escape first.
        if (document.querySelector(".mp-pop,.mention-pop,.lb-back,.pal-backdrop,.set-backdrop")) return;
        e.preventDefault(); e.stopPropagation();
        cancel();
      }}>
      {locked && <div className="node-edit-lock" role="alert">Graph is running — pause it to edit.</div>}
      <fieldset disabled={locked}>
        <div className="hint">{kindLabel(draft)} node · Lane “{draft.id}”</div>
        <label className="f">Title<input className="txt" aria-invalid={titleInvalid || undefined} value={draft.title ?? ""}
          onChange={(e) => editDraft((d) => ({ ...d, title: e.target.value }))} /></label>
        {kind !== "milestone" && <label className="f">Prompt<textarea rows={6} aria-invalid={promptInvalid || undefined} value={draft.prompt ?? ""}
          onChange={(e) => editDraft((d) => ({ ...d, prompt: e.target.value }))} /></label>}
        <div className="f"><span className="edge-sub">Files</span><span className="hint">Summary always required</span>
          <label className="f">In<span className="hint">One per line</span><textarea rows={3} aria-invalid={inputInvalid || undefined}
            value={(Array.isArray(draft.input?.files) ? draft.input.files : []).join("\n")}
            onChange={(e) => editDraft((d) => ({ ...d, input: { ...d.input, files: e.target.value.split("\n") } }))} /></label>
          {kind === "condition" || kind === "milestone"
            ? <div className="f"><span>Out</span><span className="hint">{kind === "condition" ? "No file output — routes elsewhere" : "Marker only — no files"}</span></div>
            : <label className="f">Out<span className="hint">One per line</span><textarea rows={3} aria-invalid={outputInvalid || undefined}
                value={(Array.isArray(draft.output?.files) ? draft.output.files : []).join("\n")}
                onChange={(e) => editDraft((d) => ({ ...d, output: { ...d.output, files: e.target.value.split("\n") } }))} /></label>}
          {kind === "agent" && <label className="f check-row">then check:<input className="txt" value={draft.output?.check ?? ""}
            placeholder="Optional check command"
            onChange={(e) => editDraft((d) => ({ ...d, output: { ...d.output, check: e.target.value } }))} /></label>}
        </div>
        {kind === "condition" && <div className="f"><span>Routes</span>
          {routes.map((r, i) => (
            <div className="route-row" key={i}>
              <input className="txt" aria-label={`Route ${i + 1} name`} placeholder="name" value={r?.name ?? ""}
                onChange={(e) => {
                  const oldName = r?.name ?? "";
                  const newName = e.target.value;
                  editDraft((d) => {
                    const def = d.condition?.default === oldName ? newName : d.condition?.default;
                    return { ...d, condition: { routes: routes.map((x, j) => (j === i ? { ...x, name: newName } : x)), ...(def ? { default: def } : {}) } };
                  });
                  // Keep incident edges leaving this condition on the renamed route.
                  if (newName !== oldName) {
                    setIncident((es) => es.map((x) => (x.from === node.id && x.route === oldName ? { ...x, route: newName } : x)));
                    if (oldName) setNewRoute((v) => (v === oldName ? newName : v));
                  }
                }} />
              <input className="txt" aria-label={`Route ${i + 1} description`} placeholder="description" value={r?.description ?? ""}
                onChange={(e) => editDraft((d) => ({ ...d, condition: { routes: routes.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)), ...(d.condition?.default ? { default: d.condition.default } : {}) } }))} />
              <button type="button" className="sm" disabled={usedRoutes.has(r?.name)} onClick={() => editDraft((d) => ({
                ...d, condition: {
                  routes: routes.filter((_, j) => j !== i),
                  ...(d.condition?.default && d.condition.default !== r?.name ? { default: d.condition.default } : {}),
                },
              }))}>Remove</button>
              {usedRoutes.has(r?.name) && <span className="hint">route in use by an edge — delete the edge first</span>}
            </div>
          ))}
          <div><button type="button" className="sm" onClick={() => editDraft((d) => ({
            ...d, condition: { routes: [...routes, { name: "", description: "" }], ...(d.condition?.default ? { default: d.condition.default } : {}) },
          }))}>Add route</button></div>
          <label className="f">Default route
            <select value={draft.condition?.default ?? ""}
              onChange={(e) => editDraft((d) => ({ ...d, condition: { routes, ...(e.target.value ? { default: e.target.value } : {}) } }))}>
              <option value="">(none)</option>
              {routes.map((r, i) => (r?.name ? <option key={i} value={r.name}>{r.name}</option> : null))}
            </select>
          </label>
        </div>}
        {kind === "join" && <>
          <label className="f">Join mode
            <select value={draft.join?.mode ?? "merge-all"}
              onChange={(e) => editDraft((d) => {
                const j: JoinSpec = { ...(d.join ?? { mode: "merge-all" }), mode: e.target.value as JoinSpec["mode"] };
                if (j.mode === "merge-all") { delete j.pickBy; delete j.criteria; }
                else if (!j.pickBy) j.pickBy = "agent";
                return { ...d, join: j };
              })}>
              <option value="merge-all">Merge all</option><option value="pick-one">Pick one</option>
            </select>
          </label>
          {draft.join?.mode === "pick-one" && <>
            <label className="f">Pick by
              <select value={draft.join.pickBy ?? "agent"}
                onChange={(e) => editDraft((d) => {
                  const j = { ...d.join!, pickBy: e.target.value as "agent" | "user" };
                  if (j.pickBy === "user") delete j.criteria;
                  return { ...d, join: j };
                })}>
                <option value="agent">Agent</option><option value="user">You</option>
              </select>
            </label>
            {(draft.join.pickBy ?? "agent") === "agent" && <label className="f">Criteria<textarea rows={3} value={draft.join.criteria ?? ""}
              onChange={(e) => editDraft((d) => ({ ...d, join: { ...d.join!, criteria: e.target.value } }))} /></label>}
          </>}
        </>}
        {kind !== "milestone" && <details className="adv-fold" open={advOpen} onToggle={(e) => setAdvOpen(e.currentTarget.open)}>
          <summary>Advanced</summary>
          <div className="adv-body">
          {kind === "agent" && <label className="f">Runtime
            <select aria-label="Node runtime" value={runtime} disabled={locked}
              onChange={(e) => editDraft((d) => { const nd: GraphNode = { ...d, runtime: e.target.value as RuntimeId }; if (nd.runtime !== "pi" && nd.isolation === "host") delete nd.isolation; if (nd.runtime === inheritedRuntime) delete nd.runtime; return nd; })}>
              {RUNTIME_IDS.map((id) => <option key={id} value={id}>{RUNTIME_LABELS[id]}</option>)}
            </select>
            {externalRuntime && <span className="set-help">External runtimes require container isolation and may not be available yet.</span>}
          </label>}
          <div className="f"><span>Model</span>
            {externalRuntime ? <input aria-label="Runtime model" value={draft.model ?? ""} disabled={locked} placeholder="CLI default" onChange={(e) => editDraft((d) => { const nd = { ...d }; if (e.target.value.trim()) nd.model = e.target.value; else delete nd.model; return nd; })} /> : <ModelPicker compact allowAuto autoLabel="Auto (use my default model)" value={draft.model ?? null} models={models}
              label="Node model" placeholder="Auto (use my default model)" disabled={locked}
              onChange={(r) => editDraft((d) => { const nd = { ...d }; if (r) nd.model = r; else delete nd.model; return nd; })} />}
          </div>
          {kind === "agent" && <label className="f">Isolation
            <select value={externalRuntime ? "container" : draft.isolation ?? "container"} disabled={locked || externalRuntime}
              onChange={(e) => editDraft((d) => { const nd = { ...d }; if (e.target.value === "host") nd.isolation = "host"; else delete nd.isolation; return nd; })}>
              <option value="container">Container</option><option value="host">Host</option>
            </select>
            {draft.isolation === "host" && !externalRuntime && <span className="warn host-warn">Runs on the real machine with the host command gate instead of a container.</span>}
          </label>}
          {kind === "agent" && <label className="f check-row">
            <input type="checkbox" checked={draft.when === "settled"}
              onChange={(e) => editDraft((d) => { const nd = { ...d }; if (e.target.checked) nd.when = "settled"; else delete nd.when; return nd; })} />
            Collector: run when every parent settles (done, skipped, failed or needs-user)
          </label>}
        {(kind === "agent" || kind === "join") && (offeredSkills.length > 0 || orphanSkills.length > 0) && <div className="f"><span>Skills</span>
          {offeredSkills.map((s) => (
            <label className="skill-row" key={s.name}>
              <input type="checkbox" checked={selectedSkills.includes(s.name)}
                onChange={(e) => editDraft((d) => {
                  const cur = Array.isArray(d.skills) ? d.skills : [];
                  const next = e.target.checked ? [...new Set([...cur, s.name])] : cur.filter((x) => x !== s.name);
                  const nd = { ...d }; if (next.length) nd.skills = next; else delete nd.skills; return nd;
                })} />
              <span>{s.name}</span>
              <span className={`pill${s.scope === "project" ? " ok" : ""}`}>{s.scope}</span>
              {s.default && <span className="pill">default</span>}
              {s.description && <span className="mention-desc" title={s.description}>{s.description}</span>}
            </label>
          ))}
          {orphanSkills.map((name) => (
            <label className="skill-row" key={name}>
              <input type="checkbox" checked
                onChange={() => editDraft((d) => {
                  const next = (Array.isArray(d.skills) ? d.skills : []).filter((x) => x !== name);
                  const nd = { ...d }; if (next.length) nd.skills = next; else delete nd.skills; return nd;
                })} />
              <span>{name}</span>
              {skillsLoaded && <span className="hint">(not in this project's available skills)</span>}
            </label>
          ))}
          <span className="hint">Default skills also apply. Architect-only skills cannot be put on a node.</span>
        </div>}
        {(kind === "agent" || kind === "join") && <div className="f"><span>Mounts</span>
          <span className="hint">Folders on this machine, mounted at the same path. Reason required:</span>
          {draft.isolation === "host" && <span className="warn">Note: mounts only apply in containers — this node runs on the host, so these mounts have no effect.</span>}
          {mounts.map((m, i) => (
            <div className="mount-row" key={i}>
              <input className="txt" aria-label={`Mount ${i + 1} path`} placeholder="/absolute/path" value={m?.path ?? ""}
                onChange={(e) => editDraft((d) => ({ ...d, mounts: mounts.map((x, j) => (j === i ? { ...x, path: e.target.value } : x)) }))} />
              <select aria-label={`Mount ${i + 1} mode`} value={m?.mode ?? "ro"}
                onChange={(e) => editDraft((d) => ({ ...d, mounts: mounts.map((x, j) => (j === i ? { ...x, mode: e.target.value as "ro" | "rw" } : x)) }))}>
                <option value="ro">ro</option><option value="rw">rw</option>
              </select>
              <input className="txt" aria-label={`Mount ${i + 1} why`} placeholder="why (required)" value={m?.why ?? ""}
                onChange={(e) => editDraft((d) => ({ ...d, mounts: mounts.map((x, j) => (j === i ? { ...x, why: e.target.value } : x)) }))} />
              <button type="button" className="sm" onClick={() => editDraft((d) => ({ ...d, mounts: mounts.filter((_, j) => j !== i) }))}>Remove</button>
            </div>
          ))}
          {mounts.some((m) => m?.mode === "rw") && <span className="warn">A writable (rw) mount lets this node modify that host path.</span>}
          <div><button type="button" className="sm" onClick={() => editDraft((d) => ({ ...d, mounts: [...mounts, { path: "", mode: "ro", why: "" }] }))}>Add mount</button></div>
        </div>}
        {(kind === "agent" || kind === "join") && <label className="f">Secrets
          <input className="txt" aria-label="Node secrets" placeholder="NAME, OTHER_NAME" value={secrets.join(", ")}
            onChange={(e) => editDraft((d) => {
              const next = [...new Set(e.target.value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
              const nd = { ...d }; if (next.length) nd.secrets = next; else delete nd.secrets; return nd;
            })} />
          <span className="hint">Names from Settings → Secrets. Only these are injected into this node's process (env layers still apply).</span>
        </label>}
          </div>
        </details>}
        <div className="f edges"><span>Edges</span>
          {(incident.some((e) => e.fork) || newFork) && <div className="hint">Fork needs a sibling fork edge and a join to merge back.</div>}
          {incomingCount > 0
            ? <details className="in-fold"><summary>← {incomingCount} incoming</summary>
                {incident.map((e, i) => (e.to === node.id && e.from !== node.id ? edgeRow(e, i, "in") : null))}
              </details>
            : <><div className="edge-sub">Incoming</div><span className="hint">None</span></>}
          <div className="edge-sub">Outgoing</div>
          {incident.some((e) => e.from === node.id && e.to !== node.id)
            ? incident.map((e, i) => (e.from === node.id && e.to !== node.id ? edgeRow(e, i, "out") : null))
            : <span className="hint">None</span>}
          <div className="edge-add">
            <select aria-label="New edge direction" value={newDir}
              onChange={(e) => changeNewDir(e.target.value as "in" | "out")}>
              <option value="in">Incoming</option><option value="out">Outgoing</option>
            </select>
            <select aria-label="New edge counterpart" value={newCounterpart}
              onChange={(e) => changeNewCounterpart(e.target.value)}>
              <option value="">Select node…</option>
              {others.map((o) => <option key={o.id} value={o.id} disabled={usedForNew.has(o.id)}>{o.title} ({o.id})</option>)}
            </select>
            <input className="txt" aria-label="New edge label" placeholder="label" value={newLabel}
              onChange={(e) => { invalidate(); setNewLabel(e.target.value); }} />
            <label className="edge-fork"><input type="checkbox" checked={newFork} disabled={addIsCond}
              onChange={(e) => { invalidate(); setNewFork(e.target.checked); }} />Fork</label>
            {addIsCond && (
              <select aria-label="New edge route" value={newRoute}
                onChange={(e) => { invalidate(); setNewRoute(e.target.value); }}>
                <option value="">(no route)</option>
                {addRoutes.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            )}
            <button type="button" className="sm" disabled={!newCounterpart || usedForNew.has(newCounterpart)} onClick={addEdge}>Add edge</button>
          </div>
        </div>
      </fieldset>
      {preview && (
        <section className="pdiff-graph" ref={previewRef} aria-label="Save preview">
          <h3>Review changes</h3>
          <div className="pdiff-counts">{diffCountsText(preview.diff)}</div>
          <AccessList flags={previewFlags} />
          {previewNode && previewChanges.length > 0
            ? <FieldList changes={previewChanges} status={previewNode.status} />
            : <div className="pdiff-none">No field changes for this node.</div>}
          <h4>Edge changes</h4>
          <EdgeChanges edges={preview.diff.edges} />
        </section>
      )}
      <div className="node-edit-foot">
        {errors.length > 0 && <ul className="errors" ref={errorRef} tabIndex={-1}>{errors.map((err, i) => <li key={i}>{err}</li>)}</ul>}
        <div className="cactions">
          {preview ? <>
            <button type="button" className="sm" disabled={saving} onClick={() => setPreview(null)}>Back</button>
            <button type="button" className="sm" disabled={saving} onClick={cancel}>Cancel</button>
            <button type="button" className="primary sm" disabled={locked || saving} onClick={() => void confirmSave()}>{saving ? "Saving…" : "Confirm save"}</button>
          </> : <>
            <button type="button" className="sm" disabled={saving} onClick={cancel}>Cancel</button>
            <button type="submit" className="primary sm" disabled={locked || saving}>{saving ? "Saving…" : "Save"}</button>
          </>}
        </div>
      </div>
    </form>
  );
}
