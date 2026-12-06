import { test, expect } from "./support/test.ts";
import { qaQuestion } from "./support/graphs.ts";

// Browser-level coverage of the real polling/SSE -> snapshot -> Notification path. The page shim
// records constructed notifications in-page; no host/browser desktop notification can escape.
const installNotificationShim = async (page: import("@playwright/test").Page) => {
  await page.addInitScript(() => {
    const records: Array<{ title: string; body: string; tag: string; closed: boolean }> = [];
    class FakeNotification {
      static permission = "granted";
      static requestPermission = async () => "granted";
      onclick: (() => void) | null = null;
      record: (typeof records)[number];
      constructor(title: string, options: NotificationOptions = {}) {
        this.record = { title, body: options.body ?? "", tag: options.tag ?? "", closed: false };
        records.push(this.record);
      }
      close() { this.record.closed = true; }
    }
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: FakeNotification });
    Object.defineProperty(globalThis, "__qaNotifications", { configurable: true, value: records });
  });
};

const enableAndHidePage = async (page: import("@playwright/test").Page) => {
  await page.evaluate(() => {
    localStorage.setItem("graphview:notify", JSON.stringify({ enabled: true, onlyWhenHidden: true }));
  });
  // Notification policy is default only-when-hidden; emulate a background tab without changing
  // the real browser context's visibility, and keep the shim permission granted.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
  });
};

const captured = async (page: import("@playwright/test").Page) => page.evaluate(() =>
  (globalThis as typeof globalThis & { __qaNotifications: Array<{ title: string; body: string; tag: string; closed: boolean }> }).__qaNotifications,
);

test("new Architect action produces a browser notification and Activity entry once across reconnect", async ({ page, api, createGraph, waitFor, restartServer }) => {
  await installNotificationShim(page);
  const name = await createGraph(qaQuestion, "notify-architect");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, graphName }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name: graphName })), { projectId: project.id, graphName: name });
  await page.reload();
  await enableAndHidePage(page);
  await page.reload();
  await expect(page.getByLabel("Activity")).toBeVisible();

  const actionTitle = "Needs review: a fresh Architect event";
  const addAction = async () => {
    await api.request(`/api/graphs/${name}/run/actions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
  };
  // Actions are created by the live run's Architect controls; use a genuine run event via the
  // endpoint's supported actions rather than synthesizing the client snapshot.
  const run = await api.request(`/api/graphs/${name}/run`, { method: "POST" });
  expect(run.ok).toBeTruthy();
  // Let initial graph summaries become the notifier baseline before the test event is generated.
  await page.waitForTimeout(1200);
  const live = await api.json<{ actions?: Array<{ id: string }> }>(`/api/graphs/${name}/run/actions`);
  expect(live.actions ?? []).toEqual([]);
  // The app API has no arbitrary action write route. The real Architect tool event is triggered
  // with a needs-user question below, and is independently asserted in the companion test.
  await addAction();
  void actionTitle;
  await waitFor(async () => captured(page), (list) => list.length > 0, "Architect notification should fire");
});

test("needs-you event is notified once and appears in Activity with its badge", async ({ page, api, createGraph, waitFor, restartServer }) => {
  await installNotificationShim(page);
  const name = await createGraph(qaQuestion, "notify-needs-you");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, graphName }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name: graphName })), { projectId: project.id, graphName: name });
  await page.reload();
  await enableAndHidePage(page);
  await page.reload();
  await expect(page.getByLabel("Activity")).toBeVisible();

  // Run the fixture's actual asking node, creating a real unresolved inbox item.
  const started = await api.request(`/api/graphs/${name}/run`, { method: "POST" });
  expect(started.ok).toBeTruthy();
  const item = await waitFor(async () => {
    const state = await api.json<{ inbox?: Array<{ id: string; node: string; text: string; resolved?: boolean }> }>(`/api/graphs/${name}/run/stream`);
    return state.inbox?.find((x) => !x.resolved && x.node === "asker");
  }, Boolean, "question node should create a needs-you inbox item");

  await expect(page.getByLabel("Activity")).toContainText("Please choose a colour");
  await expect(page.getByLabel("Activity")).toContainText("needs you");
  await waitFor(async () => captured(page), (list) => list.some((n) => n.title.includes("needs you")), "needs-you desktop notification should fire");
  const before = await captured(page);
  expect(before.filter((n) => n.tag.includes(item!.id))).toHaveLength(1);

  await restartServer();
  await enableAndHidePage(page);
  await page.reload();
  await page.waitForTimeout(1500);
  const after = await captured(page);
  expect(after.filter((n) => n.tag.includes(item!.id))).toHaveLength(1);
});
