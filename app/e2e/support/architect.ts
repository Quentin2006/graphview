import type { Graph } from "../../src/shared/types.ts";
import { VALID_SCENARIOS } from "./graphs.ts";

/** Explicit verbs mirrored by Architect control tools; callers supply their real engine adapter. */
export type ArchitectVerb = "propose" | "pause" | "resume" | "edit" | "restart" | "message" | "release" | "notify" | "propose_skill";
export interface ArchitectCall { verb: ArchitectVerb; args: Record<string, unknown>; reason?: string }
export interface ArchitectResult { ok: boolean; verb: ArchitectVerb; reason?: string; value?: unknown; error?: string }
export interface ArchitectToolPort {
  propose_graph(graph: Graph): Promise<unknown>;
  pause_run(runId: string, reasoning: string): Promise<unknown>;
  resume_run(runId: string, reasoning: string): Promise<unknown>;
  edit_graph(runId: string, graph: Graph, reasoning: string): Promise<unknown>;
  restart_node(runId: string, node: string, reasoning: string): Promise<unknown>;
  message_node(runId: string, node: string, text: string, reasoning: string): Promise<unknown>;
  release_node(runId: string, node: string, reasoning: string): Promise<unknown>;
  notify_user(message: string, reasoning: string): Promise<unknown>;
  propose_skill(skill: string, reasoning: string): Promise<unknown>;
}
export interface ArchitectContext { tools: ArchitectToolPort; runId?: string; liveNodeIds?: ReadonlySet<string> }
const required = (args: Record<string, unknown>, key: string): string => {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing required ${key}`);
  return value;
};
const reasonFor = (call: ArchitectCall) => call.reason?.trim() || `Deterministic ${call.verb} fixture action`;
const activeRun = (context: ArchitectContext) => {
  if (!context.runId) throw new Error("This verb requires an active runId");
  return context.runId;
};

/** Dispatch explicit fixture calls to actual tool adapters; never parses chat or executes shell. */
export async function executeArchitectCall(call: ArchitectCall, context: ArchitectContext): Promise<ArchitectResult> {
  try {
    const { tools } = context;
    const reason = reasonFor(call);
    let value: unknown;
    switch (call.verb) {
      case "propose": {
        const graph = VALID_SCENARIOS[required(call.args, "scenario")];
        if (!graph) throw new Error("Scenario is not a runnable fixture");
        value = await tools.propose_graph(graph); break;
      }
      case "pause": value = await tools.pause_run(activeRun(context), reason); break;
      case "resume": value = await tools.resume_run(activeRun(context), reason); break;
      case "edit": {
        const run = activeRun(context);
        const base = VALID_SCENARIOS[required(call.args, "scenario")];
        if (!base) throw new Error("Scenario is not a runnable fixture");
        const addition = call.args.node;
        if (!addition || typeof addition !== "object" || typeof (addition as { id?: unknown }).id !== "string") throw new Error("edit requires a complete runnable node object");
        const node = addition as Graph["nodes"][number];
        if (base.nodes.some((item) => item.id === node.id)) throw new Error(`Node already exists: ${node.id}`);
        if (context.liveNodeIds?.has(node.id)) throw new Error(`Cannot append a node already live: ${node.id}`);
        const edges = Array.isArray(call.args.edges) ? call.args.edges as Graph["edges"] : [];
        const graph: Graph = { ...base, nodes: [...base.nodes, node], edges: [...base.edges, ...edges] };
        // Deliberately retain the goal; live edit_graph is not a goal-change mechanism.
        value = await tools.edit_graph(run, graph, reason); break;
      }
      case "restart": value = await tools.restart_node(activeRun(context), required(call.args, "nodeId"), reason); break;
      case "message": value = await tools.message_node(activeRun(context), required(call.args, "nodeId"), required(call.args, "message"), reason); break;
      case "release": value = await tools.release_node(activeRun(context), required(call.args, "nodeId"), reason); break;
      case "notify": value = await tools.notify_user(required(call.args, "message"), reason); break;
      case "propose_skill": value = await tools.propose_skill(required(call.args, "skill"), reason); break;
    }
    return { ok: true, verb: call.verb, reason, value };
  } catch (error) {
    return { ok: false, verb: call.verb, reason: reasonFor(call), error: error instanceof Error ? error.message : String(error) };
  }
}

/** Hidden raise wake-up dispatch: the raise is context, not a user command. */
export async function handleRaiseWakeup(context: ArchitectContext, recovery: ArchitectCall): Promise<ArchitectResult> {
  if (!["edit", "restart", "message", "release", "resume"].includes(recovery.verb)) {
    return { ok: false, verb: recovery.verb, error: "Raise recovery must use edit, restart, message, resume, or release" };
  }
  return executeArchitectCall(recovery, context);
}
