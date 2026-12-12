import { describe, expect, it } from "vitest";
import { RUN_NUMBER_SPECS, RUN_SETTINGS_KEYS, defaultRunSettings, runSettingProblem } from "../shared/settings.ts";
import { RUN_ADVANCED_GROUPS, RUN_GROUPS, RUN_HIDDEN_KEYS, humanizeBytes, humanizeResumeDelays, mergeSavedRunSetting, parseRunInput, runFieldInfo } from "./runSettings.ts";

const DELETED_KEYS = [
  "reportMaxChars", "failureChars", "summaryChars", "detailChars", "transcriptTextChars",
  "reasoningChars", "toolOutputChars", "toolResultChars", "commandChars",
] as const;

describe("run settings form", () => {
  it("renders every non-hidden setting exactly once across visible and advanced groups", () => {
    const rendered = [...RUN_GROUPS, ...RUN_ADVANCED_GROUPS].flatMap((g) => g.keys);
    expect(new Set(rendered).size).toBe(rendered.length);
    expect([...rendered].sort()).toEqual(
      RUN_SETTINGS_KEYS.filter((k) => !(RUN_HIDDEN_KEYS as readonly string[]).includes(k)).sort());
    expect(RUN_GROUPS.map((g) => g.title)).toEqual(["Scheduling & approval", "Auto-pilot approvals", "Self-extending graphs", "Budgets", "Crash recovery & preview ports"]);
    expect(RUN_ADVANCED_GROUPS.map((g) => [g.title, g.keys.length])).toEqual([
      ["File tools", 7], ["Inspect file counts", 2], ["Timeline", 1], ["Uploads", 2], ["Automations", 1], ["Subagents", 2], ["Warm containers", 1], ["Steward", 2], ["Workers", 1], ["Browser verify", 2],
    ]);
  });
  it("keeps deleted fields out of the UI but in the specs and defaults", () => {
    expect([...RUN_HIDDEN_KEYS]).toEqual([...DELETED_KEYS, "serviceSidecars"]);
    const rendered = [...RUN_GROUPS, ...RUN_ADVANCED_GROUPS].flatMap((g) => g.keys);
    const defaults = defaultRunSettings();
    for (const key of DELETED_KEYS) {
      expect(rendered).not.toContain(key);
      expect(RUN_NUMBER_SPECS).toHaveProperty(key);
      expect(defaults).toHaveProperty(key);
    }
  });
  it("uses the restructured labels and drops file-tool prefixes", () => {
    expect(runFieldInfo("maxAttempts").help).toContain("Retry a failed step up to this many times.");
    expect(runFieldInfo("raiseAfter")).toMatchObject({ label: "Escalate after N failures", help: expect.stringContaining("Counts check failures.") });
    expect(runFieldInfo("loopBudget")).toMatchObject({ label: "Stop a loop after N passes", help: expect.stringContaining("1–100") });
    expect(runFieldInfo("parallelCap").help).toContain("Steps running in parallel.");
    expect(runFieldInfo("globalParallelCap").help).toContain("across every graph and project");
    expect(runFieldInfo("subagentTimeoutSec").label).toBe("Subagent step timeout");
    expect(runFieldInfo("subagentMaxSteps").label).toBe("Subagent max steps");
    expect(runFieldInfo("warmPoolSize").help).toContain("0 turns warming off");
    expect(runFieldInfo("checkTimeoutSec").label).toBe("Check commands time out after (seconds)");
    expect(runFieldInfo("tokenWarnAt").label).toBe("Warn at (tokens, 0 = off)");
    expect(runFieldInfo("tokenStopAt").label).toBe("Stop run at (tokens, 0 = off)");
    expect(runFieldInfo("resumeDelaysMs").label).toBe("Resume delays after crash / rate limit");
    expect(runFieldInfo("publishedPorts").label).toBe("Preview ports published from containers");
    expect(runFieldInfo("readMaxBytes").label).toBe("Max bytes per call");
    expect(runFieldInfo("searchMaxFiles").label).not.toContain(":");
    expect(runFieldInfo("replanOnDone").label).toBe("Replan after each completed step");
    expect(runFieldInfo("allowNodeProposals").help).toContain("Architect decides");
    expect(runFieldInfo("maxAddedNodesPerReplan").help).toContain("0–20");
  });
  it("humanizes resume delays and upload size for display", () => {
    expect(humanizeResumeDelays([10_000, 30_000, 60_000, 120_000, 300_000])).toBe("10s, 30s, 1m, 2m, 5m");
    expect(humanizeBytes(8 * 1024 * 1024)).toBe("8 MB");
  });
  it("keeps missing tokens invalid but accepts a zero resume delay", () => {
    expect(runSettingProblem("maxAttempts", parseRunInput("maxAttempts", ""))).not.toBeNull();
    expect(runSettingProblem("resumeDelaysMs", parseRunInput("resumeDelaysMs", "0, 1000,"))).not.toBeNull();
    expect(parseRunInput("resumeDelaysMs", "0, 1000")).toEqual([0, 1000]);
  });
  it("parses and validates the auto-pilot allowlist", () => {
    expect(parseRunInput("autopilotAllowlist", " rm -rf scratch , npm publish ")).toEqual(["rm -rf scratch", "npm publish"]);
    expect(runSettingProblem("autopilotAllowlist", ["rm -rf scratch"])).toBeNull();
    expect(runSettingProblem("autopilotAllowlist", [""])).not.toBeNull();
    expect(runSettingProblem("autopilotAllowlist", ["x", " x "])).not.toBeNull();
    expect(runSettingProblem("autopilotAllowlist", Array.from({ length: 21 }, (_, i) => `p${i}`))).not.toBeNull();
    expect(runSettingProblem("autopilotAllowlist", ["x".repeat(201)])).not.toBeNull();
    expect(runSettingProblem("autopilotEnabled", "yes")).not.toBeNull();
    // Help must describe the exact-argv match, not the old substring behaviour.
    expect(runFieldInfo("autopilotAllowlist").help).toContain("whole argv exactly matches");
    expect(runFieldInfo("autopilotAllowlist").help).not.toContain("substring");
    expect(defaultRunSettings()).toMatchObject({ autopilotEnabled: false, autopilotMilestone: false, autopilotAllowlist: [], autopilotMaxPerRun: 10 });
  });
  it("keeps a newer save when an overlapping save's older full response resolves last", () => {
    const base = defaultRunSettings();
    // Field B saved and resolved first.
    const afterB = { ...base, tokenStopAt: 500 };
    // Field A's request was sent before B's save, so its full response still has the old B value.
    const staleResponseA = { ...base, maxAttempts: 7 };
    const merged = mergeSavedRunSetting(afterB, "maxAttempts", staleResponseA);
    expect(merged.maxAttempts).toBe(7);
    expect(merged.tokenStopAt).toBe(500);
    expect(merged).not.toEqual(staleResponseA);
  });
  it("allows clearing the published ports but rejects duplicates", () => {
    expect(runSettingProblem("publishedPorts", parseRunInput("publishedPorts", " "))).toBeNull();
    expect(runSettingProblem("publishedPorts", parseRunInput("publishedPorts", "3000, 3000"))).not.toBeNull();
  });
});
