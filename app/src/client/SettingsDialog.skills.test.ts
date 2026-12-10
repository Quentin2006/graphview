// @vitest-environment jsdom
// Regression: a slow skills response for a previous project must not overwrite the list for the
// project currently selected in the Skills tab (Q-82).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SkillsTab } from "./SettingsDialog.tsx";
import type { Skill } from "../shared/skills.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Pending = { resolve: (value: unknown) => void };
type Deferred = { promise: Promise<unknown>; resolve: (value: unknown) => void };

const deferred = (): Deferred => {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => { resolve = r; });
  return { promise, resolve };
};

const skill = (name: string, scope: Skill["scope"]): Skill => ({
  name, description: `${name} description`, default: false, scope, content: "",
});

const projects = [
  { id: "project-a", name: "Project A", path: "/home/user/a", isDefault: true, missing: false },
  { id: "project-b", name: "Project B", path: "/home/user/b", isDefault: false, missing: false },
];

let pending: Map<string, Pending[]>;
let root: Root | null = null;
let container: HTMLElement | null = null;

const requests = (url: string): Pending[] => {
  const list = pending.get(url) ?? [];
  pending.set(url, list);
  return list;
};

const respond = (url: string, body: unknown) => {
  const next = requests(url).shift();
  if (!next) throw new Error(`no pending request for ${url}`);
  next.resolve({ ok: true, status: 200, statusText: "OK", json: async () => body });
};

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

beforeEach(() => {
  pending = new Map();
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const next = deferred();
    requests(String(input)).push(next);
    return next.promise;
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

describe("SkillsTab", () => {
  it("keeps the selected project's skills when an older project response resolves last", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SkillsTab, { currentProject: "project-a" })); });

    // Mount starts project A's reload alongside the projects list request.
    respond("/api/projects", projects);
    await act(async () => { await flush(); });

    const select = container!.querySelector('select[aria-label="Project for skills"]') as HTMLSelectElement;
    expect(select.value).toBe("project-a");

    await act(async () => {
      select.value = "project-b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Project B answers first (the global list is shared, so settle A's request too)…
    await act(async () => {
      respond("/api/skills", [skill("global-skill", "global")]);
      respond("/api/skills", [skill("global-skill", "global")]);
      respond("/api/projects/project-b/skills/project", [skill("b-skill", "project")]);
      await flush();
    });
    expect(container!.textContent).toContain("b-skill");

    // …then the slower project A answer arrives and must be ignored.
    await act(async () => {
      respond("/api/projects/project-a/skills/project", [skill("a-skill", "project")]);
      await flush();
    });

    expect(container!.textContent).toContain("b-skill");
    expect(container!.textContent).not.toContain("a-skill");
    expect(select.value).toBe("project-b");
  });
});
