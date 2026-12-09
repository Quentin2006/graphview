import { useEffect, useState } from "react";
import type { Graph, GraphEdge, GraphNode, JoinSpec } from "../shared/types.ts";
import type { SkillSummary } from "../shared/skills.ts";
import { nodeKind, validateGraph } from "../shared/validate.ts";
import { diffGraph, diffGraphAccess, type GraphDiff } from "../shared/graphdiff.ts";
import { ApiError, type ProjectApi } from "./api.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import type { ModelOption } from "./settingsApi.ts";
import { AccessList, EdgeChanges, FieldList } from "./ProposalDiff.tsx";
import { accessFlags, diffCountsText } from "./proposalDiff.ts";
import "./proposal-diff.css";

const lines = (xs: string[]): string[] => xs.map((s) => s.trim()).filter(Boolean);

/** Draft as it will be sent: blank file lines dropped, kind-forced fields applied. */
function cleanDraft(draft: GraphNode): GraphNode {
  const d = structuredClone(draft);
  const kind = nodeKind(d);
  if (typeof d.title === "string") d.title = d.title.trim();
  if (typeof d.prompt === "string") d.prompt = d.prompt.trim();
  d.input = { ...d.input, files: lines(Array.isArray(d.input?.files) ? d.input.files : []) };
  d.output = { ...d.output, files: kind === "condition" || kind === "milestone" ? [] : lines(Array.isArray(d.output?.files) ? d.output.files : []) };
  if (kind === "milestone") { d.prompt = ""; delete d.model; }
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
  // Skills/mounts are agent+join only (validate.ts); dedupe skills, trim mounts, drop empty rows/fields.
  if (kind !== "agent" && kind !== "join") { delete d.skills; delete d.mounts; }
  else {
    const skills = [...new Set((Array.isArray(d.skills) ? d.skills : []).map((s) => s.trim()).filter(Boolean))];
    if (skills.length) d.skills = skills; else delete d.skills;
    const mounts = (Array.isArray(d.mounts) ? d.mounts : [])
      .map((m) => ({ path: (m?.path ?? "").trim(), mode: m?.mode === "rw" ? "rw" as const : "ro" as const, why: (m?.why ?? "").trim() }))
      .filter((m) => m.path || m.why);
    if (mounts.length) d.mounts = mounts; else delete d.mounts;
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
 * MVP human editor for one node: edits a local clone, validates the whole graph locally on save,
 * then PUTs it via `client.putGraph`. `onSaved` must refetch (the PUT response's live state is the
 * pre-write view). Edges incident to this node are edited here (see `incident` below); skills and
 * mounts too, on agent/join nodes only. Save is two-step: validate + diff preview, then confirm.
 */
export function GraphNodeEditor({ client, graph, node, models, locked = false, onSaved, onCancel }: {
  client: ProjectApi; graph: Graph; node: GraphNode; models: ModelOption[];
  /** The run started while editing: fields and Save are disabled (the server also 409s). */
  locked?: boolean;
  onSaved: () => void; onCancel: () => void;
}) {
  const [draft, setDraft] = useState<GraphNode>(() => structuredClone(node));
  // Every edge touching this node (original order); all other edges are preserved untouched.
  const [incident, setIncident] = useState<GraphEdge[]>(() =>
    graph.edges.filter((e) => e.from === node.id || e.to === node.id).map((e) => ({ ...e })));
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<{ diff: GraphDiff; draftGraph: Graph } | null>(null);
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
  const kind = nodeKind(draft);
  const selectedSkills = Array.isArray(draft.skills) ? draft.skills : [];
  const offeredSkills = allSkills.filter((s) => !s.architect);
  const offeredNames = new Set(offeredSkills.map((s) => s.name));
  /** Selected names with no offerable row (architect-only or deleted skills): shown checked so they are never silently dropped. */
  const orphanSkills = selectedSkills.filter((s) => !offeredNames.has(s));
  const mounts = Array.isArray(draft.mounts) ? draft.mounts : [];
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
    const cleaned = cleanDraft(draft);
    const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
    nodes.set(cleaned.id, cleaned);
    const toEdge = (e: GraphEdge): GraphEdge => {
      const src = nodes.get(e.from);
      const isCond = !!src && nodeKind(src) === "condition";
      const out: GraphEdge = { from: e.from, to: e.to, label: e.label };
      if (e.fork && !isCond) out.fork = true;
      if (isCond && e.route) out.route = e.route;
      return out;
    };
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
    const draftGraph = buildGraph();
    const result = validateGraph(draftGraph);
    if (!result.ok) { setErrors(result.errors); setPreview(null); return; }
    setErrors([]);
    setPreview({ draftGraph, diff: diffGraph(graph, draftGraph) });
  };

  const confirmSave = async () => {
    if (locked || saving || !preview) return;
    setSaving(true); setErrors([]);
    try { await client.putGraph(graph.name, preview.draftGraph); onSaved(); }
    catch (e) { setErrors(e instanceof ApiError ? e.errors : [String(e)]); setPreview(null); }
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
            ? <option value={counterpart}>{counterpart}</option> : null}
          {others.map((o) => (
            <option key={o.id} value={o.id} disabled={used.has(o.id) && o.id !== counterpart}>{o.id}</option>
          ))}
        </select>
        <input className="txt" aria-label="Edge label" placeholder="label" value={e.label}
          onChange={(ev) => editEdge(i, { label: ev.target.value })} />
        <label className="edge-fork"><input type="checkbox" checked={e.fork ?? false} disabled={isCond}
          onChange={(ev) => editEdge(i, { fork: ev.target.checked ? true : undefined })} />Fork</label>
        <select aria-label="Route" disabled={!isCond} value={e.route ?? ""}
          onChange={(ev) => editEdge(i, { route: ev.target.value || undefined })}>
          <option value="">(no route)</option>
          {srcRoutes.map((r) => <option key={r} value={r}>{r}</option>)}
          {e.route && !srcRoutes.includes(e.route) ? <option value={e.route}>{e.route}</option> : null}
        </select>
        <button type="button" className="sm" onClick={() => { invalidate(); setIncident((es) => es.filter((_, j) => j !== i)); }}>Delete</button>
      </div>
    );
  };

  const previewNode = preview?.diff.nodes.find((n) => n.id === node.id);
  const previewFlags = preview ? diffGraphAccess(preview.diff).flatMap(accessFlags) : [];

  return (
    <form className="node-edit" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      {errors.length > 0 && <ul className="errors">{errors.map((err, i) => <li key={i}>{err}</li>)}</ul>}
      {locked && <div className="node-edit-lock" role="alert">Graph is running — pause it to edit.</div>}
      <fieldset disabled={locked}>
        <label className="f">ID<input className="txt" disabled value={draft.id} /></label>
        <label className="f">Kind<input className="txt" disabled value={kind} /></label>
        <label className="f">Title<input className="txt" value={draft.title ?? ""}
          onChange={(e) => editDraft((d) => ({ ...d, title: e.target.value }))} /></label>
        {kind !== "milestone" && <label className="f">Prompt<textarea rows={6} value={draft.prompt ?? ""}
          onChange={(e) => editDraft((d) => ({ ...d, prompt: e.target.value }))} /></label>}
        <label className="f">Input files<span className="hint">One per line</span><textarea rows={3}
          value={(Array.isArray(draft.input?.files) ? draft.input.files : []).join("\n")}
          onChange={(e) => editDraft((d) => ({ ...d, input: { ...d.input, files: e.target.value.split("\n") } }))} /></label>
        {kind === "condition" || kind === "milestone"
          ? <label className="f">Output files<textarea disabled value="" />
              <span className="hint">{kind === "condition" ? "conditions produce a route, not files" : "milestone produces no files"}</span></label>
          : <label className="f">Output files<span className="hint">One per line</span><textarea rows={3}
              value={(Array.isArray(draft.output?.files) ? draft.output.files : []).join("\n")}
              onChange={(e) => editDraft((d) => ({ ...d, output: { ...d.output, files: e.target.value.split("\n") } }))} /></label>}
        {kind === "agent" && <label className="f">Output check<input className="txt" value={draft.output?.check ?? ""}
          placeholder="Optional check command"
          onChange={(e) => editDraft((d) => ({ ...d, output: { ...d.output, check: e.target.value } }))} /></label>}
        {kind !== "milestone" && <div className="f"><span>Model</span>
          <ModelPicker compact allowAuto autoLabel="Auto (graph default)" value={draft.model ?? null} models={models}
            label="Node model" placeholder="Default model" disabled={locked}
            onChange={(r) => editDraft((d) => { const nd = { ...d }; if (r) nd.model = r; else delete nd.model; return nd; })} />
        </div>}
        {kind === "agent" && <label className="f">Isolation
          <select value={draft.isolation ?? "container"}
            onChange={(e) => editDraft((d) => { const nd = { ...d }; if (e.target.value === "host") nd.isolation = "host"; else delete nd.isolation; return nd; })}>
            <option value="container">Container</option><option value="host">Host</option>
          </select>
          {draft.isolation === "host" && <span className="warn">Runs on the real machine with the host command gate instead of a container.</span>}
        </label>}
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
        {(kind === "agent" || kind === "join") && <div className="f"><span>Skills</span>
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
          {!offeredSkills.length && !orphanSkills.length && <span className="hint">{skillsLoaded ? "No skills available for this project." : "Loading skills…"}</span>}
          <span className="hint">Default skills also apply. Architect-only skills cannot be put on a node.</span>
        </div>}
        {(kind === "agent" || kind === "join") && <div className="f"><span>Mounts</span>
          <span className="hint">Host paths bind-mounted into the container at the same path. Why is required (a sentence).</span>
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
        <div className="f edges"><span>Edges</span>
          <div className="edge-sub">Incoming</div>
          {incident.some((e) => e.to === node.id && e.from !== node.id)
            ? incident.map((e, i) => (e.to === node.id && e.from !== node.id ? edgeRow(e, i, "in") : null))
            : <span className="hint">None</span>}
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
              {others.map((o) => <option key={o.id} value={o.id} disabled={usedForNew.has(o.id)}>{o.id}</option>)}
            </select>
            <input className="txt" aria-label="New edge label" placeholder="label" value={newLabel}
              onChange={(e) => { invalidate(); setNewLabel(e.target.value); }} />
            <label className="edge-fork"><input type="checkbox" checked={newFork} disabled={addIsCond}
              onChange={(e) => { invalidate(); setNewFork(e.target.checked); }} />Fork</label>
            <select aria-label="New edge route" disabled={!addIsCond} value={newRoute}
              onChange={(e) => { invalidate(); setNewRoute(e.target.value); }}>
              <option value="">(no route)</option>
              {addRoutes.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
            <button type="button" className="sm" disabled={!newCounterpart || usedForNew.has(newCounterpart)} onClick={addEdge}>Add edge</button>
          </div>
        </div>
      </fieldset>
      {preview && (
        <section className="pdiff-graph" aria-label="Save preview">
          <h3>Review changes</h3>
          <div className="pdiff-counts">{diffCountsText(preview.diff)}</div>
          <AccessList flags={previewFlags} />
          {previewNode && previewNode.changes.length > 0
            ? <FieldList changes={previewNode.changes} status={previewNode.status} />
            : <div className="pdiff-none">No field changes for this node.</div>}
          <h4>Edge changes</h4>
          <EdgeChanges edges={preview.diff.edges} />
        </section>
      )}
      <div className="cactions">
        {preview ? <>
          <button type="button" className="sm" disabled={saving} onClick={() => setPreview(null)}>Back</button>
          <button type="button" className="primary sm" disabled={locked || saving} onClick={() => void confirmSave()}>{saving ? "Saving…" : "Confirm save"}</button>
        </> : <>
          <button type="button" className="sm" disabled={saving} onClick={onCancel}>Cancel</button>
          <button type="submit" className="primary sm" disabled={locked || saving}>{saving ? "Saving…" : "Save"}</button>
        </>}
      </div>
    </form>
  );
}
