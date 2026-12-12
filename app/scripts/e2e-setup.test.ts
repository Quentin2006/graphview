import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Regression (Q-55): setup.sh used `playwright install chromium`, which only
// downloads the browser binary. On a fresh Linux machine the suite then died at
// launch with a missing shared library (e.g. libnss3.so). CI hid this by passing
// --with-deps. Every browser install in the script must pull the OS deps too.
describe("e2e/setup.sh", () => {
  const script = readFileSync(join(import.meta.dirname, "../e2e/setup.sh"), "utf8");
  const installs = script.split("\n").filter((line) => /playwright install\b/.test(line) && !line.trim().startsWith("#"));

  it("installs Chromium with its OS dependencies", () => {
    expect(installs.length).toBeGreaterThan(0);
    for (const line of installs) expect(line).toContain("--with-deps");
  });
});
