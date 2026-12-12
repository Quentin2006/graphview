import { describe, expect, it } from "vitest";
import { buildDigest } from "./digest.ts";
import type { LiveRunState } from "./runstate.ts";

const live = (overrides: Partial<LiveRunState>): LiveRunState => ({ status: "done", nodes: {}, inbox: [], ...overrides });

describe("buildDigest", () => {
  it("summarizes windowed node results, completed runs, merges, milestones, and open questions", () => {
    const from = "2026-12-11T08:00:00.000Z";
    const to = "2026-12-11T09:00:00.000Z";
    const events = buildDigest([{ projectId: "id-alpha", project: "alpha", graph: "release", live: live({
      startedAt: to,
      finishedAt: to,
      nodes: {
        build: { status: "done", kind: "agent", conversationId: null, finishedAt: to, mergedBranches: ["a"] },
        review: { status: "done", kind: "milestone", conversationId: null, finishedAt: to },
        lint: { status: "failed", conversationId: null, finishedAt: from },
        old: { status: "done", conversationId: null, finishedAt: "2026-12-11T07:59:59.000Z" },
      },
      inbox: [{ id: "q1", kind: "question", node: "build", conversationId: 1, taskId: 2, text: "Approve deploy?" }],
    }) }], new Date(from), new Date(to));
    expect(events.map((event) => event.kind)).toEqual(["node-failed", "node-finished", "merge", "question", "milestone", "run-completed"]);
    expect(events.find((event) => event.kind === "question")?.title).toContain("Approve deploy?");
    // Event ids carry the project id, not the (possibly colliding) project name.
    expect(events.every((event) => event.id.startsWith("id-alpha/"))).toBe(true);
    expect(events.find((event) => event.kind === "question")?.project).toBe("alpha");
  });

  it("keeps event ids distinct for two projects with the same name", () => {
    const run = { project: "same-name", graph: "g", live: live({ status: "done", finishedAt: "2026-12-11T08:30:00Z", nodes: {}, inbox: [] }) };
    const events = buildDigest([
      { projectId: "id-one", ...run },
      { projectId: "id-two", ...run },
    ], new Date("2026-12-11T08:00:00Z"), new Date("2026-12-11T09:00:00Z"));
    expect(events.map((e) => e.id)).toEqual([
      "id-one/g/run/2026-12-11T08:30:00Z",
      "id-two/g/run/2026-12-11T08:30:00Z",
    ]);
  });

  it("returns no events for a run outside the requested window", () => {
    expect(buildDigest([{ projectId: "id-p", project: "p", graph: "g", live: live({
      status: "done", finishedAt: "2026-12-11T10:00:00Z", nodes: {}, inbox: [],
    }) }], new Date("2026-12-11T08:00:00Z"), new Date("2026-12-11T09:00:00Z"))).toEqual([]);
  });

  it("excludes open questions when the run started outside the requested window", () => {
    const events = buildDigest([{ projectId: "id-p", project: "p", graph: "g", live: live({
      startedAt: "2026-12-11T10:00:00Z",
      inbox: [{ id: "q", kind: "question", node: "build", conversationId: 1, taskId: 2, text: "Later?" }],
    }) }], new Date("2026-12-11T08:00:00Z"), new Date("2026-12-11T09:00:00Z"));
    expect(events).toEqual([]);
  });
});
