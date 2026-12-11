import { randomUUID } from "node:crypto";
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { nextRunAfter } from "../shared/automations.ts";
import { checkStewardConfig, STEWARD_MAX_DISMISSED, STEWARD_MAX_HISTORY, type StewardConfig, type StewardScanRecord, type StewardState } from "../shared/steward.ts";
import { configDir } from "./engine/paths.ts";
import { readJson, writeAtomic } from "./fsutil.ts";
import { healthScan } from "./healthscan.ts";

export class StewardError extends Error {
  readonly errors: string[]; readonly status: 400 | 404;
  constructor(errors: string[], status: 400 | 404 = 400) { super(errors.join("; ")); this.errors = errors; this.status = status; }
}
export interface StewardServiceOptions {
  dir?: string;
  engineFor: (projectId: string) => Promise<{ projectDir: string; runView?: (name: string) => Promise<{status?: string} | null> } | null>;
  now?: () => Date;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}
const MAX_TIMER_MS = 2_147_483_647;
const emptyState = (): StewardState => ({ version: 1, projects: {}, scans: [], dismissed: [] });
const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Independent, report-only scheduler. It never invokes the graph engine's run controls. */
export class StewardService {
  readonly path: string;
  readonly #engineFor: StewardServiceOptions["engineFor"];
  readonly #now: () => Date;
  readonly #set: (cb: () => void, ms: number) => unknown;
  readonly #clear: (h: unknown) => void;
  #state = emptyState(); #loaded = false; #closed = false; #chain: Promise<unknown> = Promise.resolve();
  #timers = new Map<string, unknown>(); #running = new Set<string>();
  constructor(opts: StewardServiceOptions) {
    this.path = join(opts.dir ?? configDir(), "steward.json"); this.#engineFor = opts.engineFor; this.#now = opts.now ?? (() => new Date());
    this.#set = opts.setTimer ?? ((cb, ms) => setTimeout(cb, ms)); this.#clear = opts.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  }
  #serial<T>(fn: () => Promise<T>): Promise<T> { const p = this.#chain.then(fn); this.#chain = p.catch(() => undefined); return p; }
  async #quarantine(): Promise<void> {
    const dest = `${this.path}.corrupt-${this.#now().getTime()}`;
    await copyFile(this.path, dest).catch((e: Error) => console.warn(`[graphview] failed to quarantine ${this.path} to ${dest}: ${e.message}`));
  }
  async #load(): Promise<void> {
    if (this.#loaded) return; this.#loaded = true;
    let raw: unknown;
    try { raw = await readJson<unknown>(this.path); } catch { await this.#quarantine(); return; }
    if (!raw) return;
    if (!obj(raw) || !obj(raw.projects) || !Array.isArray(raw.scans) || !Array.isArray(raw.dismissed)) { await this.#quarantine(); return; }
    const projects: Record<string, StewardConfig> = {};
    let corrupt = false;
    for (const [pid, config] of Object.entries(raw.projects)) {
      if (!checkStewardConfig(config).length && (config as StewardConfig).projectId === pid) projects[pid] = config as StewardConfig;
      else corrupt = true;
    }
    const scans = (raw.scans as StewardScanRecord[]).filter((r) => { if (obj(r) && typeof r.projectId === "string") return true; corrupt = true; return false; });
    const scanCounts = new Map<string, number>();
    for (const r of scans) scanCounts.set(r.projectId, (scanCounts.get(r.projectId) ?? 0) + 1);
    const seen = new Map<string, number>();
    const keptScans = scans.filter((r) => { const i = seen.get(r.projectId) ?? 0; seen.set(r.projectId, i + 1); return i >= (scanCounts.get(r.projectId)! - STEWARD_MAX_HISTORY); });
    const validDismissals = (raw.dismissed as unknown[]).filter((d) => { if (obj(d) && typeof d.fingerprint === "string" && typeof d.at === "string") return true; corrupt = true; return false; });
    const dismissed = validDismissals.slice(-STEWARD_MAX_DISMISSED) as StewardState["dismissed"];
    this.#state = { version: 1, projects, scans: keptScans, dismissed };
    // Partially unloadable: keep the valid subset in memory, but quarantine the raw file first so
    // the dropped entries are not silently lost on the next save (same discipline as automations.ts).
    if (corrupt) await this.#quarantine();
  }
  async #save(): Promise<void> { await mkdir(dirname(this.path), { recursive: true }); await writeAtomic(this.path, JSON.stringify(this.#state, null, 2) + "\n"); }
  /** The slot an interval schedule is anchored to: the newest scan's start (phase survives restarts), else now. */
  #dueFor(config: StewardConfig): Date {
    const latest = this.#state.scans.filter((r) => r.projectId === config.projectId).at(-1);
    const anchor = latest ? new Date(latest.startedAt) : null;
    if (config.schedule.type === "interval" && anchor && !Number.isNaN(anchor.getTime())) return nextRunAfter(config.schedule, anchor);
    return nextRunAfter(config.schedule, this.#now());
  }
  #arm(config: StewardConfig, due = this.#dueFor(config)): void {
    const old = this.#timers.get(config.projectId); if (old !== undefined) this.#clear(old); this.#timers.delete(config.projectId);
    if (this.#closed || !config.enabled) return;
    const dueMs = due.getTime();
    const wait = Math.max(1, dueMs - this.#now().getTime());
    const h = this.#set(() => {
      this.#timers.delete(config.projectId);
      const current = this.#state.projects[config.projectId]; if (!current) return;
      // A wake capped at MAX_TIMER_MS is not a due scan: keep the same due time and wait out the remainder.
      if (this.#now().getTime() < dueMs) { this.#arm(current, due); return; }
      void this.runNow(config.projectId, "schedule")
        .catch(() => {})
        .finally(() => { const c = this.#state.projects[config.projectId]; if (c) this.#arm(c); });
    }, Math.min(wait, MAX_TIMER_MS));
    if (h && typeof (h as {unref?: unknown}).unref === "function") (h as {unref: () => void}).unref(); this.#timers.set(config.projectId, h);
  }
  close(): void { this.#closed = true; for (const h of this.#timers.values()) this.#clear(h); this.#timers.clear(); }
  async start(): Promise<void> { await this.#serial(async () => { await this.#load(); for (const c of Object.values(this.#state.projects)) this.#arm(c); }); }
  async get(projectId: string): Promise<StewardConfig | null> { return this.#serial(async () => { await this.#load(); return this.#state.projects[projectId] ? structuredClone(this.#state.projects[projectId]!) : null; }); }
  async set(projectId: string, input: unknown): Promise<StewardConfig> { return this.#serial(async () => {
    await this.#load(); const errors = checkStewardConfig(input); if (errors.length) throw new StewardError(errors);
    const c = input as StewardConfig; if (c.projectId !== projectId) throw new StewardError(["projectId does not match route"]);
    const next = structuredClone(c); this.#state.projects[projectId] = next; await this.#save(); this.#arm(next); return structuredClone(next);
  }); }
  async delete(projectId: string): Promise<void> { return this.#serial(async () => { await this.#load(); delete this.#state.projects[projectId]; const h = this.#timers.get(projectId); if (h !== undefined) this.#clear(h); this.#timers.delete(projectId); await this.#save(); }); }
  async scans(projectId: string, limit = 50): Promise<StewardScanRecord[]> { return this.#serial(async () => { await this.#load(); return this.#state.scans.filter((r) => r.projectId === projectId).slice(-Math.min(Math.max(limit, 1), 50)).map((r) => structuredClone(r)); }); }
  async runNow(projectId: string, trigger: "manual" | "schedule" = "manual"): Promise<StewardScanRecord> {
    // Claim before any await: a second call must be rejected, not queued behind the running scan.
    if (this.#running.has(projectId)) throw new StewardError(["a steward scan is already running"], 400);
    this.#running.add(projectId);
    try {
      const config = await this.get(projectId); if (!config) throw new StewardError(["steward is not configured for this project"], 404);
      // Only the short claim section takes the shared chain; the scan itself runs on its own lane.
      const rec = await this.#serial(async () => {
        await this.#load(); const rec: StewardScanRecord = { id: randomUUID(), projectId, trigger, startedAt: this.#now().toISOString(), headSha: "", fingerprint: "", findings: [], outcome: "error" };
        this.#state.scans.push(rec); const projectScans = this.#state.scans.filter((r) => r.projectId === projectId); const keep = new Set(projectScans.slice(-STEWARD_MAX_HISTORY)); this.#state.scans = this.#state.scans.filter((r) => r.projectId !== projectId || keep.has(r)); await this.#save();
        return rec;
      });
      try {
        const handle = await this.#engineFor(projectId); if (!handle) throw new Error("project is unavailable");
        const scan = await healthScan(handle.projectDir, config.checks, handle.runView); rec.headSha = scan.headSha; rec.fingerprint = scan.fingerprint; rec.findings = scan.findings;
        rec.outcome = scan.findings.length === 0 ? "clean" : scan.findings.length < config.threshold ? "below-threshold" : "no-proposal";
        const notes = [scan.truncated ? "Working tree paths were capped at 200" : "", scan.gaps.length ? `Unreadable signals: ${scan.gaps.join(", ")}` : ""].filter(Boolean);
        if (notes.length) rec.message = notes.join("; ").slice(0, 200);
      } catch (e) { rec.outcome = "error"; rec.message = String((e as Error).message).slice(0, 200); }
      await this.#serial(() => this.#save());
      return structuredClone(rec);
    } finally { this.#running.delete(projectId); }
  }
}
