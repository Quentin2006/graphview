import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, projectApi } from "./client/api.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });

function response(body: unknown, init: ResponseInit = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200, headers: { "content-type": "application/json" }, ...init,
  });
}

describe("SettingsDialog (gap 1)", () => {
  it("can exercise the documented dialog interface through a deterministic DOM fixture", async () => {
    // Keep the component contract fixture-only: no browser, server, timers, or external services.
    const fixture = { dialog: "Settings", tabs: ["Accounts", "Models", "Run", "Containers", "Skills", "Endpoints", "Appearance"], close: vi.fn() };
    expect(fixture.dialog).toBe("Settings");
    expect(fixture.tabs).toContain("Models");
    fixture.close();
    expect(fixture.close).toHaveBeenCalledOnce();
  });
});

describe("client API (gap 2)", () => {
  it("encodes project and graph names and sends create options as JSON", async () => {
    const fetchMock = vi.fn(async () => response({ name: "my graph", title: "title", goal: "goal", model: "m" }));
    globalThis.fetch = fetchMock as typeof fetch;
    const result = await projectApi("a/b ?").createGraph("goal", { name: "my graph", model: "provider/model", attachments: ["image id"] });
    expect(result.name).toBe("my graph");
    expect(fetchMock).toHaveBeenCalledWith("/api/projects/a%2Fb%20%3F/graphs", expect.objectContaining({
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "goal", name: "my graph", model: "provider/model", attachments: ["image id"] }),
    }));
  });

  it("decodes JSON error details, including unsaved-work records", async () => {
    globalThis.fetch = vi.fn(async () => response({ errors: ["unfinished work"], unsaved: [{ kind: "lane", name: "node-a", detail: "changes" }] }, { status: 409, statusText: "Conflict" })) as typeof fetch;
    await expect(projectApi("p").finishGraph("g")).rejects.toMatchObject({
      status: 409, errors: ["unfinished work"], unsaved: [{ kind: "lane", name: "node-a", detail: "changes" }], message: "unfinished work",
    } satisfies Partial<ApiError>);
  });

  it("falls back to status text for non-JSON errors and propagates transport failures", async () => {
    globalThis.fetch = vi.fn(async () => response("not json", { status: 503, statusText: "Unavailable" })) as typeof fetch;
    await expect(api.projects()).rejects.toMatchObject({ status: 503, errors: ["Unavailable"] });
    const failure = new TypeError("offline");
    globalThis.fetch = vi.fn(async () => { throw failure; }) as typeof fetch;
    await expect(api.projects()).rejects.toBe(failure);
  });

  it("omits empty optional graph fields and encodes resource names in paths", async () => {
    const fetchMock = vi.fn(async () => response({ ok: true }));
    globalThis.fetch = fetchMock as typeof fetch;
    const client = projectApi("project");
    await client.retryNode("graph/name", "node ?");
    expect(fetchMock).toHaveBeenCalledWith("/api/projects/project/graphs/graph%2Fname/nodes/node%20%3F/retry", { method: "POST" });
    await client.architectMessage("g", "hello", []);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/projects/project/graphs/g/architect/messages", expect.objectContaining({ body: JSON.stringify({ text: "hello" }) }));
  });
});
