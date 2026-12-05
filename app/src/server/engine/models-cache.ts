import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ModelsStore, ModelsStoreEntry, ModelsStoreOperationOptions } from "@earendil-works/pi-ai";
import { acquireFileLock } from "./filelock.ts";
import { modelsCachePath } from "./paths.ts";

type CacheData = { version: 1; providers: Record<string, ModelsStoreEntry> };

const secretProperties = new Set(["apikey", "key", "token", "access", "refresh", "authorization", "headers", "password", "secret", "credential", "credentials", "accesstoken", "refreshtoken", "clientsecret"]);

/** Remove sensitive properties at any depth within a model, including objects in arrays. */
function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !secretProperties.has(key.toLowerCase().replace(/[-_]/g, "")))
      .map(([key, child]) => [key, stripSecrets(child)]),
  );
}

/** File-backed provider catalogs. Writes are serialized across instances and processes. */
export class FileModelsStore implements ModelsStore {
  readonly path: string;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(path = modelsCachePath()) {
    this.path = path;
  }

  async #load(): Promise<CacheData> {
    try {
      const data: unknown = JSON.parse(await readFile(this.path, "utf8"));
      if (data && typeof data === "object" && !Array.isArray(data) &&
          "version" in data && data.version === 1 && "providers" in data &&
          data.providers && typeof data.providers === "object" && !Array.isArray(data.providers)) {
        const providers = Object.create(null) as Record<string, ModelsStoreEntry>;
        for (const [id, entry] of Object.entries(data.providers)) {
          if (entry && typeof entry === "object" && !Array.isArray(entry) &&
              "models" in entry && Array.isArray(entry.models)) {
            providers[id] = entry as ModelsStoreEntry;
          }
        }
        return { version: 1, providers };
      }
    } catch {
      // Cache is disposable, including when the file is unreadable or corrupt.
    }
    return { version: 1, providers: Object.create(null) as Record<string, ModelsStoreEntry> };
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(async () => {
      const dir = dirname(this.path);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      const release = await acquireFileLock(`${this.path}.lock`, { waitMs: 30_000 });
      try {
        return await fn();
      } finally {
        await release();
      }
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }

  async #save(data: CacheData): Promise<void> {
    const providers = Object.fromEntries(Object.entries(data.providers).map(([id, entry]) => [id, stripSecrets(entry)]));
    const tmp = `${this.path}.${process.pid}.tmp`;
    try {
      const handle = await open(tmp, "w", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify({ version: 1, providers }, null, 2)}\n`);
        await handle.chmod(0o600);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, this.path);
      const dirHandle = await open(dirname(this.path), "r");
      await dirHandle.sync().catch(() => undefined);
      await dirHandle.close();
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  async read(providerId: string, options?: ModelsStoreOperationOptions): Promise<ModelsStoreEntry | undefined> {
    options?.signal?.throwIfAborted();
    return (await this.#load()).providers[providerId];
  }

  write(providerId: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions): Promise<void> {
    return this.#serial(async () => {
      options?.signal?.throwIfAborted();
      const data = await this.#load();
      options?.signal?.throwIfAborted();
      data.providers[providerId] = entry;
      await this.#save(data);
    });
  }

  delete(providerId: string, options?: ModelsStoreOperationOptions): Promise<void> {
    return this.#serial(async () => {
      options?.signal?.throwIfAborted();
      const data = await this.#load();
      options?.signal?.throwIfAborted();
      if (!Object.hasOwn(data.providers, providerId)) return;
      delete data.providers[providerId];
      await this.#save(data);
    });
  }
}

export async function lastCheckedAt(store: ModelsStore, providerIds: string[]): Promise<number | undefined> {
  const entries = await Promise.all(providerIds.map((id) => store.read(id)));
  let newest: number | undefined;
  for (const entry of entries) {
    const checkedAt = entry?.checkedAt;
    if (typeof checkedAt === "number" && Number.isFinite(checkedAt) && (newest === undefined || checkedAt > newest)) {
      newest = checkedAt;
    }
  }
  return newest;
}
