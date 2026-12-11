// Read-only extension discovery and explicit project trust. Manifests are data only;
// loading them never executes extension code.
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { EXTENSION_ID_RE, validateExtensionManifest, type ExtensionManifest } from "../shared/extensions.ts";
import { projectDataDir, configDir } from "./engine/paths.ts";
import { readJson, writeAtomic } from "./fsutil.ts";

export type ExtensionScope = "builtin" | "global" | "project";
/** `enabled` is scope/trust approval only; the API masks it while the feature switch is off. */
export interface DiscoveredExtension { manifest: ExtensionManifest; digest: string; scope: ExtensionScope; enabled: boolean }
export function extensionTrustPath(projectDir: string): string { return join(projectDataDir(projectDir), "extensions-trust.json"); }
const within = (root: string, path: string) => { const r = relative(root, path); return r !== "" && r !== ".." && !r.startsWith(`..${sep}`) && !r.startsWith(sep); };

/** A refused trust request; `status` is what the API answers with. */
export class ExtensionTrustError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(message);
    this.status = status;
  }
}

/** Built-in extensions ship next to the app (app/extensions), not relative to the cwd. */
export function defaultBuiltinExtensionsDir(): string | undefined {
  const override = process.env.GRAPHVIEW_BUILTIN_EXTENSIONS_DIR;
  if (override !== undefined) return override.trim() === "" ? undefined : resolve(override);
  // Under vitest the shipped extensions are disabled unless a test opts in explicitly.
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") return undefined;
  return fileURLToPath(new URL("../../extensions/", import.meta.url));
}

/** sha256 over the sorted relative paths and bytes (or link targets) of everything in an extension. */
async function extensionDigest(dir: string, realDir: string): Promise<string> {
  const files: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(dir, rel), { withFileTypes: true })) {
      // "/" keeps the digest keys identical on every OS, not just POSIX.
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile() || entry.isSymbolicLink()) files.push(child);
    }
  };
  await walk("");
  const hash = createHash("sha256");
  for (const rel of files.sort()) {
    const path = join(dir, rel);
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) {
      const target = await readlink(path);
      const real = await realpath(path).catch(() => undefined);
      // Pin the link target, but never let a link reach outside the extension it belongs to.
      if (!within(realDir, resolve(dirname(path), target)) || (real !== undefined && !within(realDir, real))) {
        throw new Error(`extension symlink escapes its directory: ${rel}`);
      }
      hash.update(`${rel}\0link\0${target}\0`);
      continue;
    }
    // Read the resolved path, never the checked one, so a swapped symlink cannot change what is hashed.
    const real = await realpath(path).catch(() => undefined);
    if (real && within(realDir, real)) {
      const bytes = await readFile(real);
      hash.update(`${rel}\0file\0${bytes.byteLength}\0`).update(bytes);
    } else {
      // A link out of the tree (or a broken one) is pinned by its target, so repointing it still changes the digest.
      hash.update(`${rel}\0link\0${await readlink(path).catch(() => "")}\0`);
    }
  }
  return hash.digest("hex");
}

// Trust writes are rare: one chain keeps concurrent read-modify-writes from losing an approval.
let trustChain: Promise<unknown> = Promise.resolve();
function serializedTrust<T>(fn: () => Promise<T>): Promise<T> {
  const run = trustChain.then(fn);
  trustChain = run.catch(() => undefined);
  return run;
}

export interface ExtensionStoreOptions { builtinDir?: string | null; globalDir?: string; trustPath?: (projectDir: string) => string }
export class ExtensionStore {
  readonly builtinDir: string | undefined;
  readonly globalDir: string;
  private readonly trustPath: (projectDir: string) => string;
  constructor(options: ExtensionStoreOptions = {}) {
    const builtin = options.builtinDir !== undefined ? options.builtinDir : defaultBuiltinExtensionsDir();
    this.builtinDir = builtin ? resolve(builtin) : undefined;
    this.globalDir = resolve(options.globalDir ?? join(configDir(), "extensions"));
    this.trustPath = options.trustPath ?? extensionTrustPath;
  }

  async list(projectDir?: string): Promise<DiscoveredExtension[]> {
    const trust = projectDir ? await readJson<{ extensions?: Array<{ id: string; digest: string }> }>(this.trustPath(projectDir)).catch(() => null) : null;
    const trusted = new Set(Array.isArray(trust?.extensions) ? trust.extensions.map((x) => `${x.id}:${x.digest}`) : []);
    const found = new Map<string, DiscoveredExtension>();
    const roots: Array<{ dir?: string; scope: ExtensionScope }> = [
      { dir: this.builtinDir, scope: "builtin" }, { dir: this.globalDir, scope: "global" },
      { dir: projectDir ? join(resolve(projectDir), ".graph", "extensions") : undefined, scope: "project" },
    ];
    for (const root of roots) {
      if (!root.dir) continue;
      let entries;
      try { entries = await readdir(root.dir, { withFileTypes: true }); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw e;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || !EXTENSION_ID_RE.test(entry.name)) continue;
        const dir = join(root.dir, entry.name), file = join(dir, "extension.json");
        try {
          if ((await lstat(dir)).isSymbolicLink() || (await lstat(file)).isSymbolicLink()) continue;
          const [realRoot, realDir, realFile] = await Promise.all([realpath(root.dir), realpath(dir), realpath(file)]);
          if (!within(realRoot, realDir) || !within(realDir, realFile)) continue;
          const bytes = await readFile(realFile);
          if (bytes.byteLength > 256 * 1024) { console.warn(`[graphview] ignoring oversized extension manifest at ${file}`); continue; }
          const parsed = validateExtensionManifest(JSON.parse(bytes.toString("utf8")) as unknown);
          if (!parsed.ok || parsed.manifest.id !== entry.name) { console.warn(`[graphview] ignoring malformed extension manifest at ${file}`); continue; }
          const digest = await extensionDigest(dir, realDir);
          found.set(entry.name, { manifest: parsed.manifest, digest, scope: root.scope, enabled: root.scope !== "project" || trusted.has(`${entry.name}:${digest}`) });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[graphview] ignoring unreadable extension manifest at ${file}`);
        }
      }
    }
    return [...found.values()].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }

  async setProjectTrust(projectDir: string, id: string, digest: string, enabled: boolean): Promise<void> {
    if (!EXTENSION_ID_RE.test(id) || !/^[a-f0-9]{64}$/.test(digest)) throw new ExtensionTrustError("invalid extension trust key");
    await serializedTrust(async () => {
      const path = this.trustPath(projectDir);
      const current = await readJson<{ extensions?: Array<{ id: string; digest: string }> }>(path).catch(() => null);
      const entries = Array.isArray(current?.extensions) ? current.extensions.filter((e) => e?.id !== id) : [];
      if (enabled) {
        const found = (await this.list(projectDir)).find((e) => e.manifest.id === id && e.scope === "project");
        if (!found) throw new ExtensionTrustError(`no project extension "${id}" to trust`, 404);
        if (found.digest !== digest) throw new ExtensionTrustError("extension digest changed; refresh before enabling", 409);
        entries.push({ id, digest });
      }
      await mkdir(dirname(path), { recursive: true });
      await writeAtomic(path, `${JSON.stringify({ extensions: entries }, null, 2)}\n`);
    });
  }
}
