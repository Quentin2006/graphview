// Shared (browser + server) types and pure helpers for Graphview extensions.
// An extension is a folder with extension.json: custom node kinds over a builtin base kind and
// one-shot subprocess tools. Nothing here executes anything and there is no file I/O.
import { SKILL_NAME_RE } from "./skills.ts";

/** The only base kinds an extension kind may extend: join/milestone semantics are graph-structural. */
export type ExtensionBaseKind = "agent" | "condition";

export const EXTENSION_API_VERSION = 1;
export const EXT_KIND_PREFIX = "ext:";
export const EXT_TOOL_PREFIX = "ext.";
/** Serialized size limit of a node's config (bytes are approximated by UTF-16 length). */
export const EXTENSION_CONFIG_MAX_CHARS = 8 * 1024;
export const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const EXTENSION_KIND_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const EXTENSION_TOOL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// ---- ids -----------------------------------------------------------------
export function isExtKind(kind: string): kind is `ext:${string}` {
  return kind.startsWith(EXT_KIND_PREFIX);
}

/** The graph.json kind id of an extension kind. */
export function extKindId(extId: string, kindName: string): `ext:${string}` {
  return `${EXT_KIND_PREFIX}${extId}:${kindName}`;
}

/** Split "ext:<extId>:<kindName>", or null when it is not a well-formed extension kind id. */
export function parseExtKind(kind: string): { extId: string; kindName: string } | null {
  if (!isExtKind(kind)) return null;
  const rest = kind.slice(EXT_KIND_PREFIX.length);
  const at = rest.indexOf(":");
  if (at <= 0 || at === rest.length - 1) return null;
  const extId = rest.slice(0, at);
  const kindName = rest.slice(at + 1);
  if (!EXTENSION_ID_RE.test(extId) || !EXTENSION_KIND_NAME_RE.test(kindName)) return null;
  return { extId, kindName };
}

/** The namespaced tool name an extension tool is registered under. */
export function extToolName(extId: string, toolName: string): string {
  return `${EXT_TOOL_PREFIX}${extId}.${toolName}`;
}

// ---- config schema subset ------------------------------------------------
// Hand-written on purpose (no ajv): string | number | integer | boolean | string[] fields,
// object properties with required and additionalProperties. Every keyword outside this
// subset is rejected by validateConfigSchema so a manifest cannot smuggle in surprises.
export type ConfigFieldType = "string" | "number" | "integer" | "boolean" | "string[]";

export interface ConfigFieldSchema {
  type: ConfigFieldType;
  /** Allowed values (any JSON scalar); checked with JSON equality. */
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  /** ECMAScript regular expression source for string fields. */
  pattern?: string;
}

export interface ConfigSchema {
  type: "object";
  properties?: Record<string, ConfigFieldSchema>;
  required?: string[];
  additionalProperties?: boolean;
}

const OBJECT_KEYWORDS = new Set(["type", "properties", "required", "additionalProperties"]);
const FIELD_KEYWORDS = new Set(["type", "enum", "default", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "pattern"]);
const FIELD_TYPES: readonly ConfigFieldType[] = ["string", "number", "integer", "boolean", "string[]"];
/** Property names that would reach Object.prototype instead of a config field. */
const DANGEROUS_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Why a config value does not fit a field, or [] when it does. */
function checkField(f: ConfigFieldSchema, v: unknown, at: string): string[] {
  const errors: string[] = [];
  switch (f.type) {
    case "string":
      if (typeof v !== "string") return [`${at} must be a string`];
      if (f.minLength !== undefined && v.length < f.minLength) errors.push(`${at} must be at least ${f.minLength} characters`);
      if (f.maxLength !== undefined && v.length > f.maxLength) errors.push(`${at} must be at most ${f.maxLength} characters`);
      if (f.pattern !== undefined && !new RegExp(f.pattern).test(v)) errors.push(`${at} must match ${f.pattern}`);
      break;
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v)) return [`${at} must be a number`];
      if (f.minimum !== undefined && v < f.minimum) errors.push(`${at} must be at least ${f.minimum}`);
      if (f.maximum !== undefined && v > f.maximum) errors.push(`${at} must be at most ${f.maximum}`);
      break;
    case "integer":
      if (!Number.isInteger(v)) return [`${at} must be an integer`];
      if (f.minimum !== undefined && (v as number) < f.minimum) errors.push(`${at} must be at least ${f.minimum}`);
      if (f.maximum !== undefined && (v as number) > f.maximum) errors.push(`${at} must be at most ${f.maximum}`);
      break;
    case "boolean":
      if (typeof v !== "boolean") return [`${at} must be a boolean`];
      break;
    case "string[]":
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) return [`${at} must be an array of strings`];
      if (f.minItems !== undefined && v.length < f.minItems) errors.push(`${at} must have at least ${f.minItems} items`);
      if (f.maxItems !== undefined && v.length > f.maxItems) errors.push(`${at} must have at most ${f.maxItems} items`);
      break;
  }
  if (f.enum !== undefined && !f.enum.some((e) => JSON.stringify(e) === JSON.stringify(v)))
    errors.push(`${at} must be one of ${f.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  return errors;
}

/** Lint a manifest's config/input schema: it must stay inside the supported subset. */
export function validateConfigSchema(schema: unknown): string[] {
  const errors: string[] = [];
  if (!isObj(schema)) return ["must be an object"];
  if (schema.type !== "object") errors.push('type must be "object"');
  for (const k of Object.keys(schema)) if (!OBJECT_KEYWORDS.has(k)) errors.push(`unknown keyword "${k}"`);
  const props: Record<string, unknown> = isObj(schema.properties) ? schema.properties : {};
  if (schema.properties !== undefined && !isObj(schema.properties)) errors.push("properties must be an object");
  for (const [name, raw] of Object.entries(props)) {
    const at = `properties.${name}`;
    if (DANGEROUS_KEYS.has(name)) { errors.push(`${at}: "${name}" is not an allowed property name`); continue; }
    if (!isObj(raw)) { errors.push(`${at} must be an object`); continue; }
    for (const k of Object.keys(raw)) if (!FIELD_KEYWORDS.has(k)) errors.push(`${at}: unknown keyword "${k}"`);
    const type = raw.type as ConfigFieldType;
    if (!FIELD_TYPES.includes(type)) errors.push(`${at}.type must be one of ${FIELD_TYPES.map((t) => `"${t}"`).join(", ")}`);
    if (raw.enum !== undefined && !Array.isArray(raw.enum)) errors.push(`${at}.enum must be an array`);
    if (raw.pattern !== undefined) {
      if (typeof raw.pattern !== "string") errors.push(`${at}.pattern must be a string`);
      else { try { new RegExp(raw.pattern); } catch { errors.push(`${at}.pattern is not a valid regular expression`); } }
    }
    for (const k of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"] as const)
      if (raw[k] !== undefined && (typeof raw[k] !== "number" || !Number.isFinite(raw[k]))) errors.push(`${at}.${k} must be a number`);
    // A default that would fail its own field is a manifest bug, not a user error.
    if (raw.default !== undefined && FIELD_TYPES.includes(type)) errors.push(...checkField(raw as unknown as ConfigFieldSchema, raw.default, `${at}.default`));
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((r) => typeof r !== "string")) errors.push("required must be an array of strings");
    else for (const r of schema.required) if (!Object.hasOwn(props, r)) errors.push(`required names an unknown property "${r}"`);
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") errors.push("additionalProperties must be a boolean");
  return errors;
}

/** Check one value against the schema subset; `path` prefixes every error. */
export function validateConfigValue(schema: ConfigSchema | undefined, value: unknown, path = "config"): string[] {
  if (schema === undefined) return value === undefined ? [] : [`${path} is not accepted by this kind`];
  if (!isObj(value)) return [`${path} must be an object`];
  const errors: string[] = [];
  const props = schema.properties ?? {};
  for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) errors.push(`${path}: missing required "${key}"`);
  for (const [key, v] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key)) { errors.push(`${path}: field "${key}" is not allowed`); continue; }
    const field = Object.hasOwn(props, key) ? props[key] : undefined;
    if (!field) {
      if (schema.additionalProperties === false) errors.push(`${path}: unknown field "${key}"`);
      continue;
    }
    errors.push(...checkField(field, v, `${path}.${key}`));
  }
  return errors;
}

// ---- manifest ------------------------------------------------------------
export interface ExtensionKindCapabilities {
  /** May be the target of a fork edge (agent-base only). Defaults to the base kind's behaviour. */
  branchRoot?: boolean;
  /** May declare routes and route edges (condition-base only). Defaults to the base kind's behaviour. */
  routes?: boolean;
}

export interface ExtensionKindDefaults {
  /** Extra skills applied to every node of this kind. */
  skills?: string[];
  isolation?: "container" | "host";
}

export interface ExtensionKind {
  name: string;
  base: ExtensionBaseKind;
  label?: string;
  glyph?: string;
  description?: string;
  /** Short detail line on the canvas card; `{configKey}` placeholders are substituted. */
  detail?: string;
  /** Plain text prepended to the node's own prompt; `{configKey}` placeholders are substituted. */
  promptPrepend?: string;
  configSchema?: ConfigSchema;
  defaults?: ExtensionKindDefaults;
  /** Tool names declared by this manifest, added to the base kind's toolset. */
  tools?: string[];
  capabilities?: ExtensionKindCapabilities;
}

export interface ExtensionTool {
  name: string;
  description: string;
  /** argv of the one-shot subprocess; no shell. Tokens stay inside the extension directory. */
  argv: string[];
  inputSchema?: ConfigSchema;
  result?: "text" | "json";
  /** Tools that change files must opt in: they replay as "unsafe" and must dedupe on idempotencyKey. */
  writes?: boolean;
  /** Clamped to 1..600 seconds by the executor. */
  timeoutSec?: number;
  /** Host execution is a separate trust escalation; container is the default. */
  host?: boolean;
  /** 1 serializes this tool through the per-graph lock. */
  concurrency?: number;
}

export interface ExtensionManifest {
  apiVersion: number;
  id: string;
  version: string;
  title?: string;
  kinds?: ExtensionKind[];
  tools?: ExtensionTool[];
}

/** Builtin kind names an extension kind may not reuse (even though the id is namespaced). */
export const RESERVED_KIND_NAMES: ReadonlySet<string> = new Set(["agent", "condition", "join", "milestone"]);
/** Builtin tool names an extension tool may not reuse. */
export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "ask_user", "bash", "edit", "load_skill", "milestone_read", "pick_branch", "read", "read_graph_file",
  "spawn_subagent", "submit_output", "submit_review", "submit_route", "submit_summary", "write",
]);

/** Why an argv token is not confined to the extension directory, or null. */
export function argvProblem(token: string): string | null {
  if (token.includes("\0")) return "contains a NUL character";
  if (token.startsWith("/") || token.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(token) || token.startsWith("~"))
    return "must be relative to the extension directory";
  if (token.split(/[\\/]/).includes("..")) return 'must not contain a ".." segment';
  return null;
}

export type ManifestResult = { ok: true; manifest: ExtensionManifest } | { ok: false; errors: string[] };

/** Parse and lint one extension.json. Loading never executes anything. */
export function validateExtensionManifest(raw: unknown): ManifestResult {
  if (!isObj(raw)) return { ok: false, errors: ["manifest must be an object"] };
  const errors: string[] = [];
  if (raw.apiVersion !== EXTENSION_API_VERSION) errors.push(`apiVersion must be ${EXTENSION_API_VERSION}`);
  if (typeof raw.id !== "string" || !EXTENSION_ID_RE.test(raw.id)) errors.push("id must match ^[a-z0-9][a-z0-9-]{0,63}$");
  if (typeof raw.version !== "string" || !raw.version.trim()) errors.push("version must be a non-empty string");
  if (raw.title !== undefined && typeof raw.title !== "string") errors.push("title must be a string");

  const kindNames = new Set<string>();
  const kindTools: Array<{ at: string; tools: string[] }> = [];
  if (raw.kinds !== undefined) {
    if (!Array.isArray(raw.kinds)) errors.push("kinds must be an array");
    else raw.kinds.forEach((k: unknown, i: number) => {
      const at = `kinds[${i}]`;
      if (!isObj(k)) { errors.push(`${at} must be an object`); return; }
      if (typeof k.name !== "string" || !EXTENSION_KIND_NAME_RE.test(k.name)) errors.push(`${at}.name must match ^[a-z0-9][a-z0-9-]{0,31}$`);
      else if (RESERVED_KIND_NAMES.has(k.name)) errors.push(`${at}.name "${k.name}" is reserved`);
      else if (kindNames.has(k.name)) errors.push(`${at}.name "${k.name}" is a duplicate`);
      else kindNames.add(k.name);
      const base = k.base;
      if (base !== "agent" && base !== "condition") errors.push(`${at}.base must be "agent" or "condition"`);
      for (const f of ["label", "glyph", "description", "detail", "promptPrepend"] as const)
        if (k[f] !== undefined && typeof k[f] !== "string") errors.push(`${at}.${f} must be a string`);
      if (k.configSchema !== undefined) for (const e of validateConfigSchema(k.configSchema)) errors.push(`${at}.configSchema ${e}`);
      if (k.tools !== undefined) {
        if (!Array.isArray(k.tools) || k.tools.some((t) => typeof t !== "string")) errors.push(`${at}.tools must be an array of strings`);
        else if (new Set(k.tools).size !== k.tools.length) errors.push(`${at}.tools must not contain duplicates`);
        else kindTools.push({ at, tools: k.tools as string[] });
      }
      if (k.defaults !== undefined) {
        if (!isObj(k.defaults)) errors.push(`${at}.defaults must be an object`);
        else {
          if (k.defaults.skills !== undefined && (!Array.isArray(k.defaults.skills) || k.defaults.skills.some((s) => typeof s !== "string" || !SKILL_NAME_RE.test(s))))
            errors.push(`${at}.defaults.skills must be an array of skill names matching ^[a-z0-9][a-z0-9-]{0,63}$`);
          if (k.defaults.isolation !== undefined && k.defaults.isolation !== "container" && k.defaults.isolation !== "host")
            errors.push(`${at}.defaults.isolation must be "container" or "host"`);
        }
      }
      if (k.capabilities !== undefined) {
        if (!isObj(k.capabilities)) errors.push(`${at}.capabilities must be an object`);
        else for (const [cap, on] of Object.entries(k.capabilities)) {
          if (cap !== "branchRoot" && cap !== "routes") errors.push(`${at}.capabilities: unknown capability "${cap}"`);
          else if (typeof on !== "boolean") errors.push(`${at}.capabilities.${cap} must be a boolean`);
          else if (cap === "branchRoot" && base !== "agent") errors.push(`${at}.capabilities.branchRoot is only allowed for agent-base kinds`);
          else if (cap === "routes" && base !== "condition") errors.push(`${at}.capabilities.routes is only allowed for condition-base kinds`);
        }
      }
    });
  }

  const toolNames = new Set<string>();
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) errors.push("tools must be an array");
    else raw.tools.forEach((t: unknown, i: number) => {
      const at = `tools[${i}]`;
      if (!isObj(t)) { errors.push(`${at} must be an object`); return; }
      if (typeof t.name !== "string" || !EXTENSION_TOOL_NAME_RE.test(t.name)) errors.push(`${at}.name must match ^[a-z0-9][a-z0-9_-]{0,63}$`);
      else if (RESERVED_TOOL_NAMES.has(t.name)) errors.push(`${at}.name "${t.name}" is reserved`);
      else if (toolNames.has(t.name)) errors.push(`${at}.name "${t.name}" is a duplicate`);
      else toolNames.add(t.name);
      if (typeof t.description !== "string" || !t.description.trim()) errors.push(`${at}.description must be a non-empty string`);
      if (!Array.isArray(t.argv) || !t.argv.length || t.argv.some((a) => typeof a !== "string")) errors.push(`${at}.argv must be a non-empty array of strings`);
      else t.argv.forEach((a: string, j: number) => { const p = argvProblem(a); if (p) errors.push(`${at}.argv[${j}] ${p}`); });
      if (t.inputSchema !== undefined) for (const e of validateConfigSchema(t.inputSchema)) errors.push(`${at}.inputSchema ${e}`);
      if (t.result !== undefined && t.result !== "text" && t.result !== "json") errors.push(`${at}.result must be "text" or "json"`);
      if (t.writes !== undefined && typeof t.writes !== "boolean") errors.push(`${at}.writes must be a boolean`);
      if (t.host !== undefined && typeof t.host !== "boolean") errors.push(`${at}.host must be a boolean`);
      if (t.timeoutSec !== undefined && (!Number.isInteger(t.timeoutSec) || (t.timeoutSec as number) < 1 || (t.timeoutSec as number) > 600))
        errors.push(`${at}.timeoutSec must be an integer between 1 and 600`);
      if (t.concurrency !== undefined && (!Number.isInteger(t.concurrency) || (t.concurrency as number) < 1))
        errors.push(`${at}.concurrency must be a positive integer`);
    });
  }
  for (const k of kindTools) for (const name of k.tools)
    if (!toolNames.has(name)) errors.push(`${k.at}.tools: "${name}" is not a tool declared by this manifest`);

  if (!(Array.isArray(raw.kinds) && raw.kinds.length) && !(Array.isArray(raw.tools) && raw.tools.length))
    errors.push("manifest must declare at least one kind or tool");
  return errors.length ? { ok: false, errors } : { ok: true, manifest: raw as unknown as ExtensionManifest };
}

// ---- registry ------------------------------------------------------------
/** What validation needs to know about one extension kind. */
export interface KindDefinition {
  base: ExtensionBaseKind;
  capabilities?: ExtensionKindCapabilities;
  configSchema?: ConfigSchema;
}

/** Extension kinds available to validateGraph, keyed by "ext:<extId>:<kindName>". */
export type KindRegistry = ReadonlyMap<string, KindDefinition>;

export function kindRegistryFromManifests(manifests: readonly ExtensionManifest[]): Map<string, KindDefinition> {
  const out = new Map<string, KindDefinition>();
  for (const m of manifests)
    for (const k of m.kinds ?? [])
      out.set(extKindId(m.id, k.name), { base: k.base, capabilities: k.capabilities, configSchema: k.configSchema });
  return out;
}
