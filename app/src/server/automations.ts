// Automations v1 core: scheduled firing of graph runs (no HTTP routes/UI yet — next slice wires
// this service into the app). Records persist in <configDir>/automations.json (atomic writes,
// tolerant load); timers mirror run.ts armResumes; an engine is resolved per project through the
// injected engineFor dep (production wiring wraps projects.get()).
import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { copyFile, lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  automationDateKey, checkAutomation, nextRunAfter,
  type AutomationCreateInput, type AutomationOutcome, type AutomationOutcomeKind, type AutomationRecord, type AutomationSchedule, type AutomationTarget, type AutomationTrigger,
} from "../shared/automations.ts";
import { validateGraph } from "../shared/validate.ts";
import type { ArchitectAction, LiveRunState } from "../shared/runstate.ts";
import type { Graph } from "../shared/types.ts";
import { configDir, projectDataDir } from "./engine/paths.ts";
import { runSettings } from "./engine/settings.ts";
import { sanitizeName, uniqueName, unreservedSlug } from "./engine/titles.ts";
import { readJson, writeAtomic } from "./fsutil.ts";
import { recordGraphRevision } from "./graph-revisions.ts";
import type { LibraryStore } from "./library.ts";

/** Bad input to the automation service; `errors` go to the client as {errors} (next slice's routes). */
export class AutomationError extends Error {
  readonly errors: string[];
  readonly status: 400 | 404;
  constructor(errors: string[] | string, status: 400 | 404 = 400) {
    const list = Array.isArray(errors) ? errors : [errors];
    super(list.join("; "));
    this.errors = list;
    this.status = status;
  }
}

/** The slice of the run engine automations need (structural subset of RunApi in engine/run.ts). */
export interface AutomationRunLike {
  startRun(name: string): Promise<{ ok: true } | { ok: false; error: string }>;
  runView?(name: string): Promise<LiveRunState | null>;
  recordAction?(name: string, action: Omit<ArchitectAction, "id" | "time">): Promise<unknown>;
}

/** One project's engine handle: where its graphs live plus its run API. */
export interface AutomationEngineHandle {
  projectDir: string;
  run: AutomationRunLike;
}

export interface AutomationServiceOptions {
  /** Directory holding automations.json; defaults to configDir(). Tests pass a temp dir. */
  dir?: string;
  /** Resolve the engine of a project (null when the project/engine is unavailable). */
  engineFor: (projectId: string) => Promise<AutomationEngineHandle | null>;
  /** Library store, only its template lookup is used. */
  library: Pick<LibraryStore, "get">;
  /** Clock seam for deterministic tests; defaults to the real clock. */
  now?: () => Date;
  /** Timer seam for tests (handles are opaque); defaults to the global timers. */
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Per-automation daily fire cap; defaults to the global run setting automationMaxRunsPerDay. */
  maxRunsPerDay?: () => number;
  log?: (msg: string) => void;
}

const OUTCOME_KINDS: readonly AutomationOutcomeKind[] = ["started", "skipped-running", "skipped-cap", "error"];
const TRIGGERS: readonly AutomationTrigger[] = ["schedule", "manual", "overdue"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const MAX_TIMER_MS = 2_147_483_647;

const cloneTarget = (t: AutomationTarget): AutomationTarget => ({ kind: t.kind, name: t.name });
const cloneSchedule = (s: AutomationSchedule): AutomationSchedule =>
  s.type === "interval" ? { type: "interval", everyMinutes: s.everyMinutes } : { type: "daily", time: s.time, ...(s.weekdays ? { weekdays: [...s.weekdays] } : {}) };
const cleanGoal = (g: unknown): string | undefined => (typeof g === "string" && g.trim() !== "" ? g : undefined);

export class AutomationService {
  readonly path: string;
  readonly #engineFor: AutomationServiceOptions["engineFor"];
  readonly #library: AutomationServiceOptions["library"];
  readonly #now: () => Date;
  readonly #maxRunsPerDay: () => number;
  readonly #log: (msg: string) => void;
  readonly #timerSet: (cb: () => void, ms: number) => unknown;
  readonly #timerClear: (handle: unknown) => void;
  #records = new Map<string, AutomationRecord>();
  #timers = new Map<string, unknown>();
  #loaded = false;
  #closed = false;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(opts: AutomationServiceOptions) {
    this.path = join(opts.dir ?? configDir(), "automations.json");
    this.#engineFor = opts.engineFor;
    this.#library = opts.library;
    this.#now = opts.now ?? (() => new Date());
    this.#maxRunsPerDay = opts.maxRunsPerDay ?? (() => runSettings().automationMaxRunsPerDay);
    this.#log = opts.log ?? ((m) => console.log(`[graphview] ${m}`));
    this.#timerSet = opts.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.#timerClear = opts.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(fn);
    this.#chain = run.catch(() => undefined);
    return run;
  }

  // ---- persistence ---------------------------------------------------------

  async #saveLocked(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeAtomic(this.path, JSON.stringify({ automations: [...this.#records.values()] }, null, 2) + "\n");
  }

  #parseRecord(raw: unknown): AutomationRecord | null {
    if (!isObj(raw)) return null;
    const errors = checkAutomation({ name: raw.name, projectId: raw.projectId, enabled: raw.enabled, target: raw.target, schedule: raw.schedule, goal: raw.goal });
    if (errors.length) return null;
    if (typeof raw.id !== "string" || raw.id.trim() === "") return null;
    if (typeof raw.nextRunAt !== "string" || Number.isNaN(Date.parse(raw.nextRunAt))) return null;
    const runsToday = isObj(raw.runsToday) && typeof raw.runsToday.date === "string" && raw.runsToday.date !== ""
      && Number.isInteger(raw.runsToday.count) && (raw.runsToday.count as number) >= 0
      ? { date: raw.runsToday.date as string, count: raw.runsToday.count as number }
      : { date: automationDateKey(this.#now()), count: 0 };
    let lastOutcome: AutomationOutcome | undefined;
    if (isObj(raw.lastOutcome) && (OUTCOME_KINDS as readonly string[]).includes(raw.lastOutcome.kind as string) && typeof raw.lastOutcome.at === "string") {
      const o = raw.lastOutcome;
      lastOutcome = {
        kind: o.kind as AutomationOutcomeKind, at: o.at as string,
        trigger: (TRIGGERS as readonly string[]).includes(o.trigger as string) ? (o.trigger as AutomationTrigger) : "schedule",
        ...(typeof o.graphName === "string" ? { graphName: o.graphName } : {}),
        ...(typeof o.message === "string" ? { message: o.message } : {}),
      };
    }
    return {
      id: raw.id as string,
      name: (raw.name as string).trim(),
      projectId: raw.projectId as string,
      enabled: raw.enabled !== false,
      target: cloneTarget(raw.target as AutomationTarget),
      schedule: cloneSchedule(raw.schedule as AutomationSchedule),
      ...(cleanGoal(raw.goal) ? { goal: cleanGoal(raw.goal) } : {}),
      nextRunAt: raw.nextRunAt as string,
      lastRunAt: typeof raw.lastRunAt === "string" && !Number.isNaN(Date.parse(raw.lastRunAt)) ? raw.lastRunAt : null,
      ...(lastOutcome ? { lastOutcome } : {}),
      runsToday,
      ...(typeof raw.lastTriggerKey === "string" && raw.lastTriggerKey !== "" ? { lastTriggerKey: raw.lastTriggerKey } : {}),
    };
  }

  /** Copy the unloadable raw file aside before any save can overwrite it (best-effort). */
  async #quarantineLocked(): Promise<void> {
    const dest = `${this.path}.corrupt-${this.#now().getTime()}`;
    try {
      await copyFile(this.path, dest);
    } catch (e) {
      console.warn(`[graphview] failed to quarantine ${this.path} to ${dest}: ${(e as Error).message}`);
    }
  }

  async #loadLocked(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true; // before reading: a failed load must not be retried into a reload loop
    let raw: { automations?: unknown } | null;
    try {
      raw = await readJson<{ automations?: unknown }>(this.path);
    } catch (e) {
      // File existed but failed to parse: quarantine the raw bytes before the first
      // overwrite, or a later save would silently destroy the only copy.
      await this.#quarantineLocked();
      console.warn(`[graphview] ignoring unreadable ${this.path}: ${(e as Error).message}`);
      return;
    }
    if (!raw) return;
    if (raw.automations !== undefined && !Array.isArray(raw.automations)) {
      await this.#quarantineLocked();
      console.warn(`[graphview] ignoring automations.json at ${this.path}: "automations" is not an array`);
      return;
    }
    let corrupt = false;
    for (const item of raw.automations ?? []) {
      const rec = this.#parseRecord(item);
      if (!rec) { corrupt = true; console.warn(`[graphview] skipping malformed automation record in ${this.path}`); continue; }
      if (this.#records.has(rec.id)) { corrupt = true; console.warn(`[graphview] skipping duplicate automation "${rec.id}" in ${this.path}`); continue; }
      this.#records.set(rec.id, rec);
    }
    // Partially unloadable: keep the valid subset in memory, but quarantine a copy of the
    // whole raw file first so the skipped records are not lost on the next save.
    if (corrupt) await this.#quarantineLocked();
  }

  // ---- timers --------------------------------------------------------------

  #clearTimer(id: string): void {
    const timer = this.#timers.get(id);
    if (timer !== undefined) this.#timerClear(timer);
    this.#timers.delete(id);
  }

  #arm(rec: AutomationRecord): void {
    this.#clearTimer(rec.id);
    if (this.#closed || !rec.enabled) return;
    const due = Date.parse(rec.nextRunAt) - this.#now().getTime();
    if (Number.isNaN(due)) return;
    // Cap at MAX_TIMER_MS (~24.9d; intervals allow 30d): the wake callback re-arms via
    // #fireDueLocked's not-yet-due tail, so a capped wake keeps the chain alive.
    const handle = this.#timerSet(() => {
      this.#timers.delete(rec.id);
      void this.fireDue(this.#now()).catch((e) => this.#log(`automation timer failed: ${(e as Error).message}`));
    }, Math.min(Math.max(due, 1), MAX_TIMER_MS));
    if (handle && typeof (handle as { unref?: unknown }).unref === "function") (handle as { unref: () => void }).unref();
    this.#timers.set(rec.id, handle);
  }

  /** Stop every timer. Fires already running finish; later arm() calls are no-ops. */
  close(): void {
    this.#closed = true;
    for (const timer of this.#timers.values()) this.#timerClear(timer);
    this.#timers.clear();
  }

  // ---- reads ----------------------------------------------------------------

  list(projectId?: string): AutomationRecord[] {
    return [...this.#records.values()].filter((r) => projectId === undefined || r.projectId === projectId).map((r) => structuredClone(r));
  }

  get(id: string): AutomationRecord | undefined {
    const rec = this.#records.get(id);
    return rec ? structuredClone(rec) : undefined;
  }

  // ---- mutations ------------------------------------------------------------

  #mustGetLocked(id: string): AutomationRecord {
    const rec = this.#records.get(id);
    if (!rec) throw new AutomationError(`no such automation "${id}"`, 404);
    return rec;
  }

  /** Load from disk, fire each overdue enabled automation once, then arm every enabled timer. */
  start(): Promise<void> {
    return this.#serial(async () => {
      await this.#loadLocked();
      if (this.#closed) return;
      // Arm in finally: a throw in the overdue pass must not leave every timer disarmed.
      try {
        await this.#fireDueLocked(this.#now(), "overdue");
      } finally {
        for (const rec of this.#records.values()) this.#arm(rec);
      }
    });
  }

  /** Read automations.json into memory (tolerant; see #loadLocked). Does not arm timers — start() does. */
  load(): Promise<void> {
    return this.#serial(() => this.#loadLocked());
  }

  create(input: unknown): Promise<AutomationRecord> {
    return this.#serial(async () => {
      await this.#loadLocked();
      const errors = checkAutomation(input);
      if (errors.length) throw new AutomationError(errors);
      const v = input as AutomationCreateInput;
      const now = this.#now();
      const goal = cleanGoal(v.goal);
      const rec: AutomationRecord = {
        id: randomUUID(),
        name: v.name.trim(),
        projectId: v.projectId,
        enabled: v.enabled ?? true,
        target: cloneTarget(v.target),
        schedule: cloneSchedule(v.schedule),
        ...(goal ? { goal } : {}),
        nextRunAt: nextRunAfter(v.schedule, now).toISOString(),
        lastRunAt: null,
        runsToday: { date: automationDateKey(now), count: 0 },
      };
      this.#records.set(rec.id, rec);
      await this.#saveLocked();
      this.#arm(rec);
      return structuredClone(rec);
    });
  }

  update(id: string, patch: unknown): Promise<AutomationRecord> {
    return this.#serial(async () => {
      await this.#loadLocked();
      const rec = this.#mustGetLocked(id);
      if (!isObj(patch)) throw new AutomationError("patch must be an object");
      const p = patch as Record<string, unknown>;
      const merged = {
        name: p.name !== undefined ? p.name : rec.name,
        projectId: p.projectId !== undefined ? p.projectId : rec.projectId,
        enabled: p.enabled !== undefined ? p.enabled : rec.enabled,
        target: p.target !== undefined ? p.target : rec.target,
        schedule: p.schedule !== undefined ? p.schedule : rec.schedule,
        goal: p.goal === null ? undefined : p.goal !== undefined ? p.goal : rec.goal,
      };
      const errors = checkAutomation(merged);
      if (errors.length) throw new AutomationError(errors);
      const scheduleChanged = JSON.stringify(rec.schedule) !== JSON.stringify(merged.schedule);
      const goal = cleanGoal(merged.goal);
      rec.name = (merged.name as string).trim();
      rec.projectId = merged.projectId as string;
      rec.enabled = merged.enabled as boolean;
      rec.target = cloneTarget(merged.target as AutomationTarget);
      rec.schedule = cloneSchedule(merged.schedule as AutomationSchedule);
      if (goal) rec.goal = goal; else delete rec.goal;
      const now = this.#now();
      if (scheduleChanged) rec.nextRunAt = nextRunAfter(rec.schedule, now).toISOString();
      await this.#saveLocked();
      await this.#reconcileLocked(rec, now);
      return structuredClone(rec);
    });
  }

  delete(id: string): Promise<void> {
    return this.#serial(async () => {
      await this.#loadLocked();
      this.#mustGetLocked(id);
      this.#records.delete(id);
      this.#clearTimer(id);
      await this.#saveLocked();
    });
  }

  setEnabled(id: string, enabled: boolean): Promise<AutomationRecord> {
    return this.#serial(async () => {
      await this.#loadLocked();
      const rec = this.#mustGetLocked(id);
      if (typeof enabled !== "boolean") throw new AutomationError("enabled must be true or false");
      rec.enabled = enabled;
      await this.#saveLocked();
      await this.#reconcileLocked(rec, this.#now(), "overdue");
      return structuredClone(rec);
    });
  }

  /** After an edit/enable: fire once when overdue (enabled only), otherwise just (re)arm. */
  async #reconcileLocked(rec: AutomationRecord, now: Date, trigger: AutomationTrigger = "schedule"): Promise<void> {
    if (!rec.enabled) { this.#clearTimer(rec.id); return; }
    if (Date.parse(rec.nextRunAt) <= now.getTime()) await this.#fireDueLocked(now, trigger);
    else this.#arm(rec);
  }

  // ---- firing -----------------------------------------------------------------

  /**
   * Fire one automation now, whatever its schedule. The schedule is NOT advanced.
   * Deliberate override: a manual run-now fires even when disabled (an explicit user
   * action), while scheduled firing stays gated on `enabled` (#fireDueLocked/#arm).
   */
  runNow(id: string): Promise<AutomationRecord> {
    return this.#serial(async () => {
      await this.#loadLocked();
      const rec = this.#mustGetLocked(id);
      await this.#fireLocked(rec, "manual", this.#now());
      return structuredClone(rec);
    });
  }

  /** Fire every enabled automation whose nextRunAt is due at `now` (deterministic test seam). */
  fireDue(now: Date): Promise<AutomationRecord[]> {
    return this.#serial(async () => {
      await this.#loadLocked();
      return this.#fireDueLocked(now, "schedule");
    });
  }

  async #fireDueLocked(now: Date, trigger: AutomationTrigger): Promise<AutomationRecord[]> {
    const fired: AutomationRecord[] = [];
    for (const rec of [...this.#records.values()]) {
      if (!rec.enabled || this.#closed) continue;
      const dueAt = Date.parse(rec.nextRunAt);
      if (Number.isNaN(dueAt)) continue;
      if (dueAt > now.getTime()) {
        // Not yet due (e.g. a capped MAX_TIMER_MS wake for a >24.9d interval): re-arm so
        // the timer chain survives until the real slot; without this it would never fire.
        this.#arm(rec);
        continue;
      }
      if (rec.lastTriggerKey === `schedule:${rec.nextRunAt}`) {
        // Already fired for this slot (legacy crash window where key and nextRunAt were
        // persisted together): heal the schedule without firing again. Slots claimed by
        // #fireLocked already have nextRunAt advanced, so they never reach this branch.
        rec.nextRunAt = this.#advanceLocked(rec, rec.nextRunAt, now).toISOString();
        await this.#saveLocked();
        this.#arm(rec);
        continue;
      }
      await this.#fireLocked(rec, trigger, now);
      fired.push(structuredClone(rec));
    }
    return fired;
  }

  /** Next slot strictly after `now`, interval phase anchored at the previous slot. */
  #advanceLocked(rec: AutomationRecord, prevNextRunAt: string, now: Date): Date {
    if (rec.schedule.type === "daily") return nextRunAfter(rec.schedule, now);
    const step = rec.schedule.everyMinutes * 60_000;
    const anchor = Date.parse(prevNextRunAt);
    let next = nextRunAfter(rec.schedule, new Date(Number.isNaN(anchor) ? now.getTime() : anchor));
    while (next.getTime() <= now.getTime()) next = new Date(next.getTime() + step);
    return next;
  }

  async #recordAction(handle: AutomationEngineHandle | null, rec: AutomationRecord, outcome: AutomationOutcome): Promise<void> {
    if (!handle?.run.recordAction || !outcome.graphName) return;
    try {
      await handle.run.recordAction(outcome.graphName, {
        tool: "automation",
        title: `Automation "${rec.name}": ${outcome.kind}`,
        reasoning: outcome.trigger === "manual" ? `Run now: ${rec.name}` : `Automation ${rec.name} fired`,
        details: outcome.message ?? `${rec.target.kind}:${rec.target.name}`,
      });
    } catch (e) {
      this.#log(`automation "${rec.name}": recording the action failed: ${(e as Error).message}`);
    }
  }

  /** One fire: cap check, claim+persist, execute, persist the outcome, record the action, rearm. Caller holds the serial lock. */
  async #fireLocked(rec: AutomationRecord, trigger: AutomationTrigger, now: Date): Promise<AutomationOutcome> {
    const at = now.toISOString();
    const prevNextRunAt = rec.nextRunAt;
    const dateKey = automationDateKey(now);
    if (rec.runsToday.date !== dateKey) rec.runsToday = { date: dateKey, count: 0 };

    let outcome: AutomationOutcome;
    let handle: AutomationEngineHandle | null = null;
    const cap = this.#maxRunsPerDay();
    const capped = rec.runsToday.count >= cap;
    // Claim BEFORE executing: persist the trigger key, the advanced nextRunAt and the
    // runsToday decision first, so a crash during/after startRun can never re-fire this
    // slot on restart (the slot's nextRunAt is already past `now` after the claim).
    // A crash after the claim but before execution loses the slot — accepted, and far
    // better than a duplicate run. If the claim save fails we must not execute at all.
    rec.lastTriggerKey = trigger === "manual" ? `manual:${at}` : `schedule:${prevNextRunAt}`;
    if (trigger !== "manual") rec.nextRunAt = this.#advanceLocked(rec, prevNextRunAt, now).toISOString();
    if (!capped) rec.runsToday.count++;
    await this.#saveLocked();
    if (capped) {
      outcome = {
        kind: "skipped-cap", at, trigger,
        ...(rec.target.kind === "graph" ? { graphName: rec.target.name } : rec.lastOutcome?.graphName ? { graphName: rec.lastOutcome.graphName } : {}),
        message: `daily cap of ${cap} automation fires reached`,
      };
      handle = await this.#engineFor(rec.projectId).catch(() => null);
    } else {
      const done = await this.#executeLocked(rec, trigger, now);
      outcome = done.outcome;
      handle = done.handle;
    }

    await this.#recordAction(handle, rec, outcome);
    rec.lastRunAt = at;
    rec.lastOutcome = outcome;
    // Trigger key / nextRunAt / runsToday were claimed above; persist the outcome now.
    await this.#saveLocked();
    this.#arm(rec);
    return outcome;
  }

  async #executeLocked(
    rec: AutomationRecord, trigger: AutomationTrigger, now: Date,
  ): Promise<{ outcome: AutomationOutcome; handle: AutomationEngineHandle | null }> {
    const at = now.toISOString();
    const outcome = (kind: AutomationOutcomeKind, message?: string, graphName?: string): AutomationOutcome =>
      ({ kind, at, trigger, ...(graphName ? { graphName } : {}), ...(message ? { message } : {}) });
    let handle: AutomationEngineHandle | null = null;
    try {
      handle = await this.#engineFor(rec.projectId);
    } catch (e) {
      return { outcome: outcome("error", `resolving the engine failed: ${(e as Error).message}`), handle: null };
    }
    if (!handle) return { outcome: outcome("error", `no engine for project "${rec.projectId}"`), handle: null };
    const run = handle.run;
    // Graph acted on by this fire once an instance/target is committed to; carried into
    // error outcomes so lastOutcome.graphName survives a throwing startRun (prev-instance guard).
    let createdName: string | undefined;
    try {
      if (rec.target.kind === "graph") {
        const name = rec.target.name;
        const status = run.runView ? (await run.runView(name).catch(() => null))?.status : undefined;
        if (status === "running") return { outcome: outcome("skipped-running", `graph "${name}" is already running`, name), handle };
        if (status === "done" || status === "finished")
          return { outcome: outcome("error", `graph "${name}" is already done — reset required`, name), handle };
        createdName = name;
        const r = await run.startRun(name);
        return { outcome: r.ok ? outcome("started", undefined, name) : outcome("error", r.error, name), handle };
      }

      // Template target: a fresh instance per fire, unless the previous instance still runs.
      const prevName = rec.lastOutcome?.graphName;
      if (prevName && run.runView) {
        const prevStatus = (await run.runView(prevName).catch(() => null))?.status;
        if (prevStatus === "running")
          return { outcome: outcome("skipped-running", `previous instance "${prevName}" is still running`, prevName), handle };
      }
      const entry = await this.#library.get("template", rec.target.name, handle.projectDir);
      if (!entry || entry.kind !== "template") return { outcome: outcome("error", `no template named "${rec.target.name}"`), handle };
      const base = sanitizeName(entry.name);
      const slug = base === "" ? "library-graph" : unreservedSlug(base);
      const dirNames = async (dir: string): Promise<string[]> => {
        // Fail closed: only a missing dir means "no graphs"; any other readdir error
        // propagates (error outcome, no write) instead of risking a name collision.
        // Symlink entries count as taken names so a planted link is never reused.
        let entries: Dirent[];
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw e;
        }
        return entries.filter((d) => d.isDirectory() || d.isSymbolicLink()).map((d) => d.name);
      };
      // Refuse a symlinked .graph (e.g. planted by an untrusted checkout): readdir/mkdir would
      // follow it and write the instance outside the project. Checked again after mkdir (TOCTOU).
      const graphDir = join(handle.projectDir, ".graph");
      const graphDirSymlink = async (): Promise<boolean> => {
        try { return (await lstat(graphDir)).isSymbolicLink(); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
      };
      const symlinkRefusal = `.graph in "${handle.projectDir}" is a symlink; refusing to write the instance graph through it`;
      if (await graphDirSymlink()) return { outcome: outcome("error", symlinkRefusal), handle };
      // Like app.ts graphNames(): graph folders plus Architect-owned drafts (data-dir graph folders).
      const taken = [
        ...await dirNames(graphDir),
        ...await dirNames(join(projectDataDir(handle.projectDir), "graphs")),
      ];
      await mkdir(graphDir, { recursive: true });
      if (await graphDirSymlink()) return { outcome: outcome("error", symlinkRefusal), handle };
      // Exclusive-create the instance dir (non-recursive mkdir): EEXIST, a symlinked entry
      // or a pre-existing graph.json means the name is taken — regenerate the next suffix
      // instead of overwriting an existing graph.json or following a planted symlink.
      let instance = uniqueName(slug, taken);
      for (let attempt = 0; attempt < 100; attempt++) {
        const graph: Graph = { ...structuredClone(entry.graph), name: instance, goal: rec.goal ?? entry.graph.goal };
        const checked = validateGraph(graph);
        if (!checked.ok) return { outcome: outcome("error", `template "${entry.name}" is not a valid graph: ${checked.errors.join("; ")}`), handle };
        const dir = join(graphDir, instance);
        try {
          await mkdir(dir);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          taken.push(instance); instance = uniqueName(slug, taken); continue;
        }
        createdName = instance;
        const st = await lstat(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          createdName = undefined; taken.push(instance); instance = uniqueName(slug, taken); continue;
        }
        try {
          await lstat(join(dir, "graph.json"));
          createdName = undefined; taken.push(instance); instance = uniqueName(slug, taken); continue;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        await writeAtomic(join(dir, "graph.json"), `${JSON.stringify(checked.graph, null, 2)}\n`);
        await recordGraphRevision(handle.projectDir, instance, checked.graph, "user");
        // No Architect conversation is created for the instance (see outcome message; next slice decides).
        const r = await run.startRun(instance);
        if (!r.ok) return { outcome: outcome("error", r.error, instance), handle };
        return { outcome: outcome("started", `created graph "${instance}" from template "${entry.name}" (no Architect conversation created)`, instance), handle };
      }
      return { outcome: outcome("error", `could not allocate a unique instance name for template "${entry.name}"`), handle };
    } catch (e) {
      return { outcome: outcome("error", (e as Error).message, createdName), handle };
    }
  }
}
