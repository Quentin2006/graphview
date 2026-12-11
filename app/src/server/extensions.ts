// Read-only extension discovery and explicit project trust. Manifests are data only;
// loading them never executes extension code.
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { validateExtensionManifest, type ExtensionManifest } from "../shared/extensions.ts";
import { projectDataDir, configDir } from "./engine/paths.ts";
import { readJson, writeAtomic } from "./fsutil.ts";

export type ExtensionScope = "builtin" | "global" | "project";
export interface DiscoveredExtension { manifest: ExtensionManifest; digest: string; scope: ExtensionScope; enabled: boolean }
export function extensionTrustPath(projectDir: string): string { return join(projectDataDir(projectDir), "extensions-trust.json"); }
const within = (root: string, path: string) => { const r = relative(root, path); return r !== "" && r !== ".." && !r.startsWith(`..${sep}`) && !r.startsWith(sep); };

export interface ExtensionStoreOptions { builtinDir?: string | null; globalDir?: string; trustPath?: (projectDir: string) => string }
export class ExtensionStore {
  readonly builtinDir: string | undefined;
  readonly globalDir: string;
  private readonly trustPath: (projectDir: string) => string;
  constructor(options: ExtensionStoreOptions = {}) {
    const defaultBuiltin = process.env.VITEST === "true" ? undefined : fileURLToPath(new URL("../../extensions/", import.meta.url));
    this.builtinDir = options.builtinDir === null ? undefined : resolve(options.builtinDir ?? defaultBuiltin ?? ".");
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
        if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.name)) continue;
        const dir = join(root.dir, entry.name), file = join(dir, "extension.json");
        try {
          if ((await lstat(dir)).isSymbolicLink() || (await lstat(file)).isSymbolicLink()) continue;
          const [realRoot, realDir, realFile] = await Promise.all([realpath(root.dir), realpath(dir), realpath(file)]);
          if (!within(realRoot, realDir) || !within(realDir, realFile)) continue;
          const bytes = await readFile(file);
          if (bytes.byteLength > 256 * 1024) { console.warn(`[graphview] ignoring oversized extension manifest at ${file}`); continue; }
          const parsed = validateExtensionManifest(JSON.parse(bytes.toString("utf8")) as unknown);
          if (!parsed.ok || parsed.manifest.id !== entry.name) { console.warn(`[graphview] ignoring malformed extension manifest at ${file}`); continue; }
          const digest = createHash("sha256").update(bytes).digest("hex");
          found.set(entry.name, { manifest: parsed.manifest, digest, scope: root.scope, enabled: root.scope !== "project" || trusted.has(`${entry.name}:${digest}`) });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[graphview] ignoring unreadable extension manifest at ${file}`);
        }
      }
    }
    return [...found.values()].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }

  async setProjectTrust(projectDir: string, id: string, digest: string, enabled: boolean): Promise<void> {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("invalid extension trust key");
    const path = this.trustPath(projectDir);
    const current = await readJson<{ extensions?: Array<{ id: string; digest: string }> }>(path).catch(() => null);
    const entries = Array.isArray(current?.extensions) ? current.extensions.filter((e) => e?.id !== id) : [];
    if (enabled) {
      const found = (await this.list(projectDir)).find((e) => e.manifest.id === id && e.scope === "project");
      if (!found || found.digest !== digest) throw new Error("extension digest changed; refresh before enabling");
      entries.push({ id, digest });
    }
    await mkdir(resolve(path, ".."), { recursive: true });
    await writeAtomic(path, `${JSON.stringify({ extensions: entries }, null, 2)}\n`);
  }
}
