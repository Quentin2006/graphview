// Availability of the agent runtimes shown in Settings and the node editor (GET /api/runtimes).
// Pi is built into the server. External runtimes are command-line agents: probe `<cli> --version`
// once per process, like detectPodman/detectRuntime.
//
// The external CLIs actually execute inside lane containers (a later PR installs them in the lane
// image and adds in-container detection). Until then this probes the server's own PATH, so a CLI
// that is only present in the lane image reports unavailable here.
//
// Adapters are not implemented yet: nothing consumes node.runtime at execution time, so a node
// selected as an external runtime runs on the built-in Pi agent (the start gate refuses only the
// external-runtime + host-isolation combination). Callers must not imply otherwise.
import { execFile } from "node:child_process";
import { RUNTIME_IDS, RUNTIME_LABELS, type RuntimeId } from "../../shared/runtime.ts";

export interface RuntimeStatus {
  id: RuntimeId;
  label: string;
  available: boolean;
  version?: string;
  /** Why the runtime is unavailable (install hint or the probe failure). */
  error?: string;
}

export interface ProbeResult { ok: boolean; stdout: string; stderr?: string; error?: string }
/** Runs one CLI with an argv array (no shell string). Injectable so tests never spawn anything. */
export type RuntimeProbe = (binary: string, args: string[]) => Promise<ProbeResult>;

/** The CLI binary of each external runtime. */
export const RUNTIME_BINARIES: Record<Exclude<RuntimeId, "pi">, string> = {
  "claude-code": "claude", codex: "codex", opencode: "opencode", "pi-cli": "pi",
};

const defaultProbe: RuntimeProbe = (binary, args) => new Promise((resolve) => {
  execFile(binary, args, { timeout: 5_000, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
    const code = err ? (err as NodeJS.ErrnoException).code : undefined;
    resolve({
      ok: !err,
      stdout: stdout ?? "",
      stderr: stderr ?? "",
      ...(err ? { error: code === "ENOENT" ? `${binary} is not installed` : (err as Error).message } : {}),
    });
  });
});

let probe: RuntimeProbe = defaultProbe;
const cache = new Map<RuntimeId, RuntimeStatus>();

/** Replace the probe (tests); undefined restores the real one. Clears the cache. */
export function setRuntimeProbe(fn?: RuntimeProbe): void {
  probe = fn ?? defaultProbe;
  cache.clear();
}

export function resetRuntimeCache(): void { cache.clear(); }

async function statusOf(id: Exclude<RuntimeId, "pi">, force: boolean): Promise<RuntimeStatus> {
  const cached = force ? undefined : cache.get(id);
  if (cached) return cached;
  const binary = RUNTIME_BINARIES[id];
  const r = await probe(binary, ["--version"]).catch((e): ProbeResult => ({ ok: false, stdout: "", error: String(e) }));
  const version = r.ok ? r.stdout.trim().split(/\r?\n/)[0]?.trim() || undefined : undefined;
  const status: RuntimeStatus = {
    id, label: RUNTIME_LABELS[id], available: r.ok,
    ...(version ? { version } : {}),
    ...(r.ok ? {} : { error: r.stderr?.trim() || r.error || `${binary} --version failed` }),
  };
  cache.set(id, status);
  return status;
}

/** Every runtime, in catalog order. `force` re-probes instead of using the cache. */
export async function runtimeStatuses(force = false): Promise<RuntimeStatus[]> {
  const out: RuntimeStatus[] = [];
  for (const id of RUNTIME_IDS) {
    out.push(id === "pi" ? { id, label: RUNTIME_LABELS[id], available: true } : await statusOf(id, force));
  }
  return out;
}
