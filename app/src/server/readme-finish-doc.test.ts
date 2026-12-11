import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const readme = readFileSync(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8");

// Q-67: the README claimed finished graph titles were struck through and offered
// Finish, but the sidebar only dims them and offers Reopen/Reset.
describe("README finished-graph docs", () => {
  it("does not claim finished graph titles are struck through", () => {
    expect(readme).not.toMatch(/struck-through/i);
  });

  it("documents the actions the sidebar actually offers", () => {
    expect(readme).toMatch(/Finished graphs[^.]*dimmed/i);
    expect(readme).toMatch(/Finish applies to graphs that are not finished/i);
    expect(readme).toMatch(/Reopen\/Reset/);
  });
});
