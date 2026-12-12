import { describe, expect, it } from "vitest";
import { classifyCheckFailure } from "./check-classify.ts";

describe("classifyCheckFailure", () => {
  it("defaults to code for ordinary test, compile and lint failures", () => {
    expect(classifyCheckFailure({ code: 1, out: "AssertionError: expected 1 to be 2" })).toBe("code");
    expect(classifyCheckFailure({ code: 2, out: "src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'." })).toBe("code");
    expect(classifyCheckFailure({ code: 1, out: "3 problems (3 errors)" })).toBe("code");
  });

  it("recognises a check that never ran or was killed as environment", () => {
    expect(classifyCheckFailure({ code: 127, out: "bash: line 1: vitest: command not found" })).toBe("environment");
    expect(classifyCheckFailure({ code: 125, out: "container state improper" })).toBe("environment");
    expect(classifyCheckFailure({ code: 1, out: "", killed: true })).toBe("environment");
    expect(classifyCheckFailure({ code: 124, out: "", timedOut: true })).toBe("environment");
    expect(classifyCheckFailure({ code: 1, out: "", containerUnavailable: "no image" })).toBe("environment");
  });

  it("keeps assertion and broken-import output as code, and shell not-found as environment", () => {
    expect(classifyCheckFailure({ code: 1, out: "Error: not found" })).toBe("code");
    expect(classifyCheckFailure({ code: 1, out: "404: not found" })).toBe("code");
    expect(classifyCheckFailure({ code: 2, out: "src/a.ts(3,1): error TS2307: Cannot find module './missing'" })).toBe("code");
    expect(classifyCheckFailure({ code: 127, out: "/bin/sh: 1: vitest: not found" })).toBe("environment");
    expect(classifyCheckFailure({ code: 127, out: "bash: line 1: vitest: not found" })).toBe("environment");
  });

  it("recognises broken dependencies, network, disk and memory from the output", () => {
    expect(classifyCheckFailure({ code: 1, out: "Error: Cannot find module 'left-pad'" })).toBe("environment");
    expect(classifyCheckFailure({ code: 1, out: "npm ERR! code EAI_AGAIN" })).toBe("environment");
    expect(classifyCheckFailure({ code: 1, out: "Could not resolve host: registry.example.com" })).toBe("environment");
    expect(classifyCheckFailure({ code: 1, out: "write failed: ENOSPC: no space left on device" })).toBe("environment");
    expect(classifyCheckFailure({ code: 137, out: "Killed" })).toBe("environment");
  });
});
