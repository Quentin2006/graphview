import { describe, expect, it } from "vitest";
import { estimateTokens, PREFLIGHT_GIT_TIMEOUT_MS, runPreflight, type PreflightDeps, type PreflightModel } from "./preflight.ts";
import type { GitRunner } from "./gitflow.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import { defaultRunSettings } from "../../shared/settings.ts";

const node = (patch: Partial<GraphNode> = {}): GraphNode => ({
  id: "a", title: "A", prompt: "do the thing",
  input: { files: [] }, output: { files: [], summary: true },
  ...patch,
});
const graph = (patch: Partial<Graph> = {}): Graph => ({
  name: "g", goal: "goal", version: 1, defaultModel: "p/m", nodes: [node()], edges: [], ...patch,
});

const ok = (stdout = "") => ({ ok: true, code: 0, stdout, stderr: "" });
const bad = (stderr = "nope") => ({ ok: false, code: 1, stdout: "", stderr });

/** Scripted git: clean tree, no MERGE_HEAD, no upstream, unless overridden. */
function fakeGit(over: { dirty?: boolean; merge?: boolean; upstream?: string; counts?: string; inside?: boolean; head?: boolean; statusFail?: string; countsFail?: string } = {}): GitRunner {
  return async (args) => {
    const key = args.join(" ");
    if (key.startsWith("rev-parse --is-inside-work-tree")) return over.inside === false ? bad() : ok("true\n");
    if (key.includes("HEAD^{commit}")) return over.head === false ? bad("unknown revision") : ok("abc123\n");
    if (key.startsWith("status")) return over.statusFail !== undefined ? bad(over.statusFail) : ok(over.dirty ? " M file.ts\n?? new.txt\n" : "");
    if (key.startsWith("rev-parse --git-dir")) return ok(".git\n");
    if (key.includes("MERGE_HEAD")) return over.merge ? ok("abc123\n") : bad();
    if (key.includes("@{upstream}") && key.startsWith("rev-parse")) return over.upstream === undefined ? bad() : ok(`${over.upstream}\n`);
    if (key.startsWith("rev-list")) return over.countsFail !== undefined ? bad(over.countsFail) : ok(over.counts ?? "0\t0\n");
    return bad(`unexpected git args: ${key}`);
  };
}

const goodModel: PreflightModel = { provider: "p", id: "m", type: "chat", contextWindow: 128_000 };

function deps(patch: Partial<PreflightDeps> = {}): PreflightDeps {
  return {
    graph: graph(),
    projectDir: "/home/user/proj",
    git: fakeGit(),
    detectContainer: async () => ({ available: true, runtime: "podman" }),
    models: { getAvailable: async () => [goodModel] },
    resolvedDefaultModel: "p/m",
    runSettings: defaultRunSettings(),
    access: () => true,
    pathExists: () => false,
    ...patch,
  };
}

const byId = (r: Awaited<ReturnType<typeof runPreflight>>, id: string) => r.items.find((i) => i.id === id);

describe("runPreflight: git checks", () => {
  it("passes a clean tree with no merge and no upstream", async () => {
    const r = await runPreflight(deps());
    expect(byId(r, "git-dirty")).toMatchObject({ status: "pass" });
    expect(byId(r, "git-merge")).toMatchObject({ status: "pass" });
    expect(byId(r, "git-diverged")?.detail).toContain("no upstream");
    expect(r.ok).toBe(true);
  });

  it("warns on a dirty working tree", async () => {
    const r = await runPreflight(deps({ git: fakeGit({ dirty: true }) }));
    expect(byId(r, "git-dirty")).toMatchObject({ status: "warn" });
    expect(byId(r, "git-dirty")!.fix).toContain("Commit or stash");
    expect(r.ok).toBe(true); // warn-only still ok
  });

  it("warns (never 'clean') when git status fails, e.g. on timeout", async () => {
    const r = await runPreflight(deps({ git: fakeGit({ statusFail: "timed out after 5000ms" }) }));
    expect(byId(r, "git-dirty")).toMatchObject({ status: "warn", detail: expect.stringContaining("timed out") });
    expect(byId(r, "git-dirty")?.detail).not.toBe("clean");
  });

  it("bounds every git probe with the short preflight timeout", async () => {
    const seen: Array<number | undefined> = [];
    const inner = fakeGit();
    const git: GitRunner = (args, cwd, env, opts) => { seen.push(opts?.timeoutMs); return inner(args, cwd, env, opts); };
    await runPreflight(deps({ git }));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((t) => t === PREFLIGHT_GIT_TIMEOUT_MS)).toBe(true);
    expect(PREFLIGHT_GIT_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it("does not count Graphview's own .graph state as a dirty working tree", async () => {
    const seen: string[][] = [];
    const inner = fakeGit();
    const git: GitRunner = (args, cwd, env, opts) => { seen.push([...args]); return inner(args, cwd, env, opts); };
    await runPreflight(deps({ git }));
    const statusArgs = seen.find((a) => a[0] === "status")!;
    expect(statusArgs).toContain(":(exclude,top).graph");
  });

  it("fails when MERGE_HEAD is present, with a one-line fix", async () => {
    const r = await runPreflight(deps({ git: fakeGit({ merge: true }) }));
    expect(byId(r, "git-merge")).toMatchObject({ status: "fail" });
    expect(byId(r, "git-merge")!.fix).toContain("git merge --abort");
    expect(r.ok).toBe(false);
  });

  it("fails while a rebase is in progress", async () => {
    const r = await runPreflight(deps({ pathExists: (p) => p.endsWith("rebase-merge") }));
    expect(byId(r, "git-merge")).toMatchObject({ status: "fail", detail: expect.stringContaining("rebase") });
  });

  it("warns when the branch diverged from upstream, passes when only ahead or behind", async () => {
    const diverged = await runPreflight(deps({ git: fakeGit({ upstream: "origin/main", counts: "2\t3\n" }) }));
    expect(byId(diverged, "git-diverged")).toMatchObject({ status: "warn" });
    expect(byId(diverged, "git-diverged")!.detail).toContain("2 ahead, 3 behind");

    const ahead = await runPreflight(deps({ git: fakeGit({ upstream: "origin/main", counts: "2\t0\n" }) }));
    expect(byId(ahead, "git-diverged")).toMatchObject({ status: "pass", detail: expect.stringContaining("2 commit(s) ahead") });
    expect(byId(ahead, "git-diverged")?.detail).not.toContain("in sync");

    const behind = await runPreflight(deps({ git: fakeGit({ upstream: "origin/main", counts: "0\t3\n" }) }));
    expect(byId(behind, "git-diverged")).toMatchObject({ status: "pass", detail: expect.stringContaining("3 commit(s) behind") });
  });

  it("warns when the upstream counts cannot be read (never 'in sync')", async () => {
    const r = await runPreflight(deps({ git: fakeGit({ upstream: "origin/main", countsFail: "no such ref" }) }));
    expect(byId(r, "git-diverged")).toMatchObject({ status: "warn", detail: expect.stringContaining("could not read upstream state") });
  });

  it("fails outside a repository (a production start cannot run without git), with the git init fix", async () => {
    const r = await runPreflight(deps({ git: fakeGit({ inside: false }) }));
    expect(byId(r, "git")).toMatchObject({ status: "fail" });
    expect(byId(r, "git")!.fix).toContain("git init");
    expect(byId(r, "git-dirty")).toBeUndefined();
    expect(r.ok).toBe(false);
  });

  it("fails when HEAD does not resolve (a repo with no commits cannot start)", async () => {
    const r = await runPreflight(deps({ git: fakeGit({ head: false }) }));
    expect(byId(r, "git")).toMatchObject({ status: "fail", detail: expect.stringContaining("no commits") });
    expect(byId(r, "git")!.fix).toContain("commit");
    expect(r.ok).toBe(false);
  });
});

describe("runPreflight: container runtime", () => {
  it("passes when a runtime is available and a node needs one", async () => {
    const r = await runPreflight(deps());
    expect(byId(r, "container")).toMatchObject({ status: "pass", detail: expect.stringContaining("podman") });
  });

  it("fails with an install fix when no runtime is available", async () => {
    const r = await runPreflight(deps({ detectContainer: async () => ({ available: false, error: "podman: not found" }) }));
    expect(byId(r, "container")).toMatchObject({ status: "fail" });
    expect(byId(r, "container")!.fix).toContain("podman");
    expect(r.ok).toBe(false);
  });

  it("warns (does not hang) when the container probe times out", async () => {
    const r = await runPreflight(deps({
      timeoutMs: 20,
      detectContainer: () => new Promise(() => {}),
    }));
    expect(byId(r, "container")).toMatchObject({ status: "warn", detail: expect.stringContaining("timed out") });
    expect(r.ok).toBe(true);
  });

  it("does not probe the runtime when every node is host-isolated", async () => {
    let probed = false;
    const r = await runPreflight(deps({
      graph: graph({ nodes: [node({ isolation: "host" })] }),
      detectContainer: async () => { probed = true; return { available: false }; },
    }));
    expect(probed).toBe(false);
    expect(byId(r, "container")).toMatchObject({ status: "pass" });
  });
});

describe("runPreflight: mounts", () => {
  const withMount = graph({ nodes: [node({ mounts: [{ path: "/home/user/data", mode: "ro", why: "needs the data files" }] })] });

  it("passes when the mount exists and is readable", async () => {
    const r = await runPreflight(deps({ graph: withMount }));
    expect(byId(r, "mounts")).toMatchObject({ status: "pass" });
  });

  it("fails when the mount path is not readable", async () => {
    const r = await runPreflight(deps({ graph: withMount, access: () => false }));
    expect(byId(r, "mounts")).toMatchObject({ status: "fail" });
    expect(byId(r, "mounts")!.detail).toContain("/home/user/data");
  });

  it("fails for a protected mount path even if readable", async () => {
    const g = graph({ nodes: [node({ mounts: [{ path: "/etc", mode: "ro", why: "needs the config files" }] })] });
    const r = await runPreflight(deps({ graph: g }));
    expect(byId(r, "mounts")).toMatchObject({ status: "fail" });
  });

  it("passes with no mounts", async () => {
    const r = await runPreflight(deps());
    expect(byId(r, "mounts")).toMatchObject({ status: "pass", detail: expect.stringContaining("no extra mounts") });
  });

  it("passes the same path mounted ro in one lane and rw in another (per-lane authorisation)", async () => {
    // No edges: a and b are separate lanes, so the engine never unions ro+rw into one set.
    const g = graph({
      nodes: [
        node({ mounts: [{ path: "/home/user/data", mode: "ro", why: "read it" }] }),
        node({ id: "b", mounts: [{ path: "/home/user/data", mode: "rw", why: "write it" }] }),
      ],
    });
    const r = await runPreflight(deps({ graph: g }));
    expect(byId(r, "mounts")).toMatchObject({ status: "pass" });
  });

  it("fails a relative or .. mount the engine would refuse at start, even if it resolves readably", async () => {
    for (const path of ["data", "/home/user/../etc/data"]) {
      const g = graph({ nodes: [node({ mounts: [{ path, mode: "ro", why: "needs it" }] })] });
      const r = await runPreflight(deps({ graph: g }));
      expect(byId(r, "mounts")?.status).toBe("fail");
      expect(r.ok).toBe(false);
    }
  });
});

describe("runPreflight: budget", () => {
  it("passes (unlimited) when no budget is configured", async () => {
    const r = await runPreflight(deps());
    expect(byId(r, "budget")).toMatchObject({ status: "pass", detail: expect.stringContaining("no token budget") });
  });

  it("warns when the estimate exceeds the stop budget, passes within it", async () => {
    const over = await runPreflight(deps({ runSettings: { ...defaultRunSettings(), tokenStopAt: 1_000 } }));
    expect(byId(over, "budget")).toMatchObject({ status: "warn" });
    expect(byId(over, "budget")!.fix).toContain("Settings → Run limits");

    const within = await runPreflight(deps({ runSettings: { ...defaultRunSettings(), tokenStopAt: 10_000_000 } }));
    expect(byId(within, "budget")).toMatchObject({ status: "pass" });
  });

  it("estimateTokens counts model nodes only", () => {
    const g = graph({ nodes: [node(), node({ id: "m", kind: "milestone", prompt: "" })] });
    expect(estimateTokens(g)).toBeGreaterThan(8_000);
    expect(estimateTokens(graph({ nodes: [node({ kind: "milestone", prompt: "" })] }))).toBe(0);
  });
});

describe("runPreflight: models", () => {
  it("passes an available model that fits the largest prompt", async () => {
    const r = await runPreflight(deps());
    expect(byId(r, "model:p/m")).toMatchObject({ status: "pass" });
  });

  it("fails a model that is not available", async () => {
    const r = await runPreflight(deps({ models: { getAvailable: async () => [] } }));
    expect(byId(r, "model:p/m")).toMatchObject({ status: "fail" });
    expect(r.ok).toBe(false);
  });

  it("fails when no model is connected at all", async () => {
    const r = await runPreflight(deps({
      graph: graph({ defaultModel: undefined }),
      resolvedDefaultModel: null,
      models: { getAvailable: async () => [] },
    }));
    expect(byId(r, "models")).toMatchObject({ status: "fail" });
  });

  it("fails a context window smaller than the largest prompt needs", async () => {
    const small: PreflightModel = { provider: "p", id: "m", type: "chat", contextWindow: 100 };
    const r = await runPreflight(deps({ models: { getAvailable: async () => [small] } }));
    expect(byId(r, "model:p/m")).toMatchObject({ status: "fail", detail: expect.stringContaining("context window") });
  });

  it("fails a non-chat model and a model that refuses tool calls", async () => {
    const image: PreflightModel = { provider: "p", id: "m", type: "image", contextWindow: 128_000 };
    expect(byId(await runPreflight(deps({ models: { getAvailable: async () => [image] } })), "model:p/m")?.status).toBe("fail");

    const noTools: PreflightModel = { ...goodModel, supportsTools: false };
    expect(byId(await runPreflight(deps({ models: { getAvailable: async () => [noTools] } })), "model:p/m")?.detail).toContain("tool calls");
  });

  it("warns (does not fabricate 'no models') when the registry probe throws", async () => {
    const r = await runPreflight(deps({ models: { getAvailable: async () => { throw new Error("provider unreachable"); } } }));
    expect(byId(r, "models")).toMatchObject({ status: "warn", detail: expect.stringContaining("model availability check failed") });
    expect(byId(r, "models")?.detail).toContain("provider unreachable");
    expect(byId(r, "model:p/m")).toBeUndefined();
    expect(r.ok).toBe(true);
  });

  it("passes (does not block) when there is no model registry to check against", async () => {
    const r = await runPreflight(deps({ models: undefined }));
    expect(byId(r, "models")).toMatchObject({ status: "pass", detail: expect.stringContaining("not checked") });
    expect(r.ok).toBe(true);
  });

  it("fails a graph with no model at all even without a registry (real-app wiring)", async () => {
    const r = await runPreflight(deps({
      graph: graph({ defaultModel: undefined }),
      resolvedDefaultModel: null,
      models: undefined,
    }));
    expect(byId(r, "models")).toMatchObject({ status: "fail", detail: expect.stringContaining("no model connected") });
    expect(r.ok).toBe(false);
  });

  it("passes when no node needs a model", async () => {
    const r = await runPreflight(deps({
      graph: graph({ defaultModel: undefined, nodes: [node({ kind: "milestone", prompt: "" })] }),
      resolvedDefaultModel: null,
      models: undefined,
    }));
    expect(byId(r, "models")).toMatchObject({ status: "pass" });
    expect(r.ok).toBe(true);
  });
});
