// Deterministic faux responders for graph e2e fixtures. Directive actions only write fixed benign
// Markdown, ask a bounded question, choose a fixed route, or submit; no shell/path comes from chat.
import { directiveModels } from "../../src/server/engine/directive-model.ts";
import { nodeModels } from "../../src/server/testing/nodemodels.ts";
import type { Graph } from "../../src/shared/types.ts";
import { VALID_SCENARIOS } from "./graphs.ts";

export interface BuiltModel {
  models: ReturnType<typeof directiveModels>["models"];
  model: { provider: string; modelId: string };
}
export function defaultModelRef(built: BuiltModel): string { return `${built.model.provider}/${built.model.modelId}`; }
const needsNodeResponder = new Set(["qa-retry", "qa-loop", "qa-skip-convergence", "qa-approval-gate", "qa-second-proposal"]);
export function responderFor(scenario: string): BuiltModel { return needsNodeResponder.has(scenario) ? nodeModels() : directiveModels(); }
export const SCENARIO_MODELS: Record<string, BuiltModel> = Object.fromEntries(
  Object.keys(VALID_SCENARIOS).map((scenario) => [scenario, responderFor(scenario)]),
);
export function scenarioModel(scenario: string): BuiltModel { return SCENARIO_MODELS[scenario] ?? responderFor(scenario); }
export function scenarioPlans(scenario: string): string[] {
  const g: Graph | undefined = VALID_SCENARIOS[scenario];
  if (!g) return [];
  return g.nodes.filter((n) => n.prompt.startsWith("DIRECTIVE: ")).map((n) => n.prompt.slice("DIRECTIVE: ".length));
}
