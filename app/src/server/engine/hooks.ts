// Lifecycle hooks v1: project `.graph/hooks.json` handlers fired by the run engine (see docs/node-kinds.md §8).
// TRUST: hooks are trusted project-owner code, same trust class as `.graph/Dockerfile` / `.graph/container.env`.
// Shell handlers run `bash -lc` on the HOST in the project dir with the server's environment. A repo that commits
// hooks.json opts in by having a graph run from it; never enable hooks from an untrusted project.
import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { FileCredentialStore } from "./credentials.ts";

export type HookEvent = "node_start" | "node_done" | "node_failed" | "node_needs_input" | "run_started" | "run_paused" | "run_resumed" | "run_finished" | "tool_pre";

/** One handler: `command` (shell) wins if both are present; otherwise `url` (HTTP POST). */
export type HookHeaderValue = string | { secret: string };
export interface HookHandler { command?: string; url?: string; headers?: Record<string, HookHeaderValue>; timeoutMs?: number }
export interface HookConfig { events: Partial<Record<HookEvent, HookHandler[]>> }
export interface HookHandlerResult {
  event: HookEvent;
  index: number;
  kind: "shell" | "http";
  ok: boolean;
  code?: number;
  status?: number;
  timedOut?: boolean;
  stdout: string;
  stderr: string;
  error?: string;
  /** tool_pre only: set when this handler denied the tool call. */
  deny?: string;
}

const EMPTY: HookConfig = { events: {} };
const EVENTS: HookEvent[] = ["node_start", "node_done", "node_failed", "node_needs_input", "run_started", "run_paused", "run_resumed", "run_finished", "tool_pre"];
export const HOOK_TIMEOUT_DEFAULT_MS = 10_000;
export const HOOK_TIMEOUT_MAX_MS = 60_000;
const CAPTURE_CAP = 16_384;

const clampTimeout = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(v, HOOK_TIMEOUT_MAX_MS) : HOOK_TIMEOUT_DEFAULT_MS;
const tail = (s: string, cap = CAPTURE_CAP): string => (s.length > cap ? s.slice(-cap) : s);
/** Header values may not carry CR/LF/NUL or other C0 controls (tab is the one allowed whitespace). */
const HEADER_VALUE_CTL = /[\u0000-\u0008\u000A-\u001F\u007F]/;
const headerValueOk = (v: string): boolean => !HEADER_VALUE_CTL.test(v);

/** Base64 chars fully determined by `bytes` when it sits at byte offset `align` in a larger buffer (Basic auth, etc.). */
function base64Core(bytes: Buffer, align: number): string {
  const encoded = Buffer.concat([Buffer.alloc(align), bytes]).toString("base64");
  const start = Math.ceil((8 * align) / 6);
  const end = Math.floor((8 * (align + bytes.length)) / 6);
  return encoded.slice(start, end);
}

/** A secret plus the encodings it commonly comes back in, composed up to twice (double JSON, base64 inside a larger string...). */
function secretForms(secret: string): string[] {
  const forms = new Set<string>([secret]);
  let frontier = [secret];
  for (let depth = 0; depth < 2; depth++) {
    const next = new Set<string>();
    for (const s of frontier) {
      const bytes = Buffer.from(s, "utf8");
      const params = new URLSearchParams([["x", s]]);
      const uri = encodeURIComponent(s);
      const form = params.toString().slice(2); // form encoding: space comes back as "+"
      const lowerHex = (v: string): string => v.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      const candidates = [
        JSON.stringify(s).slice(1, -1), uri, lowerHex(uri), form, lowerHex(form),
        bytes.toString("base64"), bytes.toString("base64url"),
        ...[0, 1, 2].flatMap((align) => {
          const core = base64Core(bytes, align);
          return [core, core.replace(/\+/g, "-").replace(/\//g, "_")];
        }),
      ];
      for (const c of candidates) if (c.length >= 4 && !forms.has(c)) { forms.add(c); next.add(c); }
    }
    frontier = [...next];
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/** Replace a secret and the encodings it commonly comes back in (longest form first, so nested encodings win). */
function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    for (const form of secretForms(secret)) out = out.split(form).join("[redacted]");
  }
  return out;
}
const firstLine = (s: string): string => s.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";

// ---- config load: stat per fire, cached by (mtime,size); malformed warns once per file version ---------------

type CacheEnt = { mtimeMs: number; size: number; config: HookConfig };
const cache = new Map<string, CacheEnt>();
/** Test seam: forget cached configs/warnings between projects (paths already differ, so this is belt-and-braces). */
export function resetHooksCacheForTests(): void { cache.clear(); }

function parseConfig(raw: unknown, path: string): HookConfig {
  if (!raw || typeof raw !== "object") { console.warn(`[graphview] hooks: ignoring ${path}: expected an object with "events"`); return EMPTY; }
  const events = (raw as { events?: unknown }).events;
  if (!events || typeof events !== "object") { console.warn(`[graphview] hooks: ignoring ${path}: "events" must be an object`); return EMPTY; }
  const out: HookConfig = { events: {} };
  let dropped = 0;
  for (const ev of EVENTS) {
    const list = (events as Record<string, unknown>)[ev];
    if (list === undefined) continue;
    if (!Array.isArray(list)) { dropped++; continue; }
    const handlers: HookHandler[] = [];
    for (const h of list) {
      if (!h || typeof h !== "object") { dropped++; continue; }
      const o = h as Record<string, unknown>;
      const command = typeof o.command === "string" && o.command ? o.command : undefined;
      const url = typeof o.url === "string" && o.url ? o.url : undefined;
      if (!command && !url) { dropped++; continue; }
      const headers: Record<string, HookHeaderValue> = {};
      if (url && !command && o.headers && typeof o.headers === "object" && !Array.isArray(o.headers)) {
        for (const [name, value] of Object.entries(o.headers as Record<string, unknown>)) {
          if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) { dropped++; continue; }
          if (typeof value === "string") { if (!headerValueOk(value)) { dropped++; continue; } headers[name] = value; }
          else if (value && typeof value === "object" && typeof (value as { secret?: unknown }).secret === "string" && (value as { secret: string }).secret) headers[name] = { secret: (value as { secret: string }).secret };
          else dropped++;
        }
      }
      handlers.push({ ...(command ? { command } : {}), ...(url && !command ? { url } : {}), ...(Object.keys(headers).length ? { headers } : {}), timeoutMs: clampTimeout(o.timeoutMs) });
    }
    if (handlers.length) out.events[ev] = handlers;
  }
  if (dropped) console.warn(`[graphview] hooks: ignoring ${dropped} invalid entr${dropped === 1 ? "y" : "ies"} in ${path}`);
  return out;
}

/** Read+parse `.graph/hooks.json` in the project dir. Missing = no hooks. Malformed = no hooks + one warn per file version. */
export async function loadHooks(projectDir: string): Promise<HookConfig> {
  const path = join(projectDir, ".graph", "hooks.json");
  let st: Awaited<ReturnType<typeof stat>>;
  try { st = await stat(path); } catch { cache.delete(path); return EMPTY; }
  const hit = cache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.config;
  let config: HookConfig = EMPTY;
  try {
    config = parseConfig(JSON.parse(await readFile(path, "utf8")) as unknown, path);
  } catch (e) {
    console.warn(`[graphview] hooks: ignoring malformed ${path}: ${(e as Error).message}`);
  }
  cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, config });
  return config;
}

// ---- handler runners (both fail-open: they resolve, never reject) --------------------------------------------

interface ShellOutcome { code: number; stdout: string; stderr: string; timedOut: boolean; error?: string }

function runShell(command: string, payloadJson: string, cwd: string, timeoutMs: number): Promise<ShellOutcome> {
  return new Promise((resolve) => {
    let settled = false, timedOut = false, out = "", err = "", spawnError = "";
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      resolve({ code, stdout: tail(out), stderr: tail(err), timedOut, ...(spawnError ? { error: spawnError } : {}) });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("bash", ["-lc", command], { cwd, env: process.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      spawnError = String((e as Error).message ?? e);
      // `timer` is referenced by finish() before its declaration below only on this early path; resolve directly.
      resolve({ code: 127, stdout: "", stderr: "", timedOut: false, error: spawnError });
      return;
    }
    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid) { try { process.kill(-child.pid, sig); return; } catch { /* fall through */ } }
      try { child.kill(sig); } catch { /* already gone */ }
    };
    timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      grace = setTimeout(() => {
        killGroup("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(-1); // a descendant holding the pipes must not hang the hook past its timeout
      }, 300);
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => { out = tail(out + d.toString("utf8")); });
    child.stderr?.on("data", (d: Buffer) => { err = tail(err + d.toString("utf8")); });
    child.on("error", (e: Error) => {
      spawnError ||= String(e.message ?? e);
      if (!child.pid) finish(127);
    });
    child.on("close", (code) => finish(code ?? -1));
    child.stdin?.on("error", () => { /* hook exited before reading; close reports the code */ });
    try { child.stdin?.end(payloadJson); } catch { /* close/error report it */ }
  });
}

interface HttpOutcome { status?: number; body: string; error?: string; timedOut?: boolean }

async function runHttp(url: string, payloadJson: string, timeoutMs: number, readBody: boolean, headers: Record<string, string>): Promise<HttpOutcome> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: payloadJson,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!readBody) { try { await res.body?.cancel(); } catch { /* ignored */ } return { status: res.status, body: "" }; }
    return { status: res.status, body: await res.text() };
  } catch (e) {
    const err = e as Error;
    return { body: "", error: String(err.message ?? err), timedOut: err.name === "TimeoutError" || err.name === "AbortError" };
  }
}

// ---- firing ---------------------------------------------------------------------------------------------------

/**
 * Run one event's handlers sequentially in file order. Never throws: every failure is a fail-open result
 * (warn-logged), except an explicit tool_pre deny (shell exit 2 / HTTP `{decision:"deny"}`), which stops the
 * chain and lands in `result.deny`. Zero configured handlers = one stat, no work.
 */
export async function fireHooks(projectDir: string, event: HookEvent, payload: Record<string, unknown>, credentialStore: Pick<CredentialStore, "read"> = new FileCredentialStore()): Promise<HookHandlerResult[]> {
  const cfg = await loadHooks(projectDir).catch(() => EMPTY);
  const handlers = cfg.events[event] ?? [];
  if (!handlers.length) return [];
  let payloadJson: string;
  try { payloadJson = JSON.stringify(payload); }
  catch (e) { console.warn(`[graphview] hooks: ${event} payload is not JSON-serializable (fail-open): ${(e as Error).message}`); return []; }

  const results: HookHandlerResult[] = [];
  for (let index = 0; index < handlers.length; index++) {
    const h = handlers[index]!;
    const timeoutMs = clampTimeout(h.timeoutMs);
    let result: HookHandlerResult;
    try {
      if (h.command) {
        const r = await runShell(h.command, payloadJson, projectDir, timeoutMs);
        const deny = event === "tool_pre" && !r.timedOut && r.code === 2
          ? (firstLine(r.stderr) || firstLine(r.stdout) || "denied by tool_pre hook") : undefined;
        result = {
          event, index, kind: "shell", ok: r.code === 0 && !r.timedOut && !r.error, code: r.code,
          stdout: r.stdout, stderr: r.stderr,
          ...(r.timedOut ? { timedOut: true } : {}), ...(r.error ? { error: r.error } : {}), ...(deny ? { deny } : {}),
        };
      } else if (h.url) {
        const headers: Record<string, string> = {};
        const secrets: string[] = [];
        for (const [name, value] of Object.entries(h.headers ?? {})) {
          if (typeof value === "string") headers[name] = value;
          else {
            const credential = await credentialStore.read(value.secret).catch(() => undefined);
            if (credential?.type !== "api_key" || !credential.key) throw new Error(`header secret "${value.secret}" is unavailable`);
            if (!headerValueOk(credential.key)) throw new Error(`header secret "${value.secret}" contains invalid control characters`);
            headers[name] = credential.key;
            secrets.push(credential.key);
          }
        }
        const r = await runHttp(h.url, payloadJson, timeoutMs, event === "tool_pre", headers);
        for (const secret of secrets) {
          r.body = redactSecrets(r.body, [secret]);
          if (r.error) r.error = redactSecrets(r.error, [secret]);
        }
        let deny: string | undefined;
        if (event === "tool_pre" && r.status === 200 && r.body) {
          try {
            const j = JSON.parse(r.body) as { decision?: unknown; reason?: unknown };
            if (j && j.decision === "deny") deny = typeof j.reason === "string" && j.reason.trim() ? j.reason.trim() : "denied by tool_pre hook";
          } catch { /* a non-JSON 200 is not a deny */ }
        }
        if (deny) deny = redactSecrets(deny, secrets);
        result = {
          event, index, kind: "http", ok: r.status !== undefined && r.status >= 200 && r.status < 300,
          stdout: "", stderr: r.body && event === "tool_pre" && secrets.length === 0 ? tail(r.body) : "",
          ...(r.status !== undefined ? { status: r.status } : {}),
          ...(r.timedOut ? { timedOut: true } : {}), ...(r.error ? { error: r.error } : {}), ...(deny ? { deny } : {}),
        };
      } else continue;
    } catch (e) {
      result = { event, index, kind: h.command ? "shell" : "http", ok: false, stdout: "", stderr: "", error: String((e as Error).message ?? e) };
    }
    results.push(result);
    if (result.deny) break;
    if (!result.ok) {
      const why = result.timedOut ? `timed out after ${timeoutMs}ms`
        : result.error ?? (result.kind === "shell" ? `exit ${result.code}` : `HTTP ${result.status ?? "error"}`);
      console.warn(`[graphview] hooks: ${event} handler ${index} failed (fail-open): ${why}`);
    }
  }
  return results;
}

/** The first tool_pre deny reason across handler results, if any. */
export const hookDenyReason = (results: HookHandlerResult[]): string | undefined =>
  results.find((r) => r.deny)?.deny;

/** Compact stdout/stderr/error text for the action log / console (last ~2k chars); "" when handlers were silent and ok. */
export function hookOutputText(results: HookHandlerResult[], cap = 2_000): string {
  const parts: string[] = [];
  for (const r of results) {
    if (!r.stdout && !r.stderr && !r.error && r.ok) continue;
    const head = `[hook ${r.event} #${r.index} ${r.kind}${r.code !== undefined ? ` exit ${r.code}` : ""}${r.status !== undefined ? ` HTTP ${r.status}` : ""}${r.timedOut ? " timed-out" : ""}${r.deny ? " DENY" : ""}]`;
    parts.push([head, r.stdout && `stdout: ${r.stdout.trim()}`, r.stderr && `stderr: ${r.stderr.trim()}`, r.error && `error: ${r.error}`].filter(Boolean).join("\n"));
  }
  const text = parts.join("\n");
  return text.length > cap ? text.slice(-cap) : text;
}
