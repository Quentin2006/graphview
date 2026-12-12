// Automations core: pure scheduling helpers plus the service against a fake engine/library,
// a temp config dir and an injected clock (no real timers fire: every nextRunAt is minutes ahead).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutomationService, type AutomationEngineHandle } from "./automations.ts";
import { checkAutomation, nextRunAfter, type AutomationRecord } from "../shared/automations.ts";
import type { LiveRunState } from "../shared/runstate.ts";
import type { Graph } from "../shared/types.ts";

const MON = (h = 9, m = 0, s = 0) => new Date(2026, 0, 5, h, m, s); // Monday 2026-01-05, server-local

let now: Date;
let configDir: string;
let projectDir: string;
let services: AutomationService[] = [];

beforeEach(() => {
  now = MON();
  configDir = mkdtempSync(join(tmpdir(), "gv-automations-"));
  projectDir = mkdtempSync(join(tmpdir(), "gv-automations-project-"));
  services = [];
});
afterEach(() => { for (const s of services) s.close(); });

interface FakeProject {
  status: LiveRunState["status"] | null;
  started: string[];
  actions: Array<{ name: string; tool: string; title: string }>;
  failStart?: string;
}

const fakeProjects = new Map<string, FakeProject>();
const engineFor = async (projectId: string): Promise<AutomationEngineHandle | null> => {
  const fake = fakeProjects.get(projectId);
  if (!fake) return null;
  return {
    projectDir,
    run: {
      startRun: async (name) => {
        fake.started.push(name);
        return fake.failStart ? { ok: false, error: fake.failStart } : { ok: true as const };
      },
      runView: async () => (fake.status ? ({ status: fake.status } as LiveRunState) : null),
      recordAction: async (name, action) => {
        fake.actions.push({ name, tool: action.tool, title: action.title });
        return { id: "a1", time: now.toISOString(), ...action };
      },
    },
  };
};

const templateGraph: Graph = {
  name: "nightly",
  goal: "template goal",
  version: 1,
  nodes: [{ id: "a", title: "A", prompt: "do it", input: { files: [] }, output: { files: ["out.txt"], summary: true } }],
  edges: [],
};
const fakeLibrary = {
  get: async (kind: string, name: string) =>
    kind === "template" && name === "nightly"
      ? { kind: "template" as const, name, title: "Nightly", description: "nightly template", version: 1, graph: templateGraph }
      : undefined,
};

interface FakeTimerHandle { cb: () => void; ms: number; cleared: boolean; unref: () => void }
const fakeTimers = () => {
  const all: FakeTimerHandle[] = [];
  return {
    all,
    active: () => all.filter((t) => !t.cleared),
    setTimer: (cb: () => void, ms: number): FakeTimerHandle => {
      let h: FakeTimerHandle;
      h = { ms, cleared: false, unref: () => {}, cb: () => { h.cleared = true; cb(); } };
      all.push(h);
      return h;
    },
    clearTimer: (handle: unknown) => { (handle as FakeTimerHandle).cleared = true; },
  };
};
type FakeTimers = ReturnType<typeof fakeTimers>;

const makeService = (over: { cap?: number; engine?: typeof engineFor; timers?: FakeTimers } = {}) => {
  const svc = new AutomationService({
    dir: configDir,
    engineFor: over.engine ?? engineFor,
    library: fakeLibrary as never,
    now: () => now,
    ...(over.timers ? { setTimer: over.timers.setTimer, clearTimer: over.timers.clearTimer } : {}),
    maxRunsPerDay: () => over.cap ?? 20,
    log: () => {},
  });
  services.push(svc);
  return svc;
};

const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error("until: condition never met");
};
const fakeFor = (projectId = "p1"): FakeProject => {
  const fake: FakeProject = { status: null, started: [], actions: [] };
  fakeProjects.set(projectId, fake);
  return fake;
};
const graphInput = (over: Record<string, unknown> = {}) => ({
  name: "nightly run", projectId: "p1", target: { kind: "graph", name: "g1" },
  schedule: { type: "interval", everyMinutes: 60 }, ...over,
});

describe("nextRunAfter", () => {
  it("interval is anchored at `from` plus everyMinutes", () => {
    expect(nextRunAfter({ type: "interval", everyMinutes: 90 }, MON()).getTime()).toBe(MON(10, 30).getTime());
  });

  it("daily is today when still ahead, tomorrow after the time, and strictly after `from`", () => {
    const daily = { type: "daily", time: "09:30" } as const;
    expect(nextRunAfter(daily, MON(8)).getTime()).toBe(MON(9, 30).getTime());
    expect(nextRunAfter(daily, MON(10)).getTime()).toBe(new Date(2026, 0, 6, 9, 30).getTime());
    expect(nextRunAfter(daily, MON(9, 30)).getTime()).toBe(new Date(2026, 0, 6, 9, 30).getTime()); // exact time: next day
  });

  it("daily honours weekdays (Friday -> Monday)", () => {
    const fri = new Date(2026, 0, 9, 10, 0); // Friday
    expect(nextRunAfter({ type: "daily", time: "09:00", weekdays: [1] }, fri).getTime())
      .toBe(new Date(2026, 0, 12, 9, 0).getTime()); // Monday
    expect(nextRunAfter({ type: "daily", time: "09:00", weekdays: [5, 1] }, fri).getTime())
      .toBe(new Date(2026, 0, 12, 9, 0).getTime());
    expect(nextRunAfter({ type: "daily", time: "11:00", weekdays: [5] }, fri).getTime())
      .toBe(new Date(2026, 0, 9, 11, 0).getTime()); // same Friday, still ahead
  });

  it("DST (America/New_York): spring-forward gap shifts +1h; fall-back second 01:30 is skipped", () => {
    const prevTz = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      // Spring forward 2026-03-08: 02:30 does not exist -> resolves to 03:30 local.
      const sprung = nextRunAfter({ type: "daily", time: "02:30" }, new Date(2026, 2, 7, 12, 0));
      expect([sprung.getDate(), sprung.getHours(), sprung.getMinutes()]).toEqual([8, 3, 30]);
      expect(sprung.getTime()).toBe(nextRunAfter({ type: "daily", time: "02:30" }, new Date(2026, 2, 8, 0, 0)).getTime());
      // Fall back 2026-11-01: the first 01:30 (EDT, UTC-4) is the slot from the day before...
      const first = nextRunAfter({ type: "daily", time: "01:30" }, new Date(2026, 9, 31, 12, 0));
      expect([first.getDate(), first.getHours(), first.getTimezoneOffset()]).toEqual([1, 1, 240]);
      // ...and from just after it, the next slot is tomorrow: the second 01:30 is skipped.
      const next = nextRunAfter({ type: "daily", time: "01:30" }, new Date(2026, 10, 1, 1, 45));
      expect([next.getDate(), next.getHours(), next.getMinutes()]).toEqual([2, 1, 30]);
    } finally {
      if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
    }
  });
});

describe("checkAutomation", () => {
  it("accepts valid interval and daily inputs", () => {
    expect(checkAutomation(graphInput())).toEqual([]);
    expect(checkAutomation(graphInput({ schedule: { type: "daily", time: "00:00", weekdays: [0, 6] } }))).toEqual([]);
    expect(checkAutomation(graphInput({ target: { kind: "template", name: "nightly" } }))).toEqual([]);
  });

  it("rejects bounds violations", () => {
    expect(checkAutomation(graphInput({ schedule: { type: "interval", everyMinutes: 14 } }))).toHaveLength(1);
    expect(checkAutomation(graphInput({ schedule: { type: "interval", everyMinutes: 15.5 } }))).toHaveLength(1);
    expect(checkAutomation(graphInput({ schedule: { type: "daily", time: "24:00" } }))).toHaveLength(1);
    expect(checkAutomation(graphInput({ schedule: { type: "daily", time: "9:00" } }))).toHaveLength(1);
    expect(checkAutomation(graphInput({ schedule: { type: "daily", time: "09:00", weekdays: [1, 1] } }))).toHaveLength(1);
    expect(checkAutomation(graphInput({ schedule: { type: "daily", time: "09:00", weekdays: [7] } }))).toHaveLength(1);
    expect(checkAutomation(graphInput({ schedule: { type: "daily", time: "09:00", weekdays: [] } }))).toHaveLength(1);
  });

  it("rejects bad name/target/project", () => {
    expect(checkAutomation(graphInput({ name: "  " }))).toHaveLength(1);
    expect(checkAutomation(graphInput({ projectId: "" }))).toHaveLength(1);
    expect(checkAutomation(graphInput({ target: { kind: "graph", name: "bad name" } }))).toHaveLength(1);
    expect(checkAutomation(graphInput({ target: { kind: "template", name: "Bad_Name" } }))).toHaveLength(1);
    expect(checkAutomation(graphInput({ target: { kind: "other", name: "x" } }))).toHaveLength(1);
    expect(checkAutomation("nope")).toEqual(["automation must be an object"]);
  });
});

describe("AutomationService firing", () => {
  it("graph target: runNow starts the run, records the action, and does not advance the schedule", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const rec = await svc.create(graphInput());
    expect(rec.nextRunAt).toBe(MON(10).toISOString());
    const done = await svc.runNow(rec.id);
    expect(done.lastOutcome).toMatchObject({ kind: "started", graphName: "g1", trigger: "manual" });
    expect(done.nextRunAt).toBe(MON(10).toISOString()); // unchanged by a manual fire
    expect(done.runsToday).toEqual({ date: "2026-01-05", count: 1 });
    expect(fake.started).toEqual(["g1"]);
    expect(fake.actions).toEqual([{ name: "g1", tool: "automation", title: expect.stringContaining("started") }]);
    // persisted
    const onDisk = JSON.parse(readFileSync(join(configDir, "automations.json"), "utf8"));
    expect(onDisk.automations[0].lastOutcome.kind).toBe("started");
  });

  it("graph target: running is skipped, done is an error, start failure is an error", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const rec = await svc.create(graphInput());
    fake.status = "running";
    expect((await svc.runNow(rec.id)).lastOutcome?.kind).toBe("skipped-running");
    fake.status = "done";
    const done = await svc.runNow(rec.id);
    expect(done.lastOutcome).toMatchObject({ kind: "error" });
    expect(done.lastOutcome?.message).toMatch(/already done — reset required/);
    fake.status = "paused";
    fake.failStart = "boom";
    expect((await svc.runNow(rec.id)).lastOutcome).toMatchObject({ kind: "error", message: "boom" });
    expect(fake.started).toEqual(["g1"]); // only the paused attempt reached startRun
    expect(svc.get(rec.id)?.runsToday.count).toBe(3);
  });

  it("scheduled fire advances the interval from the previous slot (phase preserved)", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const rec = await svc.create(graphInput());
    now = MON(10, 5); // fired 5 minutes late
    const fired = await svc.fireDue(now);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.lastOutcome).toMatchObject({ kind: "started", trigger: "schedule" });
    expect(fired[0]!.nextRunAt).toBe(MON(11).toISOString()); // anchored at 10:00 slot, not at 10:05
    expect(await svc.fireDue(now)).toEqual([]); // not due again
    expect(fake.started).toEqual(["g1"]);
  });

  it("template target: creates a unique instance graph file, starts it, and goal override wins", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const rec = await svc.create(graphInput({
      target: { kind: "template", name: "nightly" }, goal: "automation goal",
    }));
    const done = await svc.runNow(rec.id);
    expect(done.lastOutcome).toMatchObject({ kind: "started", graphName: "nightly" });
    expect(done.lastOutcome?.message).toMatch(/no Architect conversation/);
    const file = join(projectDir, ".graph", "nightly", "graph.json");
    expect(existsSync(file)).toBe(true);
    const graph = JSON.parse(readFileSync(file, "utf8")) as Graph;
    expect(graph).toMatchObject({ name: "nightly", goal: "automation goal" });
    expect(fake.started).toEqual(["nightly"]);

    // While that instance still runs, the next fire is skipped and creates nothing.
    fake.status = "running";
    const skipped = await svc.runNow(rec.id);
    expect(skipped.lastOutcome).toMatchObject({ kind: "skipped-running", graphName: "nightly" });
    expect(existsSync(join(projectDir, ".graph", "nightly-2"))).toBe(false);

    // Once it drains, the next fire makes the suffixed instance.
    fake.status = "done";
    const second = await svc.runNow(rec.id);
    expect(second.lastOutcome).toMatchObject({ kind: "started", graphName: "nightly-2" });
    expect(existsSync(join(projectDir, ".graph", "nightly-2", "graph.json"))).toBe(true);
  });

  it("template target: a missing template is an error outcome", async () => {
    fakeFor();
    const svc = makeService();
    const rec = await svc.create(graphInput({ target: { kind: "template", name: "nope" } }));
    expect((await svc.runNow(rec.id)).lastOutcome).toMatchObject({ kind: "error" });
    expect(svc.get(rec.id)?.lastOutcome?.message).toMatch(/no template named "nope"/);
  });

  it("overdue on start fires exactly once and advances past now", async () => {
    const fake = fakeFor();
    const record: AutomationRecord = {
      id: "a1", name: "stale", projectId: "p1", enabled: true,
      target: { kind: "graph", name: "g1" }, schedule: { type: "interval", everyMinutes: 60 },
      nextRunAt: MON(7).toISOString(), lastRunAt: null, runsToday: { date: "2026-01-04", count: 3 },
    };
    writeFileSync(join(configDir, "automations.json"), JSON.stringify({ automations: [record] }));
    const svc = makeService();
    await svc.start();
    expect(fake.started).toEqual(["g1"]); // once, not once per missed hour
    const after = svc.get("a1")!;
    expect(after.lastOutcome).toMatchObject({ kind: "started", trigger: "overdue" });
    expect(after.nextRunAt).toBe(MON(10).toISOString()); // phase preserved, first slot after now
    expect(after.runsToday).toEqual({ date: "2026-01-05", count: 1 }); // rolled over
  });

  it("disabled automations never fire; enabling an overdue one fires once", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const rec = await svc.create(graphInput({ enabled: false }));
    now = MON(12);
    expect(await svc.fireDue(now)).toEqual([]);
    expect(fake.started).toEqual([]);
    const enabled = await svc.setEnabled(rec.id, true);
    expect(enabled.lastOutcome).toMatchObject({ kind: "started", trigger: "overdue" });
    expect(fake.started).toEqual(["g1"]);
    expect(enabled.nextRunAt).toBe(MON(13).toISOString());
  });

  it("daily cap: fires beyond the cap are skipped-cap without counting, and the date rollover resets", async () => {
    const fake = fakeFor();
    const svc = makeService({ cap: 1 });
    const rec = await svc.create(graphInput());
    expect((await svc.runNow(rec.id)).lastOutcome?.kind).toBe("started");
    const capped = await svc.runNow(rec.id);
    expect(capped.lastOutcome).toMatchObject({ kind: "skipped-cap", graphName: "g1" });
    expect(capped.runsToday).toEqual({ date: "2026-01-05", count: 1 });
    expect(fake.started).toEqual(["g1"]);
    expect(fake.actions).toHaveLength(2); // cap-skips are still recorded

    now = new Date(2026, 0, 6, 9, 0); // next day
    const nextDay = await svc.runNow(rec.id);
    expect(nextDay.lastOutcome?.kind).toBe("started");
    expect(nextDay.runsToday).toEqual({ date: "2026-01-06", count: 1 });
  });

  it("long interval: a wake at the MAX_TIMER_MS cap re-arms instead of dying, then fires at the slot", async () => {
    const fake = fakeFor();
    const timers = fakeTimers();
    const svc = makeService({ timers });
    const due = new Date(MON().getTime() + 40 * 24 * 3_600_000);
    const record: AutomationRecord = {
      id: "long", name: "long", projectId: "p1", enabled: true,
      target: { kind: "graph", name: "g1" }, schedule: { type: "interval", everyMinutes: 43_200 },
      nextRunAt: due.toISOString(), lastRunAt: null, runsToday: { date: "2026-01-05", count: 0 },
    };
    writeFileSync(join(configDir, "automations.json"), JSON.stringify({ automations: [record] }));
    await svc.start();
    expect(timers.active()).toHaveLength(1);
    expect(timers.active()[0]!.ms).toBe(2_147_483_647); // capped (~24.9d < 40d)
    const first = timers.active()[0]!;
    now = new Date(MON().getTime() + 2_147_483_647); // wake at the cap, still ~15d early
    first.cb();
    await until(() => timers.active().length === 1 && timers.active()[0] !== first);
    expect(fake.started).toEqual([]); // not due yet, but re-armed
    expect(timers.active()[0]!.ms).toBe(due.getTime() - now.getTime());
    now = due;
    timers.active()[0]!.cb();
    await until(() => fake.started.length === 1);
    expect(fake.started).toEqual(["g1"]);
  });

  it("claim is persisted before startRun executes (crash window cannot double-fire)", async () => {
    let atStart: Record<string, unknown> | undefined;
    const engine: typeof engineFor = async () => ({
      projectDir,
      run: {
        startRun: async () => {
          const onDisk = JSON.parse(readFileSync(join(configDir, "automations.json"), "utf8")) as { automations: Array<Record<string, unknown>> };
          atStart = onDisk.automations[0];
          return { ok: true as const };
        },
        runView: async () => null,
      },
    });
    const svc = makeService({ engine });
    const rec = await svc.create(graphInput());
    now = MON(10, 5);
    await svc.fireDue(now);
    // By the time startRun ran, the claim (trigger key + advanced slot + count) was on disk,
    // with no outcome yet — a crash there loses this slot instead of duplicating the run.
    expect(atStart?.lastTriggerKey).toBe(`schedule:${MON(10).toISOString()}`);
    expect(atStart?.nextRunAt).toBe(MON(11).toISOString());
    expect(atStart?.runsToday).toEqual({ date: "2026-01-05", count: 1 });
    expect(atStart?.lastOutcome).toBeUndefined();
    expect(await svc.fireDue(now)).toEqual([]); // claimed slot does not refire
    expect(svc.get(rec.id)?.lastOutcome).toMatchObject({ kind: "started", trigger: "schedule" });
  });

  it("heal: a persisted trigger key for the still-current slot advances without refiring", async () => {
    const fake = fakeFor();
    const record: AutomationRecord = {
      id: "claimed", name: "claimed", projectId: "p1", enabled: true,
      target: { kind: "graph", name: "g1" }, schedule: { type: "interval", everyMinutes: 60 },
      nextRunAt: MON(7).toISOString(), lastRunAt: null, runsToday: { date: "2026-01-05", count: 1 },
      lastTriggerKey: `schedule:${MON(7).toISOString()}`,
    };
    writeFileSync(join(configDir, "automations.json"), JSON.stringify({ automations: [record] }));
    const svc = makeService();
    await svc.start();
    expect(fake.started).toEqual([]);
    expect(svc.get("claimed")!.nextRunAt).toBe(MON(10).toISOString());
  });

  it("start arms timers (finally) even when the overdue pass throws", async () => {
    const fake = fakeFor();
    const timers = fakeTimers();
    const record: AutomationRecord = {
      id: "boom", name: "boom", projectId: "p1", enabled: true,
      target: { kind: "graph", name: "g1" }, schedule: { type: "interval", everyMinutes: 60 },
      nextRunAt: MON(7).toISOString(), lastRunAt: null, runsToday: { date: "2026-01-05", count: 0 },
    };
    writeFileSync(join(configDir, "automations.json"), JSON.stringify({ automations: [record] }));
    const svc = new AutomationService({
      dir: configDir, engineFor, library: fakeLibrary as never, now: () => now,
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
      maxRunsPerDay: () => { throw new Error("cap boom"); }, log: () => {},
    });
    services.push(svc);
    await expect(svc.start()).rejects.toThrow("cap boom");
    expect(fake.started).toEqual([]);
    expect(timers.active()).toHaveLength(1); // armed despite the throw
  });

  it("runNow on a disabled automation is a deliberate manual override; the schedule stays disabled", async () => {
    const fake = fakeFor();
    const timers = fakeTimers();
    const svc = makeService({ timers });
    const rec = await svc.create(graphInput({ enabled: false }));
    const done = await svc.runNow(rec.id);
    expect(done.enabled).toBe(false);
    expect(done.lastOutcome).toMatchObject({ kind: "started", graphName: "g1", trigger: "manual" });
    expect(fake.started).toEqual(["g1"]);
    expect(timers.active()).toEqual([]); // disabled: nothing armed after the manual fire
    now = MON(10); // the scheduled slot arrives...
    expect(await svc.fireDue(now)).toEqual([]); // ...but scheduled firing stays gated on enabled
    expect(fake.started).toEqual(["g1"]);
  });

  it("template: an existing instance graph.json is never overwritten (next suffix instead)", async () => {
    const fake = fakeFor();
    const svc = makeService();
    mkdirSync(join(projectDir, ".graph", "nightly"), { recursive: true });
    writeFileSync(join(projectDir, ".graph", "nightly", "graph.json"), "sentinel");
    const rec = await svc.create(graphInput({ target: { kind: "template", name: "nightly" } }));
    const done = await svc.runNow(rec.id);
    expect(done.lastOutcome).toMatchObject({ kind: "started", graphName: "nightly-2" });
    expect(readFileSync(join(projectDir, ".graph", "nightly", "graph.json"), "utf8")).toBe("sentinel");
    expect(JSON.parse(readFileSync(join(projectDir, ".graph", "nightly-2", "graph.json"), "utf8"))).toMatchObject({ name: "nightly-2" });
    expect(fake.started).toEqual(["nightly-2"]);
  });

  it("template: a planted symlink instance dir is refused, not followed", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const outside = mkdtempSync(join(tmpdir(), "gv-automations-outside-"));
    writeFileSync(join(outside, "graph.json"), "sentinel");
    mkdirSync(join(projectDir, ".graph"), { recursive: true });
    symlinkSync(outside, join(projectDir, ".graph", "nightly"), "dir");
    const rec = await svc.create(graphInput({ target: { kind: "template", name: "nightly" } }));
    const done = await svc.runNow(rec.id);
    expect(done.lastOutcome).toMatchObject({ kind: "started", graphName: "nightly-2" });
    expect(readFileSync(join(outside, "graph.json"), "utf8")).toBe("sentinel");
    expect(existsSync(join(projectDir, ".graph", "nightly-2", "graph.json"))).toBe(true);
    expect(fake.started).toEqual(["nightly-2"]);
  });

  it("template: a symlinked .graph dir is refused, nothing written outside the project", async () => {
    const fake = fakeFor();
    const svc = makeService();
    const outside = mkdtempSync(join(tmpdir(), "gv-automations-outside-"));
    symlinkSync(outside, join(projectDir, ".graph"), "dir");
    const rec = await svc.create(graphInput({ target: { kind: "template", name: "nightly" } }));
    const done = await svc.runNow(rec.id);
    expect(done.lastOutcome?.kind).toBe("error");
    expect(done.lastOutcome?.message).toMatch(/\.graph.*symlink/);
    expect(readdirSync(outside)).toEqual([]);
    expect(fake.started).toEqual([]);
  });

  it("template: a non-ENOENT readdir failure fails closed with no write and no start", async () => {
    const fake = fakeFor();
    const svc = makeService();
    writeFileSync(join(projectDir, ".graph"), "not a directory"); // readdir -> ENOTDIR
    const rec = await svc.create(graphInput({ target: { kind: "template", name: "nightly" } }));
    const done = await svc.runNow(rec.id);
    expect(done.lastOutcome?.kind).toBe("error");
    expect(done.lastOutcome?.message).toMatch(/ENOTDIR|not a directory/);
    expect(fake.started).toEqual([]);
  });

  it("template: a throwing startRun still records graphName of the created instance", async () => {
    const started: string[] = [];
    let prevRunning = false;
    const engine: typeof engineFor = async () => ({
      projectDir,
      run: {
        startRun: async (name) => { started.push(name); throw new Error("kaboom"); },
        runView: async (name) => (prevRunning && name === "nightly" ? ({ status: "running" } as LiveRunState) : null),
      },
    });
    const svc = makeService({ engine });
    const rec = await svc.create(graphInput({ target: { kind: "template", name: "nightly" } }));
    const done = await svc.runNow(rec.id);
    expect(done.lastOutcome).toMatchObject({ kind: "error", graphName: "nightly", message: "kaboom" });
    expect(existsSync(join(projectDir, ".graph", "nightly", "graph.json"))).toBe(true);
    // The prev-instance guard sees the created instance next fire and creates nothing new.
    prevRunning = true;
    const skipped = await svc.runNow(rec.id);
    expect(skipped.lastOutcome).toMatchObject({ kind: "skipped-running", graphName: "nightly" });
    expect(started).toEqual(["nightly"]);
    expect(existsSync(join(projectDir, ".graph", "nightly-2"))).toBe(false);
  });
});

describe("AutomationService storage", () => {
  it("tolerant load skips malformed records and keeps the good ones", async () => {
    const good: AutomationRecord = {
      id: "ok", name: "good", projectId: "p1", enabled: true,
      target: { kind: "graph", name: "g1" }, schedule: { type: "interval", everyMinutes: 30 },
      nextRunAt: MON(12).toISOString(), lastRunAt: null, runsToday: { date: "2026-01-05", count: 0 },
    };
    writeFileSync(join(configDir, "automations.json"), JSON.stringify({ automations: [
      { id: "bad", name: "", projectId: "p1" },
      "junk",
      good,
      { ...good },
    ] }));
    const svc = makeService();
    await svc.load();
    expect(svc.list().map((r) => r.id)).toEqual(["ok"]);
    expect(svc.list("other")).toEqual([]);
  });

  it("create validates, update recomputes on schedule change, delete removes and disarms", async () => {
    fakeFor();
    const svc = makeService();
    await expect(svc.create(graphInput({ schedule: { type: "interval", everyMinutes: 1 } }))).rejects.toMatchObject({ status: 400 });
    const rec = await svc.create(graphInput());
    const updated = await svc.update(rec.id, { schedule: { type: "daily", time: "08:00" }, goal: "  " });
    expect(updated.schedule).toEqual({ type: "daily", time: "08:00" });
    expect(updated.nextRunAt).toBe(new Date(2026, 0, 6, 8, 0).toISOString()); // today 08:00 already passed
    expect(updated.goal).toBeUndefined();
    await expect(svc.update("missing", { name: "x" })).rejects.toMatchObject({ status: 404 });
    await svc.delete(rec.id);
    expect(svc.get(rec.id)).toBeUndefined();
    await expect(svc.delete(rec.id)).rejects.toMatchObject({ status: 404 });
  });

  it("a second service loads what the first persisted", async () => {
    fakeFor();
    const first = makeService();
    const rec = await first.create(graphInput());
    const second = makeService();
    await second.load();
    expect(second.get(rec.id)).toMatchObject({ id: rec.id, name: "nightly run" });
  });

  it("partially corrupt file is quarantined whole before the first overwrite; valid subset survives", async () => {
    const good: AutomationRecord = {
      id: "ok", name: "good", projectId: "p1", enabled: true,
      target: { kind: "graph", name: "g1" }, schedule: { type: "interval", everyMinutes: 30 },
      nextRunAt: MON(12).toISOString(), lastRunAt: null, runsToday: { date: "2026-01-05", count: 0 },
    };
    const raw = JSON.stringify({ automations: [{ id: "bad", name: "", projectId: "p1" }, good] });
    writeFileSync(join(configDir, "automations.json"), raw);
    const svc = makeService();
    await svc.load();
    expect(svc.list().map((r) => r.id)).toEqual(["ok"]);
    const quarantined = readdirSync(configDir).filter((f) => f.startsWith("automations.json.corrupt-"));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(configDir, quarantined[0]!), "utf8")).toBe(raw);
    // The first overwrite after load keeps the good record and leaves the quarantine intact.
    const created = await svc.create(graphInput());
    const onDisk = JSON.parse(readFileSync(join(configDir, "automations.json"), "utf8")) as { automations: Array<{ id: string }> };
    expect(onDisk.automations.map((a) => a.id).sort()).toEqual(["ok", created.id].sort());
    expect(readFileSync(join(configDir, quarantined[0]!), "utf8")).toBe(raw);
  });

  it("unparseable file is quarantined and loads empty", async () => {
    writeFileSync(join(configDir, "automations.json"), "not json{{");
    const svc = makeService();
    await svc.load();
    expect(svc.list()).toEqual([]);
    const quarantined = readdirSync(configDir).filter((f) => f.startsWith("automations.json.corrupt-"));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(configDir, quarantined[0]!), "utf8")).toBe("not json{{");
  });
});
