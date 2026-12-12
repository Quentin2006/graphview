// @vitest-environment jsdom
// Regression: while one autonomy dial is being saved every dial is disabled, so a second
// change cannot send a stale full architectAutonomy object and lose the first update.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutonomyDials } from "./SettingsDialog.tsx";
import { ARCHITECT_CONTROL_TOOLS, defaultRunSettings } from "../shared/settings.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

beforeEach(() => {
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

describe("AutonomyDials", () => {
  it("disables every dial while one save is in flight", async () => {
    let resolvePut!: (body: unknown) => void;
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Promise((resolve) => {
        resolvePut = (body) => resolve({ ok: true, status: 200, statusText: "OK", json: async () => body });
      });
    }));
    root = createRoot(container!);
    await act(async () => {
      root!.render(createElement(AutonomyDials, { run: defaultRunSettings(), onSaved: () => {} }));
    });
    const selects = () => [...container!.querySelectorAll("select")] as HTMLSelectElement[];
    expect(selects()).toHaveLength(ARCHITECT_CONTROL_TOOLS.length);
    expect(selects().every((s) => !s.disabled)).toBe(true);

    await act(async () => {
      const first = selects()[0]!;
      first.value = "ask";
      first.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(selects().every((s) => s.disabled)).toBe(true);

    await act(async () => { resolvePut(defaultRunSettings()); await flush(); });
    expect(selects().every((s) => !s.disabled)).toBe(true);
    expect(bodies).toEqual([{ architectAutonomy: { pause_run: "ask" } }]);
  });
});
