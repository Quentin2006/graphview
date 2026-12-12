import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { configDir } from "./engine/paths.ts";
import { readJson, writeAtomic } from "./fsutil.ts";
import { devServerPortProblem, type DevServerConfig } from "../shared/preview.ts";

type FileShape = Record<string, { port?: unknown }>;

/**
 * Per-project dev server ports: ~/.config/graphview/dev-servers.json, keyed by project id.
 * Only a loopback port is stored; the project's dev server command stays in the project (first slice:
 * the proxy connects to an already-running server, it never launches one).
 */
export class DevServerStore {
  readonly path: string;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(path = join(configDir(), "dev-servers.json")) {
    this.path = path;
  }

  async get(pid: string): Promise<DevServerConfig | null> {
    const all = await readJson<FileShape>(this.path).catch(() => null);
    const port = all?.[pid]?.port;
    return devServerPortProblem(port) === "" ? { port: port as number } : null;
  }

  /** Set one project's port, or clear it with null. */
  set(pid: string, config: DevServerConfig | null): Promise<void> {
    const run = this.#chain.then(async () => {
      const all = (await readJson<FileShape>(this.path).catch(() => null)) ?? {};
      if (config) all[pid] = { port: config.port };
      else delete all[pid];
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await writeAtomic(this.path, `${JSON.stringify(all, null, 2)}\n`);
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }
}
