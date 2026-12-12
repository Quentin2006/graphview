// submit_route write site: the stored routeReason is never the raw form (a known secret in the
// reason must not flow on verbatim into handoff text and loop notes).
import { afterEach, describe, expect, it } from "vitest";
import { NodeToolService, type ToolCall } from "./tools-core.ts";
import { forgetSecretValues, rememberSecretValues } from "./secrets.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";

const conditionNode: GraphNode = {
  id: "c", title: "c", kind: "condition",
  condition: { routes: [{ name: "pass", description: "ok" }, { name: "fail", description: "no" }], default: "fail" },
  prompt: "check", input: { files: [] }, output: { files: [], summary: true },
};
const graph: Graph = { name: "g", goal: "route test", version: 1, nodes: [conditionNode], edges: [] };

afterEach(() => forgetSecretValues());

describe("submitRoute", () => {
  it("stores the route reason redacted", async () => {
    const A = "sk-test-EXAMPLE-route-345678";
    rememberSecretValues([A]);
    const rec: any = { conversationId: 7, status: "running", route: null, routeReason: null };
    const doc: any = { nodes: { c: rec } };
    const host: any = {
      readGraph: async () => graph,
      runDoc: async () => doc,
      nodeOf: (_g: Graph, id: string) => graph.nodes.find((n) => n.id === id),
      isSuperseded: () => false,
    };
    const api: any = {
      taskId: 7, conversationId: 7,
      commit: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
    };
    const call: ToolCall = { api, context: {} as never };
    const service = new NodeToolService(host);
    const result = await service.submitRoute(
      { graph: "g", node: "c", seq: 1, workspaceDir: "/tmp", kind: "condition" },
      { route: "pass", reason: `because ${A}` },
      call,
    );
    expect(result).toMatchObject({ text: "Accepted route pass. Stop here." });
    expect(rec.route).toBe("pass");
    expect(rec.routeReason).toBe("because [redacted]");
    expect(rec.routeReason).not.toContain(A);
  });
});
