import { test, expect } from "./support/test.ts";
import { qaQuestion } from "./support/graphs.ts";

// Browser-level coverage of the real polling/SSE -> snapshot -> Notification path. The page shim
// records constructed notifications in-page; no host/browser desktop notification can escape.
const installNotificationShim = async (page: import("@playwright/test").Page) => {
  await page.addInitScript(() => {
    const records: Array<{ title: string; body: string; tag: string; closed: boolean }> = JSON.parse(sessionStorage.getItem("qa-notifications") ?? "[]");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
    localStorage.setItem("graphview:notify", JSON.stringify({ enabled: true, onlyWhenHidden: true }));
    class FakeNotification {
      static permission = "granted";
      static requestPermission = async () => "granted";
      onclick: (() => void) | null = null;
      record: (typeof records)[number];
      constructor(title: string, options: NotificationOptions = {}) {
        this.record = { title, body: options.body ?? "", tag: options.tag ?? "", closed: false };
        records.push(this.record);
        sessionStorage.setItem("qa-notifications", JSON.stringify(records));
      }
      close() { this.record.closed = true; }
    }
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: FakeNotification });
    Object.defineProperty(globalThis, "__qaNotifications", { configurable: true, value: records });
  });
};

const captured = async (page: import("@playwright/test").Page) => page.evaluate(() =>
  (globalThis as typeof globalThis & { __qaNotifications: Array<{ title: string; body: string; tag: string; closed: boolean }> }).__qaNotifications,
);

test("new Architect action produces a browser notification and Activity entry once across reconnect", async ({ page, api, createGraph, waitFor, restartServer, architectSend }) => {
  await installNotificationShim(page);
  const name = await createGraph(qaQuestion, "notify-architect");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, graphName }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name: graphName })), { projectId: project.id, graphName: name });
  await page.reload();
  const activity = page.getByRole("region", { name: "Activity", exact: true });
  await expect(page.getByRole("button", { name: /Notifications on/ })).toBeVisible();
  await page.getByRole("button", { name: "Run graph" }).click();
  await expect(activity).toContainText("Which colour?");
  expect((await api.json<{ actions: unknown[] }>(`/api/graphs/${name}/run/actions`)).actions).toEqual([]);
  await architectSend("Notify about the unanswered colour choice");
  const action = await waitFor(async () => (await api.json<any>(`/api/graphs/${name}/run/actions`)).actions[0], Boolean);
  expect(action).toMatchObject({ tool: "notify_user", title: "Notified you: Needs review: a fresh Architect event" });
  await expect(page.locator(".tl-action.notify_user")).toContainText(action.title);
  await expect(activity).toContainText("Needs review: a fresh Architect event");
  const count = async () => (await captured(page)).filter((n) => n.tag.includes(action.id)).length;
  await expect.poll(count).toBe(1);
  await restartServer();
  await expect(activity).toContainText("Needs review: a fresh Architect event");
  expect(await count()).toBe(1);

});

test("needs-you event is notified once and appears in Activity with its badge", async ({ page, api, createGraph, waitFor, restartServer }) => {
  await installNotificationShim(page);
  const name = await createGraph(qaQuestion, "notify-needs-you");
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  await page.evaluate(({ projectId, graphName }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name: graphName })), { projectId: project.id, graphName: name });
  await page.reload();
  await expect(page.getByRole("button", { name: /Notifications on/ })).toBeVisible();

  // Run the fixture's actual asking node, creating a real unresolved inbox item.
  await page.getByRole("button", { name: "Run graph" }).click();
  const item = await waitFor(async () => {
    const state = await api.json<{ live: { inbox?: Array<{ id: string; node: string; text: string; resolved?: boolean }> } }>(`/api/graphs/${name}`);
    return state.live?.inbox?.find((x) => !x.resolved && x.node === "asker");
  }, Boolean, "question node should create a needs-you inbox item");

  await expect(page.getByRole("region", { name: "Activity", exact: true })).toContainText("Which colour?");
  await expect(page.getByRole("navigation", { name: "Projects and activity" }).getByLabel("1 need you", { exact: true })).toBeVisible();
  await waitFor(async () => captured(page), (list) => list.some((n) => n.title.includes("needs you")), "needs-you desktop notification should fire");
  const before = await captured(page);
  expect(before.filter((n) => n.tag.includes(item!.id))).toHaveLength(1);

  await restartServer();
  await expect(page.getByRole("region", { name: "Activity", exact: true })).toContainText("Which colour?");
  const after = await captured(page);
  expect(after.filter((n) => n.tag.includes(item!.id))).toHaveLength(1);
});
