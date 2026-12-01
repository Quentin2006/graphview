import { describe, expect, it } from "vitest";
import {
  createPr,
  detectGitHub,
  mergePr,
  parseGitHubOrigin,
  postReview,
  pushBranch,
  type GhRunner,
  type GhResult,
} from "./github.ts";
import type { GitRunner } from "./gitflow.ts";

type Call = { argv: string[]; opts: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } };

function fakeGh(responses: Record<string, GhResult | string>): { runner: GhRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: GhRunner = async (argv, opts) => {
    calls.push({ argv, opts });
    const key = argv.slice(0, 2).join(" ");
    const value = responses[key] ?? responses[argv[0] ?? ""];
    if (value === undefined) throw new Error(`unexpected gh call: ${argv.join(" ")}`);
    return typeof value === "string" ? { ok: true, code: 0, stdout: value, stderr: "" } : value;
  };
  return { runner, calls };
}

function fakeGit(remote: string | null): { runner: GitRunner; calls: { args: string[]; cwd: string }[] } {
  const calls: { args: string[]; cwd: string }[] = [];
  const runner: GitRunner = async (args, cwd) => {
    calls.push({ args, cwd });
    if (args[0] === "remote" && args[1] === "get-url") {
      return remote === null
        ? { ok: false, code: 1, stdout: "", stderr: "No such remote 'origin'" }
        : { ok: true, code: 0, stdout: `${remote}\n`, stderr: "" };
    }
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  return { runner, calls };
}

const hostRepo = "/tmp/host-repo";

describe("parseGitHubOrigin", () => {
  it("accepts ssh and https forms, with or without .git", () => {
    expect(parseGitHubOrigin("git@github.com:acme/widget.git")).toEqual({ owner: "acme", repo: "widget" });
    expect(parseGitHubOrigin("https://github.com/acme/widget")).toEqual({ owner: "acme", repo: "widget" });
    expect(parseGitHubOrigin("https://user@github.com/acme/widget.git/")).toEqual({ owner: "acme", repo: "widget" });
  });

  it("rejects non-GitHub remotes", () => {
    expect(parseGitHubOrigin("https://gitlab.com/acme/widget.git")).toBeNull();
    expect(parseGitHubOrigin("/srv/git/widget")).toBeNull();
  });
});

describe("detectGitHub", () => {
  it("local backend never calls gh or git", async () => {
    const gh = fakeGh({});
    const git = fakeGit("git@github.com:acme/widget.git");
    const result = await detectGitHub({ hostRepo, prBackend: "local", runner: gh.runner, gitRunner: git.runner });
    expect(result).toEqual({ ok: true, use: false, reason: "prBackend is local" });
    expect(gh.calls).toHaveLength(0);
    expect(git.calls).toHaveLength(0);
  });

  it("auto uses GitHub when origin is GitHub and gh auth succeeds", async () => {
    const gh = fakeGh({ "auth status": "" });
    const git = fakeGit("git@github.com:acme/widget.git");
    const result = await detectGitHub({ hostRepo, prBackend: "auto", runner: gh.runner, gitRunner: git.runner });
    expect(result).toEqual({ ok: true, use: true, owner: "acme", repo: "widget" });
    expect(gh.calls).toEqual([{ argv: ["auth", "status"], opts: { cwd: hostRepo } }]);
    expect(git.calls[0]?.args).toEqual(["remote", "get-url", "origin"]);
  });

  it("auto falls back to local for a non-GitHub origin without calling gh", async () => {
    const gh = fakeGh({});
    const git = fakeGit("https://gitlab.com/acme/widget.git");
    const result = await detectGitHub({ hostRepo, prBackend: "auto", runner: gh.runner, gitRunner: git.runner });
    expect(result).toEqual({ ok: true, use: false, reason: "origin is not a GitHub repository" });
    expect(gh.calls).toHaveLength(0);
  });

  it("auto falls back to local when gh auth fails", async () => {
    const gh = fakeGh({ "auth status": { ok: false, code: 1, stdout: "", stderr: "not logged in" } });
    const git = fakeGit("https://github.com/acme/widget.git");
    const result = await detectGitHub({ hostRepo, prBackend: "auto", runner: gh.runner, gitRunner: git.runner });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.use).toBe(false);
      expect(result.reason).toMatch(/not logged in/);
    }
  });

  it("explicit github backend errors when the origin is not GitHub", async () => {
    const gh = fakeGh({});
    const git = fakeGit(null);
    const result = await detectGitHub({ hostRepo, prBackend: "github", runner: gh.runner, gitRunner: git.runner });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/not a GitHub/);
  });

  it("explicit github backend errors when gh auth fails", async () => {
    const gh = fakeGh({ "auth status": { ok: false, code: 1, stdout: "", stderr: "no token" } });
    const git = fakeGit("git@github.com:acme/widget.git");
    const result = await detectGitHub({ hostRepo, prBackend: "github", runner: gh.runner, gitRunner: git.runner });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/no token/);
  });
});

describe("pushBranch", () => {
  it("pushes the exact gv ref to origin with the host repo as cwd", async () => {
    const gh = fakeGh({ push: "" });
    const result = await pushBranch({ hostRepo, branch: "gv/demo/n/a", runner: gh.runner });
    expect(result).toEqual({ ok: true });
    expect(gh.calls).toEqual([{
      argv: ["push", "-u", "origin", "refs/heads/gv/demo/n/a:refs/heads/gv/demo/n/a"],
      opts: { cwd: hostRepo },
    }]);
  });

  it("reports gh stderr on failure", async () => {
    const gh = fakeGh({ push: { ok: false, code: 1, stdout: "", stderr: "permission denied" } });
    const result = await pushBranch({ hostRepo, branch: "gv/demo", runner: gh.runner });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/permission denied/);
  });
});

describe("createPr", () => {
  it("creates the PR with all fields and parses number/url", async () => {
    const gh = fakeGh({ "pr create": '{"number":42,"url":"https://github.com/acme/widget/pull/42"}' });
    const result = await createPr({
      hostRepo, base: "gv/demo", head: "gv/demo/n/a", title: "Node A", body: "Summary",
      runner: gh.runner,
    });
    expect(result).toEqual({ ok: true, number: 42, url: "https://github.com/acme/widget/pull/42" });
    expect(gh.calls).toEqual([{
      argv: [
        "pr", "create", "--base", "gv/demo", "--head", "gv/demo/n/a",
        "--title", "Node A", "--body", "Summary", "--json", "number,url",
      ],
      opts: { cwd: hostRepo },
    }]);
  });

  it("reports malformed JSON", async () => {
    const gh = fakeGh({ "pr create": "not json" });
    const result = await createPr({ hostRepo, base: "b", head: "h", title: "t", body: "d", runner: gh.runner });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/cannot parse/);
  });
});

describe("postReview", () => {
  it("posts approvals", async () => {
    const gh = fakeGh({ "pr review": "" });
    expect(await postReview({ hostRepo, number: 7, verdict: "approve", comments: "looks good", runner: gh.runner }))
      .toEqual({ ok: true });
    expect(gh.calls[0]?.argv).toEqual(["pr", "review", "7", "--approve", "--body", "looks good"]);
    expect(gh.calls[0]?.opts.cwd).toBe(hostRepo);
  });

  it("posts change requests", async () => {
    const gh = fakeGh({ "pr review": "" });
    expect(await postReview({ hostRepo, number: 8, verdict: "changes", comments: "fix this", runner: gh.runner }))
      .toEqual({ ok: true });
    expect(gh.calls[0]?.argv).toEqual(["pr", "review", "8", "--request-changes", "--body", "fix this"]);
  });
});

describe("mergePr", () => {
  it("merges with --merge then reads the merged state", async () => {
    const gh = fakeGh({ "pr merge": "", "pr view": '{"state":"MERGED","mergedAt":"abc123"}' });
    const result = await mergePr({ hostRepo, number: 7, runner: gh.runner });
    expect(result).toEqual({ ok: true, sha: "abc123" });
    expect(gh.calls.map((call) => call.argv)).toEqual([
      ["pr", "merge", "7", "--merge"],
      ["pr", "view", "7", "--json", "state,mergedAt"],
    ]);
    expect(gh.calls.every((call) => call.opts.cwd === hostRepo)).toBe(true);
  });

  it("reports failures from either call", async () => {
    const gh = fakeGh({ "pr merge": { ok: false, code: 1, stdout: "", stderr: "not mergeable" } });
    const result = await mergePr({ hostRepo, number: 7, runner: gh.runner });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/not mergeable/);
  });
});
