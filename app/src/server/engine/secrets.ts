// Project secret store, layered env files and known-secret redaction.
//
// Secrets live OUTSIDE the repo, in the per-project data dir (paths.ts), mode 0600. A node declares
// the names it needs (`secrets: ["NAME"]`); only those are injected into that node's process. Env
// layers are project/graph files, lowest precedence first: .env < .env.graphview < .graph/<graph>/env,
// with the declared project secrets on top. Values loaded here are remembered process-wide so every
// read boundary (transcripts, run views, exports, notifications) can scrub them.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Graph, GraphNode } from "../../shared/types.ts";
import { SECRET_NAME_RE } from "../../shared/validate.ts";
import { projectDataDir } from "./paths.ts";

export { SECRET_NAME_RE };

/** More names than a node or project realistically needs; keeps a bad file from ballooning. */
export const MAX_SECRET_NAMES = 64;
/** One env value: a single line, no NUL. Env files and `exec --env-file` cannot carry more. */
export const MAX_SECRET_VALUE = 64 * 1024;

export type SecretStore = Record<string, string>;

export const secretsPath = (projectDir: string): string => join(projectDataDir(projectDir), "secrets.json");

/** A name problem, or null when it is a usable env name. */
export const secretNameProblem = (name: unknown): string | null =>
  typeof name !== "string" || !SECRET_NAME_RE.test(name)
    ? "secret names must be environment variable names matching ^[A-Za-z_][A-Za-z0-9_]*$"
    : null;

/** A value problem, or null. Values are write-only: never logged or returned. */
export function secretValueProblem(value: unknown): string | null {
  if (typeof value !== "string") return "secret value must be a string";
  if (!value) return "secret value must not be empty";
  if (value.length > MAX_SECRET_VALUE) return `secret value is too long (max ${MAX_SECRET_VALUE} bytes)`;
  if (/[\u0000\r\n]/.test(value)) return "secret value must be a single line without NUL";
  return null;
}

/** Read the store, tolerating a missing file and dropping malformed entries (never throwing on data). */
export function readSecretStore(projectDir: string): SecretStore {
  let text: string;
  try { text = readFileSync(secretsPath(projectDir), "utf8"); } catch { return {}; }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return {}; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: SecretStore = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (secretNameProblem(name) || secretValueProblem(value)) continue;
    out[name] = value as string;
  }
  return out;
}

/** Names only: the API and the UI never see values after a save. */
export const secretNames = (projectDir: string): string[] => Object.keys(readSecretStore(projectDir)).sort();

function writeSecretStore(projectDir: string, store: SecretStore): void {
  const file = secretsPath(projectDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Set (or replace) one secret. Returns the value problem, or null on success. */
export function setSecret(projectDir: string, name: string, value: string): string | null {
  const nameProblem = secretNameProblem(name);
  if (nameProblem) return nameProblem;
  const valueProblem = secretValueProblem(value);
  if (valueProblem) return valueProblem;
  const store = readSecretStore(projectDir);
  if (!(name in store) && Object.keys(store).length >= MAX_SECRET_NAMES) return `at most ${MAX_SECRET_NAMES} secrets per project`;
  store[name] = value;
  writeSecretStore(projectDir, store);
  rememberSecretValues([value]);
  return null;
}

/** Remove one secret; false when it was not stored. */
export function removeSecret(projectDir: string, name: string): boolean {
  const store = readSecretStore(projectDir);
  if (!(name in store)) return false;
  delete store[name];
  writeSecretStore(projectDir, store);
  return true;
}

/** 0600, as written; exposed for the API/tests to verify the store is private. */
export function secretStoreMode(projectDir: string): number | undefined {
  try { return statSync(secretsPath(projectDir)).mode & 0o777; } catch { return undefined; }
}

// ---- layered env files ---------------------------------------------------------------------

/** Lowest precedence first. The per-graph override lives under the graph's own .graph dir. */
export const envLayerPaths = (projectDir: string, graph: string): string[] => [
  join(projectDir, ".env"),
  join(projectDir, ".env.graphview"),
  ...(graph ? [join(projectDir, ".graph", graph, "env")] : []),
];

const ENV_LINE_RE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

/** A dotenv-lite parser: comments, `export`, single/double quotes and the usual escapes. */
export function parseEnv(text: string): { values: Record<string, string>; errors: string[] } {
  const values: Record<string, string> = {};
  const errors: string[] = [];
  const lines = text.split(/\r?\n/);
  for (const [i, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = ENV_LINE_RE.exec(line);
    if (!m) {
      // A malformed line is reported but never guessed at.
      if (!line.startsWith("#")) errors.push(`line ${i + 1}: not a NAME=value assignment`);
      continue;
    }
    const name = m[1]!;
    let value = m[2]!.trim();
    if (value.startsWith("\"")) {
      const end = value.lastIndexOf("\"");
      if (end <= 0) { errors.push(`line ${i + 1}: unterminated double quote`); continue; }
      value = value.slice(1, end).replace(/\\([nrt"\\])/g, (_, c: string) => c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c);
    } else if (value.startsWith("'")) {
      const end = value.lastIndexOf("'");
      if (end <= 0) { errors.push(`line ${i + 1}: unterminated single quote`); continue; }
      value = value.slice(1, end);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    const problem = secretValueProblem(value);
    if (problem) { errors.push(`line ${i + 1} (${name}): ${problem}`); continue; }
    values[name] = value;
  }
  return { values, errors };
}

/** Merged env layers for a graph: later files and later lines win. Missing files are empty. */
export function loadEnvLayers(projectDir: string, graph: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of envLayerPaths(projectDir, graph)) {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    Object.assign(out, parseEnv(text).values);
  }
  return out;
}

export interface NodeEnv {
  /** Exactly what this node's process gets (env layers + its declared secrets). */
  vars: Record<string, string>;
  /** Declared names with no stored value: never fail the node, just leave them unset. */
  missing: string[];
}

/** The env for one node: layered files, then only the secrets this node declares. */
export function nodeEnvFor(projectDir: string, graph: Pick<Graph, "name"> | null, node: Pick<GraphNode, "secrets"> | undefined): NodeEnv {
  const vars = loadEnvLayers(projectDir, graph?.name ?? "");
  const store = readSecretStore(projectDir);
  const missing: string[] = [];
  const used: string[] = [];
  for (const name of node?.secrets ?? []) {
    const value = store[name];
    if (value === undefined) { missing.push(name); continue; }
    vars[name] = value;
    used.push(value);
  }
  rememberSecretValues(used);
  return { vars, missing };
}

// ---- known-secret redaction ----------------------------------------------------------------

const REDACTED = "[redacted]";
// Shorter values would redact ordinary words/ids; real secrets are longer.
const MIN_RAW = 4;
const MIN_ENCODED = 8;
const known = new Set<string>();

/** Remember injected values for the rest of the process (idempotent). */
export function rememberSecretValues(values: Iterable<string>): void {
  for (const v of values) if (typeof v === "string" && v.length >= MIN_RAW) known.add(v);
}

export function knownSecretValues(): string[] { return [...known]; }
/** Tests only: values are process-wide and would leak between cases. */
export function forgetSecretValues(): void { known.clear(); }

/** Every encoding of one value that the redactor handles (raw, JSON, URL, base64/base64url). */
function encodings(value: string): string[] {
  const forms = new Set<string>([value]);
  forms.add(JSON.stringify(value).slice(1, -1));
  try { forms.add(encodeURIComponent(value)); } catch { /* lone surrogates: raw still covers it */ }
  forms.add(Buffer.from(value, "utf8").toString("base64"));
  forms.add(Buffer.from(value, "utf8").toString("base64url"));
  return [...forms].filter((f) => f.length >= (f === value ? MIN_RAW : MIN_ENCODED));
}

/**
 * Scrub every remembered secret (and its common encodings) from text. Longest form first so a
 * base64 form is never half-replaced by a shorter raw prefix. Best-effort, like export.ts.
 */
export function redactKnownSecretValues(text: string): string {
  if (!known.size || !text) return text;
  const forms = [...known].flatMap(encodings).sort((a, b) => b.length - a.length);
  let out = text;
  for (const form of forms) if (out.includes(form)) out = out.split(form).join(REDACTED);
  return out;
}

/** Deep variant for items, views and API payloads: strings only, structure preserved. */
export function redactKnownSecretValuesDeep<T>(value: T): T {
  if (!known.size) return value; // no injected secrets in this process: no clone, no cost
  if (typeof value === "string") return redactKnownSecretValues(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactKnownSecretValuesDeep(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactKnownSecretValuesDeep(v);
    return out as T;
  }
  return value;
}
