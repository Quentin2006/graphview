import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Graph, GraphNode } from "../shared/types.ts";
import { projectApi } from "./api.ts";
import { diffGraph } from "../shared/graphdiff.ts";
import { ArchitectPanel, NewGraphPanel, NodePanel, panelStreamUrl } from "./Panels.tsx";
import { FieldList, ProposalDiff } from "./ProposalDiff.tsx";

const node: GraphNode = {
  id: "gate", title: "Check results", kind: "condition", prompt: "Check the work",
  input: { files: [] }, output: { files: [], summary: true },
  condition: { routes: [{ name: "retry", description: "Needs another pass" }, { name: "done", description: "Passed" }] },
};
const graph: Graph = { name: "graph", goal: "goal", version: 1, nodes: [node], edges: [] };
const noop = () => {};
const client = projectApi("test");

describe("node and Architect controls", () => {
  it("renders evidence as unverified when missing, corrupt or carrying failed reports", () => {
    const agent: GraphNode = { id: "build", title: "Build", kind: "agent", prompt: "Build it", input: { files: [] }, output: { files: ["dist.txt"], summary: true } };
    const graphWithAgent: Graph = { ...graph, nodes: [agent] };
    const render = (evidence?: NonNullable<import("../shared/runstate.ts").LiveNode["evidence"]>) => renderToStaticMarkup(createElement(NodePanel, {
      client, graph: graphWithAgent, node: agent, status: "done",
      live: { status: "done", conversationId: null, outputFiles: ["dist.txt"], evidence },
      inbox: [], onAction: noop, onBack: noop,
    }));
    const output = { path: "dist.txt", sha256: "a".repeat(64) };
    expect(render()).toContain("unverified");
    expect(render({ checks: [], outputs: [output], reports: [], verified: true })).toContain("verified</span>");
    expect(render({ checks: [], outputs: [{ ...output, sha256: "not-a-hash" }], reports: [], verified: true })).toContain("unverified");
    const failedReport = render({ checks: [], outputs: [output], reports: [{ path: "r.json", kind: "vitest", tests: 4, passed: 3, failed: 1 }], verified: true });
    expect(failedReport).toContain("unverified");
    expect(failedReport).toContain("1 failed");
  });

  it("shows a running condition agent's conversation and Start fresh control", () => {
    const html = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "running", live: { status: "running", conversationId: 42 },
      inbox: [], onAction: noop, onBack: noop,
    }));
    expect(html).toContain("Condition agent");
    expect(html).toContain("Needs another pass");
    expect(html).toContain("No conversation items yet.");
    expect(html).toContain(">Start fresh</button>");
  });

  it("keeps the condition outcome but removes steering and restart controls in a legacy graph", () => {
    const html = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "running", live: { status: "running", conversationId: 42, route: "retry", routeReason: "Please fix the failing checks." },
      readOnly: true, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(html).toContain("Please fix the failing checks.");
    expect(html).not.toContain("Start fresh");
    expect(html).not.toContain("<textarea");
  });

  it("per-node control: Stop+steer while running, Skip while waiting/held, Resume when stopped, none when done", () => {
    const agent: GraphNode = { id: "build", title: "Build it", prompt: "Build", input: { files: [] }, output: { files: ["out.txt"], summary: true } };
    const g: Graph = { ...graph, nodes: [agent] };
    const render = (status: "running" | "waiting" | "held" | "done", live: unknown, readOnly = false) =>
      renderToStaticMarkup(createElement(NodePanel, { client, graph: g, node: agent, status, live: live as never, readOnly, inbox: [], onAction: noop, onBack: noop }));
    const running = render("running", { status: "running", conversationId: 42 });
    expect(running).toContain(">Stop node</button>");
    expect(running).toContain('aria-label="Steer this node"');
    expect(running).not.toContain(">Skip node</button>");
    const waiting = render("waiting", { status: "waiting", conversationId: 42 });
    expect(waiting).toContain(">Skip node</button>");
    expect(waiting).not.toContain(">Stop node</button>");
    const stopped = render("waiting", { status: "waiting", conversationId: 42, stopped: true, resumable: true });
    expect(stopped).toContain("Stopped");
    expect(stopped).toContain(">Resume node</button>");
    expect(stopped).not.toContain(">Skip node</button>");
    const done = render("done", { status: "done", conversationId: 42, summary: "ok" });
    expect(done).not.toContain(">Stop node</button>");
    expect(done).not.toContain(">Skip node</button>");
    const legacy = render("running", { status: "running", conversationId: 42 }, true);
    expect(legacy).not.toContain(">Stop node</button>");
    expect(legacy).not.toContain("<textarea");
  });

  it("shows the provider cooldown notice for a waiting node blocked by the breaker", () => {
    const html = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "waiting",
      live: { status: "waiting", conversationId: 1, model: "p/model-x" },
      providerCooldowns: { "p/model-x": new Date(Date.now() + 60_000).toISOString() },
      inbox: [], onAction: noop, onBack: noop,
    }));
    expect(html).toContain("p/model-x cooling down");
    expect(html).toContain("this node can start in");
    const noCooldown = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "waiting",
      live: { status: "waiting", conversationId: 1, model: "p/model-x" },
      inbox: [], onAction: noop, onBack: noop,
    }));
    expect(noCooldown).not.toContain("cooling down");
  });

  it("shows the Edit affordance for a waiting node, not when read-only or running", () => {
    const waiting = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "waiting", live: null, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(waiting).toContain(">Edit</button>");
    const readOnlyHtml = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "waiting", live: null, readOnly: true, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(readOnlyHtml).not.toContain(">Edit</button>");
    const running = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "running", live: { status: "running", conversationId: 42 }, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(running).not.toContain(">Edit</button>");
  });

  it("shows Run/Output deep tabs and the not-run-yet line before a node runs", () => {
    const html = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "waiting", live: null, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(html).toContain(">Run</button>");
    expect(html).toContain(">Output</button>");
    expect(html).not.toContain("Transcript");
    expect(html).not.toContain("Runtime");
    expect(html).toContain("agent session and container start when it runs.");
    expect(html).not.toContain("The node has not started yet.");
  });

  it("renders exactly the Run/Output deep tabs in waiting, failed and running states (no second variant)", () => {
    const states = [
      { status: "waiting" as const, live: null },
      { status: "failed" as const, live: { status: "failed" as const, conversationId: 1, failure: "boom" } },
      { status: "running" as const, live: { status: "running" as const, conversationId: 42 } },
      { status: "done" as const, live: { status: "done" as const, conversationId: 1, summary: "ok" } },
    ];
    for (const s of states) {
      const html = renderToStaticMarkup(createElement(NodePanel, {
        client, graph, node, status: s.status, live: s.live, inbox: [], onAction: noop, onBack: noop,
      }));
      expect(html.match(/role="tab"/g) ?? []).toHaveLength(2);
      expect(html.indexOf(">Run</button>")).toBeGreaterThan(-1);
      expect(html.indexOf(">Output</button>")).toBeGreaterThan(html.indexOf(">Run</button>"));
      expect(html).not.toContain(">Transcript<");
      expect(html).not.toContain(">Runtime<");
      expect(html).not.toContain(">Preview</button>");
      expect(html).not.toContain(">Diff</button>");
      expect(html).not.toMatch(/role="tab"[^>]*disabled/);
    }
  });

  it("collapses the header to one meta line, merges Spec, and hides dead Rewind/worktree/attempt furniture", () => {
    const agent: GraphNode = {
      id: "build", title: "Build it", prompt: "Do the work",
      input: { files: ["in.md"] }, output: { files: ["out.md"], summary: true },
    };
    const html = renderToStaticMarkup(createElement(NodePanel, {
      client, graph: { ...graph, nodes: [agent] }, node: agent, status: "waiting",
      live: { status: "waiting" as const, conversationId: 1, attempt: 3, workspaceDir: "/project" }, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(html.match(/class="kindrow"/g) ?? []).toHaveLength(1);
    expect(html).toContain("Agent");
    expect(html).toContain("In container");
    expect(html).toContain("Auto");
    expect(html).not.toContain('class="phmodel"');
    expect(html).not.toContain("kindattempt");
    expect(html).toContain("attempt 3"); // Run-tab status line, not the header
    expect(html).not.toContain("/project"); // no worktree row without a lane
    expect(html).not.toContain("Copy worktree path");
    expect(html).toContain("<summary>Spec</summary>");
    expect(html).toContain("Do the work");
    expect(html).toContain("in.md");
    expect(html).toContain("out.md");
    expect(html).not.toContain("Contracts");
    expect(html).not.toContain("<li>summary</li>");
    expect(html).not.toContain("(none)");
    expect(html).not.toMatch(/goal in/);
    expect(html).not.toContain("Rewind to checkpoint"); // no checkpoint/lane: never dead furniture

    const empty = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "waiting", live: null, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(empty).toContain("No inputs");
    expect(empty).toContain("No outputs");
    expect(empty).not.toContain("Goal and requirements");

    const rewound = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "waiting",
      live: {
        status: "waiting", isolation: "container", lane: "gv-1-gate", attempt: 1, checkpointStartSha: "abc123",
      } as never,
      inbox: [], onAction: noop, onBack: noop,
    }));
    expect(rewound).toContain("Rewind to checkpoint");
  });

  it("shows the compaction count only when something compacted, never \"compacted ×0\"", () => {
    type Compactions = NonNullable<import("../shared/runstate.ts").LiveNode["compactions"]>;
    const render = (compactions: Compactions) => renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "done", live: { status: "done", conversationId: 1, compactions }, inbox: [], onAction: noop, onBack: noop,
    }));
    const base = { at: "2026-01-01T00:00:00.000Z", seq: 1, attempt: 1, tokens: 10, contextWindow: 100 };
    const failed = render([{ ...base, id: "1.1", status: "failed", error: "handoff timed out" }]);
    expect(failed).not.toContain("compacted ×0");
    expect(failed).toContain("1 compaction failed");
    expect(failed).toContain("handoff timed out");
    const mixed = render([
      { ...base, id: "1.1", status: "done", handoffFile: ".graph/graph/handoff/gate.md" },
      { ...base, id: "1.2", status: "failed", error: "handoff timed out" },
    ]);
    expect(mixed).toContain("compacted ×1 (1 failed)");
    expect(mixed).toContain(".graph/graph/handoff/gate.md");
  });

  it("card line carries the only counts (no totals/timestamp), the plan diagram, and an unarmed Discard", () => {
    const proposed: Graph = {
      ...graph, nodes: [{ ...node, mounts: [{ path: "/tmp/x", mode: "rw", why: "needs write access" }] }],
    };
    const html = renderToStaticMarkup(createElement(ArchitectPanel, {
      client, graph, hasArchitect: true, readOnly: true, proposal: { graph: proposed, diff: [], createdAt: "not-a-date" },
      onApprove: async () => {}, onDiscard: async () => {}, onRefresh: noop,
    }));
    expect(html).not.toContain("Invalid Date");
    expect(html).not.toContain("created");
    expect(html).toContain("Proposal v1 — 1 changed</h4>");
    expect(html).not.toContain("1 nodes · 0 edges");
    expect(html).toContain("Proposed plan diagram");
    expect(html).toContain(">Discard</button>");
    expect(html).not.toContain("Click again to discard");
    expect(html).toContain("⚠ 1 host-access warning");
  });

  it("per-node diff panel has no plan diagram or counts, hides Graph without graph/edge changes, and lists added fields plainly", () => {
    const unchanged = renderToStaticMarkup(createElement(ProposalDiff, {
      current: graph, proposalGraph: graph, diff: diffGraph(graph, graph), nodeId: "gate", onBack: noop,
    }));
    expect(unchanged).not.toContain("Proposed plan diagram");
    expect(unchanged).not.toContain("Plan diagram");
    expect(unchanged).not.toContain("pdiff-graph");
    expect(unchanged).not.toContain("pdiff-counts");

    const addedNode: GraphNode = { ...node, id: "new", title: "New node", model: "m1" };
    const proposed: Graph = { ...graph, nodes: [...graph.nodes, addedNode], edges: [{ from: "gate", to: "new", label: "go" }] };
    const html = renderToStaticMarkup(createElement(ProposalDiff, {
      current: graph, proposalGraph: proposed, diff: diffGraph(graph, proposed), nodeId: "new", onBack: noop,
    }));
    expect(html).not.toContain("Proposed plan diagram");
    expect(html).not.toContain("<h4>Title</h4>");
    expect(html).not.toContain("pdiff-value");
    expect(html).toContain("+ m1");
    expect(html).toContain("Edge changes");
    expect(html).toContain("gate→new");
  });

  it("renders a check-only output change and an added node's output check in the diff panel", () => {
    const changed = renderToStaticMarkup(createElement(FieldList, {
      status: "changed",
      changes: [{ field: "output", before: { files: ["a.md"], summary: true }, after: { files: ["a.md"], summary: true, check: "echo ok" } }],
    }));
    expect(changed).toContain("Output check");
    expect(changed).toContain("echo ok");
    const added = renderToStaticMarkup(createElement(FieldList, {
      status: "added",
      changes: [{ field: "output", before: undefined, after: { files: ["b.md"], summary: true, check: "make test" } }],
    }));
    expect(added).toContain("make test");
  });

  it("disables applying a proposal to a legacy graph", () => {
    const html = renderToStaticMarkup(createElement(ArchitectPanel, {
      client, graph, hasArchitect: true, readOnly: true, proposal: { graph, diff: [], createdAt: "2026-01-01" },
      onApprove: async () => {}, onDiscard: async () => {}, onRefresh: noop,
    }));
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Apply<\/button>/);
    expect(html).not.toContain("<textarea");
  });

  it("keeps no duplicate id when the Architect, Node and New graph panels are all mounted", () => {
    // App keeps the Architect and Node panels mounted together (one hidden), so
    // their scrolling regions must not share an id.
    const architect = renderToStaticMarkup(createElement(ArchitectPanel, {
      client, graph, hasArchitect: true, readOnly: true, proposal: null,
      onApprove: async () => {}, onDiscard: async () => {}, onRefresh: noop,
    }));
    const nodePanel = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "waiting", live: null, inbox: [], onAction: noop, onBack: noop,
    }));
    const newGraph = renderToStaticMarkup(createElement(NewGraphPanel, { client, onCreated: noop }));
    for (const html of [architect, nodePanel, newGraph]) {
      expect(html).toContain('class="convo"');
      expect(html).not.toContain('id="convo"');
    }
    const ids = [architect, nodePanel, newGraph].join("").match(/ id="[^"]+"/g) ?? [];
    expect(ids).toHaveLength(new Set(ids).size);
  });

  it("releases the SSE connection of a kept-mounted panel while it is hidden", () => {
    const nodeStream = "http://example.com/api/graphs/g/nodes/n/stream";
    const architectStream = "http://example.com/api/graphs/g/architect/stream";
    expect(panelStreamUrl(nodeStream, true)).toBe("");
    expect(panelStreamUrl(architectStream, true)).toBe("");
    // Visible panels keep their stream, and a panel with no stream stays empty.
    expect(panelStreamUrl(nodeStream, false)).toBe(nodeStream);
    expect(panelStreamUrl(architectStream, false)).toBe(architectStream);
    expect(panelStreamUrl("", false)).toBe("");
  });
});
