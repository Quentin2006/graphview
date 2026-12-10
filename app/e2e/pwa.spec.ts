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

test("the cached shell opens offline", async ({ page, context, server }) => {
  await page.goto(server.baseURL);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => controllerURL(page)).toContain("/sw.js");

  await context.setOffline(true);
  try {
    await page.reload();
    await expect(page.locator("body")).toContainText("Graphview");
  } finally {
    await context.setOffline(false);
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
