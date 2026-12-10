import { describe, expect, it } from "vitest";
import type { NodeMount } from "../shared/types.ts";
import type { GraphPrInfo } from "../shared/runstate.ts";
import {
  browserHostPort, browserUrl, containerShortName, containerTabState, effectiveIsolation, hostPortForContainerPort,
  isolationLabel, listenAddress, mountLabel, portProcess, prHref, prId, PR_STATE_LABEL,
  processCell, processColumns, shortImage, unreachableHint,
  type LaneInspection,
} from "./container.ts";

const inspection = (over: Partial<LaneInspection> = {}): LaneInspection => ({
  name: "gv-abc12345-graph-lane", status: "running", image: "graphview-0123456789abcdef",
  labels: {}, processes: [], listening: [], published: [], ...over,
});

const pr = (over: Partial<GraphPrInfo> = {}): GraphPrInfo => ({
  backend: "local", base: "main", head: "gv/graph/main", headSha: "abc123", state: "open", ...over,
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
    expect(unreachableHint(p)).toContain("Settings → Run");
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

  it("picks the container tab branch from isolation, lane and fetch outcome", () => {
    expect(containerTabState({ isolation: "host", lane: "l1", inspection: inspection() })).toBe("host");
    expect(containerTabState({ isolation: "container", lane: null })).toBe("none");
    expect(containerTabState({ isolation: "container", lane: "l1" })).toBe("loading");
    expect(containerTabState({ isolation: "container", lane: "l1", settled: true, missing: true })).toBe("missing");
    expect(containerTabState({ isolation: "container", lane: "l1", settled: true, error: "Couldn't reach the server" })).toBe("error");
    expect(containerTabState({ isolation: "container", lane: "l1", settled: true, inspection: inspection() })).toBe("up");
    // A valid inspection wins over stale flags so a failed background poll keeps the last good data.
    expect(containerTabState({ isolation: "container", lane: "l1", settled: true, missing: true, error: "x", inspection: inspection() })).toBe("up");
    // An empty/invalid inspection is not "up".
    expect(containerTabState({ isolation: "container", lane: "l1", settled: true, missing: true, inspection: { ...inspection(), name: "" } })).toBe("missing");
  });

  it("resolves the exact published host port for a container port", () => {
    const i = inspection({
      published: [
        { containerPort: 3000, hostPort: null, hostIp: "127.0.0.1" },
        { containerPort: 5173, hostPort: 41001, hostIp: "127.0.0.1" },
      ],
    });
    expect(hostPortForContainerPort(i, 5173)).toBe(41001);
    expect(hostPortForContainerPort(i, 3000)).toBeNull();
    expect(hostPortForContainerPort(i, 9000)).toBeNull();
    expect(hostPortForContainerPort(null, 5173)).toBeNull();
  });

  it("formats PR records", () => {
    expect(prId(pr())).toBe("Local graph PR");
    expect(prId(pr({ backend: "github", number: 42 }))).toBe("#42");
    expect(prHref(pr())).toBeNull();
    expect(prHref(pr({ backend: "github", url: "https://github.com/o/r/pull/42" }))).toBe("https://github.com/o/r/pull/42");
    expect(PR_STATE_LABEL.merged).toBe("Merged");
  });
});
