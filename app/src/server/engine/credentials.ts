import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { acquireFileLock } from "./filelock.ts";
import { configDir, credentialsPath } from "./paths.ts";

type Data = Record<string, Credential>;

/**
 * Graphview's own file-backed CredentialStore: ~/.config/graphview/credentials.json (0600, dir 0700).
 * modify() is serialized in-process (promise chain) and across processes (O_EXCL lock file, stale after 30s).
 */
export class FileCredentialStore implements CredentialStore {
	#chain: Promise<unknown> = Promise.resolve();
	readonly path: string;
	constructor(path = credentialsPath()) {
		this.path = path;
	}

	/** Create the config dir if missing and always force it to 0700 (it may already exist with looser bits). */
	async ensureDir(): Promise<void> {
		const dir = dirname(this.path);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await chmod(dir, 0o700);
	}

	async #load(): Promise<Data> {
		try {
			return JSON.parse(await readFile(this.path, "utf8")) as Data;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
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

	async #save(data: Data): Promise<void> {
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

	async read(providerId: string): Promise<Credential | undefined> {
		return (await this.#load())[providerId];
	}

	async list(): Promise<readonly CredentialInfo[]> {
		return Object.entries(await this.#load()).map(([providerId, c]) => ({ providerId, type: c.type }));
	}

	modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>): Promise<Credential | undefined> {
		return this.#serial(async () => {
			const data = await this.#load();
			const next = await fn(data[providerId]);
			if (next === undefined) return data[providerId];
			data[providerId] = next;
			await this.#save(data);
			return next;
		});
	}

	delete(providerId: string): Promise<void> {
		return this.#serial(async () => {
			const data = await this.#load();
			if (!(providerId in data)) return;
			delete data[providerId];
			await this.#save(data);
		});
	}
}

export { configDir };

/**
 * The server-side notify webhook URL lives in this store (never settings.json), under an
 * api_key-shaped entry like a provider key. Presence of a stored URL = webhooks enabled.
 * The URL itself is a secret-ish topic path (e.g. an ntfy topic): never log or return it.
 */
export const NOTIFY_WEBHOOK_URL_KEY = "notifyWebhookUrl";

/** The stored notify webhook URL, or undefined when unset/unreadable. */
export async function readNotifyWebhookUrl(store: Pick<CredentialStore, "read">): Promise<string | undefined> {
	const cred = await store.read(NOTIFY_WEBHOOK_URL_KEY).catch(() => undefined);
	return cred?.type === "api_key" && cred.key ? cred.key : undefined;
}

/** Store (`url`) or clear (`null`) the notify webhook URL, mirroring the provider-key write above. */
export async function writeNotifyWebhookUrl(store: Pick<CredentialStore, "modify" | "delete">, url: string | null): Promise<void> {
	if (url === null) await store.delete(NOTIFY_WEBHOOK_URL_KEY);
	else await store.modify(NOTIFY_WEBHOOK_URL_KEY, async () => ({ type: "api_key", key: url }));
}

/** MCP bearer token, stored as an API-key credential and never returned through settings. */
export const MCP_SERVER_TOKEN_KEY = "mcpServerToken";
export const mcpCredentialKey = (serverId: string): string => `mcp:${serverId}`;

/**
 * Per-server secrets: env values for stdio, header values for HTTP. Stored as env in one API-key
 * credential under `mcp:<id>` (headers as `header:<name>` env keys), so both use the one credential shape.
 */
export interface McpServerSecrets { env?: Record<string, string>; headers?: Record<string, string> }
const HEADER_PREFIX = "header:";

export async function readMcpServerSecrets(store: Pick<CredentialStore, "read">, serverId: string): Promise<McpServerSecrets | undefined> {
	const cred = await store.read(mcpCredentialKey(serverId)).catch(() => undefined);
	if (cred?.type !== "api_key" || !cred.env) return undefined;
	const env: Record<string, string> = {};
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(cred.env)) {
		if (name.startsWith(HEADER_PREFIX)) headers[name.slice(HEADER_PREFIX.length)] = value;
		else env[name] = value;
	}
	return { ...(Object.keys(env).length ? { env } : {}), ...(Object.keys(headers).length ? { headers } : {}) };
}

/** Replace (`secrets`) or clear (`null`) a server's secrets. */
export async function writeMcpServerSecrets(store: Pick<CredentialStore, "modify" | "delete">, serverId: string, secrets: McpServerSecrets | null): Promise<void> {
	if (secrets === null) { await store.delete(mcpCredentialKey(serverId)); return; }
	const env: Record<string, string> = { ...secrets.env };
	for (const [name, value] of Object.entries(secrets.headers ?? {})) env[`${HEADER_PREFIX}${name}`] = value;
	await store.modify(mcpCredentialKey(serverId), async () => ({ type: "api_key", env }));
}

export async function readMcpServerToken(store: Pick<CredentialStore, "read">): Promise<string | undefined> {
	const cred = await store.read(MCP_SERVER_TOKEN_KEY).catch(() => undefined);
	return cred?.type === "api_key" && cred.key ? cred.key : undefined;
}

export async function writeMcpServerToken(store: Pick<CredentialStore, "modify" | "delete">, token: string | null): Promise<void> {
	if (token === null) await store.delete(MCP_SERVER_TOKEN_KEY);
	else await store.modify(MCP_SERVER_TOKEN_KEY, async () => ({ type: "api_key", key: token }));
}
