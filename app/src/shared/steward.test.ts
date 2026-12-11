import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RUN_NUMBER_SPECS, defaultRunSettings, runSettingProblem } from "./settings.ts";
import {
  STEWARD_MAX_DETAIL, checkStewardConfig, isStewardDismissed, sha256Hex, stewardDetail, stewardFingerprint,
  type StewardConfig, type StewardState,
} from "./steward.ts";

const config: StewardConfig = {
  id: "s1",
  projectId: "p1",
  enabled: true,
  schedule: { type: "interval", everyMinutes: 1440 },
  checks: ["git-dirty", "todo-density"],
  threshold: 3,
};

describe("steward config validation", () => {
  it("accepts a valid config", () => {
    expect(checkStewardConfig(config)).toEqual([]);
    expect(checkStewardConfig({ ...config, schedule: { type: "daily", time: "03:30", weekdays: [1, 3] } })).toEqual([]);
    expect(checkStewardConfig({ ...config, model: "anthropic/claude-sonnet-4-5" })).toEqual([]);
  });

  it("rejects bad shapes", () => {
    expect(checkStewardConfig("nope")).toHaveLength(1);
    expect(checkStewardConfig({ ...config, id: " " })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, projectId: "" })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, enabled: "yes" })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, model: "" })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, model: "anthropic" })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, model: "/claude" })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, model: "anthropic/" })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, model: " / " })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, model: "anthropic/claude sonnet" })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, model: "anthropic /claude" })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, model: "anthropic/ claude" })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, checks: [] })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, checks: ["nope"] })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, checks: ["git-dirty", "git-dirty"] })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, threshold: 0 })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, threshold: 1.5 })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, threshold: 1001 })).not.toEqual([]);
  });

  it("enforces the steward interval floor and the daily time shape", () => {
    expect(checkStewardConfig({ ...config, schedule: { type: "interval", everyMinutes: 359 } })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, schedule: { type: "interval", everyMinutes: 360 } })).toEqual([]);
    expect(checkStewardConfig({ ...config, schedule: { type: "daily", time: "24:00" } })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, schedule: { type: "daily", time: "03:00", weekdays: [7] } })).not.toEqual([]);
    expect(checkStewardConfig({ ...config, schedule: { type: "weekly" } })).not.toEqual([]);
  });
});

describe("sha256 and the scan fingerprint", () => {
  it("hashes known vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  it("matches node:crypto on multi-block and unicode input", () => {
    const vectors = [
      "x".repeat(64), // exactly one block of data: padding starts a second block
      "a".repeat(1000),
      "The quick brown fox jumps over the lazy dog",
      "héllo wörld ✅ 日本語 🚀",
      "🚀".repeat(100),
    ];
    for (const v of vectors) {
      expect(sha256Hex(v)).toBe(createHash("sha256").update(v, "utf8").digest("hex"));
    }
  });

  it("is stable for the same facts, ignoring order and repeats", () => {
    const a = stewardFingerprint("abc123", ["b.ts", "a.ts"], ["g2", "g1"], ["todo-density", "git-dirty"]);
    const b = stewardFingerprint("abc123", ["a.ts", "b.ts", "a.ts"], ["g1", "g2", "g1"], ["git-dirty", "todo-density"]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes with a new HEAD, dirty path, failed graph or finding", () => {
    const base = stewardFingerprint("abc123", ["a.ts"], ["g1"], ["git-dirty"]);
    expect(stewardFingerprint("def456", ["a.ts"], ["g1"], ["git-dirty"])).not.toBe(base);
    expect(stewardFingerprint("abc123", ["a.ts", "b.ts"], ["g1"], ["git-dirty"])).not.toBe(base);
    expect(stewardFingerprint("abc123", ["a.ts"], ["g1", "g2"], ["git-dirty"])).not.toBe(base);
    expect(stewardFingerprint("abc123", ["a.ts"], ["g1"], ["git-dirty", "todo-density"])).not.toBe(base);
  });
});

describe("dismissal and finding details", () => {
  it("round-trips through persisted state and expires after 7 days", () => {
    const state: StewardState = {
      version: 1,
      projects: { p1: config },
      scans: [],
      dismissed: [{ fingerprint: "fp1", at: "2026-01-01T00:00:00.000Z" }],
    };
    const loaded = JSON.parse(JSON.stringify(state)) as StewardState;
    const now = new Date("2026-01-05T00:00:00.000Z");
    expect(isStewardDismissed(loaded.dismissed, "fp1", now)).toBe(true);
    expect(isStewardDismissed(loaded.dismissed, "fp2", now)).toBe(false);
    expect(isStewardDismissed(loaded.dismissed, "fp1", new Date("2026-01-09T00:00:00.000Z"))).toBe(false);
  });

  it("caps and strips control characters from finding details", () => {
    expect(stewardDetail("a\u0000b\nc")).toBe("a b c");
    const long = stewardDetail("x".repeat(STEWARD_MAX_DETAIL + 50));
    expect(long).toHaveLength(STEWARD_MAX_DETAIL);
  });

  it("strips C1, format and bidi characters", () => {
    expect(stewardDetail("a\u0085b\u007fc")).toBe("a b c");
    expect(stewardDetail("a\u200bb\u202ec\u2066d\uFEFFe")).toBe("a b c d e");
    expect(stewardDetail("a\u2028b\u2029c")).toBe("a b c");
  });

  it("truncates at code-point boundaries, never inside a surrogate pair", () => {
    const prefix = "x".repeat(STEWARD_MAX_DETAIL - 1);
    const out = stewardDetail(prefix + "🚀");
    expect(out).toBe(prefix + "🚀");
    expect(Array.from(out)).toHaveLength(STEWARD_MAX_DETAIL);
    expect(out.length).toBe(STEWARD_MAX_DETAIL + 1); // the rocket is two UTF-16 units
  });
});

describe("steward run settings", () => {
  it("has the design defaults and valid bounds", () => {
    expect(RUN_NUMBER_SPECS.stewardMaxScansPerDay).toMatchObject({ default: 4, min: 0 });
    expect(RUN_NUMBER_SPECS.stewardTimeoutSec).toMatchObject({ default: 900, min: 60, max: 3600 });
    const d = defaultRunSettings();
    expect(d.stewardMaxScansPerDay).toBe(4);
    expect(d.stewardTimeoutSec).toBe(900);
    expect(runSettingProblem("stewardMaxScansPerDay", 0)).toBeNull();
    expect(runSettingProblem("stewardTimeoutSec", 60)).toBeNull();
    expect(runSettingProblem("stewardTimeoutSec", 59)).not.toBeNull();
  });
});
