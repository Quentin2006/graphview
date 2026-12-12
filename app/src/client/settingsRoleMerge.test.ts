import { describe, expect, it } from "vitest";
import { mergeSettingsForRole } from "./SettingsDialog.tsx";
import type { SettingsView } from "./settingsApi.ts";

const view = (patch: Partial<Omit<SettingsView, "effective">> & { effective?: Partial<SettingsView["effective"]> }): SettingsView => {
  const { effective, ...rest } = patch;
  return {
    architectModel: "prov/old-architect",
    defaultNodeModel: "prov/old-default",
    titleModel: null,
    subagentModel: null,
    verifyModel: null,
    modelsRefreshedAt: null,
    ready: true,
    customEndpoints: [],
    ...rest,
    effective: { architectModel: "prov/old-architect", defaultNodeModel: "prov/old-default", titleModel: "prov/old-default", subagentModel: "prov/old-default", verifyModel: null, ...effective },
  };
};

describe("mergeSettingsForRole (overlapping model-role saves)", () => {
  it("a late response for one role does not revert another role saved meanwhile", () => {
    // B (default) saved and applied first; A's (architect) earlier request resolves last
    // with a full view still holding B's old value.
    const current = view({
      defaultNodeModel: "prov/new-default",
      effective: { defaultNodeModel: "prov/new-default", titleModel: "prov/new-default" },
    });
    const lateArchitectResponse = view({
      architectModel: "prov/new-architect",
      effective: { architectModel: "prov/new-architect" },
    });
    const merged = mergeSettingsForRole(current, lateArchitectResponse, new Set(["defaultNodeModel"]));
    expect(merged.architectModel).toBe("prov/new-architect");
    expect(merged.defaultNodeModel).toBe("prov/new-default");
    expect(merged.effective.defaultNodeModel).toBe("prov/new-default");
    expect(merged.effective.titleModel).toBe("prov/new-default");
  });

  it("with nothing stale, the response is applied wholesale", () => {
    const next = view({ architectModel: "prov/new-architect", effective: { architectModel: "prov/new-architect" } });
    expect(mergeSettingsForRole(view({}), next, new Set())).toBe(next);
    expect(mergeSettingsForRole(null, next, new Set(["defaultNodeModel"]))).toBe(next);
  });

  it("keeps cleared (null) roles from newer saves", () => {
    const current = view({ titleModel: null, effective: { titleModel: "prov/new-default" } });
    const late = view({ architectModel: "prov/new-architect", titleModel: "prov/some-title", effective: { titleModel: "prov/some-title" } });
    const merged = mergeSettingsForRole(current, late, new Set(["titleModel"]));
    expect(merged.titleModel).toBeNull();
    expect(merged.effective.titleModel).toBe("prov/new-default");
    expect(merged.architectModel).toBe("prov/new-architect");
  });
});
