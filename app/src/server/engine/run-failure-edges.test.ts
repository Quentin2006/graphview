// End-to-end failure edges and settled collectors in the real scheduler.
import { describe, expect, it } from "vitest";
import { agent, deliveryFixture, graphOf } from "../testing/delivery.ts";
import type { Graph } from "../../shared/types.ts";

describe("failure edges and settled collectors", () => {
  it("runs the failure branch, skips the success branch, and starts a collector after everything settles", async () => {
    const nodes = [
      agent("a", "SUBMIT", ["a.txt"], { model: "nope/nope" }),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
      agent("c", "WRITE c.txt|C; SUBMIT", ["c.txt"]),
      agent("collect", "WRITE collect.txt|collected; SUBMIT", ["collect.txt"], { when: "settled" }),
    ];
    const edges: Graph["edges"] = [
      { from: "a", to: "b", label: "failed", on: "failure" },
      { from: "a", to: "c", label: "ok" },
      { from: "a", to: "collect", label: "outcome", on: "failure" },
      { from: "b", to: "collect", label: "done" },
    ];
    const fx = deliveryFixture(graphOf(nodes, edges));
    try {
      await fx.open();
      await fx.start();
      const v = await fx.done();
      expect(v.nodes.a.status).toBe("failed");
      expect(v.nodes.b.status).toBe("done");
      expect(v.nodes.c.status).toBe("skipped");
      expect(v.nodes.collect.status).toBe("done");
    } finally {
      await fx.dispose();
    }
  }, 90_000);

  it("does not run a failure edge when the parent succeeds", async () => {
    const nodes = [
      agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
      agent("c", "WRITE c.txt|C; SUBMIT", ["c.txt"]),
    ];
    const edges: Graph["edges"] = [
      { from: "a", to: "b", label: "ok" },
      { from: "a", to: "c", label: "failed", on: "failure" },
    ];
    const fx = deliveryFixture(graphOf(nodes, edges));
    try {
      await fx.open();
      await fx.start();
      const v = await fx.done();
      expect(v.status).toBe("done");
      expect(v.nodes.b.status).toBe("done");
      expect(v.nodes.c.status).toBe("skipped");
    } finally {
      await fx.dispose();
    }
  }, 90_000);
});
