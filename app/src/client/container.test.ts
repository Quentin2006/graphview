import { describe, expect, it } from "vitest";
import type { NodeMount } from "../shared/types.ts";
import type { NodePrRecord } from "../shared/runstate.ts";
import {
  browserHostPort, browserUrl, containerShortName, effectiveIsolation, isolationLabel,
  lastRound, listenAddress, mountLabel, portProcess, prHref, prId, PR_STATE_LABEL,
  processCell, processColumns, reviewRoundLabel, shortImage, unreachableHint,
  type LaneInspection,
} from "./container.ts";

const inspection = (over: Partial<LaneInspection> = {}): LaneInspection => ({
  name: "gv-abc12345-graph-lane", status: "running", image: "graphview-0123456789abcdef",
  labels: {}, processes: [], listening: [], published: [], ...over,
});

const pr = (over: Partial<NodePrRecord> = {}): NodePrRecord => ({
  id: "local://graph/node", backend: "local", title: "Node", body: "", base: "gv/graph",
  head: "gv/graph/n/node", diffStat: "", state: "open", rounds: [], ...over,
});

describe("container helpers", () => {
  it("shortens names and images", () => {
    expect(containerShortName("gv-abc12345-graph-lane")).toBe("graph-lane");
    expect(containerShortName("plain")).toBe("plain");
    expect(shortImage("graphview-0123456789abcdef")).toBe("graphview-0123456789abcdef");
    expect(shortImage("localhost/x/graphview-0123456789abcdef1234567890")).toBe("graphview-0123456789abcdef12345…");
  });

  it("builds a loopback iframe URL", () => {
    expect(browserUrl(41234)).toBe("http://127.0.0.1:41234/");
  });

  it("chooses the current host port from the latest inspection, preferring 3000", () => {
    const i = inspection({
      listening: [
        { port: 3000, address: "*", process: "node", reachable: true },
        { port: 5173, address: "*", process: "vite", reachable: true },
        { port: 9000, address: "*", process: "other", reachable: false },
      ],
      published: [
        { containerPort: 5173, hostPort: 41001, hostIp: "127.0.0.1" },
        { containerPort: 3000, hostPort: 41002, hostIp: "127.0.0.1" },
        { containerPort: 9000, hostPort: null, hostIp: "127.0.0.1" },
      ],
    });
    expect(browserHostPort(i)).toBe(41002);
    expect(browserHostPort(i, 5173)).toBe(41001);
    expect(browserHostPort(inspection(), 3000)).toBeNull();
    expect(browserHostPort(null)).toBeNull();
  });

  it("falls back to a reachable listener, then any current published port", () => {
    expect(browserHostPort(inspection({
      listening: [{ port: 8080, address: "*", process: "python", reachable: true }],
      published: [{ containerPort: 8080, hostPort: 49999, hostIp: "127.0.0.1" }],
    }))).toBe(49999);
    expect(browserHostPort(inspection({
      published: [{ containerPort: 4000, hostPort: 45678, hostIp: "127.0.0.1" }],
    }))).toBe(45678);
  });

  it("formats listeners and processes", () => {
    const p = { port: 3000, address: "*", process: "", reachable: false };
    expect(portProcess(p)).toBe("unknown process");
    expect(listenAddress(p)).toBe("*");
    expect(listenAddress({ ...p, address: "127.0.0.1" })).toBe("127.0.0.1");
    expect(unreachableHint(p)).toContain("published ports");
    expect(unreachableHint(p)).toContain("3000");
    expect(processColumns([{ PID: "1", COMMAND: "bash", EXTRA: "x" }]).map((c) => c.key))
      .toEqual(["PID", "COMMAND", "EXTRA"]);
    expect(processCell({ PID: "1" }, "USER")).toBe("");
  });

  it("defaults to container isolation and formats mounts", () => {
    const m: NodeMount = { path: "~/data", mode: "ro", why: "Read the fixture data" };
    expect(effectiveIsolation({})).toBe("container");
    expect(effectiveIsolation({ isolation: "host" })).toBe("host");
    expect(isolationLabel(undefined)).toBe("Container");
    expect(isolationLabel("host")).toBe("Host");
    expect(mountLabel(m)).toBe("~/data (ro) — Read the fixture data");
  });

  it("formats PR records", () => {
    expect(prId(pr())).toBe("graph/node");
    expect(prId(pr({ backend: "github", id: "42" }))).toBe("#42");
    expect(prHref(pr())).toBeNull();
    expect(prHref(pr({ backend: "github", url: "https://github.com/o/r/pull/42" }))).toBe("https://github.com/o/r/pull/42");
    expect(PR_STATE_LABEL.merged).toBe("Merged");
    const round = { round: 2, verdict: "changes" as const, comments: "Add tests" };
    expect(reviewRoundLabel(round)).toBe("Round 2: Changes requested");
    expect(lastRound(pr({ rounds: [round] }))).toEqual(round);
    expect(lastRound(pr())).toBeUndefined();
  });
});
