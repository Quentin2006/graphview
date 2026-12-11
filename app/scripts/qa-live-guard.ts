// Spend/budget guard for qa-live, kept out of qa-live.ts so it is unit-testable
// without qa-live's top-level process.exit and provider imports.
// The app has no dollar-denominated run limit: the only enforced budget is
// run.tokenStopAt (see RUN_NUMBER_SPECS). Requiring an unknown key such as
// run.maxCostUsd would be dead code: parseSettings silently ignores it.
import { RUN_NUMBER_SPECS } from "../src/shared/settings.ts";

/** Error message when `run` carries no enforceable token budget, or null when it does. */
export function qaLiveSpendBoundProblem(run: unknown): string | null {
  const stopAt = (typeof run === "object" && run !== null && !Array.isArray(run))
    ? (run as Record<string, unknown>).tokenStopAt
    : undefined;
  const max = RUN_NUMBER_SPECS.tokenStopAt.max;
  if (typeof stopAt !== "number" || !Number.isInteger(stopAt) || stopAt < 1 || stopAt > max)
    return `isolated settings must set run.tokenStopAt to an integer between 1 and ${max} (a positive token budget the engine enforces; 0/absent means off)`;
  return null;
}
