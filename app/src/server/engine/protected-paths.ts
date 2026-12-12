// Protected paths: project-owned files the engine trusts (hooks, container config, CI) and
// secrets. A node submission that changes one is held for explicit user approval before commit.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import picomatch from "picomatch";

/** Config file, beside the graph folders. `paths` adds globs, `exclude` suppresses matches. */
export const PROTECTED_PATHS_FILE = ".graph/protected-paths.json";

/** Always protected, whatever the project config says. */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  ".graph/hooks.json",
  ".graph/**/*.json", // graph.json, meta.json, library entries: engine-read configuration
  ".graph/Dockerfile",
  ".graph/container.env",
  "Dockerfile",
  "Containerfile",
  "**/Dockerfile",
  "**/Containerfile",
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  ".github/workflows/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  "Jenkinsfile",
  "azure-pipelines.yml",
];

export interface ProtectedPathsConfig { paths: string[]; exclude: string[] }

/** Lenient like hooks.json: anything malformed is ignored and the defaults still apply. */
export function parseProtectedPathsConfig(raw: unknown): ProtectedPathsConfig {
  const out: ProtectedPathsConfig = { paths: [], exclude: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const key of ["paths", "exclude"] as const) {
    const list = (raw as Record<string, unknown>)[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) if (typeof entry === "string" && entry.trim()) out[key].push(entry.trim());
  }
  return out;
}

const compile = (glob: string, nocase: boolean) => {
  // Protect matches case-insensitively: on a case-insensitive filesystem (macOS default, Windows)
  // `.GRAPH/hooks.json` IS `.graph/hooks.json`, and git reports the on-disk spelling. Platform
  // detection is unreliable (case-insensitive mounts exist on Linux, case-sensitive APFS volumes on
  // macOS), and on a case-sensitive one the extra match only over-holds, which the user can Allow;
  // a miss is a bypass. Exclude stays case-sensitive: there, a case variant is a different path,
  // so widening it would suppress a hold in the unsafe direction.
  try { return picomatch(glob, { dot: true, nocase }); } catch { return null; } // a bad project glob must not break a run
};

/** A path predicate over the defaults plus the project config. Paths are repo-relative, `/`-separated. */
export function protectedMatcher(config: ProtectedPathsConfig = { paths: [], exclude: [] }): (path: string) => boolean {
  const protect = [...DEFAULT_PROTECTED_PATHS, ...config.paths].map((g) => compile(g, true)).filter((m): m is picomatch.Matcher => m !== null);
  const allow = config.exclude.map((g) => compile(g, false)).filter((m): m is picomatch.Matcher => m !== null);
  return (path) => {
    const p = path.replaceAll("\\", "/").replace(/^\.\//, "");
    return protect.some((m) => m(p)) && !allow.some((m) => m(p));
  };
}

/** Read the project's protected-path config. Missing or malformed = defaults only. */
export async function loadProtectedPaths(projectDir: string): Promise<ProtectedPathsConfig> {
  try { return parseProtectedPathsConfig(JSON.parse(await readFile(join(projectDir, PROTECTED_PATHS_FILE), "utf8"))); }
  catch { return { paths: [], exclude: [] }; }
}

/** The changed paths that are protected, in input order. */
export function protectedHits(paths: readonly string[], config?: ProtectedPathsConfig): string[] {
  const match = protectedMatcher(config);
  return paths.filter((p) => match(p));
}
