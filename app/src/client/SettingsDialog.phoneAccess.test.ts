// @vitest-environment jsdom
// K5: the Runtime & Git tab shows the phone-access panel (URLs from GET /api/access with a
// client-rendered QR code and the no-sign-in warning) and the image-prewarm controls.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsDialog } from "./SettingsDialog.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;
let prewarmCalls: string[] = [];

const json = (body: unknown, ok = true, status = 200) => ({ ok, status, statusText: ok ? "OK" : "Error", json: async () => body });

const ACCESS = {
  urls: [
    { url: "http://127.0.0.1:4317/", kind: "local", loopback: true },
    { url: "https://example.invalid/", kind: "phone", loopback: false },
  ],
  authEnabled: false,
  warning: "Phone access is on but no Tailscale users are allowed, so phone requests are refused.",
};

beforeEach(() => {
  prewarmCalls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/access") return json(ACCESS);
    if (url === "/api/podman/status") return json({ available: true, version: "5.0.0" });
    if (url === "/api/podman/prewarm" && method === "POST") {
      prewarmCalls.push("start");
      return json({ status: "running", lines: ["Pulling example.invalid/base…"] }, true, 202);
    }
    if (url === "/api/podman/prewarm/cancel") {
      prewarmCalls.push("cancel");
      return json({ status: "cancelled", lines: ["Prewarm cancelled."] });
    }
    if (url === "/api/podman/prewarm") return json({ status: "idle", lines: [] });
    if (url === "/api/settings") return json({ customEndpoints: [], effective: {}, modelsRefreshedAt: null, ready: false });
    if (url === "/api/settings/webhook") return json({ webhookConfigured: false });
    return json([]);
  });
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const buttonByText = (text: string) =>
  [...container!.querySelectorAll("button")].find((b) => b.textContent === text);

describe("phone access panel + image prewarm (Runtime & Git tab)", () => {
  it("lists the server URLs with QR codes and the auth warning", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SettingsDialog, { onClose: () => {}, initialTab: "containers" })); });
    await act(async () => { await flush(); });

    const card = container!.querySelector(".phone-access-card")!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("https://example.invalid/");
    expect(card.textContent).toContain("Phone access is on but no Tailscale users are allowed");
    const qrs = card.querySelectorAll("svg.phone-qr");
    expect(qrs.length).toBe(2);
    // Each QR is a real drawing (finder + data modules), not an empty box.
    for (const svg of qrs) expect(svg.querySelector("path")!.getAttribute("d")!.length).toBeGreaterThan(100);
  });

  it("prewarm button starts the build, shows Cancel, and cancel lands on the cancelled state", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SettingsDialog, { onClose: () => {}, initialTab: "containers" })); });
    await act(async () => { await flush(); });

    const start = buttonByText("Prewarm container image");
    expect(start).toBeDefined();
    await act(async () => { start!.click(); });
    await act(async () => { await flush(); });
    expect(prewarmCalls).toEqual(["start"]);
    expect(container!.textContent).toContain("Pulling example.invalid/base…");

    const cancel = buttonByText("Cancel");
    expect(cancel).toBeDefined();
    await act(async () => { cancel!.click(); });
    await act(async () => { await flush(); });
    expect(prewarmCalls).toEqual(["start", "cancel"]);
    expect(container!.textContent).toContain("Prewarm cancelled.");
    expect(buttonByText("Prewarm container image")).toBeDefined();
  });
});
