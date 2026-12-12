import { test, expect } from "@playwright/test";
import { VALID_SCENARIOS } from "./support/graphs.ts";
import { validateGraph } from "../src/shared/validate.ts";

// Browser-free guard: every named scenario must stay runnable, so a broken fixture fails fast.
test("every named e2e scenario is a valid graph", () => {
  for (const [name, graph] of Object.entries(VALID_SCENARIOS)) {
    const result = validateGraph(graph);
    expect(result.ok ? [] : result.errors, name).toEqual([]);
  }
});
