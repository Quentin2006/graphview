// Pure scoring: a case plus what was observed from a run becomes pass/fail with reasons.
import { hasAnyCheck, type BenchCase } from "./cases.ts";

export interface Observed {
  runStatus: string | null;
  nodes: Record<string, string>;
  /** Files known to exist (on disk in the project, or recorded as node outputs). */
  files: string[];
  tokens: number | null;
  /** Exit code of the optional command check; null when no command ran. */
  commandExit: number | null;
  /** True when a command check was configured but could not run (remote server). */
  commandSkipped?: boolean;
}

export interface CaseResult {
  id: string;
  title: string;
  status: "pass" | "fail" | "skipped";
  durationMs: number;
  tokens: number | null;
  reasons: string[];
}

export function scoreCase(c: BenchCase, obs: Observed): CaseResult {
  const reasons: string[] = [];
  if (!hasAnyCheck(c.checks)) reasons.push("case has no checks configured");
  const wanted = c.checks.runStatus ?? ["done", "finished"];
  if (!obs.runStatus) reasons.push("run never reported a status");
  else if (!wanted.includes(obs.runStatus)) reasons.push(`run status "${obs.runStatus}" not in [${wanted.join(", ")}]`);
  for (const [node, status] of Object.entries(c.checks.nodes ?? {})) {
    const got = obs.nodes[node];
    if (got !== status) reasons.push(`node "${node}" is ${got ?? "unknown"}, expected "${status}"`);
  }
  const files = new Set(obs.files);
  for (const f of c.checks.files ?? []) {
    if (!files.has(f)) reasons.push(`missing output file ${f}`);
  }
  if (c.checks.command) {
    if (obs.commandSkipped) reasons.push("command check was not run (remote server, no local project dir)");
    else if (obs.commandExit === null) reasons.push("command check did not run");
    else if (obs.commandExit !== 0) reasons.push(`command check exited ${obs.commandExit}: ${c.checks.command}`);
  }
  return {
    id: c.id, title: c.title, status: reasons.length ? "fail" : "pass",
    durationMs: 0, tokens: obs.tokens, reasons,
  };
}

const escapeCell = (s: string): string => s.replaceAll("|", "\\|").replaceAll("\n", " ");

/** Human scoreboard: one row per case from the latest run. */
export function renderScoreboard(results: CaseResult[], meta: { startedAt: string; mode: string }): string {
  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const lines = [
    "# Benchmark scoreboard",
    "",
    `Latest run: ${meta.startedAt} (${meta.mode}) — ${passed} passed, ${failed} failed, ${skipped} skipped of ${results.length} cases.`,
    "",
    "| Case | Status | Duration | Tokens | Fail reason |",
    "| --- | --- | --- | --- | --- |",
    ...results.map((r) => [
      r.id, r.status, `${(r.durationMs / 1000).toFixed(1)}s`,
      r.tokens === null ? "—" : String(r.tokens),
      r.reasons.length ? escapeCell(r.reasons.join("; ")) : "",
    ].join(" | ")).map((row) => `| ${row} |`),
    "",
  ];
  return lines.join("\n");
}
