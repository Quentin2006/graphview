import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultRunSettings } from "../shared/settings.ts";

// Q-42: docs/node-kinds.md must list the real Run settings, under their real names and defaults.
const doc = readFileSync(new URL("../../../docs/node-kinds.md", import.meta.url), "utf8");

/** The settings block of §6, parsed as JSON. */
function settingsBlock(): Record<string, unknown> {
  const section = doc.split(/^## 6\. Settings$/m)[1]?.split(/^## 7\./m)[0] ?? "";
  const block = section.match(/```jsonc\n([\s\S]*?)```/)?.[1];
  if (!block) throw new Error("no settings JSON block in docs/node-kinds.md");
  return JSON.parse(block) as Record<string, unknown>;
}

describe("node-kinds Run settings block", () => {
  it("lists exactly the real settings with their real defaults", () => {
    expect(settingsBlock()).toEqual(defaultRunSettings());
  });

  it("does not repeat removed or renamed setting names", () => {
    for (const stale of ["resumeDelays", "fileToolLimits", "transcriptLength", "inspectOutputLength", "uploadLimitBytes", "maxFileSize", "readBytes", "readLines"])
      expect(doc, stale).not.toMatch(new RegExp(`\\b${stale}\\b`));
  });
});
