// Test-only injectable Podman/git runners. No real container ever starts: the fake
// records every CLI call and applies the effects the engine cares about (run/exec/port).
// Production code never imports this module.
import type { CliResult, CliRunner } from "../engine/podman.ts";
import type { GhRunner, GhResult } from "../engine/github.ts";
import type { GitRunner } from "../engine/gitflow.ts";
import { systemGitRunner } from "../engine/gitflow.ts";

export interface FakePodman {
  runner: CliRunner;
  calls: string[][];
  /** Commands executed via `podman exec` (including the container name). */
  execs: string[][];
  /** Extra stderr returned by the next `podman run` (port collision simulation). */
  failNextRuns: string[];
  containers: Map<string, { image: string; labels: Record<string, string>; stopped?: boolean }>;
}

/** Fake CLI runner: deterministic, scriptable, and fully observable. */
export function fakePodman(opts: {
  /** When true, the first N `run` calls fail with a port-in-use message then succeed. */
  portInUseRuns?: number;
  /** Image-exists result (default true: never build in unit tests). */
  imageExists?: boolean;
  /** Exit code of `exec` commands matching this predicate. */
  execFail?: (cmd: string[]) => boolean;
  /** Simulate a machine with no Podman installed. */
  unavailable?: boolean;
} = {}): FakePodman {
  const calls: string[][] = [];
  const execs: string[][] = [];
  const containers = new Map<string, { image: string; labels: Record<string, string>; stopped?: boolean }>();
  let runsLeft = opts.portInUseRuns ?? 0;
  const runner: CliRunner = async (args) => {
    calls.push([...args]);
    const ok = (stdout = "", stderr = ""): CliResult => ({ ok: true, code: 0, stdout, stderr });
    const bad = (stderr: string, code = 125): CliResult => ({ ok: false, code, stdout: "", stderr });
    // A missing binary fails every invocation, not just `version`.
    if (opts.unavailable) return bad("podman: command not found", 127);
    switch (args[0]) {
      case "version": return opts.unavailable ? bad("podman: command not found", 127) : ok("6.2.1\n");
      case "image": return (opts.imageExists ?? true) ? ok("") : bad("no such image");
      case "build": return ok("");
      case "run": {
        const name = args[args.indexOf("--name") + 1]!;
        if (runsLeft > 0 || fake.failNextRuns.length > 0) {
          if (runsLeft > 0) runsLeft--; else fake.failNextRuns.shift();
          return bad("Error: failed to start container: port is already allocated");
        }
        containers.set(name, {
          image: args.at(-3) ?? "graphview-test",
          labels: Object.fromEntries(args.flatMap((a, i) => a === "--label" ? [args[i + 1]!.split("=")] : [])),
        });
        return ok(name);
      }
      case "container": return containers.has(args[2] ?? "") ? ok() : bad("no such container", 1);
      case "exec": {
        // Like real podman: exec options (-w DIR) come before the container name, the command after it.
        let i = 1;
        while (args[i] === "-w") i += 2;
        if (args[i]?.startsWith("-")) return bad(`fake podman: unexpected exec option ${args[i]} (options must precede the container name)`, 125);
        const name = args[i]!;
        const cmd = args.slice(i + 1);
        if (cmd[0]?.startsWith("-")) return bad(`crun: executable file \`${cmd[0]}\` not found in $PATH`, 127);
        execs.push([name, ...cmd]);
        if (!containers.has(name)) return bad(`no container ${name}`);
        if (containers.get(name)?.stopped) return bad("can only create exec sessions on running containers: container state improper");
        if (opts.execFail?.(cmd)) return bad("exec failed", 1);
        // A test command can produce output via a special marker; otherwise nothing.
        const echoed = cmd.at(-1) ?? "";
        return ok(echoed.startsWith("echo ") ? `${echoed.slice(5)}\n` : "");
      }
      case "inspect": {
        const container = containers.get(args.at(-1)!);
        if (!container) return bad("no such container");
        const status = container.stopped ? "exited" : "running";
        return ok(args[2] === "{{.State.Status}}" ? status : `${JSON.stringify(status)}\n${JSON.stringify(container.image)}\n${JSON.stringify(container.labels)}\n`);
      }
      case "top": return ok("USER PID PPID ARGS\nroot 1 0 sleep infinity\n");
      case "port": return ok("3000/tcp -> 127.0.0.1:49153\n");
      case "start": case "stop": {
        const container = containers.get(args.at(-1)!);
        if (!container) return bad("no such container");
        container.stopped = args[0] === "stop";
        return ok();
      }
      case "rm": containers.delete(args.at(-1)!); return ok();
      case "ps": return ok([...containers].map(([n, c]) => {
        // Report the graph/lane labels the container was started with (graph "g" when unknown).
        const lane = c.labels["graphview.lane"] ? `,graphview.lane=${c.labels["graphview.lane"]}` : "";
        return `${n}\t${c.stopped ? "Exited (143)" : "Up"}\tgraphview.server=${c.labels["graphview.server"] ?? "test"},graphview.graph=${c.labels["graphview.graph"] ?? "g"}${lane}`;
      }).join("\n"));
      default: return ok("");
    }
  };
  const fake: FakePodman = { runner, calls, execs, containers, failNextRuns: [] };
  return fake;
}

/** A fake `gh` CLI: records calls and returns canned PR data. No GitHub access in tests. */
export function fakeGh(overrides: Record<string, string> = {}): { runner: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: GhRunner = async (args) => {
    calls.push([...args]);
    const ok = (stdout = ""): GhResult => ({ ok: true, code: 0, stdout, stderr: "" });
    const bad = (stderr: string): GhResult => ({ ok: false, code: 1, stdout: "", stderr });
    const key = args.slice(0, 2).join(" ");
    if (key === "auth status") return ok("");
    if (key === "pr create") return ok(overrides["pr create"] ?? '{"number":42,"url":"https://github.com/acme/repo/pull/42"}');
    if (key === "pr view") return ok(overrides["pr view"] ?? '{"state":"MERGED","mergedAt":"abc123"}');
    return ok(overrides[key] ?? "");
  };
  return { runner, calls };
}

/** A git runner that delegates to the real git binary but records calls, for tests that use temp repos. */
export function recordingGitRunner(): { runner: GitRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: GitRunner = async (args, cwd, env) => {
    calls.push([...args]);
    return systemGitRunner(args, cwd, env);
  };
  return { runner, calls };
}

/** A fake git runner for tests that want to assert exact calls without a real repo. */
export function fakeGitRunner(responses: Record<string, string> = {}): { runner: GitRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: GitRunner = async (args) => {
    calls.push([...args]);
    const key = args[0];
    const stdout = responses[key] ?? (key === "rev-parse" || key === "status" ? "" : "");
    return { ok: true, code: 0, stdout, stderr: "" };
  };
  return { runner, calls };
}
