// A subgraph node has no engine support yet: it must fail loudly instead of running as an agent.
import { afterEach, expect, it } from "vitest";
import { agent, deliveryFixture, graphOf } from "../testing/delivery.ts";
import type { GraphNode } from "../../shared/types.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); });

it("fails a subgraph node loudly instead of running it as an agent", async () => {
  const child = graphOf([agent("leaf", "WRITE leaf.txt|leaf; SUBMIT", ["leaf.txt"])]);
  const sub: GraphNode = {
    id: "sub", title: "sub", prompt: "", input: { files: [] }, output: { files: ["leaf.txt"], summary: true },
    kind: "subgraph", subgraph: { graph: child, exits: [{ node: "leaf" }] },
  };
  fixture = deliveryFixture(graphOf([sub]));
  await fixture.open();
  await fixture.start();
  const failed = await fixture.inbox("sub", "raise");
  expect(failed).toMatchObject({ reason: "node-failed", text: expect.stringContaining("subgraph nodes are not supported") });
  expect((await fixture.done()).status).toBe("attention");
});
