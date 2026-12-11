// The server side of the worker channel: ssh spawn/install/handshake and the JSON-lines RPC client.
// Everything here is transport-injectable so tests run against an in-memory pair, never real ssh.

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { WORKER_DEST_RE } from "../../shared/settings.ts";
import {
  WORKER_INSTALL_DIR, WORKER_INSTALL_FILE, WORKER_MAX_FRAME_BYTES, WORKER_PROTOCOL_VERSION, WORKER_RPC_TIMEOUT_MS,
  encodeWorkerRequest, parseWorkerFrame, type WorkerFrame, type WorkerHello, type WorkerMethod, type WorkerProbeResult,
} from "../../shared/worker-protocol.ts";

const OUTPUT_TAIL = 64 * 1024;

/** The worker artifact is this one file; it is streamed to the worker and hashed for its version. */
export function workerSourcePath(): string {
  return fileURLToPath(new URL("../worker/main.ts", import.meta.url));
}

export async function workerSource(): Promise<string> {
  return await readFile(workerSourcePath(), "utf8");
}

export function sourceVersion(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

/** ssh argv for one remote command. The dest is validated and passed as exactly one element. */
export function sshArgs(dest: string, command: string): string[] {
  if (!WORKER_DEST_RE.test(dest)) throw new Error(`invalid worker destination ${JSON.stringify(dest)}`);
  return ["-T", "-a", "-o", "BatchMode=yes", dest, command];
}

/** Fixed bootstrap: create the 0700 install dir and atomically replace worker.ts from stdin. */
export const WORKER_BOOTSTRAP_COMMAND =
  `umask 077; mkdir -p "$HOME/${WORKER_INSTALL_DIR}" && ` +
  `cat > "$HOME/${WORKER_INSTALL_DIR}/${WORKER_INSTALL_FILE}.tmp" && ` +
  `mv "$HOME/${WORKER_INSTALL_DIR}/${WORKER_INSTALL_FILE}.tmp" "$HOME/${WORKER_INSTALL_DIR}/${WORKER_INSTALL_FILE}"`;
export const WORKER_CHANNEL_COMMAND = `node "$HOME/${WORKER_INSTALL_DIR}/${WORKER_INSTALL_FILE}"`;

// ---------------------------------------------------------------- transports

/** A bidirectional JSON-lines channel. Implementations deliver whole lines, without the newline. */
export interface WorkerTransport {
  send(line: string): void;
  onLine(cb: (line: string) => void): void;
  onClose(cb: (reason?: string) => void): void;
  close(): void;
}

/** Two connected in-memory transports: one for the server, one for a fake worker. */
export function memoryTransportPair(): [WorkerTransport, WorkerTransport] {
  interface Side {
    lines: Array<(line: string) => void>;
    closes: Array<(reason?: string) => void>;
    closed: boolean;
    peer?: Side;
    transport: WorkerTransport;
  }
  const make = (): Side => {
    const side: Side = {
      lines: [], closes: [], closed: false,
      transport: {
        send(line) {
          if (side.closed) return;
          const peer = side.peer;
          if (!peer || peer.closed) return;
          queueMicrotask(() => { for (const cb of peer.lines) cb(line); });
        },
        onLine(cb) { side.lines.push(cb); },
        onClose(cb) { side.closes.push(cb); },
        close() {
          if (side.closed) return;
          side.closed = true;
          const peer = side.peer;
          if (!peer || peer.closed) return;
          peer.closed = true;
          queueMicrotask(() => { for (const cb of peer.closes) cb("transport closed"); });
        },
      },
    };
    return side;
  };
  const a = make(), b = make();
  a.peer = b;
  b.peer = a;
  return [a.transport, b.transport];
}

/** A long-lived ssh child: stdin/stdout is the channel, stderr is kept for the close reason. */
export interface SshChannel {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(signal?: NodeJS.Signals): void;
  onExit(cb: (code: number | null, reason?: string) => void): void;
}
export type SshSpawn = (args: string[]) => SshChannel;

export const systemSshSpawn: SshSpawn = (args) => {
  const child: ChildProcess = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
  const exits: Array<(code: number | null, reason?: string) => void> = [];
  let settled: { code: number | null; reason?: string } | undefined;
  const settle = (code: number | null, reason?: string) => {
    if (settled) return;
    settled = { code, ...(reason ? { reason } : {}) };
    for (const cb of exits) cb(code, reason);
  };
  child.once("error", (e) => settle(127, `ssh failed: ${e.message}`));
  child.once("exit", (code) => settle(code));
  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    stderr: child.stderr!,
    kill: (signal) => { try { child.kill(signal); } catch {} },
    onExit: (cb) => { if (settled) cb(settled.code, settled.reason); else exits.push(cb); },
  };
};

export function channelTransport(channel: SshChannel): WorkerTransport {
  const lineCbs: Array<(line: string) => void> = [];
  const closeCbs: Array<(reason?: string) => void> = [];
  let buffer = "";
  let closed = false;
  let stderr = "";
  const emitClose = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const cb of closeCbs) cb(reason);
  };
  channel.stdout.setEncoding("utf8");
  channel.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > WORKER_MAX_FRAME_BYTES) {
      channel.kill("SIGKILL");
      emitClose("worker sent an oversized frame");
      return;
    }
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.trim()) for (const cb of lineCbs) cb(line);
    }
  });
  channel.stderr.setEncoding("utf8");
  channel.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-OUTPUT_TAIL); });
  channel.onExit((code, reason) => emitClose(reason ?? `worker channel exited ${code ?? "?"}${stderr.trim() ? `: ${stderr.trim().slice(-2000)}` : ""}`));
  return {
    send(line) { if (!closed) channel.stdin.write(line.endsWith("\n") ? line : line + "\n"); },
    onLine(cb) { lineCbs.push(cb); },
    onClose(cb) { closeCbs.push(cb); },
    close() { closed = true; channel.stdin.end(); channel.kill("SIGTERM"); },
  };
}

// ---------------------------------------------------------------- RPC client

export interface RpcOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Fencing epoch; required by the worker on every mutating method. */
  epoch?: number;
  onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
}

interface Pending {
  method: WorkerMethod;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

/** Request/response matching, per-request timeouts and abort forwarding over a transport. */
export class WorkerRpc {
  #transport: WorkerTransport;
  #pending = new Map<string, Pending>();
  #nextId = 0;
  #closed = false;
  #defaultTimeoutMs: number;

  constructor(transport: WorkerTransport, opts: { timeoutMs?: number } = {}) {
    this.#transport = transport;
    this.#defaultTimeoutMs = opts.timeoutMs ?? WORKER_RPC_TIMEOUT_MS;
    transport.onLine((line) => this.#handleLine(line));
    transport.onClose((reason) => this.#failAll(reason ?? "worker channel closed"));
  }

  request<T = unknown>(method: WorkerMethod, params?: unknown, opts: RpcOptions = {}): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("worker channel is closed"));
    if (opts.signal?.aborted) return Promise.reject(new Error(`${method} was aborted before it was sent`));
    const id = `r${++this.#nextId}`;
    const timeoutMs = opts.timeoutMs ?? this.#defaultTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        method,
        resolve: (v) => resolve(v as T),
        reject,
        ...(opts.onOutput ? { onOutput: opts.onOutput } : {}),
      };
      this.#pending.set(id, pending);
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.#abort(id);
          this.#settle(id, new Error(`${method} timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      }
      const onAbort = () => { this.#abort(id); };
      if (opts.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
        pending.cleanup = () => opts.signal!.removeEventListener("abort", onAbort);
      }
      this.#transport.send(encodeWorkerRequest({ id, method, params, ...(opts.epoch !== undefined ? { epoch: opts.epoch } : {}) }));
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#transport.close();
    this.#failAll("worker channel closed");
  }

  #abort(id: string): void {
    if (this.#closed) return;
    // A separate id: the abort response must never settle the original request.
    this.#transport.send(encodeWorkerRequest({ id: `${id}:abort`, method: "abort", params: { id } }));
  }

  #settle(id: string, error?: Error, value?: unknown): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    pending.cleanup?.();
    if (error) pending.reject(error);
    else pending.resolve(value);
  }

  #handleLine(line: string): void {
    const frame: WorkerFrame | null = parseWorkerFrame(line);
    if (!frame) return;
    const pending = this.#pending.get(frame.id);
    if (!pending) return;
    if ("type" in frame) {
      pending.onOutput?.(frame.chunk, frame.stream);
      return;
    }
    if (frame.ok) this.#settle(frame.id, undefined, frame.result);
    else this.#settle(frame.id, new Error(frame.error));
  }

  #failAll(reason: string): void {
    for (const [id, pending] of [...this.#pending]) this.#settle(id, new Error(reason));
    // #settle deletes entries; the loop snapshot keeps iteration safe.
  }
}

// ---------------------------------------------------------------- ssh install + handshake

export interface SshResult { ok: boolean; code: number; stdout: string; stderr: string }
/** One-shot ssh command with stdin; used only for the install bootstrap. */
export type SshRunner = (args: string[], opts: { input?: string; timeoutMs?: number }) => Promise<SshResult>;

export const systemSshRunner: SshRunner = (args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = Buffer.alloc(0), err = Buffer.alloc(0);
    let settled = false;
    let force: NodeJS.Timeout | undefined;
    const finish = (ok: boolean, code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (force) clearTimeout(force);
      resolve({ ok, code, stdout: out.toString("utf8"), stderr: err.toString("utf8") });
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      force = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2_000);
    }, opts.timeoutMs ?? 60_000);
    child.stdout!.on("data", (c: Buffer) => { out = Buffer.concat([out, c]).subarray(-OUTPUT_TAIL); });
    child.stderr!.on("data", (c: Buffer) => { err = Buffer.concat([err, c]).subarray(-OUTPUT_TAIL); });
    child.once("error", (e) => { err = Buffer.from(e.message); finish(false, 127); });
    child.once("close", (code) => finish(code === 0, code ?? 1));
    child.stdin!.end(opts.input ?? "");
  });

export interface ConnectWorkerOptions {
  dest: string;
  ssh?: SshRunner;
  spawnChannel?: SshSpawn;
  rpcTimeoutMs?: number;
  installTimeoutMs?: number;
}

export interface WorkerConnection {
  rpc: WorkerRpc;
  hello: WorkerHello;
  close(): void;
}

/** Install the worker (on demand), open one channel, and handshake; reinstall once on version mismatch. */
export async function connectWorker(opts: ConnectWorkerOptions): Promise<WorkerConnection> {
  const ssh = opts.ssh ?? systemSshRunner;
  const spawnChannel = opts.spawnChannel ?? systemSshSpawn;
  const source = await workerSource();
  const expected = sourceVersion(source);
  const install = async (): Promise<void> => {
    const result = await ssh(sshArgs(opts.dest, WORKER_BOOTSTRAP_COMMAND), { input: source, timeoutMs: opts.installTimeoutMs ?? 60_000 });
    if (!result.ok) {
      const why = (result.stderr || result.stdout).trim().slice(-2000) || `ssh exited ${result.code}`;
      throw new Error(`installing the worker on ${opts.dest} failed: ${why}`);
    }
  };
  const open = async (): Promise<WorkerConnection> => {
    const rpc = new WorkerRpc(channelTransport(spawnChannel(sshArgs(opts.dest, WORKER_CHANNEL_COMMAND))), { timeoutMs: opts.rpcTimeoutMs });
    try {
      const hello = await rpc.request<WorkerHello>("hello", undefined, { timeoutMs: 15_000 });
      return { rpc, hello, close: () => rpc.close() };
    } catch (e) {
      rpc.close();
      throw e;
    }
  };
  await install();
  let conn = await open();
  if (conn.hello.version !== expected || conn.hello.protocol !== WORKER_PROTOCOL_VERSION) {
    conn.close();
    await install();
    conn = await open();
    if (conn.hello.version !== expected || conn.hello.protocol !== WORKER_PROTOCOL_VERSION) {
      conn.close();
      throw new Error("worker version still does not match after reinstalling");
    }
  }
  return conn;
}

/** Probe a worker for the settings card; never throws. */
export async function probeWorker(opts: ConnectWorkerOptions): Promise<WorkerProbeResult> {
  try {
    const conn = await connectWorker(opts);
    const h = conn.hello;
    conn.close();
    return {
      ok: true, version: h.version, protocol: h.protocol, node: h.node, git: h.git, podman: h.podman, root: h.root, uid: h.uid,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 2000) : "worker probe failed" };
  }
}
