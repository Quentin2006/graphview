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

const fail = (url: string, message: string) => {
  const next = requests(url).shift();
  if (!next) throw new Error(`no pending request for ${url}`);
  next.resolve({ ok: false, status: 500, statusText: "Server Error", json: async () => ({ errors: [message] }) });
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
      respond("/api/global/skills", [skill("global-skill", "global")]);
      respond("/api/global/skills", [skill("global-skill", "global")]);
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

  it("clears the previous project's skills as soon as another project is selected", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SkillsTab, { currentProject: "project-a" })); });
    respond("/api/projects", projects);
    await act(async () => {
      respond("/api/global/skills", [skill("global-skill", "global")]);
      respond("/api/projects/project-a/skills/project", [skill("a-skill", "project")]);
      await flush();
    });
    expect(container!.textContent).toContain("a-skill");

    const select = container!.querySelector('select[aria-label="Project for skills"]') as HTMLSelectElement;
    await act(async () => {
      select.value = "project-b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Before B answers, A's list must already be gone and the tab must say it is loading.
    expect(container!.textContent).not.toContain("a-skill");
    expect(container!.textContent).toContain("Loading…");

    await act(async () => {
      respond("/api/global/skills", [skill("global-skill", "global")]);
      respond("/api/projects/project-b/skills/project", [skill("b-skill", "project")]);
      await flush();
    });
    expect(container!.textContent).toContain("b-skill");
  });

  it("shows an error state instead of Loading… when the project's skills fail to load", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SkillsTab, { currentProject: "project-a" })); });
    respond("/api/projects", projects);
    await act(async () => {
      respond("/api/global/skills", [skill("global-skill", "global")]);
      respond("/api/projects/project-a/skills/project", [skill("a-skill", "project")]);
      await flush();
    });

    const select = container!.querySelector('select[aria-label="Project for skills"]') as HTMLSelectElement;
    await act(async () => {
      select.value = "project-b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await act(async () => {
      fail("/api/global/skills", "skills are down");
      await flush();
    });

    expect(container!.textContent).toContain("skills are down");
    expect(container!.textContent).toContain("Could not load global skills.");
    expect(container!.textContent).toContain("Could not load project skills.");
    expect(container!.textContent).not.toContain("Loading…");
  });

  it("ignores a remove-triggered reload from the project that was left", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SkillsTab, { currentProject: "project-a" })); });
    respond("/api/projects", projects);
    await act(async () => {
      respond("/api/global/skills", [skill("global-skill", "global")]);
      respond("/api/projects/project-a/skills/project", [skill("a-skill", "project")]);
      await flush();
    });

    const card = () => [...container!.querySelectorAll(".set-skill-card")].find((c) => c.textContent?.includes("a-skill")) as HTMLElement;
    await act(async () => {
      [...card().querySelectorAll("button")].find((b) => b.textContent === "Delete")!.click();
    });
    await act(async () => { card().querySelector<HTMLButtonElement>("button.danger")!.click(); });

    // The delete is still in flight when the user switches projects.
    const select = container!.querySelector('select[aria-label="Project for skills"]') as HTMLSelectElement;
    await act(async () => {
      select.value = "project-b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      respond("/api/global/skills", [skill("global-skill", "global")]);
      respond("/api/projects/project-b/skills/project", [skill("b-skill", "project")]);
      await flush();
    });
    expect(container!.textContent).toContain("b-skill");

    // A's delete finishes and reloads from the old closure: it must not touch B's list.
    await act(async () => {
      respond("/api/projects/project-a/skills/a-skill", { ok: true });
      await flush();
    });

    expect(container!.textContent).toContain("b-skill");
    expect(container!.textContent).not.toContain("Loading…");
    expect(requests("/api/global/skills")).toHaveLength(0);
  });

  it("disables Save when editing a skill with an empty or over-long description (Q-135)", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SkillsTab, { currentProject: "project-a" })); });
    respond("/api/projects", projects);
    await act(async () => {
      respond("/api/global/skills", []);
      respond("/api/projects/project-a/skills/project", [skill("a-skill", "project")]);
      await flush();
    });

    const card = [...container!.querySelectorAll(".set-skill-card")].find((c) => c.textContent?.includes("a-skill")) as HTMLElement;
    await act(async () => { [...card.querySelectorAll("button")].find((b) => b.textContent === "Edit")!.click(); });

    const description = container!.querySelector<HTMLInputElement>('input[aria-label="Skill description"]')!;
    const save = [...container!.querySelectorAll("button")].find((b) => b.textContent === "Save") as HTMLButtonElement;
    const setValue = async (value: string) => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(description), "value")?.set;
        setter?.call(description, value);
        description.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    expect(save.disabled).toBe(false);

    await setValue("");
    expect(save.disabled).toBe(true);

    await setValue("   ");
    expect(save.disabled).toBe(true);

    await setValue("x".repeat(301));
    expect(save.disabled).toBe(true);
    expect(container!.textContent).toContain("Description must be at most 300 characters.");

    await setValue("A valid description");
    expect(save.disabled).toBe(false);
  });
});
