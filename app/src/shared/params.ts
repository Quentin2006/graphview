import type { GraphParam } from "./types.ts";

/** A declared parameter name: `${name}` in prompts and goals. */
export const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export type ParamValues = Record<string, string>;

/**
 * Replace `${name}` for each declared value. Placeholders without a value are left untouched, so
 * shell syntax like `${HOME}` in an ordinary prompt is never rewritten by accident.
 */
export function interpolateParams(text: string, values?: ParamValues): string {
  if (!values || !text.includes("${")) return text;
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) ? values[name]! : whole);
}

/** The form's starting values: every declared default. */
export function paramDefaults(params: readonly GraphParam[] | undefined): ParamValues {
  const out: ParamValues = Object.create(null);
  for (const p of params ?? []) if (p.default !== undefined) out[p.name] = p.default;
  return out;
}

/** Same values regardless of key order (a stored doc and a fresh resolve may differ only in insertion order). */
export function sameParams(a: ParamValues, b: ParamValues): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k]);
}

/** Declared parameters that still need a non-empty value. */
export function missingRequiredParams(params: readonly GraphParam[] | undefined, values: ParamValues): string[] {
  return (params ?? []).filter((p) => p.required && p.default === undefined && !values[p.name]?.trim()).map((p) => p.name);
}

/**
 * Check and fill launch values against a graph's declarations: unknown names are rejected, defaults
 * fill omitted fields, and required parameters must have a value. Returns only declared names.
 * `enforceRequired: false` fills defaults for an existing run that was started before the graph
 * gained a required parameter, instead of refusing to resume it.
 */
export function resolveGraphParams(
  params: readonly GraphParam[] | undefined,
  values: ParamValues | undefined,
  opts: { enforceRequired?: boolean } = {},
): { ok: true; values: ParamValues } | { ok: false; errors: string[] } {
  const declared = params ?? [];
  const byName = new Map(declared.map((p) => [p.name, p]));
  const errors: string[] = [];
  for (const name of Object.keys(values ?? {})) if (!byName.has(name)) errors.push(`unknown parameter "${name}"`);
  const out: ParamValues = Object.create(null);
  for (const p of declared) {
    const value = values?.[p.name] ?? p.default;
    if (value !== undefined) out[p.name] = value;
    if (opts.enforceRequired !== false && p.required && p.default === undefined && !value?.trim()) errors.push(`parameter "${p.name}" is required`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, values: out };
}

/** One named set of launch values, saved per graph in the browser. */
export interface LaunchProfile {
  name: string;
  values: ParamValues;
}

type ProfileStorage = Pick<Storage, "getItem" | "setItem">;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Saved profiles for a graph, dropping malformed entries instead of failing the launch form. */
export function readProfiles(storage: ProfileStorage, key: string): LaunchProfile[] {
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((p) => {
      if (!isRecord(p) || typeof p.name !== "string" || !p.name.trim() || !isRecord(p.values)) return [];
      const values: ParamValues = Object.create(null);
      for (const [k, v] of Object.entries(p.values)) if (typeof v === "string") values[k] = v;
      return [{ name: p.name, values }];
    });
  } catch {
    return [];
  }
}

/** Save (or replace by name) a profile and return the new list. */
export function saveProfile(storage: ProfileStorage, key: string, profile: LaunchProfile): LaunchProfile[] {
  const next = [...readProfiles(storage, key).filter((p) => p.name !== profile.name), profile];
  try { storage.setItem(key, JSON.stringify(next)); } catch { /* storage unavailable */ }
  return next;
}

/** Delete a profile by name and return the new list. */
export function deleteProfile(storage: ProfileStorage, key: string, name: string): LaunchProfile[] {
  const next = readProfiles(storage, key).filter((p) => p.name !== name);
  try { storage.setItem(key, JSON.stringify(next)); } catch { /* storage unavailable */ }
  return next;
}
