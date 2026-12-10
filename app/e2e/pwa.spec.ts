import { test, expect, type TestFixtures } from "./support/test.ts";
import { qaQuestion } from "./support/graphs.ts";

const controllerURL = (page: import("@playwright/test").Page) =>
  page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null);

test("manifest, icons and the service worker shell are served", async ({ page, api, server }) => {
  const manifest = await api.request("/manifest.webmanifest");
  expect(manifest.status).toBe(200);
  expect(manifest.headers.get("cache-control")).toContain("no-cache");
  const body = await manifest.json() as { name: string; display: string; start_url: string; icons: Array<{ src: string }> };
  expect(body).toMatchObject({ name: "Graphview", display: "standalone", start_url: "/" });
  for (const icon of body.icons) {
    const res = await api.request(icon.src);
    expect(res.status, icon.src).toBe(200);
    expect(res.headers.get("content-type"), icon.src).toBe("image/png");
  }

  const sw = await api.request("/sw.js");
  expect(sw.status).toBe(200);
  expect(sw.headers.get("cache-control")).toContain("no-cache");
  expect(sw.headers.get("service-worker-allowed")).toBe("/");

  await page.goto(server.baseURL);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => controllerURL(page)).toContain("/sw.js");
});

test("the cached shell opens offline without the HTTP cache", async ({ page, context }) => {
  // The page fixture already loaded the app once: the install cache must hold the shell assets by now.
  await page.evaluate(() => navigator.serviceWorker.ready);
  // The worker must have the shell's hashed JS/CSS itself: the HTTP cache would otherwise mask a miss.
  const cached = await page.evaluate(async () => {
    const cache = await caches.open("gv-1");
    return (await cache.keys()).map((r) => new URL(r.url).pathname);
  });
  expect(cached.some((p) => /^\/assets\/.*\.js$/.test(p))).toBe(true);
  expect(cached.some((p) => /^\/assets\/.*\.css$/.test(p))).toBe(true);

  await page.reload();
  await expect.poll(() => controllerURL(page)).toContain("/sw.js");
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await context.setOffline(true);
  try {
    await page.reload();
    await expect(page.locator("#root")).not.toBeEmpty();
  } finally {
    await context.setOffline(false);
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
  }
});

async function startQuestionRun({ api, createGraph, waitFor }: Pick<TestFixtures, "api" | "createGraph" | "waitFor">) {
  const name = await createGraph(qaQuestion, "pwa-deep-link");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const start = await api.request(`/api/projects/${project.id}/graphs/${name}/run`, { method: "POST" });
  expect(start.ok).toBeTruthy();
  const item = await waitFor(async () => {
    const state = await api.json<{ live: { inbox?: Array<{ id: string; node: string; resolved?: boolean }> } }>(`/api/projects/${project.id}/graphs/${name}`);
    return state.live?.inbox?.find((x) => !x.resolved && x.node === "asker");
  }, Boolean, "question node should create an inbox item");
  return { name, project, item: item! };
}

test("a notification deep link opens its node, then strips the query", async ({ page, api, createGraph, waitFor, server }) => {
  const { name, project } = await startQuestionRun({ api, createGraph, waitFor });

  await page.goto(`${server.baseURL}/?project=${project.id}&graph=${name}&node=asker`);
  await expect(page.getByRole("heading", { name: "asker" })).toBeVisible();
  const url = new URL(page.url());
  expect(url.searchParams.get("node")).toBeNull();
  expect(url.searchParams.get("graph")).toBeNull();
});

test("a notification deep link focuses the node of its inbox item", async ({ page, api, createGraph, waitFor, server }) => {
  const { name, project, item } = await startQuestionRun({ api, createGraph, waitFor });

  await page.goto(`${server.baseURL}/?project=${project.id}&graph=${name}&item=${item.id}`);
  await expect(page.getByRole("heading", { name: "asker" })).toBeVisible();
  await expect(page.getByRole("button", { name: "blue", exact: true })).toBeVisible();
  const url = new URL(page.url());
  expect(url.searchParams.get("item")).toBeNull();
  expect(url.searchParams.get("graph")).toBeNull();
});

test("a notification deep link focuses its item when the SSE inbox lags the snapshot", async ({ page, api, createGraph, waitFor, server }) => {
  const { name, project, item } = await startQuestionRun({ api, createGraph, waitFor });

  // Simulate the SSE stream emitting a state from before the item existed: only data.live (the polled
  // snapshot) still has it, so the fallback is what resolves the item to its node.
  await page.addInitScript((itemId) => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const win = window as any;
    const Native = win.EventSource;
    win.EventSource = class extends Native {
      addEventListener(type: string, listener: any, options?: any) {
        if (type !== "state" || typeof listener !== "function") return super.addEventListener(type, listener, options);
        return super.addEventListener(type, (event: MessageEvent<string>) => {
          try {
            const state = JSON.parse(event.data) as { inbox?: Array<{ id: string }> };
            state.inbox = (state.inbox ?? []).filter((i) => i.id !== itemId);
            listener.call(this, { data: JSON.stringify(state) });
          } catch { listener.call(this, event); }
        }, options);
      }
    };
  }, item.id);

  await page.goto(`${server.baseURL}/?project=${project.id}&graph=${name}&item=${item.id}`);
  await expect(page.getByRole("heading", { name: "asker" })).toBeVisible();
});

test("a stale deep link does not focus a same-id node in another graph", async ({ page, api, createGraph, waitFor, server }) => {
  const { name } = await startQuestionRun({ api, createGraph, waitFor });

  // The named project no longer exists, but the fallback project has a graph with the same name and node id.
  await page.goto(`${server.baseURL}/?project=deleted-project&graph=${name}&node=asker`);
  await expect(page.getByPlaceholder("Talk to the Architect: ask why, request changes, re-plan…")).toBeVisible();
  await expect(page.getByRole("heading", { name: "asker" })).toHaveCount(0);
});
