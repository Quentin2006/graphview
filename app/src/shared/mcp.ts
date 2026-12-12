/** MCP server configuration. Secret values are stored in credentials.json, never here. */
export type McpTransport =
  | { kind: "stdio"; command: string; args: string[]; cwd?: string }
  | { kind: "http"; url: string };

export interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  scope: "architect" | "nodes" | "both";
  transport: McpTransport;
  envNames?: string[];
  headerNames?: string[];
  timeoutSec?: number;
}

export interface McpServerSettings { enabled: boolean }

export const MCP_SERVER_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MCP_TIMEOUT_SEC = { default: 120, min: 5, max: 3600 } as const;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVER_FIELDS = ["id", "name", "enabled", "scope", "transport", "envNames", "headerNames", "timeoutSec"] as const;
const TRANSPORT_FIELDS = { stdio: ["kind", "command", "args", "cwd"], http: ["kind", "url"] } as const;

/** Reject fields we would otherwise clone into settings.json: only the allowlisted keys survive. */
function unknownField(object: Record<string, unknown>, allowed: readonly string[], where: string): string | null {
  const extra = Object.keys(object).filter((k) => !allowed.includes(k));
  return extra.length ? `${where}: unknown field ${extra.join(", ")} (secrets belong in the credential store)` : null;
}

export function mcpServerConfigProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "an MCP server must be an object";
  const s = value as Record<string, unknown>;
  if (typeof s.id !== "string" || !MCP_SERVER_ID_RE.test(s.id)) return "MCP server id must be a lowercase slug";
  const unknown = unknownField(s, SERVER_FIELDS, `MCP server ${s.id}`);
  if (unknown) return unknown;
  if (typeof s.name !== "string" || !s.name.trim()) return `MCP server ${s.id}: name must be non-empty`;
  if (typeof s.enabled !== "boolean") return `MCP server ${s.id}: enabled must be true or false`;
  if (!["architect", "nodes", "both"].includes(s.scope as string)) return `MCP server ${s.id}: invalid scope`;
  if (typeof s.transport !== "object" || s.transport === null || Array.isArray(s.transport)) return `MCP server ${s.id}: transport must be an object`;
  const t = s.transport as Record<string, unknown>;
  if (t.kind === "stdio") {
    const extra = unknownField(t, TRANSPORT_FIELDS.stdio, `MCP server ${s.id} transport`);
    if (extra) return extra;
    if (typeof t.command !== "string" || !t.command.trim() || !Array.isArray(t.args) || !t.args.every((x) => typeof x === "string")) return `MCP server ${s.id}: invalid stdio command or args`;
    if (t.cwd !== undefined && typeof t.cwd !== "string") return `MCP server ${s.id}: cwd must be a string`;
    if (s.headerNames !== undefined) return `MCP server ${s.id}: headerNames is only for HTTP transports`;
  } else if (t.kind === "http") {
    const extra = unknownField(t, TRANSPORT_FIELDS.http, `MCP server ${s.id} transport`);
    if (extra) return extra;
    if (typeof t.url !== "string") return `MCP server ${s.id}: HTTP URL must be a string`;
    try {
      const url = new URL(t.url);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
      if (url.username || url.password) return `MCP server ${s.id}: put HTTP credentials in the credential store, not the URL`;
    } catch { return `MCP server ${s.id}: HTTP URL must use http or https`; }
    if (s.envNames !== undefined) return `MCP server ${s.id}: envNames is only for stdio transports`;
  } else return `MCP server ${s.id}: transport kind must be stdio or http`;
  for (const key of ["envNames", "headerNames"] as const) {
    if (s[key] !== undefined && (!Array.isArray(s[key]) || !(s[key] as unknown[]).every((x) => typeof x === "string" && ENV_NAME_RE.test(x)))) return `MCP server ${s.id}: ${key} must contain valid names`;
  }
  if (s.timeoutSec !== undefined && (typeof s.timeoutSec !== "number" || !Number.isInteger(s.timeoutSec) || s.timeoutSec < MCP_TIMEOUT_SEC.min || s.timeoutSec > MCP_TIMEOUT_SEC.max)) return `MCP server ${s.id}: timeoutSec must be between ${MCP_TIMEOUT_SEC.min} and ${MCP_TIMEOUT_SEC.max}`;
  return null;
}

/**
 * Valid entries are kept and invalid ones dropped with an error each, so one typo never deletes the
 * rest of the list on the next settings write. `errors` is empty when everything was valid.
 */
export function checkMcpServers(value: unknown): { ok: true; value: McpServerConfig[]; errors: string[] } | { ok: false; errors: string[] } {
  if (!Array.isArray(value)) return { ok: false, errors: ["mcpServers must be a list"] };
  const errors: string[] = [];
  const seen = new Set<string>();
  const servers: McpServerConfig[] = [];
  for (const item of value) {
    const problem = mcpServerConfigProblem(item);
    if (problem) { errors.push(problem); continue; }
    const server = item as McpServerConfig;
    if (seen.has(server.id)) { errors.push(`MCP server id ${server.id} is used twice`); continue; }
    seen.add(server.id);
    servers.push(structuredClone(server));
  }
  return { ok: true, value: servers, errors };
}
