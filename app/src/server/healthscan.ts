import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { stewardDetail, stewardFingerprint, type StewardFinding } from "../shared/steward.ts";
import { architectStatePaths, listArchitectNames } from "./architect.ts";
import { searchFiles } from "./engine/confined.ts";

const exec = promisify(execFile);
const cap = 200;
export interface HealthScanResult { headSha: string; branch: string; dirtyPaths: string[]; truncated: boolean; findings: StewardFinding[]; fingerprint: string; gaps: string[] }
export async function healthScan(projectDir: string, checks: readonly string[], runView?: (name: string) => Promise<{status?: string} | null>): Promise<HealthScanResult> {
  const git = async (args: string[]) => exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd: projectDir, timeout: 15_000, maxBuffer: 1024 * 1024 });
  // One failing git command must not lose the checks that do not need git: degrade to a noted gap.
  const gaps: string[] = [];
  const read = async (args: string[], what: string) => { try { return (await git(args)).stdout; } catch { gaps.push(what); return ""; } };
  const [head, branch, status] = await Promise.all([read(["rev-parse", "HEAD"], "head"), read(["branch", "--show-current"], "branch"), read(["status", "--porcelain=v1", "-z"], "working tree")]);
  // -z rename/copy entries are two NUL tokens: "XY <new>\0<old>\0". Keep the new path, skip the old.
  const tokens = status.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token) continue;
    paths.push(stewardDetail(token.slice(3)));
    const code = token.slice(0, 2);
    if (code.includes("R") || code.includes("C")) i++;
  }
  const unique = [...new Set(paths.filter(Boolean))];
  const dirtyPaths = unique.slice(0, cap);
  const truncated = unique.length > cap;
  const findings: StewardFinding[] = [];
  if (checks.includes("git-dirty") && unique.length) findings.push({ id: "git-dirty", severity: "warn", count: unique.length, detail: `${unique.length}${truncated ? "+" : ""} changed paths in working tree` });
  if (checks.includes("stale-drafts")) {
    const now = Date.now();
    for (const name of await listArchitectNames(projectDir)) {
      const [meta, proposal] = architectStatePaths(projectDir, name);
      // Age a pending proposal by its own file (writing it does not touch the directory mtime).
      const pending = await stat(proposal).then((s) => s.mtimeMs).catch(() => null);
      // No proposal: only a real draft (Architect state, no graph.json) can go stale; an empty state dir cannot.
      const active = pending ?? await stat(meta).then((s) => s.mtimeMs).catch(() => null);
      if (active === null) continue;
      if (pending === null && await stat(join(projectDir, ".graph", name, "graph.json")).then(() => true).catch(() => false)) continue;
      const ageDays = Math.floor((now - active) / 86400000);
      if (ageDays < 7) continue;
      findings.push(pending !== null
        ? { id: "stale-drafts", severity: "info", path: name, count: ageDays, detail: `Pending proposal has been waiting for ${ageDays} days` }
        : { id: "stale-drafts", severity: "info", path: name, count: ageDays, detail: `Draft has been inactive for ${ageDays} days` });
    }
  }
  if (checks.includes("failed-runs") && runView) {
    const names = await readdir(join(projectDir, ".graph"), { withFileTypes: true }).catch(() => []);
    for (const d of names) if (d.isDirectory()) {
      const view = await runView(d.name).catch(() => null);
      if (view && ["failed", "attention"].includes(view.status ?? "")) findings.push({ id: "failed-runs", severity: "high", path: d.name, detail: `Graph run needs attention (${view.status})` });
    }
  }
  let todoCount = 0;
  if (checks.includes("todo-density")) {
    const hits = await searchFiles(projectDir, "\\b(TODO|FIXME)\\b", { regex: true, ignoreCase: true }).catch(() => "");
    // searchFiles returns the literal "(no matches)" sentinel when nothing matched; it stops at
    // searchMaxMatches or searchMaxFiles, appending a "… stopped …" line, so the count is a floor.
    const todoCap = hits && hits !== "(no matches)" && /… stopped (?:at \d+ matches|after \d+ files)/.test(hits);
    todoCount = hits && hits !== "(no matches)" ? hits.split("\n").filter((line) => line && !line.startsWith("…")).length : 0;
    if (todoCount) findings.push({ id: "todo-density", severity: todoCount >= 20 ? "warn" : "info", count: todoCount, detail: `${todoCount}${todoCap ? "+" : ""} TODO or FIXME markers found${todoCap ? " (search limit reached)" : ""}` });
  }
  const fingerprint = stewardFingerprint(head.trim(), dirtyPaths, [], findings.map((f) => `${f.id}:${f.path ?? ""}`));
  return { headSha: head.trim(), branch: stewardDetail(branch.trim()), dirtyPaths, truncated, findings, fingerprint, gaps };
}
