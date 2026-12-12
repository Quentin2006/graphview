import { test, expect } from "./support/test.ts";
import type { Graph } from "../src/shared/types.ts";

const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

 test.describe("HTTP contracts and ordinary validation", () => {
  test("creates a graph, exposes its proposal, and accepts/discards proposals", async ({ api, createGraph, waitFor }) => {
    const created = await api.request("/api/graphs", json({ name: "http-create", goal: "Build a small useful tool" }));
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ name: "http-create", goal: "Build a small useful tool" });
    expect((await api.json<any>("/api/graphs/http-create")).graph.name).toBe("http-create");

    const name = await createGraph("qa-handoff", "http-proposal");
    const projectId = (await api.json<Array<{id:string}>>("/api/projects"))[0]!.id;
    const discardPath = `/api/projects/${projectId}/graphs/${name}/proposal/discard`;
    // Proposal routes are supported on both the default and project-scoped API.
    const none = await api.request(discardPath, json({}));
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ errors: ["no pending proposal"] });

    const sent = await api.request(`/api/graphs/${name}/architect/messages`, json({ text: "Propose a replacement for discard" }));
    expect(sent.status).toBe(200);
    await waitFor(() => api.json<{ proposal: unknown }>(`/api/graphs/${name}`), (value) => !!value.proposal, "fixture proposal was not generated");

    const discard = await api.request(discardPath, json({}));
    expect(discard.status).toBe(200);
    expect(await discard.json()).toEqual({ ok: true });
    const again = await api.request(discardPath, json({}));
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ errors: ["no pending proposal"] });
  });

  test("run lifecycle endpoints use documented contracts", async ({ api, createGraph, waitFor }) => {
    const name = await createGraph("qa-question", "http-lifecycle");
    const post = (path: string, body?: unknown) => api.request(path, body === undefined ? { method: "POST" } : json(body));
    const live = async () => (await api.json<{ live: any }>(`/api/graphs/${name}`)).live;

    // Start a real run and park it at a durable question so every later call is deterministic.
    const start = await post(`/api/graphs/${name}/run`);
    expect(start.status).toBe(200);
    expect(await start.json()).toEqual({ ok: true });
    await waitFor(live, (value) => value?.inbox?.some((item: any) => item.kind === "question" && !item.resolved), "fixture run did not park at a question");

    const resetWhileRunning = await post(`/api/graphs/${name}/run/reset`, { force: true });
    expect(resetWhileRunning.status).toBe(409);
    expect(await resetWhileRunning.json()).toEqual({ errors: ["cannot reset while the run is still running; pause it first"] });

    const pause = await post(`/api/graphs/${name}/run/pause`);
    expect(pause.status).toBe(200);
    expect(await pause.json()).toEqual({ ok: true });
    expect((await live()).status).toBe("paused");

    const pauseAgain = await post(`/api/graphs/${name}/run/pause`);
    expect(pauseAgain.status).toBe(409);
    expect(await pauseAgain.json()).toEqual({ errors: ["the graph is not running"] });

    const reopenWhilePaused = await post(`/api/graphs/${name}/reopen`);
    expect(reopenWhilePaused.status).toBe(409);
    expect(await reopenWhilePaused.json()).toEqual({ errors: ["the graph is not finished"] });

    const finish = await post(`/api/graphs/${name}/finish`, { force: true });
    expect(finish.status).toBe(200);
    expect(await finish.json()).toMatchObject({ ok: true, previousStatus: "paused" });

    const finishAgain = await post(`/api/graphs/${name}/finish`, { force: true });
    expect(finishAgain.status).toBe(409);
    expect(await finishAgain.json()).toEqual({ errors: ["the graph is already finished"] });

    const reopen = await post(`/api/graphs/${name}/reopen`);
    expect(reopen.status).toBe(200);
    expect(await reopen.json()).toEqual({ ok: true, status: "paused" });
    expect((await live()).status).toBe("paused");

    const reset = await post(`/api/graphs/${name}/run/reset`, { force: true });
    expect(reset.status).toBe(200);
    expect(await reset.json()).toMatchObject({ ok: true, previousStatus: "paused" });
    expect(await live()).toBeNull();

    const resetAgain = await post(`/api/graphs/${name}/run/reset`, { force: true });
    expect(resetAgain.status).toBe(409);
    expect(await resetAgain.json()).toEqual({ errors: [`no such run "${name}"`] });

    const del = await api.request(`/api/graphs/${name}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ ok: true, trashId: expect.any(String) });
  });

  test("run lifecycle endpoints answer 404 for an unknown graph", async ({ api }) => {
    const post = (path: string, body?: unknown) => api.request(path, body === undefined ? { method: "POST" } : json(body));
    for (const path of ["run", "run/pause", "run/reset", "finish", "reopen"]) {
      const response = await post(`/api/graphs/no-such-graph/${path}`, path === "run/reset" || path === "finish" ? { force: true } : undefined);
      expect(response.status, path).toBe(404);
      expect(await response.json(), path).toEqual({ errors: ["no such graph"] });
    }
    const del = await api.request("/api/graphs/no-such-graph", { method: "DELETE" });
    expect(del.status).toBe(404);
    expect(await del.json()).toEqual({ errors: ["no such graph"] });
  });

  test("node answer returns 200 for an open question and a documented 404 otherwise", async ({ api, createGraph, waitFor }) => {
    const name = await createGraph("qa-question", "http-answer");
    expect((await api.request(`/api/graphs/${name}/run`, { method: "POST" })).status).toBe(200);
    const parked = await waitFor(
      async () => (await api.json<{ live: any }>(`/api/graphs/${name}`)).live,
      (value) => value?.inbox?.some((item: any) => item.kind === "question" && !item.resolved),
      "fixture run did not park at a question",
    );
    const question = parked.inbox.find((item: any) => item.kind === "question" && !item.resolved)!;
    expect(question.taskId).toEqual(expect.any(Number));
    const answer = await api.request(`/api/graphs/${name}/nodes/${question.node}/answer`, json({ taskId: question.taskId, text: "blue" }));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ok: true });
    await waitFor(async () => (await api.json<{ live: any }>(`/api/graphs/${name}`)).live?.status, (status) => status === "done", "fixture run did not finish after the answer");

    const missing = await api.request(`/api/graphs/${name}/nodes/alpha/answer`, json({ taskId: 1, text: "Done" }));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ errors: ["no open question for that node and taskId"] });
  });

  test("project scoping separates graph collections and supports node-answer validation", async ({ api, createGraph }) => {
    const projects = await api.json<Array<{id:string}>>("/api/projects");
    const pid = projects[0]!.id;
    const name = await createGraph("qa-handoff", "http-scoped");
    expect((await api.json<any>(`/api/projects/${pid}/graphs/${name}`)).graph.name).toBe(name);
    expect((await api.request(`/api/projects/not-a-project/graphs`)).status).toBe(404);
    const answer = await api.request(`/api/graphs/${name}/nodes/alpha/answer`, json({ taskId: 1, text: "Done" }));
    expect(answer.status).toBe(404);
    expect(await answer.json()).toEqual({ errors: ["no open question for that node and taskId"] });
    for (const body of [{ taskId: "1", text: "Done" }, { taskId: 1, text: "  " }, {}]) {
      expect((await api.request(`/api/graphs/${name}/nodes/alpha/answer`, json(body))).status).toBe(400);
    }
  });

  test("providers and settings are readable and ordinary invalid settings are rejected", async ({ api }) => {
    const providers = await api.request("/api/providers");
    expect(providers.status).toBe(200);
    expect(Array.isArray(await providers.json())).toBe(true);
    const settings = await api.json<any>("/api/settings");
    expect(settings).toBeTruthy();
    const invalid = await api.request("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: "{not json" });
    expect(invalid.status).toBe(400);
  });

  test("rejects oversized uploads and malformed/invalid graph requests with normal client errors", async ({ api, createGraph }) => {
    const upload = await api.request("/api/uploads", { method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array(9 * 1024 * 1024) });
    expect(upload.status).toBe(413);
    expect((await api.request("/api/graphs", { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" })).status).toBe(400);
    expect((await api.request("/api/graphs/no-such-graph")).status).toBe(404);
    expect((await api.request("/api/graphs/bad%20name")).status).toBe(400);

    const name = await createGraph("qa-handoff", "http-invalid-body");
    const graph = (await api.json<{graph:Graph}>(`/api/graphs/${name}`)).graph;
    const malformed = await api.request(`/api/graphs/${name}`, { method: "PUT", headers: { "content-type": "application/json" }, body: "not json" });
    expect(malformed.status).toBe(400);
    const huge = { ...graph, goal: "x".repeat(1_100_000) };
    expect((await api.request(`/api/graphs/${name}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(huge) })).status).toBe(413);
  });

  test("server starts with a loopback-only HTTP origin", async ({ server }) => {
    expect(new URL(server.baseURL).hostname).toBe("127.0.0.1");
    await server.assertHealthy();
  });
});
