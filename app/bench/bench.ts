#!/usr/bin/env node
// Benchmark runner: imports each case's graph into a server, starts the run, polls to a
// terminal state, scores it, and writes results/<ts>.json + SCOREBOARD.md.
// Modes: --faux (default; spawns the isolated deterministic e2e server, faux-only cases),
// --server URL [--model provider/id] (an already-running real server).
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { graphRefLabel, loadCases, selectCases, type LoadedCase } from "./cases.ts";
import { renderScoreboard, scoreCase, type CaseResult, type Observed } from "./score.ts";

const execFileP = promisify(execFile);
const benchDir = fileURLToPath(new URL(".", import.meta.url));
const TERMINAL = new Set(["done", "finished", "attention", "paused"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Args { list: boolean; faux: boolean; cases: string[]; server?: string; model?: string; out: string; }

export function parseArgs(argv: string[]): Args {
  const args: Args = { list: false, faux: false, cases: [], out: benchDir };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === "--list") args.list = true;
    else if (a === "--faux") args.faux = true;
    else if (a === "--case") args.cases.push(...next().split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--server") args.server = next().replace(/\/+$/, "");
    else if (a === "--model") args.model = next();
    else if (a === "--out") args.out = next();
    else if (a === "-h" || a === "--help") { console.log("usage: bench [--list] [--case id,...] [--faux | --server URL [--model provider/id]] [--out dir]"); process.exit(0); }
    else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

/**
 * Reject if the operation does not settle within `ms`.
 * Abortable form `(signal) => promise`: on timeout the signal is aborted and we
 * wait (bounded by `graceMs`) for the operation to actually settle — i.e. kill
 * and reap its child and clean its temp root — before throwing, so a timed-out
 * start/close cannot leak a process or directory behind the race. A plain
 * promise cannot be cancelled, so it keeps the old race-only behaviour.
 */
export async function withTimeout<T>(
  op: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  ms: number,
  label: string,
  graceMs = 10_000,
): Promise<T> {
  const controller = new AbortController();
  const abortable = typeof op === "function";
  const p: Promise<T> = Promise.resolve(abortable ? (op as (s: AbortSignal) => Promise<T>)(controller.signal) : (op as Promise<T>));
  p.catch(() => {}); // never unhandled, even if we abandon it after the grace wait
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new Error(`${label} timed out after ${ms}ms`)); }, ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } catch (e) {
    if (!timedOut) throw e;
    if (abortable) await Promise.race([p.catch(() => undefined), sleep(graceMs)]);
    throw new Error(`${label} timed out after ${ms}ms`);
  } finally { clearTimeout(timer); }
}

/** fetch + JSON with a hard timeout, so a hanging request cannot outlive the case deadline. */
export async function fetchJson<T>(base: string, path: string, init?: RequestInit, timeoutMs = 10_000): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, { ...init, signal });
  } catch (e) {
    const err = e as Error;
    if (err.name === "TimeoutError" || err.name === "AbortError") throw new Error(`timed out after ${timeoutMs}ms: ${init?.method ?? "GET"} ${path}`);
    throw err;
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path} failed: ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

interface LiveView {
  live: {
    status: string;
    nodes: Record<string, { status: string; outputFiles?: string[]; workspaceDir?: string; usage?: { totalTokens?: number; known?: boolean } }>;
  } | null;
}

async function runCase(base: string, projectDir: string | null, entry: LoadedCase, model: string | undefined, timeoutMs: number): Promise<CaseResult> {
  const started = Date.now();
  const c = entry.case;
  const graph = entry.graph;
  const fail = (reasons: string[]): CaseResult => ({ id: c.id, title: c.title, status: "fail", durationMs: Date.now() - started, tokens: null, reasons });
  if (!graph) return fail([`graph did not resolve: ${entry.errors.join("; ") || "unknown case"}`]);
  const deadline = started + timeoutMs;
  const remaining = () => deadline - Date.now();
  const bounded = (cap: number) => Math.max(1, Math.min(cap, remaining()));

  const name = `bench-${c.id}`;
  const imported = await fetchJson<{ name: string }>(base, "/api/graphs/import", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ graph: { ...graph, name, goal: c.goal ?? graph.goal, ...(model ? { defaultModel: model } : {}) } }),
  }, bounded(30_000)).catch((e: unknown) => { throw new Error(`import failed: ${(e as Error).message}`); });
  await fetchJson(base, `/api/graphs/${imported.name}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, bounded(30_000))
    .catch((e: unknown) => { throw new Error(`run start failed: ${(e as Error).message}`); });

  let view: LiveView | null = null;
  while (remaining() > 0) {
    view = await fetchJson<LiveView>(base, `/api/graphs/${imported.name}`, undefined, bounded(10_000)).catch(() => null);
    if (view?.live && TERMINAL.has(view.live.status)) break;
    await sleep(Math.min(250, Math.max(0, remaining())));
  }

  const nodes = view?.live?.nodes ?? {};
  const files = new Set<string>();
  for (const n of Object.values(nodes)) for (const f of n.outputFiles ?? []) {
    files.add(f);
    if (projectDir && f.startsWith(projectDir)) files.add(relative(projectDir, f));
  }
  for (const f of c.checks.files ?? []) {
    if (projectDir && existsSync(join(projectDir, f))) files.add(f);
  }
  let tokens: number | null = null;
  let total = 0; let known = false;
  for (const n of Object.values(nodes)) {
    if (n.usage?.known && typeof n.usage.totalTokens === "number") { total += n.usage.totalTokens; known = true; }
  }
  if (known) tokens = total;

  const obs: Observed = {
    runStatus: view?.live?.status ?? null,
    nodes: Object.fromEntries(Object.entries(nodes).map(([id, n]) => [id, n.status])),
    files: [...files], tokens, commandExit: null,
  };
  if (c.checks.command) {
    if (!projectDir) obs.commandSkipped = true;
    else {
      const dirs = [projectDir, ...Object.values(nodes).map((n) => n.workspaceDir).filter((d): d is string => Boolean(d))];
      const cwd = dirs.find((d) => (c.checks.files ?? []).every((f) => existsSync(join(d, f)))) ?? projectDir;
      obs.commandExit = remaining() > 0
        ? await execFileP("sh", ["-c", c.checks.command], { cwd, timeout: bounded(30_000) }).then(() => 0, () => 1)
        : null;
    }
  }
  if (!view?.live && Date.now() >= deadline) obs.runStatus = null;
  const result = scoreCase(c, obs);
  if (Date.now() >= deadline && !TERMINAL.has(obs.runStatus ?? "")) {
    result.status = "fail";
    result.reasons = [`timed out after ${timeoutMs}ms (status: ${obs.runStatus ?? "none"})`, ...result.reasons];
  }
  return { ...result, durationMs: Date.now() - started };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const loaded = loadCases();
  if (args.list) {
    for (const { case: c, errors } of loaded) {
      console.log(`${c.id}\t${c.faux ? "faux" : "real"}\t${graphRefLabel(c)}\t${c.title}${errors.length ? `\n  ERROR: ${errors.join("; ")}` : ""}`);
    }
    const errors = loaded.flatMap((e) => e.errors);
    console.log(`${loaded.length} cases, ${errors.length} validation errors`);
    return errors.length ? 1 : 0;
  }
  if (args.faux && args.server) throw new Error("--faux cannot be combined with --server URL: --faux spawns its own isolated faux server and runs faux cases only. Drop --faux to run against --server (all cases, real models), or drop --server for a faux-only run.");
  if (args.model && !args.server) throw new Error("--model needs --server URL (the model must be configured on that server); use --faux for offline runs");
  if (args.model && !/^[^/\s]+\/\S+$/.test(args.model)) throw new Error(`--model must be "provider/modelId", got "${args.model}"`);

  const selected = selectCases(loaded, { wanted: args.cases, server: args.server, model: args.model, faux: args.faux });
  const mode = args.server ? `server ${args.server}${args.model ? ` model ${args.model}` : ""}` : "faux (isolated server per case)";

  const results: CaseResult[] = [];
  if (args.server) {
    await fetchJson(args.server, "/api/projects", undefined, 10_000)
      .catch((e: unknown) => { throw new Error(`server at ${args.server} is not healthy: ${(e as Error).message}`); });
  }
  for (const entry of selected) {
    const c = entry.case;
    const timeoutMs = c.timeoutMs ?? (args.server ? 600_000 : 60_000);
    console.log(`running ${c.id} …`);
    const caseStarted = Date.now();
    let result: CaseResult;
    let server: Awaited<ReturnType<typeof import("../e2e/support/server.ts").startIsolatedServer>> | undefined;
    try {
      // Faux mode: a fresh isolated server (hence a fresh project dir) per case, so files
      // left by one case can never satisfy another case's file/command checks.
      let base = args.server;
      let projectDir: string | null = null;
      if (!base) {
        const { startIsolatedServer } = await import("../e2e/support/server.ts");
        server = await withTimeout((signal) => startIsolatedServer({ signal }), 45_000, "starting isolated server");
        base = server.baseURL;
        projectDir = server.projectDir;
      }
      await fetchJson(base, "/api/projects", undefined, 10_000)
        .catch((e: unknown) => { throw new Error(`server at ${base} is not healthy: ${(e as Error).message}`); });
      result = await runCase(base, projectDir, entry, args.model, timeoutMs);
    } catch (e) {
      result = { id: c.id, title: c.title, status: "fail", durationMs: Date.now() - caseStarted, tokens: null, reasons: [(e as Error).message] };
    } finally {
      // close() removes the owned temp root in its own finally; on timeout the
      // abort escalates the child kill to SIGKILL and withTimeout waits for it.
      if (server) await withTimeout((signal) => server!.close(signal), 15_000, "closing isolated server", 15_000).catch(() => {});
    }
    results.push(result);
    console.log(`  ${result.status} (${(result.durationMs / 1000).toFixed(1)}s)${result.reasons.length ? `: ${result.reasons.join("; ")}` : ""}`);
  }

  const startedAt = new Date().toISOString();
  const resultsDir = join(args.out, "results");
  mkdirSync(resultsDir, { recursive: true });
  const stamp = startedAt.replaceAll(":", "-").replaceAll(".", "-");
  writeFileSync(join(resultsDir, `${stamp}.json`), JSON.stringify({ startedAt, mode, cases: results }, null, 2) + "\n");
  writeFileSync(join(args.out, "SCOREBOARD.md"), renderScoreboard(results, { startedAt, mode }));
  const failed = results.filter((r) => r.status === "fail").length;
  console.log(`scoreboard: ${join(args.out, "SCOREBOARD.md")} (${results.length - failed}/${results.length} passed)`);
  return failed ? 1 : 0;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main().then((code) => { process.exitCode = code; }, (e: unknown) => { console.error((e as Error).message); process.exitCode = 2; });
