import { describe, expect, it } from "vitest";
import {
  MODEL_ROLES, RUN_NUMBER_KEYS, RUN_NUMBER_SPECS, RUN_SETTINGS_KEYS, checkRunPatch, checkWorkers, defaultRunSettings, runSettingProblem,
} from "./settings.ts";

describe("run settings defaults and bounds", () => {
  it("has the contract's defaults", () => {
    const d = defaultRunSettings();
    expect(d).toMatchObject({ maxAttempts: 10, raiseAfter: 3, loopBudget: 10, parallelCap: 2, globalParallelCap: 200, subagentTimeoutSec: 120, subagentMaxSteps: 20, warmPoolSize: 4, checkTimeoutSec: 600, mergeNeedsApproval: true });
    expect(RUN_NUMBER_SPECS.loopBudget).toEqual({ default: 10, min: 1, max: 100, label: "Stop a loop after N passes" });
    expect(RUN_NUMBER_SPECS.parallelCap.max).toBe(256);
    expect(RUN_NUMBER_SPECS.globalParallelCap).toMatchObject({ default: 200, min: 1, max: 1000 });
    expect(d.resumeDelaysMs).toEqual([10000, 30000, 60000, 120000, 300000]);
    expect(d.publishedPorts).toEqual([3000, 3001, 4000, 4173, 5000, 5173, 8000, 8080, 8888]);
    expect(d.serviceSidecars).toBe(false);
    // every limit constant that shaped a run is a setting
    for (const key of ["checkTimeoutSec", "readMaxBytes", "readMaxLines", "listMaxFiles", "walkMaxFiles", "searchMaxMatches", "searchMaxFileBytes", "searchMaxFiles",
      "reportMaxChars", "failureChars", "summaryChars", "detailChars", "transcriptTextChars", "overviewMaxFiles", "detailMaxFiles",
      "reasoningChars", "toolOutputChars", "toolResultChars", "commandChars", "diffSourceChars", "uploadMaxBytes", "maxAttachments"]) {
      expect(RUN_SETTINGS_KEYS, key).toContain(key);
    }
    expect(d.uploadMaxBytes).toBe(8 * 1024 * 1024);
  });

  it("returns a fresh object each time and every default is within its own bounds", () => {
    const a = defaultRunSettings();
    a.publishedPorts.push(1);
    expect(defaultRunSettings().publishedPorts).toHaveLength(9);
    for (const key of RUN_NUMBER_KEYS) {
      const spec = RUN_NUMBER_SPECS[key];
      expect(runSettingProblem(key, spec.default), key).toBeNull();
      expect(runSettingProblem(key, spec.min), key).toBeNull();
      expect(runSettingProblem(key, spec.max), key).toBeNull();
      expect(runSettingProblem(key, spec.min - 1), key).not.toBeNull();
      expect(runSettingProblem(key, spec.max + 1), key).not.toBeNull();
      expect(runSettingProblem(key, spec.default + 0.5), key).not.toBeNull();
      expect(runSettingProblem(key, String(spec.default)), key).not.toBeNull();
    }
  });

  it("checks the boolean and list settings", () => {
    expect(runSettingProblem("mergeNeedsApproval", false)).toBeNull();
    expect(runSettingProblem("mergeNeedsApproval", 0)).not.toBeNull();
    expect(runSettingProblem("serviceSidecars", true)).toBeNull();
    expect(runSettingProblem("serviceSidecars", "yes")).not.toBeNull();
    for (const key of ["replanOnDone", "allowNodeProposals"] as const) {
      expect(defaultRunSettings()[key], key).toBe(false);
      expect(runSettingProblem(key, true), key).toBeNull();
      expect(runSettingProblem(key, false), key).toBeNull();
      expect(runSettingProblem(key, "true"), key).not.toBeNull();
    }
    expect(runSettingProblem("resumeDelaysMs", [0, 5])).toBeNull();
    expect(runSettingProblem("resumeDelaysMs", [])).not.toBeNull();
    expect(runSettingProblem("resumeDelaysMs", [1.5])).not.toBeNull();
    expect(runSettingProblem("resumeDelaysMs", Array(21).fill(1))).not.toBeNull();
    expect(runSettingProblem("publishedPorts", [])).toBeNull();
    expect(runSettingProblem("publishedPorts", [3000, 70000])).not.toBeNull();
    expect(runSettingProblem("publishedPorts", [3000, 3000])).not.toBeNull();
  });

  it("checks the Architect autonomy dials", () => {
    expect(defaultRunSettings().architectAutonomy).toEqual({});
    expect(runSettingProblem("architectAutonomy", {})).toBeNull();
    expect(runSettingProblem("architectAutonomy", { pause_run: "ask", edit_graph: "never" })).toBeNull();
    expect(runSettingProblem("architectAutonomy", { pause_run: "sometimes" })).not.toBeNull();
    expect(runSettingProblem("architectAutonomy", { nope: "auto" })).not.toBeNull();
    expect(runSettingProblem("architectAutonomy", [])).not.toBeNull();
    expect(runSettingProblem("architectAutonomy", "auto")).not.toBeNull();
    expect(checkRunPatch({ architectAutonomy: { restart_node: "ask" } })).toEqual({ ok: true, value: { architectAutonomy: { restart_node: "ask" } } });
    expect(checkRunPatch({ architectAutonomy: null })).toEqual({ ok: true, value: { architectAutonomy: {} } });
  });

  it("checkRunPatch resets null to the default and rejects unknown keys", () => {
    expect(checkRunPatch({ maxAttempts: null, raiseAfter: 4 })).toEqual({ ok: true, value: { maxAttempts: 10, raiseAfter: 4 } });
    expect(checkRunPatch({ nope: 1 })).toEqual({ ok: false, errors: ['unknown run setting "nope"'] });
    expect(checkRunPatch([])).toMatchObject({ ok: false });
    expect(checkRunPatch({ maxAttempts: 0, parallelCap: 99 })).toMatchObject({ ok: false });
  });

  it("does not know reviewRounds or reviewModel any more", () => {
    expect(RUN_SETTINGS_KEYS).not.toContain("reviewRounds" as never);
    expect(RUN_SETTINGS_KEYS).not.toContain("reviewModel" as never);
  });
});

describe("browser verify settings", () => {
  it("has the design's defaults and bounds", () => {
    expect(RUN_NUMBER_SPECS.verifyTimeoutSec).toMatchObject({ default: 60, min: 5, max: 300 });
    expect(RUN_NUMBER_SPECS.verifyKeepPerNode).toMatchObject({ default: 10, min: 1, max: 100 });
    expect(defaultRunSettings()).toMatchObject({ verifyTimeoutSec: 60, verifyKeepPerNode: 10 });
    expect(runSettingProblem("verifyTimeoutSec", 5)).toBeNull();
    expect(runSettingProblem("verifyTimeoutSec", 4)).not.toBeNull();
    expect(runSettingProblem("verifyTimeoutSec", 301)).not.toBeNull();
    expect(runSettingProblem("verifyKeepPerNode", 1)).toBeNull();
    expect(runSettingProblem("verifyKeepPerNode", 101)).not.toBeNull();
  });

  it("has a verifyModel role", () => {
    expect(MODEL_ROLES).toContain("verifyModel");
  });
});

describe("worker settings", () => {
  const w = { id: "nas", label: "NAS", dest: "user@nas", enabled: true, maxLanes: 2 };

  it("accepts a valid list and trims labels", () => {
    expect(checkWorkers([{ ...w, label: " NAS " }])).toEqual({ ok: true, value: [w] });
    expect(checkWorkers([])).toEqual({ ok: true, value: [] });
    expect(checkWorkers([{ ...w, dest: "host.example" }])).toMatchObject({ ok: true });
    expect(checkWorkers([{ ...w, dest: "user@host" }])).toMatchObject({ ok: true });
    expect(checkWorkers([{ ...w, dest: "host.example.com" }])).toMatchObject({ ok: true });
  });

  it("rejects bad shapes, injection-shaped dests, duplicate ids and out-of-range capacity", () => {
    expect(checkWorkers("nope")).toMatchObject({ ok: false });
    expect(checkWorkers([{ ...w, id: "Bad Id" }])).toMatchObject({ ok: false });
    expect(checkWorkers([{ ...w, dest: "-oProxyCommand=x" }])).toMatchObject({ ok: false });
    expect(checkWorkers([{ ...w, dest: "-p" }])).toMatchObject({ ok: false });
    expect(checkWorkers([{ ...w, dest: "-Ffoo" }])).toMatchObject({ ok: false });
    expect(checkWorkers([{ ...w, dest: "user@-host" }])).toMatchObject({ ok: false });
    expect(checkWorkers([{ ...w, dest: "host; rm -rf /" }])).toMatchObject({ ok: false });
    expect(checkWorkers([{ ...w, label: " " }])).toMatchObject({ ok: false });
    expect(checkWorkers([{ ...w, enabled: "yes" }])).toMatchObject({ ok: false });
    expect(checkWorkers([{ ...w, maxLanes: 0 }])).toMatchObject({ ok: false });
    expect(checkWorkers([{ ...w, maxLanes: 9 }])).toMatchObject({ ok: false });
    expect(checkWorkers([w, w])).toEqual({ ok: false, errors: ['worker id "nas" is used twice'] });
  });

  it("workerLossMaxRequeues is a bounded run setting", () => {
    expect(RUN_NUMBER_SPECS.workerLossMaxRequeues).toMatchObject({ default: 3, min: 0, max: 20 });
    expect(defaultRunSettings().workerLossMaxRequeues).toBe(3);
    expect(runSettingProblem("workerLossMaxRequeues", 0)).toBeNull();
    expect(runSettingProblem("workerLossMaxRequeues", 21)).not.toBeNull();
  });
});
