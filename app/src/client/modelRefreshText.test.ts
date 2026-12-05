import { describe, expect, it } from "vitest";
import type { ModelsRefreshResult, ProviderRefresh } from "../shared/settings.ts";
import { refreshLines } from "./modelRefreshText.ts";

const provider = (patch: Partial<ProviderRefresh>): ProviderRefresh => ({ id: "opencode", name: "OpenCode Zen", status: "ok", added: [], removed: [], ...patch });
const result = (...providers: ProviderRefresh[]): ModelsRefreshResult => ({ refreshedAt: "2026-01-01T00:00:00Z", providers });
const nameOf = (ref: string) => ref.split("/").at(-1)!;

describe("refreshLines", () => {
  it("summarizes additions and removals using model names", () => {
    expect(refreshLines(result(provider({ added: ["opencode/Alpha", "opencode/Beta"], removed: ["old"] })), nameOf))
      .toEqual(["OpenCode Zen: 2 new (Alpha, Beta), 1 removed"]);
  });
  it("limits the listed additions to five", () => {
    expect(refreshLines(result(provider({ added: ["a", "b", "c", "d", "e", "f", "g"] })), nameOf))
      .toEqual(["OpenCode Zen: 7 new (a, b, c, d, e, and 2 more)"]);
  });
  it("reports removals and errors, but not static or skipped providers", () => {
    expect(refreshLines(result(provider({ removed: ["old"] }), provider({ name: "OpenAI", status: "error", error: "offline" }),
      provider({ status: "skipped", added: ["ignored"] }), provider({ status: "static", removed: ["ignored"] })), nameOf))
      .toEqual(["OpenCode Zen: 1 removed", "OpenAI: failed — offline"]);
  });
  it("reports no changes when nothing changed or failed", () => {
    expect(refreshLines(result(provider({}), provider({ status: "skipped" })), nameOf)).toEqual(["No new models"]);
    expect(refreshLines(result(), nameOf)).toEqual(["No new models"]);
  });
});
