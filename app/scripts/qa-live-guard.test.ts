import { describe, expect, it } from "vitest";
import { qaLiveSpendBoundProblem } from "./qa-live-guard.ts";

// Regression (Q-7): qa-live used to read run.maxCostUsd, a key the app never
// defines or enforces, and only threw when it exceeded $5 -- so a config
// without that key started a real billable run with no bound at all.
describe("qaLiveSpendBoundProblem", () => {
  it("rejects configs with no token budget (the old code let these through)", () => {
    expect(qaLiveSpendBoundProblem(undefined)).toMatch(/tokenStopAt/);
    expect(qaLiveSpendBoundProblem({})).toMatch(/tokenStopAt/);
    expect(qaLiveSpendBoundProblem(null)).toMatch(/tokenStopAt/);
  });

  it("rejects a lone maxCostUsd: the app ignores that key, so it bounds nothing", () => {
    expect(qaLiveSpendBoundProblem({ maxCostUsd: 5 })).toMatch(/tokenStopAt/);
    expect(qaLiveSpendBoundProblem({ maxCostUsd: 1 })).toMatch(/tokenStopAt/);
  });

  it("rejects tokenStopAt values the settings schema treats as off or ignores", () => {
    for (const v of [0, -1, 1.5, "100000", Number.NaN, 1_000_000_001])
      expect(qaLiveSpendBoundProblem({ tokenStopAt: v }), `tokenStopAt=${String(v)}`).toMatch(/tokenStopAt/);
  });

  it("accepts a positive in-bounds tokenStopAt", () => {
    expect(qaLiveSpendBoundProblem({ tokenStopAt: 100_000 })).toBeNull();
    expect(qaLiveSpendBoundProblem({ tokenStopAt: 1 })).toBeNull();
    expect(qaLiveSpendBoundProblem({ tokenStopAt: 1_000_000_000 })).toBeNull();
  });
});
