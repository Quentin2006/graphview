#!/usr/bin/env node
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { validateGraph } from "../shared/validate.ts";
import { TokenStore, type TokenScope } from "../server/api-tokens.ts";
import { HELP, parseCliArgs, parseDuration, parseGoal, type CliArgs, type FlagValue } from "./args.ts";
import {
  ApiClient, architectState, buildEnvelope, CliError, EXIT, exitCodeFor, jsonEnvelope, loadConfig, projectBase, resolveProjectId, waitForProposal, waitForRun,
  type GraphResponse, type RunEnvelope,
} from "./client.ts";

const out = (text: string): void => { process.stdout.write(text.endsWith("\n") ? text : `${text}\n`); };
const err = (text: string): void => { process.stderr.write(text.endsWith("\n") ? text : `${text}\n`); };
const usage = (message: string): CliError => new CliError("validation", message, EXIT.usage);

export interface DemoEnvironmentPaths {
  env: NodeJS.ProcessEnv;
  configDir: string;
  dataDir: string;
}

/** Build an environment that cannot discover the caller's Graphview config or home credentials. */
export function createDemoEnvironment(isolatedDir: string, parentEnv: NodeJS.ProcessEnv = process.env, port?: string): DemoEnvironmentPaths {
  const configDir = join(isolatedDir, "config");
  const dataDir = join(isolatedDir, "data");
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (/(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) continue;
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    HOME: isolatedDir,
    USERPROFILE: isolatedDir,
    XDG_CONFIG_HOME: configDir,
    XDG_DATA_HOME: dataDir,
    PROJECT_DIR: isolatedDir,
    GRAPHVIEW_DATA_DIR: dataDir,
    GRAPHVIEW_CONFIG_DIR: configDir,
    GRAPHVIEW_DEMO: "1",
    GRAPHVIEW_TAILSCALE: "0",
    PORT: port ?? "0",
  });
  return { env, configDir, dataDir };
}

/** Init the demo repo with a persisted local identity, so lane commits work with no global git config. */
export function initializeDemoRepo(isolatedDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const git = (args: string[]) => spawnSync("git", args, { env, stdio: "ignore" });
  if (git(["init", "--quiet", isolatedDir]).status !== 0) throw new Error("could not initialize the temporary demo project");
  for (const argv of [
    ["-C", isolatedDir, "config", "user.name", "Graphview Demo"],
    ["-C", isolatedDir, "config", "user.email", "demo@example.invalid"],
    ["-C", isolatedDir, "commit", "--allow-empty", "-m", "Initialize demo project"],
  ]) if (git(argv).status !== 0) throw new Error("could not prepare the temporary demo project");
}

/** Keep the temporary demo project alive for the child and always remove it when the child exits. */
export async function withDemoTempDir<T>(run: (isolatedDir: string) => Promise<T>): Promise<T> {
  const isolatedDir = await mkdtemp(join(tmpdir(), "graphview-demo-"));
  try { return await run(isolatedDir); }
  finally { await rm(isolatedDir, { recursive: true, force: true }); }
}

/** Forward Ctrl+C/termination to the demo server; a second signal force-exits if shutdown hangs. */
export function waitForDemoChild(child: ChildProcess, signals: NodeJS.Process = process, forceExit: (code: number) => never = (code) => process.exit(code)): Promise<number> {
  return new Promise((resolveExit) => {
    let receivedSignal: NodeJS.Signals | undefined;
    let signalCount = 0;
    let settled = false;
    const handlers = new Map<NodeJS.Signals, () => void>();
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      for (const [signal, handler] of handlers) signals.removeListener(signal, handler);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      resolveExit(code);
    };
    const onExit = (code: number | null) => finish(receivedSignal ? (receivedSignal === "SIGINT" ? 130 : 143) : code ?? 1);
    const onError = (error: Error) => { err(`graphview: could not start the server: ${error.message}`); finish(1); };
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const handler = () => {
        signalCount += 1;
        if (signalCount === 1) {
          receivedSignal = signal;
          child.kill(signal);
        } else forceExit(signal === "SIGINT" ? 130 : 143);
      };
      handlers.set(signal, handler);
      signals.on(signal, handler);
    }
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

const jsonFlag = (args: CliArgs): boolean => args.values.json === true;

function requirePositional(args: CliArgs, index: number, what: string): string {
  const value = args.positionals[index];
  if (value === undefined) throw usage(`missing ${what}`);
  return value;
}

function durationOr(value: FlagValue, fallbackMs: number, what: string): number {
  if (value === undefined) return fallbackMs;
  const parsed = parseDuration(String(value));
  if (parsed === null) throw usage(`invalid ${what}: ${String(value)} (use e.g. 45m, 2h, 90d)`);
  return parsed;
}

/** --task-id N: a non-negative integer; "", "  " or "1.5" are rejected instead of becoming 0 or 1.5. */
export function parseTaskId(value: FlagValue): number {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!/^\d+$/.test(raw)) throw usage("--task-id N is required");
  return Number(raw);
}

async function readInput(source: string): Promise<string> {
  if (source !== "-") {
    try {
      return await readFile(source, "utf8");
    } catch (e) {
      throw usage(`cannot read ${source}: ${(e as Error).message}`);
    }
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

function emitResult(pid: string, name: string, graph: GraphResponse | null, json: boolean, override?: string): RunEnvelope {
  const envelope = buildEnvelope(pid, name, graph, override ? { override } : {});
  if (json) out(JSON.stringify(envelope));
  else out(`${name}  ${envelope.status}  ${envelope.exitReason}${envelope.inbox.length ? `  inbox=${envelope.inbox.length}` : ""}`);
  return envelope;
}

/** The shared states of `run --graph`, `run` after attach and `status`: report now, or wait for a running graph. */
async function reportOrWait(api: ApiClient, pid: string, name: string, graph: GraphResponse, json: boolean, wait: boolean, timeoutMs: number): Promise<number> {
  const status = graph.live?.status;
  const proposalPending = graph.proposal != null;
  if (status === "running" && wait) {
    const waited = await waitForRun(api, pid, name, timeoutMs);
    emitResult(pid, name, waited.graph, json, waited.exitReason === "timeout" || waited.exitReason === "detached" ? waited.exitReason : undefined);
    return waited.exitCode;
  }
  emitResult(pid, name, graph, json);
  return exitCodeFor(graph.live, { proposalPending });
}

interface GraphRow {
  name: string;
  title?: string;
  status?: string;
  counts?: Record<string, number>;
  needYou?: number;
  draft?: boolean;
}

const allowHost = (args: CliArgs): { headers?: Record<string, string> } =>
  args.values["allow-host"] === true ? { headers: { "x-graphview-allow-host": "1" } } : {};

async function commandRun(args: CliArgs): Promise<number> {
  const json = jsonFlag(args);
  const config = await loadConfig(args.values);
  const api = new ApiClient(config);
  const pid = await resolveProjectId(api, config.projectDir);
  const base = projectBase(pid);
  const timeoutMs = durationOr(args.values.timeout, 45 * 60_000, "timeout");
  const proposalTimeoutMs = durationOr(args.values["proposal-timeout"], 10 * 60_000, "proposal timeout");

  let name: string;
  let attached = false;
  const graphFlag = args.values.graph;
  if (typeof graphFlag === "string") {
    name = graphFlag;
    const existing = await api.json<GraphResponse>("GET", `${base}/graphs/${name}`).catch((e: unknown) => {
      if (e instanceof CliError && /no such graph/.test(e.message)) return null;
      throw e;
    });
    if (!existing) throw new CliError("not_found", `no such graph "${name}"`, EXIT.error);
    const status = existing.live?.status;
    if (status === "running" || status === "done" || status === "finished") {
      return await reportOrWait(api, pid, name, existing, json, args.values.wait === true, timeoutMs);
    }
  } else {
    const source = args.positionals[0];
    if (source === undefined) throw usage("run needs a goal file, a graph JSON file, or -");
    const text = await readInput(source);
    if (source.endsWith(".json")) {
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch (e) { throw usage(`invalid JSON: ${(e as Error).message}`); }
      const raw = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "graph" in parsed ? (parsed as { graph: unknown }).graph : parsed;
      try {
        const imported = await api.json<{ name: string }>("POST", `${base}/graphs/import`, raw);
        name = imported.name;
      } catch (e) {
        if (e instanceof CliError && /graph name/.test(e.message)) throw usage(e.message);
        throw e;
      }
    } else {
      let goal: ReturnType<typeof parseGoal>;
      try { goal = parseGoal(text); } catch (e) { throw usage((e as Error).message); }
      if (!goal.goal) throw usage("goal is empty");
      const nameFlag = typeof args.values.name === "string" ? args.values.name : goal.name;
      const modelFlag = typeof args.values.model === "string" ? args.values.model : goal.model;
      const body = {
        goal: goal.goal,
        ...(nameFlag ? { name: nameFlag } : {}),
        ...(modelFlag ? { model: modelFlag } : {}),
        ...(goal.template ? { template: goal.template } : {}),
      };
      try {
        const created = await api.json<{ name: string }>("POST", `${base}/graphs`, body);
        name = created.name;
      } catch (e) {
        // --name is the idempotency key: a repeated CI job attaches to the existing graph.
        if (e instanceof CliError && nameFlag !== undefined && /already exists/.test(e.message)) {
          name = nameFlag;
          attached = true;
        } else throw e;
      }
    }
  }

  // An attached graph may already be running or finished: report it instead of POSTing /run (which
  // 409s on a finished graph).
  if (attached) {
    const existing = await api.json<GraphResponse>("GET", `${base}/graphs/${name}`);
    const status = existing.live?.status;
    if (status === "running" || status === "done" || status === "finished") {
      return await reportOrWait(api, pid, name, existing, json, args.values.wait === true, timeoutMs);
    }
  }

  const proposal = await waitForProposal(api, pid, name, proposalTimeoutMs, { architectState: () => architectState(api, pid, name) });
  if (proposal.turnEnded) {
    emitResult(pid, name, proposal.graph, json, "proposal-missing");
    err(`graphview: the Architect turn ended without a proposal for "${name}"; open the graph in the UI to read its reply, or send it another message`);
    return EXIT.needsInput;
  }
  if (proposal.timedOut) {
    emitResult(pid, name, proposal.graph, json, "proposal-timeout");
    return EXIT.needsInput;
  }
  if (proposal.graph.proposal != null) {
    if (args.values["approve-proposal"] !== true) {
      emitResult(pid, name, proposal.graph, json, "proposal-pending");
      return EXIT.needsInput;
    }
    await api.json("POST", `${base}/graphs/${name}/proposal/approve`);
  }

  try {
    await api.json("POST", `${base}/graphs/${name}/run`, undefined, allowHost(args));
  } catch (e) {
    // Already running: attach instead of failing.
    if (!(e instanceof CliError) || !/already running/.test(e.message)) throw e;
  }

  if (args.values.wait !== true) {
    const graph = await api.json<GraphResponse>("GET", `${base}/graphs/${name}`);
    emitResult(pid, name, graph, json);
    return exitCodeFor(graph.live, { proposalPending: graph.proposal != null });
  }
  const waited = await waitForRun(api, pid, name, timeoutMs);
  emitResult(pid, name, waited.graph, json, waited.exitReason === "timeout" || waited.exitReason === "detached" ? waited.exitReason : undefined);
  return waited.exitCode;
}

async function commandWait(args: CliArgs): Promise<number> {
  const json = jsonFlag(args);
  const name = requirePositional(args, 0, "graph name");
  const config = await loadConfig(args.values);
  const api = new ApiClient(config);
  const pid = await resolveProjectId(api, config.projectDir);
  const timeoutMs = durationOr(args.values.timeout, 45 * 60_000, "timeout");
  const waited = await waitForRun(api, pid, name, timeoutMs);
  emitResult(pid, name, waited.graph, json, waited.exitReason === "timeout" || waited.exitReason === "detached" ? waited.exitReason : undefined);
  return waited.exitCode;
}

async function commandStatus(args: CliArgs): Promise<number> {
  const name = requirePositional(args, 0, "graph name");
  const config = await loadConfig(args.values);
  const api = new ApiClient(config);
  const pid = await resolveProjectId(api, config.projectDir);
  const graph = await api.json<GraphResponse>("GET", `${projectBase(pid)}/graphs/${name}`);
  emitResult(pid, name, graph, jsonFlag(args));
  return exitCodeFor(graph.live, { proposalPending: graph.proposal != null });
}

async function commandRuns(args: CliArgs): Promise<number> {
  const config = await loadConfig(args.values);
  const api = new ApiClient(config);
  const pid = await resolveProjectId(api, config.projectDir);
  const rows = await api.json<GraphRow[]>("GET", `${projectBase(pid)}/graphs`);
  if (jsonFlag(args)) out(JSON.stringify(jsonEnvelope({ runs: rows })));
  else for (const row of rows) out(`${row.name}  ${row.status ?? "draft"}${row.needYou ? `  needs-you=${row.needYou}` : ""}${row.title ? `  ${row.title}` : ""}`);
  return EXIT.ok;
}

async function commandControl(args: CliArgs): Promise<number> {
  const name = requirePositional(args, 0, "graph name");
  const config = await loadConfig(args.values);
  const api = new ApiClient(config);
  const pid = await resolveProjectId(api, config.projectDir);
  const base = projectBase(pid);
  const status = args.command === "pause" ? "paused" : "resumed";
  if (args.command === "pause") await api.json("POST", `${base}/graphs/${name}/run/pause`);
  else await api.json("POST", `${base}/graphs/${name}/run`, undefined, allowHost(args));
  if (jsonFlag(args)) out(JSON.stringify(jsonEnvelope({ graph: name, status })));
  else out(`${name}  ${status}`);
  return EXIT.ok;
}

async function commandRetry(args: CliArgs): Promise<number> {
  const name = requirePositional(args, 0, "graph name");
  const node = requirePositional(args, 1, "node id");
  const config = await loadConfig(args.values);
  const api = new ApiClient(config);
  const pid = await resolveProjectId(api, config.projectDir);
  await api.json("POST", `${projectBase(pid)}/graphs/${name}/nodes/${node}/retry`, { fresh: args.values.fresh === true }, allowHost(args));
  if (jsonFlag(args)) out(JSON.stringify(jsonEnvelope({ graph: name, node, status: "retry-requested" })));
  else out(`${name}/${node}  retry requested`);
  return EXIT.ok;
}

async function commandAnswer(args: CliArgs): Promise<number> {
  const name = requirePositional(args, 0, "graph name");
  const node = requirePositional(args, 1, "node id");
  const taskId = parseTaskId(args.values["task-id"]);
  const text = typeof args.values.text === "string" ? args.values.text.trim() : "";
  if (!text) throw usage("--text \"...\" is required");
  const config = await loadConfig(args.values);
  const api = new ApiClient(config);
  const pid = await resolveProjectId(api, config.projectDir);
  await api.json("POST", `${projectBase(pid)}/graphs/${name}/nodes/${node}/answer`, { taskId, text });
  if (jsonFlag(args)) out(JSON.stringify(jsonEnvelope({ graph: name, node, taskId, status: "answered" })));
  else out(`${name}/${node}  answered task ${taskId}`);
  return EXIT.ok;
}

async function commandExport(args: CliArgs): Promise<number> {
  const name = requirePositional(args, 0, "graph name");
  const config = await loadConfig(args.values);
  const api = new ApiClient(config);
  const pid = await resolveProjectId(api, config.projectDir);
  const res = await api.request("GET", `${projectBase(pid)}/graphs/${name}/export`);
  const text = await res.text();
  const target = typeof args.values.out === "string" ? args.values.out : undefined;
  if (target) {
    await writeFile(target, text);
    if (jsonFlag(args)) out(JSON.stringify(jsonEnvelope({ graph: name, out: target })));
    else err(`wrote ${target}`);
  } else if (jsonFlag(args)) {
    let bundle: unknown = text;
    try { bundle = JSON.parse(text); } catch { /* not JSON: keep the text */ }
    out(JSON.stringify(jsonEnvelope({ graph: name, export: bundle })));
  } else {
    process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  }
  return EXIT.ok;
}

async function commandValidate(args: CliArgs): Promise<number> {
  const json = jsonFlag(args);
  const source = requirePositional(args, 0, "goal file or graph JSON file");
  const text = await readInput(source);
  if (source.endsWith(".json")) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (e) { throw usage(`invalid JSON: ${(e as Error).message}`); }
    const raw = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "graph" in parsed ? (parsed as { graph: unknown }).graph : parsed;
    const result = validateGraph(raw);
    if (!result.ok) {
      if (json) out(JSON.stringify(jsonEnvelope({ valid: false, errors: result.errors })));
      else for (const problem of result.errors) err(problem);
      return EXIT.usage;
    }
    if (json) out(JSON.stringify(jsonEnvelope({ valid: true, kind: "graph", nodes: result.graph.nodes.length })));
    else out(`valid graph (${result.graph.nodes.length} nodes)`);
    return EXIT.ok;
  }
  let goal: ReturnType<typeof parseGoal>;
  try { goal = parseGoal(text); } catch (e) { throw usage((e as Error).message); }
  if (!goal.goal) throw usage("goal is empty");
  if (json) out(JSON.stringify(jsonEnvelope({ valid: true, kind: "goal" })));
  else out("valid goal");
  return EXIT.ok;
}

const SCOPES: readonly TokenScope[] = ["read", "run", "admin"];

async function commandToken(args: CliArgs): Promise<number> {
  const store = new TokenStore();
  switch (args.subcommand) {
    case "create": {
      const name = typeof args.values.name === "string" ? args.values.name.trim() : "";
      if (!name) throw usage("token create needs --name");
      const raw = args.values.scope;
      const scopes = (raw === undefined ? ["run"] : Array.isArray(raw) ? raw : [raw]) as TokenScope[];
      if (scopes.some((scope) => !SCOPES.includes(scope))) throw usage(`scopes must be ${SCOPES.join(", ")}`);
      const projects = typeof args.values.project === "string" ? [args.values.project] : null;
      const expiresAt = args.values.expires === undefined ? undefined : new Date(Date.now() + durationOr(args.values.expires, 0, "expires")).toISOString();
      const { token, info } = await store.create({ name, scopes, projects, ...(expiresAt ? { expiresAt } : {}) });
      if (jsonFlag(args)) out(JSON.stringify(jsonEnvelope({ token, ...info })));
      else {
        out(token);
        err(`created token ${info.name} (${info.id}) scopes=${info.scopes.join(",")}${info.projects ? ` projects=${info.projects.join(",")}` : ""}`);
      }
      return EXIT.ok;
    }
    case "list": {
      const list = await store.list();
      if (jsonFlag(args)) out(JSON.stringify(jsonEnvelope({ tokens: list })));
      else for (const info of list) out(`${info.id}  ${info.name}  ${info.scopes.join(",")}${info.revokedAt ? "  revoked" : info.expiresAt ? `  expires ${info.expiresAt}` : ""}`);
      return EXIT.ok;
    }
    case "revoke": {
      const id = requirePositional(args, 0, "token id");
      const revoked = await store.revoke(id);
      if (!revoked) throw new CliError("not_found", `no active token with id ${id}`, EXIT.error);
      if (jsonFlag(args)) out(JSON.stringify(jsonEnvelope({ revoked: id })));
      else out(`revoked ${id}`);
      return EXIT.ok;
    }
    default:
      throw usage("token needs create, list or revoke");
  }
}

async function commandServe(args: CliArgs): Promise<number> {
  const entry = fileURLToPath(new URL("../server/index.ts", import.meta.url));
  const port = typeof args.values.port === "string" ? args.values.port : undefined;
  const demo = args.values.demo === true;
  if (!demo) {
    const child = spawn(process.execPath, [entry], { stdio: "inherit", env: { ...process.env, ...(port ? { PORT: port } : {}) } });
    return await new Promise<number>((resolveExit) => {
      child.on("exit", (code) => resolveExit(code ?? 1));
      child.on("error", (e) => { err(`graphview: could not start the server: ${e.message}`); resolveExit(1); });
    });
  }
  return withDemoTempDir(async (isolated) => {
    const { env, configDir } = createDemoEnvironment(isolated, process.env, port);
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "settings.json"), JSON.stringify({ architectModel: "faux/faux-1", defaultNodeModel: "faux/faux-1", customEndpoints: [] }, null, 2) + "\n");
    initializeDemoRepo(isolated, env);
    out("Graphview DEMO mode: faux model, no API key; all project and run data is temporary.");
    const child = spawn(process.execPath, [entry], { stdio: "inherit", env });
    return waitForDemoChild(child);
  });
}

async function dispatch(args: CliArgs): Promise<number> {
  if (args.values.help === true || args.command === "help") { out(HELP); return EXIT.ok; }
  if (args.values.demo === true && (args.command === "" || args.command === "serve")) return commandServe(args);
  if (args.command === "") { out(HELP); return EXIT.ok; }
  switch (args.command) {
    case "run": return commandRun(args);
    case "wait": return commandWait(args);
    case "status": return commandStatus(args);
    case "runs": return commandRuns(args);
    case "pause": case "resume": return commandControl(args);
    case "retry": return commandRetry(args);
    case "answer": return commandAnswer(args);
    case "export": return commandExport(args);
    case "validate": return commandValidate(args);
    case "token": return commandToken(args);
    case "serve": return commandServe(args);
    default: throw usage(`unknown command "${args.command}" (try graphview --help)`);
  }
}

export async function main(argv: string[]): Promise<number> {
  // --json is honoured even when parsing fails (an unknown flag after --json still gets JSON).
  const json = argv.includes("--json");
  try {
    const args = parseCliArgs(argv);
    return await dispatch(args);
  } catch (e) {
    const known = e instanceof CliError;
    const message = (e as Error).message;
    const code = known ? (e as CliError).code : ((e as NodeJS.ErrnoException).code ?? "error");
    const exitCode = known ? (e as CliError).exitCode : code.startsWith("ERR_PARSE_ARGS") ? EXIT.usage : EXIT.error;
    if (json) out(JSON.stringify(jsonEnvelope({ error: { code: exitCode === EXIT.usage ? "validation" : code, message } })));
    else err(`graphview: ${message}`);
    return exitCode;
  }
}

/** True when this module is the process entry (the `graphview` bin), not imported by a test. */
function isEntryPoint(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  // realpath: the npm bin is a symlink to this file, so the two paths differ textually.
  try { return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isEntryPoint()) process.exitCode = await main(process.argv.slice(2));
