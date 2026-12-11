import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { stewardDetail, stewardFingerprint, type StewardFinding } from "../shared/steward.ts";
import { listArchitectNames, readProposal } from "./architect.ts";
import { projectDataDir } from "./engine/paths.ts";
import { searchFiles } from "./engine/confined.ts";

const exec = promisify(execFile);
const cap = 200;
export interface HealthScanResult { headSha: string; branch: string; dirtyPaths: string[]; truncated: boolean; findings: StewardFinding[]; fingerprint: string }
export async function healthScan(projectDir: string, checks: readonly string[], runView?: (name: string) => Promise<{status?: string} | null>): Promise<HealthScanResult> {
  const git = async (args: string[]) => exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd: projectDir, timeout: 15_000, maxBuffer: 1024 * 1024 });
  const [{ stdout: head }, { stdout: branch }, { stdout: status }] = await Promise.all([git(["rev-parse", "HEAD"]), git(["branch", "--show-current"]), git(["status", "--porcelain=v1", "-z"])]);
  const paths = status.split("\0").filter(Boolean).map((s) => stewardDetail(s.slice(3))).filter(Boolean);
  const dirtyPaths = [...new Set(paths)].slice(0, cap);
  const truncated = paths.length > cap;
  const findings: StewardFinding[] = [];
  if (checks.includes("git-dirty") && paths.length) findings.push({ id: "git-dirty", severity: "warn", count: paths.length, detail: `${paths.length}${truncated ? "+" : ""} changed paths in working tree` });
  if (checks.includes("stale-drafts")) {
    const now = Date.now();
    for (const name of await listArchitectNames(projectDir)) {
      const ageDays = (now - (await stat(join(projectDataDir(projectDir), "graphs", name)).then((s) => s.mtimeMs).catch(() => now))) / 86400000;
      if (ageDays < 7) continue;
      if (!(await readProposal(projectDir, name).catch(() => null))) findings.push({ id: "stale-drafts", severity: "info", path: name, count: Math.floor(ageDays), detail: `Draft has been inactive for ${Math.floor(ageDays)} days` });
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
    todoCount = hits ? hits.split("\n").filter((line) => line && !line.startsWith("…")).length : 0;
    if (todoCount) findings.push({ id: "todo-density", severity: todoCount >= 20 ? "warn" : "info", count: todoCount, detail: `${todoCount} TODO or FIXME markers found` });
  }
  const fingerprint = stewardFingerprint(head.trim(), dirtyPaths, [], findings.map((f) => `${f.id}:${f.path ?? ""}`));
  return { headSha: head.trim(), branch: stewardDetail(branch.trim()), dirtyPaths, truncated, findings, fingerprint };
}
