// End-to-end failure edges and settled collectors in the real scheduler.
import { describe, expect, it } from "vitest";
import { agent, deliveryFixture, graphOf, milestone } from "../testing/delivery.ts";
import { runSettings, setRunSettings } from "./settings.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";

const oneAttempt = () => setRunSettings({ ...runSettings(), maxAttempts: 1 });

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
      // The failure edge handled a's failure: the run completes instead of stopping in attention.
      expect(v.status).toBe("done");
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

  it("fires a failure edge and settles a collector when the agent exhausted its attempts (needs-user)", async () => {
    oneAttempt();
    const nodes = [
      agent("a", "WRITE a.txt|A", ["a.txt"]), // never submits: attempt limit reached
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
      agent("collect", "WRITE collect.txt|collected; SUBMIT", ["collect.txt"], { when: "settled" }),
    ];
    const edges: Graph["edges"] = [
      { from: "a", to: "b", label: "failed", on: "failure" },
      { from: "a", to: "collect", label: "outcome" },
      { from: "b", to: "collect", label: "done" },
    ];
    const fx = deliveryFixture(graphOf(nodes, edges));
    try {
      await fx.open();
      await fx.start();
      const v = await fx.done();
      expect(v.nodes.a.status).toBe("needs-user");
      expect(v.nodes.b.status).toBe("done");
      expect(v.nodes.collect.status).toBe("done");
      expect(v.status).toBe("done");
    } finally {
      await fx.dispose();
    }
  }, 90_000);

  it("lets a handled failure complete the run and unblock a downstream milestone", async () => {
    setRunSettings({ ...runSettings(), maxAttempts: 1, mergeNeedsApproval: false });
    const nodes = [
      agent("a", "WRITE a.txt|A", ["a.txt"]), // fails at the attempt limit
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
      milestone("m"),
    ];
    const edges: Graph["edges"] = [
      { from: "a", to: "b", label: "failed", on: "failure" },
      { from: "b", to: "m", label: "review" },
    ];
    const fx = deliveryFixture(graphOf(nodes, edges));
    try {
      await fx.open();
      await fx.start();
      const v = await fx.done();
      expect(v.nodes.a.status).toBe("needs-user");
      expect(v.nodes.b.status).toBe("done");
      expect(v.nodes.m.status).toBe("done");
      expect(v.status).toBe("done");
    } finally {
      await fx.dispose();
    }
  }, 90_000);

  it("keeps a plain converging node waiting after a failed parent (old-graph behaviour)", async () => {
    oneAttempt();
    const nodes = [
      agent("a", "WRITE a.txt|A", ["a.txt"]), // fails
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
      agent("c", "WRITE c.txt|C; SUBMIT", ["c.txt"]),
    ];
    const edges: Graph["edges"] = [
      { from: "a", to: "c", label: "a" },
      { from: "b", to: "c", label: "b" },
    ];
    const fx = deliveryFixture(graphOf(nodes, edges));
    try {
      await fx.open();
      await fx.start();
      const v = await fx.done();
      expect(v.nodes.a.status).toBe("needs-user");
      expect(v.nodes.b.status).toBe("done");
      expect(v.nodes.c.status).toBe("waiting");
      expect(v.status).toBe("attention");
    } finally {
      await fx.dispose();
    }
  }, 90_000);

  it("keeps a join waiting when a branch fails instead of merging only the surviving branch", async () => {
    oneAttempt();
    const join: GraphNode = { id: "join", title: "join", kind: "join", join: { mode: "merge-all" }, prompt: "", input: { files: [] }, output: { files: [], summary: true } };
    const nodes = [
      agent("source", "WRITE source.txt|S; SUBMIT", ["source.txt"]),
      agent("left", "WRITE left.txt|L", ["left.txt"]), // fails
      agent("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
      join,
    ];
    const edges: Graph["edges"] = [
      { from: "source", to: "left", label: "base", fork: true },
      { from: "source", to: "right", label: "base", fork: true },
      { from: "left", to: "join", label: "left" },
      { from: "right", to: "join", label: "right" },
    ];
    const fx = deliveryFixture(graphOf(nodes, edges));
    try {
      await fx.open();
      await fx.start();
      const v = await fx.done();
      expect(v.nodes.left.status).toBe("needs-user");
      expect(v.nodes.right.status).toBe("done");
      expect(v.nodes.join.status).toBe("waiting");
      expect(v.status).toBe("attention");
    } finally {
      await fx.dispose();
    }
  }, 90_000);

  it("gives the failure handler the failed parent's committed work", async () => {
    oneAttempt();
    const nodes = [
      agent("a", "WRITE a.txt|A", ["a.txt"]), // writes, then fails
      agent("c", "WRITE c.txt|C; SUBMIT", ["c.txt"]), // forces a to diverge into its own lane
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"], { output: { files: ["b.txt"], summary: true, check: "test -f a.txt" } }),
    ];
    const edges: Graph["edges"] = [
      { from: "a", to: "b", label: "failed", on: "failure" },
      { from: "a", to: "c", label: "ok" },
    ];
    const fx = deliveryFixture(graphOf(nodes, edges));
    try {
      await fx.open();
      await fx.start();
      const v = await fx.done();
      expect(v.nodes.a.status).toBe("needs-user");
      expect(v.nodes.c.status).toBe("skipped");
      // The check reads a.txt: it only passes when a's work was committed and merged into b.
      expect(v.nodes.b.status).toBe("done");
    } finally {
      await fx.dispose();
    }
  }, 120_000);

  it("runs a failure edge inside a flattened subgraph", async () => {
    oneAttempt();
    const child: Graph = {
      name: "child", goal: "sub", version: 1,
      nodes: [agent("x", "WRITE x.txt|X", ["x.txt"]), agent("y", "WRITE y.txt|Y; SUBMIT", ["y.txt"])],
      edges: [{ from: "x", to: "y", label: "failed", on: "failure" }],
    };
    const sub: GraphNode = {
      id: "sub", title: "sub", kind: "subgraph", prompt: "", input: { files: [] },
      output: { files: ["y.txt"], summary: true }, subgraph: { graph: child, exits: [{ node: "y" }] },
    };
    const fx = deliveryFixture(graphOf([sub]));
    try {
      await fx.open();
      await fx.start();
      const v = await fx.done();
      expect(v.nodes["sub--x"].status).toBe("needs-user");
      expect(v.nodes["sub--y"].status).toBe("done");
      expect(v.status).toBe("done");
    } finally {
      await fx.dispose();
    }
  }, 90_000);

  it("reopens the failure branch and its collector when a failed source is retried", async () => {
    oneAttempt();
    const nodes = [
      agent("a", "WRITE a.txt|A", ["a.txt"]), // never submits: needs-user
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
      agent("collect", "WRITE collect.txt|collected; SUBMIT", ["collect.txt"], { when: "settled" }),
    ];
    const edges: Graph["edges"] = [
      { from: "a", to: "b", label: "failed", on: "failure" },
      { from: "a", to: "collect", label: "outcome" },
      { from: "b", to: "collect", label: "done" },
    ];
    const fx = deliveryFixture(graphOf(nodes, edges));
    try {
      await fx.open();
      await fx.start();
      const first = await fx.done();
      expect(first.nodes.a.status).toBe("needs-user");
      expect(first.nodes.b.status).toBe("done");
      expect(first.nodes.collect.status).toBe("done");
      const handlerFinished = first.nodes.b.finishedAt;
      const collectFinished = first.nodes.collect.finishedAt;
      expect((await fx.post("/nodes/a/retry")).status).toBe(200);
      const second = await fx.done();
      // The old failure branch and collector were reopened and ran again on the new outcome
      // instead of keeping the stale results of the first failure.
      expect(second.nodes.b.status).toBe("done");
      expect(second.nodes.b.finishedAt).not.toBe(handlerFinished);
      expect(second.nodes.collect.status).toBe("done");
      expect(second.nodes.collect.finishedAt).not.toBe(collectFinished);
    } finally {
      await fx.dispose();
    }
  }, 120_000);

  it("reopens a failure handler's plain descendants and their collector when a failed source is retried", async () => {
    oneAttempt();
    const nodes = [
      agent("a", "WRITE a.txt|A", ["a.txt"]), // never submits: needs-user
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
      agent("c", "WRITE c.txt|C; SUBMIT", ["c.txt"]),
      agent("collect", "WRITE collect.txt|collected; SUBMIT", ["collect.txt"], { when: "settled" }),
    ];
    const edges: Graph["edges"] = [
      { from: "a", to: "b", label: "failed", on: "failure" },
      { from: "b", to: "c", label: "next" },
      { from: "c", to: "collect", label: "done" },
    ];
    const fx = deliveryFixture(graphOf(nodes, edges));
    try {
      await fx.open();
      await fx.start();
      const first = await fx.done();
      expect(first.nodes.a.status).toBe("needs-user");
      expect(first.nodes.b.status).toBe("done");
      expect(first.nodes.c.status).toBe("done");
      expect(first.nodes.collect.status).toBe("done");
      const finished = { b: first.nodes.b.finishedAt, c: first.nodes.c.finishedAt, collect: first.nodes.collect.finishedAt };
      expect((await fx.post("/nodes/a/retry")).status).toBe(200);
      const second = await fx.done();
      // The handler, its plain child and the collector all reran on the new outcome instead of
      // keeping results that describe the first failure.
      expect(second.nodes.b.status).toBe("done");
      expect(second.nodes.b.finishedAt).not.toBe(finished.b);
      expect(second.nodes.c.status).toBe("done");
      expect(second.nodes.c.finishedAt).not.toBe(finished.c);
      expect(second.nodes.collect.status).toBe("done");
      expect(second.nodes.collect.finishedAt).not.toBe(finished.collect);
    } finally {
      await fx.dispose();
    }
  }, 120_000);
});
