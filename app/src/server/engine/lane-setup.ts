// Per-lane setup/teardown and seeding of gitignored project files, from `.graph/lanes.json`.
// TRUST: this is project-owner code, the same class as `.graph/hooks.json`: commands run with
// `bash -lc` on the HOST, in the lane clone, inheriting the server's environment.
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface LaneConfig {
  setup?: string;
  teardown?: string;
  /** Project-relative paths of gitignored files copied into every new lane clone. */
  seed: string[];
  timeoutMs: number;
}

export const LANE_TIMEOUT_DEFAULT_MS = 120_000;
export const LANE_TIMEOUT_MAX_MS = 600_000;
const CAPTURE_CAP = 16_384;

const EMPTY: LaneConfig = { seed: [], timeoutMs: LANE_TIMEOUT_DEFAULT_MS };
const tail = (s: string): string => (s.length > CAPTURE_CAP ? s.slice(-CAPTURE_CAP) : s);

/** A safe project-relative seed path, or null. Never absolute, never escaping, never inside .git. */
export function laneSeedPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // A gitignore line cannot carry control characters, and git strips trailing whitespace: reject
  // both (and never silently trim) so an accepted path is exactly the one that gets excluded.
  if (/[\u0000-\u001f\u007f]/.test(value) || value !== value.trim()) return null;
  const raw = value;
  if (!raw || isAbsolute(raw)) return null;
  const path = normalize(raw);
  if (path === "." || path === ".." || path.startsWith(`..${sep}`)) return null;
  if (path.split(sep).includes(".git")) return null;
  return path;
}

/** Lenient parse: bad fields are ignored, invalid seed paths dropped, timeout clamped. */
export function parseLaneConfig(raw: unknown): LaneConfig {
  const out: LaneConfig = { seed: [], timeoutMs: LANE_TIMEOUT_DEFAULT_MS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const o = raw as Record<string, unknown>;
  if (typeof o.setup === "string" && o.setup.trim()) out.setup = o.setup;
  if (typeof o.teardown === "string" && o.teardown.trim()) out.teardown = o.teardown;
  if (typeof o.timeoutMs === "number" && Number.isFinite(o.timeoutMs) && o.timeoutMs > 0) {
    out.timeoutMs = Math.min(o.timeoutMs, LANE_TIMEOUT_MAX_MS);
  }
  if (Array.isArray(o.seed)) {
    for (const value of o.seed) {
      const path = laneSeedPath(value);
      if (path && !out.seed.includes(path)) out.seed.push(path);
    }
  }
  return out;
}

/** Read `.graph/lanes.json`; missing or malformed means no lane setup. */
export async function loadLaneConfig(projectDir: string): Promise<LaneConfig> {
  const path = join(projectDir, ".graph", "lanes.json");
  try {
    return parseLaneConfig(JSON.parse(await readFile(path, "utf8")) as unknown);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[graphview] lanes: ignoring ${path}: ${(e as Error).message}`);
    }
    return EMPTY;
  }
}

async function ignored(dir: string, path: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["check-ignore", "-q", "--", path], { cwd: dir });
    return true;
  } catch {
    return false;
  }
}

const gitignoreLine = (path: string): string => `/${path.replace(/[\\*?[\]!#]/g, (c) => `\\${c}`)}`;

/** Add the seeded path to the lane's local exclude file so no lane commit can ever record it. */
async function excludeFromLane(laneDir: string, path: string): Promise<boolean> {
  const file = join(laneDir, ".git", "info", "exclude");
  let text = "";
  try { text = await readFile(file, "utf8"); } catch { /* no exclude file yet */ }
  const line = gitignoreLine(path);
  if (text.split(/\r?\n/).includes(line)) return false;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`);
  return true;
}

/** Undo excludeFromLane for a path whose copy failed, so a failed seed leaves no residue. */
async function unexcludeFromLane(laneDir: string, path: string): Promise<void> {
  const file = join(laneDir, ".git", "info", "exclude");
  const line = gitignoreLine(path);
  try {
    const text = await readFile(file, "utf8");
    if (!text.split(/\r?\n/).includes(line)) return;
    await writeFile(file, text.split(/\r?\n/).filter((l) => l !== line).join("\n"));
  } catch { /* nothing to undo */ }
}

/**
 * Copy configured files from the project into a lane clone. A file is copied only when it
 * exists, is a regular file, is gitignored in the project, and is not already in the lane;
 * existing lane files are never overwritten. Seeded paths are excluded from lane commits.
 */
export async function seedLaneFiles(args: { projectDir: string; laneDir: string; files: string[] }): Promise<string[]> {
  const seeded: string[] = [];
  for (const path of args.files) {
    const source = join(args.projectDir, path);
    try {
      if (!(await stat(source)).isFile()) continue;
    } catch {
      continue;
    }
    if (!(await ignored(args.projectDir, path))) continue;
    try {
      await stat(join(args.laneDir, path));
      continue; // the lane already has it: never overwrite
    } catch { /* missing: seed it */ }
    const target = join(args.laneDir, path);
    await mkdir(dirname(target), { recursive: true });
    // Exclude first: a crash or failed copy must never leave an unignored copy of a secret in the
    // lane, where the next node's `git add -A` could commit it.
    const excluded = await excludeFromLane(args.laneDir, path);
    try {
      await copyFile(source, target);
    } catch (e) {
      await rm(target, { force: true });
      if (excluded) await unexcludeFromLane(args.laneDir, path);
      throw e;
    }
    seeded.push(path);
  }
  return seeded;
}

export interface LaneScriptResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runScript(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<LaneScriptResult> {
  return new Promise((resolve) => {
    let settled = false, timedOut = false, out = "", err = "";
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      resolve({ ok: code === 0 && !timedOut, code, stdout: tail(out), stderr: tail(err), timedOut });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("bash", ["-lc", command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ ok: false, code: 127, stdout: "", stderr: String((e as Error).message ?? e), timedOut: false });
      return;
    }
    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid) {
        try { process.kill(-child.pid, signal); return; } catch { /* fall through */ }
      }
      try { child.kill(signal); } catch { /* already gone */ }
    };
    timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      grace = setTimeout(() => {
        killGroup("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(-1);
      }, 300);
    }, timeoutMs);
    child.stdout?.on("data", (data: Buffer) => { out = tail(out + data.toString("utf8")); });
    child.stderr?.on("data", (data: Buffer) => { err = tail(err + data.toString("utf8")); });
    child.on("error", (e: Error) => {
      err = tail(err + e.message);
      if (!child.pid) finish(127);
    });
    child.on("close", (code) => finish(code ?? -1));
  });
}

const laneEnv = (args: { projectDir: string; laneDir: string; graph: string; lane: string }): NodeJS.ProcessEnv => ({
  ...process.env,
  GRAPHVIEW_GRAPH: args.graph,
  GRAPHVIEW_LANE: args.lane,
  GRAPHVIEW_PROJECT_DIR: args.projectDir,
  GRAPHVIEW_LANE_DIR: args.laneDir,
});

const setupMarker = (laneDir: string): string => join(laneDir, ".git", "graphview-lane-setup");
const teardownMarker = (laneDir: string): string => join(laneDir, ".git", "graphview-lane-teardown");

/**
 * Seed and run setup once per lane clone (marker in the lane's .git). Called before the lane's
 * first node starts. A failed setup is an error: the node must not run in a half-prepared lane.
 */
export async function setupLane(args: { projectDir: string; laneDir: string; graph: string; lane: string }): Promise<
  { ok: true; seeded: string[]; ran: boolean } | { ok: false; error: string }
> {
  const config = await loadLaneConfig(args.projectDir);
  if (existsSync(setupMarker(args.laneDir))) return { ok: true, seeded: [], ran: false };
  if (!config.setup && config.seed.length === 0) return { ok: true, seeded: [], ran: false };
  const seeded = await seedLaneFiles({ projectDir: args.projectDir, laneDir: args.laneDir, files: config.seed });
  if (config.setup) {
    const result = await runScript(config.setup, args.laneDir, laneEnv(args), config.timeoutMs);
    if (!result.ok) {
      const why = result.timedOut ? `timed out after ${config.timeoutMs}ms` : `exit ${result.code}`;
      const detail = result.stderr.trim() || result.stdout.trim();
      return { ok: false, error: `lane setup failed for ${args.lane} (${why})${detail ? `: ${detail}` : ""}` };
    }
  }
  await writeFile(setupMarker(args.laneDir), new Date().toISOString()).catch(() => {});
  return { ok: true, seeded, ran: Boolean(config.setup) };
}

/**
 * Run teardown once per lane clone before its directory is deleted. Best-effort: a failure is a
 * warning, never a reason to keep the lane or block Finish/Reset/Forget.
 */
export async function teardownLane(args: { projectDir: string; laneDir: string; graph: string; lane: string }): Promise<void> {
  if (!existsSync(args.laneDir) || existsSync(teardownMarker(args.laneDir))) return;
  const config = await loadLaneConfig(args.projectDir);
  if (!config.teardown) return;
  const result = await runScript(config.teardown, args.laneDir, laneEnv(args), config.timeoutMs);
  if (!result.ok) {
    const why = result.timedOut ? `timed out after ${config.timeoutMs}ms` : `exit ${result.code}`;
    console.warn(`[graphview] lanes: teardown for ${args.lane} failed (${why})${result.stderr.trim() ? `: ${result.stderr.trim()}` : ""}`);
    return;
  }
  await writeFile(teardownMarker(args.laneDir), new Date().toISOString()).catch(() => {});
}
