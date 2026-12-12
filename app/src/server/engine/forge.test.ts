import { describe, expect, it } from "vitest";
import type { GitResult, GitRunner } from "./gitflow.ts";
import { createGiteaBackend } from "./forge-gitea.ts";
import { createGitLabBackend } from "./forge-gitlab.ts";
import {
  createGitHubBackend,
  detectForge,
  forgeRequest,
  parseForgeOrigin,
  type ForgeFetch,
  type ForgeKind,
} from "./forge.ts";
import type { GhResult, GhRunner } from "./github.ts";

const HOST = "/tmp/host-repo";
const SHA = "a".repeat(40);

type Call = { url: string; init: RequestInit };
type FakeResponse = { status?: number; body?: string };

function fakeFetch(handler: (call: Call) => FakeResponse): { fetch: ForgeFetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    const response = handler(call);
    return new Response(response.body ?? "", {
      status: response.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: impl as ForgeFetch, calls };
}

function sequence(...responses: FakeResponse[]): () => FakeResponse {
  let index = 0;
  return () => responses[Math.min(index++, responses.length - 1)] ?? { body: "" };
}

function remoteGit(url: string | null): GitRunner {
  return async (args) => {
    if (args[0] === "remote" && args[1] === "get-url") {
      return url
        ? { ok: true, code: 0, stdout: `${url}\n`, stderr: "" } as GitResult
        : { ok: false, code: 1, stdout: "", stderr: "No such remote 'origin'" } as GitResult;
    }
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
}

function ghAuth(ok: boolean): GhRunner {
  return async (argv) => {
    if (argv.join(" ") !== "auth status") throw new Error(`unexpected gh call: ${argv.join(" ")}`);
    return { ok, code: ok ? 0 : 1, stdout: "", stderr: ok ? "" : "not logged in" } as GhResult;
  };
}

function tokenMap(map: Record<string, string>) {
  return async (kind: ForgeKind, authority: string) => map[`${kind}@${authority}`];
}

describe("parseForgeOrigin", () => {
  it("keeps every GitLab path segment as the project", () => {
    expect(parseForgeOrigin("git@gitlab.com:group/sub/repo.git", "gitlab")).toEqual({
      kind: "gitlab", authority: "gitlab.com", webBase: "https://gitlab.com",
      apiBase: "https://gitlab.com/api/v4", project: "group/sub/repo",
    });
    expect(parseForgeOrigin("https://user:secret@gitlab.com/group/sub/repo/", "gitlab")?.project).toBe("group/sub/repo");
  });

  it("keeps a Gitea subpath but only owner/repo as the project, dropping the SSH port", () => {
    expect(parseForgeOrigin("ssh://git@gitea.example.com:2222/gitea/owner/repo.git", "gitea")).toEqual({
      kind: "gitea", authority: "gitea.example.com", webBase: "https://gitea.example.com/gitea",
      apiBase: "https://gitea.example.com/gitea/api/v1", project: "owner/repo",
    });
    // An explicit http(s) remote keeps its port: that one is the API port.
    expect(parseForgeOrigin("http://gitea.example.com:3000/owner/repo.git", "gitea")).toMatchObject({
      authority: "gitea.example.com:3000", apiBase: "http://gitea.example.com:3000/api/v1",
    });
  });

  it("takes owner/repo for GitHub and preserves http", () => {
    expect(parseForgeOrigin("git@github.com:acme/widget.git", "github")).toMatchObject({ authority: "github.com", project: "acme/widget", webBase: "https://github.com" });
    expect(parseForgeOrigin("http://localhost:3000/acme/widget", "github")?.apiBase).toBe("http://localhost:3000");
  });

  it("rejects traversal, encoded separators, bad segments and missing projects", () => {
    for (const url of [
      "https://gitlab.com/group/../repo",
      "https://gitlab.com/group/%2Frepo",
      "https://gitlab.com/group/re po",
      "https://gitlab.com/onlyone",
      "https://gitlab.com/group/",
      "https://gitlab.com/group/repo/.git",
      "/srv/git/widget",
    ]) expect(parseForgeOrigin(url, "gitlab")).toBeNull();
  });
});

describe("detectForge", () => {
  it("local never reads the remote", async () => {
    const git: GitRunner = async () => { throw new Error("should not run"); };
    expect(await detectForge({ hostRepo: HOST, selection: "local", gitRunner: git })).toEqual({ ok: true, backend: null, reason: "prBackend is local" });
  });

  it("auto uses GitHub only when gh is authenticated", async () => {
    const origin = "git@github.com:acme/widget.git";
    const ok = await detectForge({ hostRepo: HOST, selection: "auto", gitRunner: remoteGit(origin), ghRunner: ghAuth(true) });
    expect(ok).toMatchObject({ ok: true, backend: { kind: "github", origin: { project: "acme/widget" } } });
    const failed = await detectForge({ hostRepo: HOST, selection: "auto", gitRunner: remoteGit(origin), ghRunner: ghAuth(false) });
    expect(failed).toMatchObject({ ok: true, backend: null, reason: expect.stringMatching(/not logged in/) });
  });

  it("auto uses a known GitLab host only with a token and never probes an unknown host", async () => {
    const origin = "https://gitlab.com/group/repo.git";
    const without = await detectForge({ hostRepo: HOST, selection: "auto", gitRunner: remoteGit(origin), tokenProvider: tokenMap({}) });
    expect(without).toMatchObject({ ok: true, backend: null });
    const withToken = await detectForge({
      hostRepo: HOST, selection: "auto", gitRunner: remoteGit(origin),
      tokenProvider: tokenMap({ "gitlab@gitlab.com": "tok" }),
    });
    expect(withToken).toMatchObject({ ok: true, backend: { kind: "gitlab" } });
  });

  it("auto picks the single saved token for an unknown host", async () => {
    const origin = "https://forge.internal:8443/owner/repo.git";
    const single = await detectForge({
      hostRepo: HOST, selection: "auto", gitRunner: remoteGit(origin),
      tokenProvider: tokenMap({ "gitea@forge.internal:8443": "tok" }),
    });
    expect(single).toMatchObject({ ok: true, backend: { kind: "gitea", origin: { authority: "forge.internal:8443" } } });
    const ambiguous = await detectForge({
      hostRepo: HOST, selection: "auto", gitRunner: remoteGit(origin),
      tokenProvider: tokenMap({ "gitea@forge.internal:8443": "tok", "gitlab@forge.internal:8443": "tok2" }),
    });
    expect(ambiguous).toMatchObject({ ok: true, backend: null });
  });

  it("an explicit forge fails closed on a bad origin, missing token or rejected token", async () => {
    const badOrigin = await detectForge({ hostRepo: HOST, selection: "gitlab", gitRunner: remoteGit("https://github.com/onlyone") });
    expect(badOrigin).toMatchObject({ ok: false, error: expect.stringMatching(/not a gitlab repository/) });

    const noToken = await detectForge({ hostRepo: HOST, selection: "gitlab", gitRunner: remoteGit("git@gitlab.com:group/repo.git"), tokenProvider: tokenMap({}) });
    expect(noToken).toMatchObject({ ok: false, error: expect.stringMatching(/no gitlab token/) });

    const rejected = await detectForge({
      hostRepo: HOST, selection: "gitlab", gitRunner: remoteGit("git@gitlab.com:group/repo.git"),
      tokenProvider: tokenMap({ "gitlab@gitlab.com": "expired" }),
      checkToken: async () => ({ ok: false, error: "401 Unauthorized" }),
    });
    expect(rejected).toEqual({ ok: false, error: "401 Unauthorized" });
  });

  it("explicit github fails when gh auth fails", async () => {
    const result = await detectForge({ hostRepo: HOST, selection: "github", gitRunner: remoteGit("git@github.com:acme/widget.git"), ghRunner: ghAuth(false) });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/not logged in/) });
  });
});

describe("forgeRequest", () => {
  it("sends the token only in a header and never in the URL or body", async () => {
    const fake = fakeFetch(() => ({ body: '{"ok":true}' }));
    const result = await forgeRequest({
      fetch: fake.fetch,
      url: "https://gitlab.example.com/api/v4/projects/group%2Frepo/merge_requests",
      token: "s3cret",
      body: { title: "t" },
    });
    expect(result).toEqual({ ok: true, status: 200, text: '{"ok":true}' });
    const call = fake.calls[0]!;
    expect(call.url).not.toContain("s3cret");
    expect(String(call.init.body)).not.toContain("s3cret");
    expect(call.init.headers).toEqual({ accept: "application/json", "content-type": "application/json", "private-token": "s3cret" });
    expect(call.init.redirect).toBe("manual");
  });

  it("uses a bearer header when asked", async () => {
    const fake = fakeFetch(() => ({ body: "{}" }));
    await forgeRequest({ fetch: fake.fetch, url: "https://gitea.example.com/api/v1/user", token: "t", tokenHeader: "bearer" });
    expect(fake.calls[0]!.init.headers).toEqual({ accept: "application/json", authorization: "Bearer t" });
  });

  it("does not follow redirects", async () => {
    const fake = fakeFetch(() => ({ status: 302, body: "" }));
    const result = await forgeRequest({ fetch: fake.fetch, url: "https://forge.example.com/x", token: "t" });
    expect(result).toMatchObject({ ok: false, status: 302, error: expect.stringMatching(/redirect/) });
  });

  it("classifies auth failures and scrubs the token from the error", async () => {
    const fake = fakeFetch(() => ({ status: 401, body: "bad token s3cret" }));
    const result = await forgeRequest({ fetch: fake.fetch, url: "https://forge.example.com/x", token: "s3cret" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/rejected the request \(HTTP 401\)/);
      expect(result.error).not.toContain("s3cret");
      expect(result.error).toContain("[redacted]");
    }
  });

  it("classifies 429 and 5xx as retryable", async () => {
    for (const status of [429, 503]) {
      const fake = fakeFetch(() => ({ status, body: "later" }));
      const result = await forgeRequest({ fetch: fake.fetch, url: "https://forge.example.com/x" });
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/unavailable/) });
    }
  });

  it("caps oversized bodies", async () => {
    const fake = fakeFetch(() => ({ body: "123456" }));
    expect(await forgeRequest({ fetch: fake.fetch, url: "https://forge.example.com/x", maxBytes: 5 })).toEqual({ ok: false, error: "forge response is too large" });
  });

  it("stops reading a stream once it exceeds the cap", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls >= 100) controller.close();
        else controller.enqueue(new TextEncoder().encode("123456"));
      },
    });
    const fetch = (async () => new Response(stream)) as ForgeFetch;
    expect(await forgeRequest({ fetch, url: "https://forge.example.com/x", maxBytes: 5 })).toEqual({ ok: false, error: "forge response is too large" });
    // The whole stream would take 100 pulls; the cap must stop it early.
    expect(pulls).toBeLessThan(5);
  });

  it("reports timeouts", async () => {
    const timeoutFetch = (async () => { const err = new Error("aborted"); err.name = "TimeoutError"; throw err; }) as unknown as ForgeFetch;
    const result = await forgeRequest({ fetch: timeoutFetch, url: "https://forge.example.com/x", timeoutMs: 10 });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/timed out after 10ms/) });
  });
});

describe("GitLab backend", () => {
  const origin = parseForgeOrigin("https://gitlab.example.com/group/sub/repo.git", "gitlab")!;
  const mrUrl = `${origin.webBase}/group/sub/repo/-/merge_requests`;

  it("creates an MR with the exact encoded project and fields", async () => {
    const fake = fakeFetch(() => ({ body: JSON.stringify({ iid: 7, web_url: `${mrUrl}/7` }) }));
    const backend = createGitLabBackend({ origin, token: "tok", fetch: fake.fetch });
    expect(await backend.createPr({ base: "gv/demo", head: "gv/demo/n/a", title: "Node A", body: "Summary" })).toEqual({ ok: true, number: 7, url: `${mrUrl}/7` });
    const call = fake.calls[0]!;
    expect(call.url).toBe(`https://gitlab.example.com/api/v4/projects/${encodeURIComponent("group/sub/repo")}/merge_requests`);
    expect(call.init.method).toBe("POST");
    expect(JSON.parse(String(call.init.body))).toEqual({
      source_branch: "gv/demo/n/a", target_branch: "gv/demo", title: "Node A", description: "Summary",
      squash: false, remove_source_branch: false,
    });
    expect((call.init.headers as Record<string, string>)["private-token"]).toBe("tok");
  });

  it("re-finds the open MR after a create conflict", async () => {
    const open = { iid: 9, web_url: `${mrUrl}/9`, state: "opened", sha: SHA, source_branch: "h", target_branch: "b" };
    const fake = fakeFetch(sequence({ status: 409, body: "exists" }, { body: JSON.stringify([open]) }));
    const backend = createGitLabBackend({ origin, token: "tok", fetch: fake.fetch });
    expect(await backend.createPr({ base: "b", head: "h", title: "t", body: "d" })).toEqual({ ok: true, number: 9, url: `${mrUrl}/9` });
    expect(fake.calls).toHaveLength(2);
  });

  it("finds an open MR and prefers an already-merged MR for the exact tip", async () => {
    const merged = { iid: 2, web_url: `${mrUrl}/2`, state: "merged", sha: SHA, source_branch: "h", target_branch: "b", merge_commit_sha: "b".repeat(40) };
    const open = { iid: 3, web_url: `${mrUrl}/3`, state: "opened", sha: "c".repeat(40), source_branch: "h", target_branch: "b" };
    const fake = fakeFetch(() => ({ body: JSON.stringify([open, merged]) }));
    const backend = createGitLabBackend({ origin, token: "tok", fetch: fake.fetch });
    expect(await backend.findPr({ base: "b", head: "h", sha: SHA })).toEqual({
      ok: true, pr: { number: 2, url: `${mrUrl}/2`, state: "MERGED", headRefOid: SHA, mergeCommit: { oid: "b".repeat(40) } },
    });
  });

  it("waits through a checking status, then merges and reads the merge commit", async () => {
    const fake = fakeFetch(sequence(
      { body: JSON.stringify({ iid: 4, state: "opened", sha: SHA, detailed_merge_status: "checking" }) },
      { body: JSON.stringify({ iid: 4, state: "opened", sha: SHA, detailed_merge_status: "mergeable" }) },
      { body: JSON.stringify({ iid: 4, state: "opened", sha: SHA, detailed_merge_status: "mergeable" }) },
      { body: "{}" },
      { body: JSON.stringify({ iid: 4, state: "merged", sha: SHA, merge_commit_sha: "d".repeat(40) }) },
    ));
    const backend = createGitLabBackend({ origin, token: "tok", fetch: fake.fetch, pollMs: 1 });
    expect(await backend.waitMergeable({ number: 4, sha: SHA })).toEqual({ ok: true });
    expect(await backend.mergePr({ number: 4, expectedHead: SHA })).toEqual({ ok: true, sha: "d".repeat(40) });
    expect(fake.calls.map((call) => call.init.method ?? "GET")).toEqual(["GET", "GET", "GET", "PUT", "GET"]);
    expect(JSON.parse(String(fake.calls[3]!.init.body))).toEqual({ sha: SHA, squash: false, should_remove_source_branch: false });
  });

  it("accepts a squash commit sha", async () => {
    const fake = fakeFetch(() => ({ body: JSON.stringify({ iid: 5, state: "merged", sha: SHA, squash_commit_sha: "e".repeat(40) }) }));
    const backend = createGitLabBackend({ origin, token: "tok", fetch: fake.fetch, pollMs: 1 });
    expect(await backend.waitMergeable({ number: 5, sha: SHA })).toEqual({ ok: true, merged: "e".repeat(40) });
  });

  it("fails fast on a conflict", async () => {
    const fake = fakeFetch(() => ({ body: JSON.stringify({ iid: 6, state: "opened", sha: SHA, detailed_merge_status: "conflict" }) }));
    const backend = createGitLabBackend({ origin, token: "tok", fetch: fake.fetch, pollMs: 1 });
    expect(await backend.waitMergeable({ number: 6, sha: SHA })).toMatchObject({ ok: false, error: expect.stringMatching(/not mergeable/) });
    expect(fake.calls).toHaveLength(1);
  });
});

describe("Gitea backend", () => {
  const origin = parseForgeOrigin("https://gitea.example.com/owner/repo.git", "gitea")!;
  const prUrl = `${origin.webBase}/owner/repo/pulls`;

  it("creates a PR with a bearer token", async () => {
    const fake = fakeFetch(() => ({ body: JSON.stringify({ number: 4, html_url: `${prUrl}/4` }) }));
    const backend = createGiteaBackend({ origin, token: "tok", fetch: fake.fetch });
    expect(await backend.createPr({ base: "main", head: "gv/demo/n/a", title: "Node A", body: "Summary" })).toEqual({ ok: true, number: 4, url: `${prUrl}/4` });
    const call = fake.calls[0]!;
    expect(call.url).toBe("https://gitea.example.com/api/v1/repos/owner/repo/pulls");
    expect(JSON.parse(String(call.init.body))).toEqual({ title: "Node A", body: "Summary", head: "gv/demo/n/a", base: "main" });
    expect((call.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it("filters the pull list by base and head refs", async () => {
    const fake = fakeFetch(() => ({ body: JSON.stringify([
      { number: 1, html_url: `${prUrl}/1`, state: "open", head: { sha: SHA, ref: "other" }, base: { ref: "main" } },
      { number: 2, html_url: `${prUrl}/2`, state: "open", head: { sha: SHA, ref: "gv/demo/n/a" }, base: { ref: "gv/demo" } },
    ]) }));
    const backend = createGiteaBackend({ origin, token: "tok", fetch: fake.fetch });
    expect(await backend.findPr({ base: "gv/demo", head: "gv/demo/n/a", sha: SHA })).toEqual({
      ok: true, pr: { number: 2, url: `${prUrl}/2`, state: "OPEN", headRefOid: SHA, mergeCommit: null },
    });
  });

  it("polls after an empty merge response and reads the merge sha", async () => {
    const fake = fakeFetch(sequence(
      { body: JSON.stringify({ number: 8, state: "open", merged: false, mergeable: true, head: { sha: SHA, ref: "h" }, base: { ref: "main" } }) },
      { body: "" },
      { body: JSON.stringify({ number: 8, merged: true, merge_commit_sha: "f".repeat(40), head: { sha: SHA }, base: { ref: "main" } }) },
    ));
    const backend = createGiteaBackend({ origin, token: "tok", fetch: fake.fetch, pollMs: 1 });
    expect(await backend.mergePr({ number: 8, expectedHead: SHA })).toEqual({ ok: true, sha: "f".repeat(40) });
    expect(fake.calls.map((call) => call.init.method ?? "GET")).toEqual(["GET", "POST", "GET"]);
    expect(JSON.parse(String(fake.calls[1]!.init.body))).toEqual({ Do: "merge", delete_branch_after_merge: false });
  });

  it("fails fast on conflicts", async () => {
    const fake = fakeFetch(() => ({ body: JSON.stringify({ number: 9, state: "open", merged: false, mergeable: false, has_conflicts: true, head: { sha: SHA } }) }));
    const backend = createGiteaBackend({ origin, token: "tok", fetch: fake.fetch, pollMs: 1 });
    expect(await backend.waitMergeable({ number: 9, sha: SHA })).toMatchObject({ ok: false, error: expect.stringMatching(/not mergeable/) });
    expect(fake.calls).toHaveLength(1);
  });

  it("recovers the merge commit that introduced this PR's head", async () => {
    const tip = "9".repeat(40);
    const before = "8".repeat(40);
    const gitCalls: string[][] = [];
    const git: GitRunner = async (args) => {
      gitCalls.push(args);
      if (args[0] === "fetch") return { ok: true, code: 0, stdout: "", stderr: "" };
      if (args[0] === "rev-parse") return { ok: true, code: 0, stdout: `${tip}\n`, stderr: "" };
      if (args[0] === "rev-list" && args.includes("--ancestry-path")) return { ok: true, code: 0, stdout: `${tip}\n`, stderr: "" };
      if (args[0] === "rev-list") return { ok: true, code: 0, stdout: `${tip} ${before} ${SHA}\n`, stderr: "" };
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const fake = fakeFetch(() => ({ body: JSON.stringify({ number: 10, merged: true, head: { sha: SHA }, base: { ref: "main" } }) }));
    const backend = createGiteaBackend({ origin, token: "tok", fetch: fake.fetch, hostRepo: HOST, gitRunner: git });
    expect(await backend.waitMergeable({ number: 10, sha: SHA })).toEqual({ ok: true, merged: tip });
    expect(gitCalls).toEqual([
      ["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"],
      ["rev-parse", "refs/remotes/origin/main"],
      ["rev-list", "--ancestry-path", "--merges", "--reverse", `${SHA}..${tip}`],
      ["rev-list", "--parents", "-n", "1", tip],
    ]);
  });

  it("does not recover when the base tip belongs to another PR", async () => {
    const tip = "9".repeat(40);
    const otherHead = "7".repeat(40);
    const git: GitRunner = async (args) => {
      if (args[0] === "fetch") return { ok: true, code: 0, stdout: "", stderr: "" };
      if (args[0] === "rev-parse") return { ok: true, code: 0, stdout: `${tip}\n`, stderr: "" };
      if (args[0] === "rev-list" && args.includes("--ancestry-path")) return { ok: true, code: 0, stdout: `${tip}\n`, stderr: "" };
      if (args[0] === "rev-list") return { ok: true, code: 0, stdout: `${tip} ${"8".repeat(40)} ${otherHead}\n`, stderr: "" };
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const fake = fakeFetch(() => ({ body: JSON.stringify({ number: 11, merged: true, head: { sha: SHA }, base: { ref: "main" } }) }));
    const backend = createGiteaBackend({ origin, token: "tok", fetch: fake.fetch, hostRepo: HOST, gitRunner: git });
    expect(await backend.waitMergeable({ number: 11, sha: SHA })).toMatchObject({ ok: false, error: expect.stringMatching(/without reporting a merge commit/) });
  });

  it("does not recover from a squash merge with no merge commit", async () => {
    const tip = "9".repeat(40);
    const git: GitRunner = async (args) => {
      if (args[0] === "fetch") return { ok: true, code: 0, stdout: "", stderr: "" };
      if (args[0] === "rev-parse") return { ok: true, code: 0, stdout: `${tip}\n`, stderr: "" };
      if (args[0] === "rev-list") return { ok: true, code: 0, stdout: "", stderr: "" };
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const fake = fakeFetch(() => ({ body: JSON.stringify({ number: 12, merged: true, head: { sha: SHA }, base: { ref: "main" } }) }));
    const backend = createGiteaBackend({ origin, token: "tok", fetch: fake.fetch, hostRepo: HOST, gitRunner: git });
    expect(await backend.waitMergeable({ number: 12, sha: SHA })).toMatchObject({ ok: false });
  });

  it("never hands an unsafe forge-supplied base ref to git", async () => {
    const gitCalls: string[][] = [];
    const git: GitRunner = async (args) => {
      gitCalls.push(args);
      throw new Error("git should not run");
    };
    const fake = fakeFetch(() => ({ body: JSON.stringify({ number: 13, merged: true, head: { sha: SHA }, base: { ref: "--upload-pack=evil" } }) }));
    const backend = createGiteaBackend({ origin, token: "tok", fetch: fake.fetch, hostRepo: HOST, gitRunner: git });
    expect(await backend.waitMergeable({ number: 13, sha: SHA })).toMatchObject({ ok: false });
    expect(gitCalls).toEqual([]);
  });
});

describe("GitHub adapter", () => {
  const origin = parseForgeOrigin("git@github.com:acme/widget.git", "github")!;

  it("delegates find and create to the existing gh functions", async () => {
    const calls: string[][] = [];
    const runner: GhRunner = async (argv) => {
      calls.push(argv);
      if (argv[0] === "pr" && argv[1] === "list") {
        return { ok: true, code: 0, stdout: JSON.stringify([{ number: 1, url: "https://github.com/acme/widget/pull/1", state: "OPEN", headRefOid: SHA, mergeCommit: null, isCrossRepository: false }]), stderr: "" };
      }
      if (argv[0] === "pr" && argv[1] === "create") {
        return { ok: true, code: 0, stdout: "https://github.com/acme/widget/pull/2\n", stderr: "" };
      }
      throw new Error(`unexpected gh call: ${argv.join(" ")}`);
    };
    const backend = createGitHubBackend({ origin, hostRepo: HOST, runner });
    expect(await backend.findPr({ base: "b", head: "h", sha: SHA })).toMatchObject({ ok: true, pr: { number: 1 } });
    expect(await backend.createPr({ base: "b", head: "h", title: "t", body: "d" })).toEqual({ ok: true, number: 2, url: "https://github.com/acme/widget/pull/2" });
    expect(calls.map((argv) => argv.slice(0, 2).join(" "))).toEqual(["pr list", "pr create"]);
  });
});
