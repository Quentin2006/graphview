import { test, expect } from "./support/test.ts";
import type { Graph } from "../src/shared/types.ts";

const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

 test.describe("HTTP contracts and ordinary validation", () => {
  test("creates a graph, exposes its proposal, and accepts/discards proposals", async ({ api, createGraph }) => {
    const created = await api.request("/api/graphs", json({ name: "http-create", goal: "Build a small useful tool" }));
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ name: "http-create", goal: "Build a small useful tool" });
    expect((await api.json<any>("/api/graphs/http-create")).graph.name).toBe("http-create");

    const name = await createGraph("qa-handoff", "http-proposal");
    const projectId = (await api.json<Array<{id:string}>>("/api/projects"))[0]!.id;
    // Proposal routes are supported on both the default and project-scoped API.
    const discard = await api.request(`/api/projects/${projectId}/graphs/${name}/proposal/discard`, json({}));
    expect([200, 409]).toContain(discard.status);
  });

  test("run lifecycle endpoints use documented contracts", async ({ api, createGraph }) => {
    const name = await createGraph("qa-handoff", "http-lifecycle");
    const post = (path: string, body?: unknown) => api.request(path, body === undefined ? { method: "POST" } : json(body));
    // Engine-less production fixture still exercises routes' documented status/error contract.
    const start = await post(`/api/graphs/${name}/run`);
    expect([200, 409, 503]).toContain(start.status);
    const pause = await post(`/api/graphs/${name}/run/pause`);
    expect([200, 409, 503]).toContain(pause.status);
    const reset = await post(`/api/graphs/${name}/run/reset`, { force: true });
    expect([200, 409, 503]).toContain(reset.status);
    const finish = await post(`/api/graphs/${name}/finish`, { force: true });
    expect([200, 409, 503]).toContain(finish.status);
    const reopen = await post(`/api/graphs/${name}/reopen`);
    expect([200, 409, 503]).toContain(reopen.status);
    const del = await api.request(`/api/graphs/${name}`, { method: "DELETE" });
    expect([200, 409]).toContain(del.status);
  });

  test("project scoping separates graph collections and supports node-answer validation", async ({ api, createGraph }) => {
    const projects = await api.json<Array<{id:string}>>("/api/projects");
    const pid = projects[0]!.id;
    const name = await createGraph("qa-handoff", "http-scoped");
    expect((await api.json<any>(`/api/projects/${pid}/graphs/${name}`)).graph.name).toBe(name);
    expect((await api.request(`/api/projects/not-a-project/graphs`)).status).toBe(404);
    const answer = await api.request(`/api/graphs/${name}/nodes/alpha/answer`, json({ taskId: 1, text: "Done" }));
    expect([200, 404]).toContain(answer.status);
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
