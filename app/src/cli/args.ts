import { parseArgs } from "node:util";

/** One parsed flag value: parseArgs gives strings, booleans or (for --scope) string arrays. */
export type FlagValue = string | boolean | string[] | undefined;

export interface CliArgs {
  command: string;
  /** `token create|list|revoke` style subcommand, when the command has one. */
  subcommand?: string;
  positionals: string[];
  values: Record<string, FlagValue>;
}

/**
 * Every flag of every command in one table. parseArgs is strict, so an unknown flag is a usage
 * error instead of being silently ignored.
 */
const OPTIONS = {
  name: { type: "string" },
  graph: { type: "string" },
  model: { type: "string" },
  wait: { type: "boolean" },
  json: { type: "boolean" },
  "approve-proposal": { type: "boolean" },
  "allow-host": { type: "boolean" },
  force: { type: "boolean" },
  timeout: { type: "string" },
  "proposal-timeout": { type: "string" },
  project: { type: "string" },
  url: { type: "string" },
  "task-id": { type: "string" },
  text: { type: "string" },
  fresh: { type: "boolean" },
  out: { type: "string" },
  scope: { type: "string", multiple: true },
  expires: { type: "string" },
  port: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export function parseCliArgs(argv: string[]): CliArgs {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  const [command = "help", maybeSub, ...rest] = positionals;
  const isToken = command === "token";
  return {
    command,
    ...(isToken && maybeSub !== undefined ? { subcommand: maybeSub } : {}),
    positionals: isToken ? rest : positionals.slice(1),
    values: values as Record<string, FlagValue>,
  };
}

const DURATION_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/;
const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `45m`, `90d`, `2h`, `30s`, `500ms`; a bare number uses `defaultUnit`. Null when unparsable. */
export function parseDuration(value: string, defaultUnit: "ms" | "s" | "m" | "h" | "d" = "m"): number | null {
  const match = DURATION_RE.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2] ?? defaultUnit;
  if (!Number.isFinite(amount)) return null;
  return amount * (UNIT_MS[unit] ?? UNIT_MS.m!);
}

/** The goal file's optional `--- key: value ---` frontmatter, stripped before it is sent. */
export interface GoalInput {
  goal: string;
  name?: string;
  model?: string;
  template?: string;
}

export function parseGoal(text: string, maxBytes = 1024 * 1024): GoalInput {
  let body = text;
  const front: Record<string, string> = {};
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (match) {
    body = text.slice(match[0].length);
    for (const line of match[1]!.split(/\r?\n/)) {
      const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (pair) front[pair[1]!] = pair[2]!.trim().replace(/^["']|["']$/g, "");
    }
  }
  const goal = body.trim();
  if (Buffer.byteLength(goal) > maxBytes) throw new Error(`goal is larger than the server's ${maxBytes} byte limit`);
  return {
    goal,
    ...(front.name ? { name: front.name } : {}),
    ...(front.model ? { model: front.model } : {}),
    ...(front.template ? { template: front.template } : {}),
  };
}

export const HELP = `graphview - headless CLI for a Graphview server

Usage:
  graphview run <goal.md|graph.json|-> [--name N] [--model p/id] [--wait] [--json]
                [--approve-proposal] [--allow-host] [--timeout 45m] [--proposal-timeout 10m] [--project DIR]
  graphview run --graph <name> [--wait] [--json]
  graphview wait <name> [--timeout 45m] [--json]
  graphview status <name> [--json]
  graphview runs [--json]
  graphview pause|resume <name> [--allow-host] [--force]
  graphview retry <name> <node> [--fresh] [--allow-host]
  graphview answer <name> <node> --task-id N --text "..."
  graphview validate <goal.md|graph.json>
  graphview export <name> [--out file.json] [--json]
  graphview token create --name ci [--scope run] [--project ID] [--expires 90d]
  graphview token list|revoke <id>
  graphview serve [--port N]

--json: every command except serve writes one {schemaVersion:1, ...} object (serve streams the server log).
--allow-host: needed to start, resume or retry on a graph whose nodes can run on the host (admin token).
--force: start/resume past run-preflight warnings (failures still block).

Server: --url > GRAPHVIEW_URL > <config dir>/cli.json > http://127.0.0.1:4317
Token:  GRAPHVIEW_TOKEN > <config dir>/cli-token (no --token flag: argv leaks into ps and shell history)
Config dir: GRAPHVIEW_CONFIG_DIR > ~/.config/graphview (shared with token create/list/revoke)

Exit codes: 0 ok, 1 error, 2 usage/validation, 3 needs input, 4 auth, 124 timeout, 130 detached`;
