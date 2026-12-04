import { describe, expect, it } from "vitest";
import { RUN_SETTINGS_KEYS, runSettingProblem } from "../shared/settings.ts";
import { RUN_GROUPS, parseRunInput } from "./runSettings.ts";

describe("run settings form", () => {
  it("renders every setting from the API exactly once", () => {
    expect(RUN_GROUPS.flatMap((g) => g.keys).sort()).toEqual([...RUN_SETTINGS_KEYS].sort());
  });
  it("keeps missing tokens invalid but accepts a zero resume delay", () => {
    expect(runSettingProblem("maxAttempts", parseRunInput("maxAttempts", ""))).not.toBeNull();
    expect(runSettingProblem("resumeDelaysMs", parseRunInput("resumeDelaysMs", "0, 1000,"))).not.toBeNull();
    expect(parseRunInput("resumeDelaysMs", "0, 1000")).toEqual([0, 1000]);
  });
  it("allows clearing the published ports but rejects duplicates", () => {
    expect(runSettingProblem("publishedPorts", parseRunInput("publishedPorts", " "))).toBeNull();
    expect(runSettingProblem("publishedPorts", parseRunInput("publishedPorts", "3000, 3000"))).not.toBeNull();
  });
});
