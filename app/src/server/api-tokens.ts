import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { Graph } from "../shared/types.ts";
import { acquireFileLock } from "./engine/filelock.ts";
import { apiTokensPath } from "./engine/paths.ts";

export type TokenScope = "read" | "run" | "admin";

/** One stored token. Only the sha256 of the secret is kept, never the token itself. */
export interface ApiTokenRecord {
  id: string;
  name: string;
  prefix: string;
  hash: string;
  scopes: TokenScope[];
  /** Project ids this token may use; null means every project. */
  projects: string[] | null;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
  lastUsedAt?: string;
}

/** What the API may return about a token: everything except the hash. */
export type ApiTokenInfo = Omit<ApiTokenRecord, "hash">;

/** The authenticated caller of one request. */
export interface TokenPrincipal {
  id: string;
  name: string;
  scopes: TokenScope[];
  projects: string[] | null;
}

const SCOPES: readonly TokenScope[] = ["read", "run", "admin"];
const TOKEN_RE = /^gv1_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;
const HOUR_MS = 60 * 60 * 1000;

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Constant-time comparison of two sha256 hex digests. */
const sameHash = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
};

const infoOf = ({ hash: _hash, ...info }: ApiTokenRecord): ApiTokenInfo => info;

const isExpired = (record: ApiTokenRecord, now: Date): boolean =>
  record.expiresAt !== undefined && Date.parse(record.expiresAt) <= now.getTime();

/**
 * Graphview API tokens: ~/.config/graphview/api-tokens.json (0600, dir 0700).
 * Writes are serialized in-process (promise chain) and across processes (O_EXCL lock file), and
 * land atomically via tmp+rename+dir-sync, exactly like the credential store.
 * An absent file means zero tokens, which is exactly today's behaviour.
 */
export class TokenStore {
  #chain: Promise<unknown> = Promise.resolve();
  readonly path: string;
  /** In-memory all-scopes bootstrap token (GRAPHVIEW_TOKEN); never written to disk. */
  readonly #envToken?: string;
  readonly #now: () => Date;

  constructor(options: { path?: string; envToken?: string; now?: () => Date } = {}) {
    this.path = options.path ?? apiTokensPath();
    this.#envToken = options.envToken || undefined;
    this.#now = options.now ?? (() => new Date());
  }

  /** Create the config dir if missing and always force it to 0700. */
  async ensureDir(): Promise<void> {
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }

  async #load(): Promise<ApiTokenRecord[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, "utf8"));
      return Array.isArray(parsed) ? (parsed as ApiTokenRecord[]) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async #withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureDir();
    const release = await acquireFileLock(`${this.path}.lock`, { waitMs: 30_000 });
    try {
      return await fn();
    } finally {
      await release();
    }
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(() => this.#withFileLock(fn));
    this.#chain = run.catch(() => undefined);
    return run;
  }

  async #save(data: ApiTokenRecord[]): Promise<void> {
    const tmp = `${this.path}.${process.pid}.tmp`;
    try {
      const handle = await open(tmp, "w", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`);
        await handle.chmod(0o600);
        await handle.sync(); // data on disk before the rename makes it visible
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

  /** Mint a token. The plaintext is returned once and never stored. */
  async create(input: { name: string; scopes: TokenScope[]; projects?: string[] | null; expiresAt?: string }): Promise<{ token: string; info: ApiTokenInfo }> {
    const name = input.name.trim();
    if (name === "") throw new Error("token name is required");
    const scopes = [...new Set(input.scopes)];
    if (scopes.length === 0 || scopes.some((scope) => !SCOPES.includes(scope))) throw new Error("token scopes must be read, run or admin");
    if (input.expiresAt !== undefined && Number.isNaN(Date.parse(input.expiresAt))) throw new Error("expiresAt must be an ISO date");
    const prefix = randomBytes(6).toString("hex");
    const token = `gv1_${prefix}_${randomBytes(32).toString("base64url")}`;
    const record: ApiTokenRecord = {
      id: randomUUID(), name, prefix, hash: sha256(token), scopes,
      projects: input.projects ?? null, createdAt: this.#now().toISOString(),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    };
    await this.#serial(async () => {
      const data = await this.#load();
      data.push(record);
      await this.#save(data);
    });
    return { token, info: infoOf(record) };
  }

  /** Every token, newest last, without hashes. */
  async list(): Promise<ApiTokenInfo[]> {
    return (await this.#load()).map(infoOf);
  }

  /** Revoke a token; returns false when the id is unknown or already revoked. */
  async revoke(id: string): Promise<boolean> {
    return this.#serial(async () => {
      const data = await this.#load();
      const record = data.find((r) => r.id === id);
      if (!record || record.revokedAt !== undefined) return false;
      record.revokedAt = this.#now().toISOString();
      await this.#save(data);
      return true;
    });
  }

  /** The principal for a valid, unexpired, unrevoked token, else null. */
  async verify(token: string): Promise<TokenPrincipal | null> {
    if (this.#envToken !== undefined && sameHash(sha256(token), sha256(this.#envToken))) {
      return { id: "env", name: "GRAPHVIEW_TOKEN", scopes: [...SCOPES], projects: null };
    }
    const match = TOKEN_RE.exec(token);
    if (!match) return null;
    const prefix = match[1]!;
    const record = (await this.#load()).find((r) => r.prefix === prefix);
    if (!record || !sameHash(record.hash, sha256(token))) return null;
    const now = this.#now();
    if (record.revokedAt !== undefined || isExpired(record, now)) return null;
    // lastUsedAt is a hint, not a contract: write it at most once an hour and never fail the request over it.
    const lastUsed = record.lastUsedAt !== undefined ? Date.parse(record.lastUsedAt) : Number.NaN;
    if (Number.isNaN(lastUsed) || now.getTime() - lastUsed >= HOUR_MS) await this.#touch(record.id, now).catch(() => undefined);
    return { id: record.id, name: record.name, scopes: record.scopes, projects: record.projects };
  }

  /** Record a use, re-checking under the lock so concurrent requests write at most once an hour. */
  #touch(id: string, now: Date): Promise<void> {
    return this.#serial(async () => {
      const data = await this.#load();
      const record = data.find((r) => r.id === id);
      if (!record || record.revokedAt !== undefined || isExpired(record, now)) return;
      const lastUsed = record.lastUsedAt !== undefined ? Date.parse(record.lastUsedAt) : Number.NaN;
      if (!Number.isNaN(lastUsed) && now.getTime() - lastUsed < HOUR_MS) return;
      record.lastUsedAt = now.toISOString();
      await this.#save(data);
    });
  }
}

const PROJECT_PATH_RE = /^\/api\/v1\/projects\/([0-9a-f]{16})(\/.*)?$/;

/** The :pid of a v1 project path, else null. */
export function projectIdOfPath(path: string): string | null {
  return PROJECT_PATH_RE.exec(path)?.[1] ?? null;
}

/** The least scope a request needs. GET/HEAD are reads except export, which is run. */
export function requiredScope(method: string, path: string): TokenScope {
  const match = PROJECT_PATH_RE.exec(path);
  const rest = match ? (match[2] ?? "/") : (path.replace(/^\/api\/v1/, "") || "/");
  if (method === "GET" || method === "HEAD") return rest.endsWith("/export") ? "run" : "read";
  if (method === "DELETE") return "admin";
  if (rest === "/graphs" || rest === "/graphs/sample") return "admin"; // goal-create runs the Architect on the host
  if (rest.endsWith("/proposal/approve")) return "admin"; // auto-approve
  if (rest.endsWith("/finish") || rest.endsWith("/run/reset")) return "admin";
  if (rest.startsWith("/tokens") || rest.startsWith("/projects") || rest.startsWith("/settings")) return "admin";
  if (rest.startsWith("/automations")) return "admin"; // the scheduler starts runs (host work) without a request
  // Allowing a held gate (check, merge approval, readiness override) is a deliberate user
  // decision; a run-scope automation token must not mint one. Matches OTHER_HOST_EXEC_RE.
  if (/^\/graphs\/[^/]+\/nodes\/[^/]+\/held$/.test(rest)) return "admin";
  return "run";
}

/** Whether a token's scopes cover the needed scope (admin covers everything, run covers reads). */
export function scopeAllows(scopes: readonly TokenScope[], needed: TokenScope): boolean {
  if (scopes.includes("admin")) return true;
  if (needed === "read") return scopes.includes("read") || scopes.includes("run");
  if (needed === "run") return scopes.includes("run");
  return false;
}

/**
 * Nodes that make starting a graph host-risky: host isolation, a read-write mount, or a shell check.
 * Starting such a graph needs an admin token plus an explicit allow-host opt-in.
 */
export function hostRiskyNodeIds(graph: Graph): string[] {
  return graph.nodes
    .filter((node) => node.isolation === "host" || (node.mounts ?? []).some((mount) => mount.mode === "rw") || (node.output?.check ?? "").trim() !== "")
    .map((node) => node.id);
}
