// A compact, token-budgeted repo map for the Architect and (opt-in) node prompts.
// Files come from git's own list (so .gitignore is honored), every path is realpath-checked
// against the project root (symlinks never escape), and the whole build is bounded in time,
// files read and output size. The result is cached by HEAD sha: the map only changes when
// the commit does.
import { execFile } from "node:child_process";
import { open, realpath, stat } from "node:fs/promises";
import { basename, extname, join, relative, sep } from "node:path";
import { listProjectFiles } from "./confined.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";

/** Default output budget in characters (about 1.5k tokens at 4 chars/token). */
export const DEFAULT_REPO_MAP_CHARS = 6_000;
const MAX_FILES_READ = 400;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_SYMBOLS_PER_FILE = 12;
const TIME_BUDGET_MS = 1_500;
const MAX_CACHE_ENTRIES = 64;

// Never indexed, even when tracked: runtime state, dependencies and build output.
const SKIP_DIRS = new Set([
  ".git", ".graph", "node_modules", "dist", "build", "out", "coverage", ".next", ".nuxt", ".venv", "venv",
  "__pycache__", "target", ".cache", ".turbo", "vendor", "Pods",
]);
const SKIP_FILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock", "go.sum", "composer.lock",
]);
const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".pdf", ".zip", ".gz", ".tgz", ".bz2", ".xz", ".7z",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".webm", ".mov", ".wasm", ".so", ".dylib", ".dll",
  ".exe", ".bin", ".jar", ".class", ".o", ".a", ".db", ".sqlite",
]);
const CODE_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt", ".kts", ".c", ".h", ".cc",
  ".cpp", ".hpp", ".cs", ".rb", ".php", ".swift", ".scala", ".sh", ".bash", ".zsh", ".sql", ".vue", ".svelte",
  ".lua", ".r", ".jl", ".ex", ".exs", ".erl", ".hs", ".ml", ".clj", ".dart",
]);

/** Top-level-ish declarations. Anchored at the line start so indented locals do not match. */
const SYMBOL_RES: readonly RegExp[] = [
  /^(?:export\s+)?(?:declare\s+)?(?:default\s+)?(?:public\s+|private\s+|protected\s+|static\s+|final\s+|abstract\s+|async\s+)*(?:function|class|interface|type|enum|struct|trait|impl|module|namespace|def|fn|func|record|object)\s+([A-Za-z_$][\w$]*)/,
  /^(?:export\s+)?(?:pub\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,
  /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
];

const IMPORT_RE = /(?:from\s+|require\(\s*|import\s+)["']([^"']+)["']/g;
const PY_IMPORT_RE = /^(?:from|import)\s+([\w.]+)/gm;

// The map only changes when HEAD does, so one entry per (root, sha, budget) is enough.
const cache = new Map<string, { key: string; map: string }>();

const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: 1024 * 1024, timeout: 5_000 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

/** Skip runtime state, dependencies, build output, lockfiles, minified and binary files. */
function indexable(rel: string): boolean {
  const parts = rel.split("/");
  if (parts.some((p) => SKIP_DIRS.has(p))) return false;
  const name = parts[parts.length - 1]!;
  if (SKIP_FILES.has(name) || /\.min\.(js|css)$/.test(name) || name.endsWith(".map")) return false;
  return !BINARY_EXT.has(extname(name).toLowerCase());
}

/** A text read capped at MAX_FILE_BYTES; null for a binary (NUL byte) or unreadable file. */
async function readText(abs: string): Promise<string | null> {
  let fh;
  try { fh = await open(abs, "r"); } catch { return null; }
  try {
    const buf = Buffer.alloc(MAX_FILE_BYTES);
    const { bytesRead } = await fh.read(buf, 0, MAX_FILE_BYTES, 0);
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) return null;
    return slice.toString("utf8");
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

function symbolsOf(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    let hit: string | undefined;
    for (const re of SYMBOL_RES) {
      const m = re.exec(line);
      if (m?.[1]) { hit = m[1]; break; }
    }
    if (hit && !out.includes(hit)) {
      out.push(hit);
      if (out.length >= MAX_SYMBOLS_PER_FILE) break;
    }
  }
  return out;
}

/** Module names this file pulls in, normalized to the last path segment without extension. */
function importedStems(text: string): string[] {
  const out: string[] = [];
  for (const re of [IMPORT_RE, PY_IMPORT_RE]) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const spec = m[1]!;
      const last = spec.split(/[\\/.]/).filter(Boolean).pop();
      if (last) out.push(last);
    }
  }
  return out;
}

/**
 * A compact index of the project at its current HEAD: file paths with their top-level symbols,
 * most important first (referenced by other files, then recently changed), within `budget` chars.
 * Never throws: an unreadable project yields an empty string.
 */
export async function buildRepoMap(projectDir: string, opts: { budget?: number } = {}): Promise<string> {
  try {
    const root = await realpath(projectDir);
    const budget = Math.max(200, Math.floor(opts.budget ?? DEFAULT_REPO_MAP_CHARS));
    const sha = ((await git(root, ["rev-parse", "HEAD"])) ?? "").trim();
    const key = `${sha}:${budget}`;
    const cached = sha ? cache.get(root) : undefined;
    if (cached?.key === key) return cached.map;

    const started = Date.now();
    const { files } = await listProjectFiles(root);
    const candidates = files
      .filter(indexable)
      .sort((a, b) => Number(CODE_EXT.has(extname(b).toLowerCase())) - Number(CODE_EXT.has(extname(a).toLowerCase())) || a.localeCompare(b));

    const entries: Array<{ path: string; symbols: string[]; refs: number; mtime: number; code: boolean }> = [];
    const referenced = new Map<string, number>();
    for (const rel of candidates) {
      if (entries.length >= MAX_FILES_READ || Date.now() - started > TIME_BUDGET_MS) break;
      // Never follow a symlink out of the project.
      let abs: string;
      try { abs = await realpath(join(root, rel)); } catch { continue; }
      if (!inside(root, abs)) continue;
      let st;
      try { st = await stat(abs); } catch { continue; }
      if (!st.isFile()) continue;
      const text = await readText(abs);
      if (text === null) continue;
      for (const stem of importedStems(text)) referenced.set(stem, (referenced.get(stem) ?? 0) + 1);
      entries.push({ path: relative(root, abs).split(sep).join("/"), symbols: symbolsOf(text), refs: 0, mtime: st.mtimeMs, code: CODE_EXT.has(extname(abs).toLowerCase()) });
    }
    for (const e of entries) e.refs = referenced.get(basename(e.path).replace(/\.[^.]+$/, "")) ?? 0;

    const times = entries.map((e) => e.mtime);
    const minTime = Math.min(...times), maxTime = Math.max(...times);
    const recency = (t: number) => (maxTime === minTime ? 0 : (t - minTime) / (maxTime - minTime));
    entries.sort((a, b) => b.refs - a.refs || recency(b.mtime) - recency(a.mtime) || Number(b.code) - Number(a.code) || a.path.localeCompare(b.path));

    const head = sha ? `HEAD ${sha.slice(0, 7)}` : "no git HEAD";
    const lines: string[] = [];
    // The header is short and fixed: reserve room for it so the whole map fits the budget.
    const HEADER_RESERVE = 90;
    let length = HEADER_RESERVE;
    for (const e of entries) {
      const line = `${e.path}${e.symbols.length ? `  (${e.symbols.join(", ")})` : ""}`;
      if (length + line.length + 1 > budget) break;
      lines.push(line);
      length += line.length + 1;
    }
    const truncated = lines.length < candidates.length;
    const header = `${head} · ${lines.length} of ${entries.length} indexed files${truncated ? " (truncated to budget)" : ""}`;
    const map = [header, ...lines].join("\n");
    if (sha) {
      if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
      cache.set(root, { key, map });
    }
    return map;
  } catch {
    return "";
  }
}

/** Whether a node's prompt gets the repo map: the graph opted in and the kind works on the code. */
export function nodeRepoMap(graph: Pick<Graph, "repoMap">, node: Pick<GraphNode, "kind">): boolean {
  const kind = node.kind ?? "agent";
  return graph.repoMap === true && (kind === "agent" || kind === "condition");
}

/** The prompt section wrapping a map. */
export function repoMapSection(map: string): string {
  return `# Repo map
A compact index of this project at the current HEAD (paths and top-level symbols, most important first). Use it to orient yourself; it is not a substitute for reading a file before relying on it.
${map || "(no indexable files)"}`;
}
