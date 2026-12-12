import { useRef, useState } from "react";
import type { Graph } from "../shared/types.ts";
import {
  deleteProfile, missingRequiredParams, paramDefaults, readProfiles, saveProfile, type LaunchProfile, type ParamValues,
} from "../shared/params.ts";
import { useEscapeClose } from "./modalEscape.ts";

/**
 * Whether Run should open the launch form instead of starting directly: a graph with parameters
 * before a fresh run, or resuming a run that has no stored values (paused before the feature, or a
 * continued child) so a required parameter can still be supplied.
 */
export function needsLaunchForm(graph: Graph | undefined, live: { status: string; params?: ParamValues } | null | undefined): boolean {
  if (!graph?.params?.length) return false;
  if (!live || live.status === "draft") return true;
  return live.status === "paused" && !live.params;
}

/**
 * Launch form for a graph's parameters. Values start from the last run (or defaults), and named
 * profiles are kept in this browser per graph.
 */
export function LaunchParamsDialog({ graph, initial, rerun, storageKey, onSubmit, onClose }: {
  graph: Graph;
  initial?: ParamValues;
  rerun: boolean;
  storageKey: string;
  onSubmit: (values: ParamValues) => void;
  onClose: () => void;
}) {
  const params = graph.params ?? [];
  const [values, setValues] = useState<ParamValues>(() => {
    const seed = paramDefaults(params);
    for (const p of params) if (initial?.[p.name] !== undefined) seed[p.name] = initial[p.name]!;
    return seed;
  });
  const [profiles, setProfiles] = useState<LaunchProfile[]>(() => readProfiles(localStorage, storageKey));
  const [profileName, setProfileName] = useState("");
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);
  useEscapeClose(onClose);
  const missing = missingRequiredParams(params, values);

  const submit = () => {
    if (missing.length) {
      setError(`Fill in: ${missing.join(", ")}`);
      return;
    }
    onSubmit(values);
  };
  const save = () => {
    const name = profileName.trim();
    if (!name) return;
    setProfiles(saveProfile(localStorage, storageKey, { name, values }));
    setProfileName("");
  };

  return (
    <div className="set-backdrop"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="set-dialog" role="dialog" aria-modal="true" aria-label="Run parameters" style={{ display: "block", maxWidth: 520 }} ref={dialogRef}>
        <div className="set-body" style={{ textAlign: "left" }}>
          <button type="button" className="iconbtn set-x" aria-label="Close run parameters" title="Close" onClick={onClose}>×</button>
          <section className="set-sec">
            <h3>{rerun ? "Run again with new values" : "Run parameters"}</h3>
            <div className="set-help">{graph.name} takes {params.length} parameter{params.length === 1 ? "" : "s"} for this run.</div>
            {params.map((p) => (
              <label className="set-field" key={p.name}>
                <span>{p.label || p.name}{p.required && p.default === undefined ? " (required)" : ""} <em>{`\${${p.name}}`}</em></span>
                {p.description && <span className="set-help">{p.description}</span>}
                <input className="txt" value={values[p.name] ?? ""} autoFocus={p === params[0]}
                  onChange={(e) => { setValues((v) => ({ ...v, [p.name]: e.target.value })); setError(""); }} />
              </label>
            ))}
            {error && <div className="errors">{error}</div>}
            <div className="set-field">
              <span>Launch profiles <em>saved in this browser</em></span>
              {profiles.length > 0 && (
                <div className="set-inline">
                  <select value="" onChange={(e) => {
                    const profile = profiles.find((x) => x.name === e.target.value);
                    if (!profile) return;
                    const next = paramDefaults(params);
                    for (const p of params) if (profile.values[p.name] !== undefined) next[p.name] = profile.values[p.name]!;
                    setValues(next);
                  }}>
                    <option value="">Load a profile…</option>
                    {profiles.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
                  </select>
                  {profiles.map((p) => (
                    <button key={p.name} type="button" className="sm" title={`Delete profile ${p.name}`}
                      onClick={() => setProfiles(deleteProfile(localStorage, storageKey, p.name))}>Delete {p.name}</button>
                  ))}
                </div>
              )}
              <div className="set-inline">
                <input className="txt" placeholder="Profile name" value={profileName}
                  onChange={(e) => setProfileName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); save(); } }} />
                <button type="button" className="sm" disabled={!profileName.trim()} onClick={save}>Save profile</button>
              </div>
            </div>
            <div className="set-actions set-footer">
              <button type="button" className="sm" onClick={onClose}>Cancel</button>
              <button type="button" className="sm primary" onClick={submit} disabled={missing.length > 0}>{rerun ? "Run again" : "Run"}</button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
