import { describe, expect, it } from "vitest";
import { estimateTokens, preflightBlocked, preflightFindings, preflightText } from "./preflight.ts";

describe("preflightFindings", () => {
  it("reports nothing when every fact is fine", () => {
    expect(preflightFindings({})).toEqual([]);
    expect(preflightFindings({ dirty: false, base: { branch: "main", behind: 0 }, models: [{ node: "a", ref: "p/m", contextWindow: 1000, maxTokens: 100, inputBytes: 0 }], budget: { totalTokens: 5, warnAt: 100, stopAt: 200 } })).toEqual([]);
  });

  it("blocks unsafe mounts and says so in the error text", () => {
    const findings = preflightFindings({ mounts: [{ node: "a", problem: 'is the protected system directory "/etc"' }] });
    expect(findings).toEqual([expect.objectContaining({ level: "block", title: 'Unsafe mount on node "a"' })]);
    expect(preflightBlocked(findings)).toBe(true);
    expect(preflightText(findings)).toMatch(/unsafe mount/i);
  });

  it("blocks a pending merge and warns about a dirty checkout", () => {
    const merge = preflightFindings({ mergeInProgress: true });
    expect(merge).toMatchObject([{ id: "git-merge", level: "block" }]);
    expect(preflightBlocked(merge)).toBe(true);
    const dirty = preflightFindings({ dirty: true });
    expect(dirty).toMatchObject([{ id: "git-dirty", level: "warn" }]);
    expect(preflightBlocked(dirty)).toBe(false);
  });

  it("warns only when the base is behind its origin ref", () => {
    expect(preflightFindings({ base: { branch: "main", behind: 0 } })).toEqual([]);
    expect(preflightFindings({ base: { branch: "main", behind: 3 } })).toMatchObject([
      { id: "git-base-behind", level: "warn", detail: expect.stringContaining("3 commit(s) ahead") },
    ]);
  });

  it("warns about a node's unresolvable model and points at Settings → Models", () => {
    const findings = preflightFindings({ models: [{ node: "a", problem: 'Node "a" cannot start: no model' }] });
    expect(findings).toMatchObject([{ id: "model-0", level: "warn", action: "models", detail: 'Node "a" cannot start: no model' }]);
  });

  it("warns about inconsistent model limits", () => {
    expect(preflightFindings({ models: [{ node: "a", ref: "p/m", contextWindow: 1000, maxTokens: 2000 }] }))
      .toMatchObject([{ id: "model-limits-0", level: "warn", detail: expect.stringContaining("maximum output (2000 tokens) exceeds its context window (1000 tokens)") }]);
    expect(preflightFindings({ models: [{ node: "a", ref: "p/m", contextWindow: 1000, maxTokens: 1000 }] })).toEqual([]);
  });

  it("warns when a node's declared inputs cannot fit its context window", () => {
    const big = preflightFindings({ models: [{ node: "a", ref: "p/m", contextWindow: 1000, inputBytes: 4004 }] });
    expect(big).toMatchObject([{ id: "model-context-0", level: "warn", detail: expect.stringContaining("about 1001 tokens") }]);
    expect(preflightFindings({ models: [{ node: "a", ref: "p/m", contextWindow: 1000, inputBytes: 400 }] })).toEqual([]);
    // No context window known: no claim.
    expect(preflightFindings({ models: [{ node: "a", ref: "p/m", inputBytes: 4000 }] })).toEqual([]);
  });

  it("orders the budget finding: stopped first, then warned, off at 0", () => {
    expect(preflightFindings({ budget: { totalTokens: 100, warnAt: 50, stopAt: 100 } })).toMatchObject([{ id: "budget-stop", action: "run-limits" }]);
    expect(preflightFindings({ budget: { totalTokens: 60, warnAt: 50, stopAt: 100 } })).toMatchObject([{ id: "budget-warn" }]);
    expect(preflightFindings({ budget: { totalTokens: 10, warnAt: 0, stopAt: 0 } })).toEqual([]);
  });

  it("estimates tokens from bytes", () => {
    expect(estimateTokens(0)).toBe(0);
    expect(estimateTokens(1)).toBe(1);
    expect(estimateTokens(4001)).toBe(1001);
  });
});
