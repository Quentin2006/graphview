#!/usr/bin/env node
// Benchmark runner: imports each case's graph into a server, starts the run, polls to a
// terminal state, scores it, and writes results/<ts>.json + SCOREBOARD.md.
// Modes: --faux (default; spawns the isolated deterministic e2e server, faux-only cases),
// --server URL [--model provider/id] (an already-running real server).
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { graphRefLabel, loadCases, type BenchCase } from "./cases.ts";
import { renderScoreboard, scoreCase, type CaseResult, type Observed } from "./score.ts";

const execFileP = promisify(execFile);
const benchDir = fileURLToPath(new URL(".", import.meta.url));
const TERMINAL = new Set(["done", "finished", "attention", "paused"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Args { list: boolean; faux: boolean; cases: string[]; server?: string; model?: string; out: string; }

function parseArgs(argv: string[]): Args {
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

async function json<T>(base: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${base}${path}`, init);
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

async function runCase(base: string, projectDir: string | null, c: BenchCase, model: string | undefined, timeoutMs: number): Promise<CaseResult> {
  const started = Date.now();
  const loaded = loadCases().find((e) => e.case.id === c.id);
  const graph = loaded?.graph;
  const fail = (reasons: string[]): CaseResult => ({ id: c.id, title: c.title, status: "fail", durationMs: Date.now() - started, tokens: null, reasons });
  if (!graph) return fail([`graph did not resolve: ${loaded?.errors.join("; ") ?? "unknown case"}`]);

  const name = `bench-${c.id}`;
  const imported = await json<{ name: string }>(base, "/api/graphs/import", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ graph: { ...graph, name, goal: c.goal ?? graph.goal, ...(model ? { defaultModel: model } : {}) } }),
  }).catch((e: unknown) => { throw new Error(`import failed: ${(e as Error).message}`); });
  await json(base, `/api/graphs/${imported.name}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
    .catch((e: unknown) => { throw new Error(`run start failed: ${(e as Error).message}`); });

  let view: LiveView | null = null;
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    view = await json<LiveView>(base, `/api/graphs/${imported.name}`).catch(() => null);
    if (view?.live && TERMINAL.has(view.live.status)) break;
    await sleep(250);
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
      obs.commandExit = await execFileP("sh", ["-c", c.checks.command], { cwd, timeout: 30_000 }).then(() => 0, () => 1);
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
  if (args.model && !args.server) throw new Error("--model needs --server URL (the model must be configured on that server); use --faux for offline runs");
  if (args.model && !/^[^/\s]+\/\S+$/.test(args.model)) throw new Error(`--model must be "provider/modelId", got "${args.model}"`);

  let selected = loaded.map((e) => e.case);
  if (args.cases.length) {
    const unknown = args.cases.filter((id) => !selected.some((c) => c.id === id));
    if (unknown.length) throw new Error(`unknown case id(s): ${unknown.join(", ")} (see --list)`);
    selected = selected.filter((c) => args.cases.includes(c.id));
  } else if (!args.server) {
    selected = selected.filter((c) => c.faux);
  }
  const mode = args.server ? `server ${args.server}${args.model ? ` model ${args.model}` : ""}` : "faux (isolated server)";

  let base = args.server;
  let projectDir: string | null = null;
  let close: (() => Promise<void>) | undefined;
  if (!base) {
    const { startIsolatedServer } = await import("../e2e/support/server.ts");
    const server = await startIsolatedServer({});
    base = server.baseURL;
    projectDir = server.projectDir;
    close = () => server.close();
  }

  const results: CaseResult[] = [];
  try {
    await json(base, "/api/projects").catch((e: unknown) => { throw new Error(`server at ${base} is not healthy: ${(e as Error).message}`); });
    for (const c of selected) {
      const timeoutMs = c.timeoutMs ?? (args.server ? 600_000 : 60_000);
      console.log(`running ${c.id} …`);
      const result = await runCase(base, projectDir, c, args.model, timeoutMs).catch((e: unknown): CaseResult => ({
        id: c.id, title: c.title, status: "fail", durationMs: 0, tokens: null, reasons: [(e as Error).message],
      }));
      results.push(result);
      console.log(`  ${result.status} (${(result.durationMs / 1000).toFixed(1)}s)${result.reasons.length ? `: ${result.reasons.join("; ")}` : ""}`);
    }
  } finally {
    await close?.().catch(() => {});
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

main().then((code) => { process.exitCode = code; }, (e: unknown) => { console.error((e as Error).message); process.exitCode = 2; });
