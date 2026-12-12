// @vitest-environment jsdom
// Regression: switching the project while a doctor request is in flight must re-check the new
// project and keep only the newest response (the old `checking` guard skipped it entirely).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DoctorTab } from "./SettingsDialog.tsx";
import type { DoctorReport } from "../shared/doctor.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;
let pending: Array<{ url: string; respond: (detail: string) => void }> = [];

const report = (detail: string): DoctorReport => ({
  ok: true,
  checkedAt: "2026-01-01T00:00:00.000Z",
  checks: [{ id: "project", label: "Project repository", status: "ok", detail }],
});

beforeEach(() => {
  pending = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => new Promise((resolve) => {
    pending.push({
      url: String(input),
      respond: (detail) => resolve({ ok: true, status: 200, statusText: "OK", json: async () => report(detail) }),
    });
  }));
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

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

describe("DoctorTab project switching", () => {
  it("re-checks the new project and ignores the stale response", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(DoctorTab, { projectId: "a" })); await flush(); });
    expect(pending.map((p) => p.url)).toEqual(["/api/doctor?project=a"]);

    await act(async () => { root!.render(createElement(DoctorTab, { projectId: "b" })); await flush(); });
    expect(pending.map((p) => p.url)).toEqual(["/api/doctor?project=a", "/api/doctor?project=b"]);

    // The newest answer lands first; the aborted project's late answer must not overwrite it.
    await act(async () => { pending[1]!.respond("project b"); await flush(); });
    await act(async () => { pending[0]!.respond("project a"); await flush(); });
    expect(container!.textContent).toContain("project b");
    expect(container!.textContent).not.toContain("project a");
  });
});
