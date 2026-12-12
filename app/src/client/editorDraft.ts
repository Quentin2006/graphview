// Pure shaping of the node editor's draft and incident edges: no DOM, no storage.
import type { GraphEdge, GraphNode } from "../shared/types.ts";
import { nodeKind } from "../shared/validate.ts";

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An incident edge as the editor will save it: only the fields its source kind allows. A failure edge
 * keeps `on: "failure"` and never a fork or route; a success edge keeps fork (non-condition) or route
 * (condition). Dropping `on` here would silently turn a failure edge into an ordinary dependency.
 */
export function edgeForGraph(e: GraphEdge, src: GraphNode | undefined): GraphEdge {
  const isCond = !!src && nodeKind(src) === "condition";
  const out: GraphEdge = { from: e.from, to: e.to, label: e.label };
  if (e.on === "failure") out.on = "failure";
  else {
    if (e.fork && !isCond) out.fork = true;
    if (isCond && e.route) out.route = e.route;
  }
  return out;
}

/** Shape-check a persisted incident edge list; a missing or non-array value restores the original. */
export function shapeIncident(value: unknown, origIncident: GraphEdge[]): GraphEdge[] {
  if (!Array.isArray(value)) return origIncident;
  return value
    .filter((e): e is Record<string, unknown> => isPlainObj(e) && typeof e.from === "string" && typeof e.to === "string")
    .map((e) => ({
      from: e.from as string, to: e.to as string,
      label: typeof e.label === "string" ? e.label : "",
      ...(e.on === "failure" ? { on: "failure" as const } : {}),
      ...(e.fork === true ? { fork: true } : {}),
      ...(typeof e.route === "string" && e.route ? { route: e.route } : {}),
    }));
}
