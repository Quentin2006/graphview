import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OMARCHY_THEME_PATH, type OmarchyTheme } from "../shared/omarchy.ts";
import {
  OMARCHY_CACHE_KEY,
  OMARCHY_CACHE_VERSION,
  resetOmarchyStateForTests,
  THEME_KEY,
  THEME_PREFS,
  applyTheme,
  getThemePref,
  resolveTheme,
  setThemePref,
} from "./theme.ts";

function stubStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  return store;
}

const okTheme = {
  available: true as const, name: "tokyo-night", mode: "dark" as const, source: "colors.toml", version: "v1",
  colors: {
    background: "#1a1b26", foreground: "#a9b1d6", accent: "#7aa2f7", cursor: null,
    selectionBackground: null, selectionForeground: null, ansi: Array(16).fill(null),
    muted: null, darkBackground: null, darkerBackground: null, lighterBackground: null,
    darkForeground: null, lightForeground: null, brightForeground: null,
    selection: null, declaredMode: null,
  },
} satisfies OmarchyTheme;

function stubDom(systemDark = true) {
  const attributes = new Map<string, string>();
  const props = new Map<string, string>();
  const root = {
    attributes,
    props,
    style: {
      colorScheme: "",
      setProperty: (k: string, v: string) => void props.set(k, v),
      removeProperty: (k: string) => void props.delete(k),
      getPropertyValue: (k: string) => props.get(k) ?? "",
    },
    setAttribute: (k: string, v: string) => void attributes.set(k, v),
  };
  vi.stubGlobal("document", {
    documentElement: root,
    visibilityState: "visible",
    addEventListener: vi.fn(),
  });
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: systemDark, addEventListener: vi.fn() })));
  return root;
}

function stubFetch(theme: OmarchyTheme) {
  const fetch = vi.fn(async () => ({
    ok: true,
    json: async () => theme,
  }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("resolveTheme", () => {
  it("offers exactly the four prefs", () => {
    expect(THEME_PREFS).toEqual(["system", "light", "dark", "omarchy"]);
  });

  it("resolves every combination", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("light", false)).toBe("light");
    expect(resolveTheme("dark", true)).toBe("dark");
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("omarchy", true)).toBe("dark");
    expect(resolveTheme("omarchy", false)).toBe("light");
  });
});

describe("getThemePref", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("defaults to system when missing or invalid", () => {
    stubStorage();
    expect(getThemePref()).toBe("system");
    stubStorage({ [THEME_KEY]: "banana" });
    expect(getThemePref()).toBe("system");
    stubStorage({ [THEME_KEY]: "Light" });
    expect(getThemePref()).toBe("system");
  });

  it("reads a plain stored string, including omarchy", () => {
    stubStorage({ [THEME_KEY]: "light" });
    expect(getThemePref()).toBe("light");
    stubStorage({ [THEME_KEY]: "dark" });
    expect(getThemePref()).toBe("dark");
    stubStorage({ [THEME_KEY]: "omarchy" });
    expect(getThemePref()).toBe("omarchy");
  });

  it("tolerates unavailable storage", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(getThemePref()).toBe("system");
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
    });
    expect(getThemePref()).toBe("system");
    expect(() => setThemePref("light")).not.toThrow();
  });

  it("round-trips through setThemePref", () => {
    const store = stubStorage();
    setThemePref("dark");
    expect(store.get(THEME_KEY)).toBe("dark");
    expect(getThemePref()).toBe("dark");
    setThemePref("system");
    expect(getThemePref()).toBe("system");
  });
});

describe("applyTheme", () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubDomOnly(systemDark: boolean) {
    const attributes = new Map<string, string>();
    const root = {
      attributes,
      style: { colorScheme: "" },
      setAttribute: (k: string, v: string) => void attributes.set(k, v),
    };
    vi.stubGlobal("document", { documentElement: root });
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: systemDark, addEventListener: vi.fn() })));
    return root;
  }

  it("sets data-theme and colorScheme to the resolved theme", () => {
    const root = stubDomOnly(true);
    expect(applyTheme("system")).toBe("dark");
    expect(root.attributes.get("data-theme")).toBe("dark");
    expect(root.style.colorScheme).toBe("dark");

    applyTheme("light");
    expect(root.attributes.get("data-theme")).toBe("light");
    expect(root.style.colorScheme).toBe("light");
  });

  it("uses light when the OS prefers light", () => {
    const root = stubDomOnly(false);
    expect(applyTheme("system")).toBe("light");
    expect(root.attributes.get("data-theme")).toBe("light");
  });

  it("treats missing matchMedia as dark", () => {
    const root = stubDomOnly(true);
    vi.stubGlobal("matchMedia", undefined);
    expect(applyTheme("system")).toBe("dark");
    expect(root.attributes.get("data-theme")).toBe("dark");
  });

  it("does not throw without a DOM", () => {
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("matchMedia", undefined);
    expect(() => applyTheme("dark")).not.toThrow();
  });
});

describe("omarchy", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetOmarchyStateForTests();
    stubStorage();
    stubDom();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("applies tokens, caches and removes them when switching away", async () => {
    stubStorage();
    const root = stubDom();
    const fetch = stubFetch(okTheme);

    setThemePref("omarchy");
    expect(root.attributes.get("data-theme")).toBe("dark");
    expect(root.style.colorScheme).toBe("dark");
    expect(fetch).toHaveBeenCalledWith(OMARCHY_THEME_PATH, { cache: "no-store" });
    await vi.waitFor(() => expect(root.props.get("--bg")).toBe("#1a1b26"));
    expect(root.props.get("--text")).toBe("#a9b1d6");
    setThemePref("dark");
    expect(root.props.size).toBe(0);
    expect(root.attributes.get("data-theme")).toBe("dark");
  });

  it("caches the last good result and applies it synchronously on the next activation", async () => {
    const store = stubStorage();
    const root = stubDom();
    stubFetch(okTheme);
    setThemePref("omarchy");
    await vi.waitFor(() => expect(store.has(OMARCHY_CACHE_KEY)).toBe(true));
    const cached = JSON.parse(store.get(OMARCHY_CACHE_KEY)!);
    expect(cached).toMatchObject({ schema: OMARCHY_CACHE_VERSION, version: "v1", name: "tokyo-night", mode: "dark" });
    expect(cached.tokens["--bg"]).toBe("#1a1b26");

    setThemePref("light");
    expect(root.props.size).toBe(0);
    applyTheme("omarchy");
    expect(root.props.get("--bg")).toBe("#1a1b26");
    await Promise.resolve();
  });

  it("falls back to system resolution when the theme is unavailable", async () => {
    stubStorage();
    const root = stubDom();
    stubFetch({ available: false, reason: "not installed" });
    setThemePref("omarchy");
    await vi.waitFor(() => expect(root.attributes.get("data-theme")).toBe("dark"));
    expect(root.props.size).toBe(0);
    expect(getThemePref()).toBe("omarchy");
  });

  it("re-applies only when the version changes while polling", async () => {
    stubStorage();
    const root = stubDom();
    const fetch = stubFetch(okTheme);
    setThemePref("omarchy");
    await vi.waitFor(() => expect(root.props.get("--bg")).toBe("#1a1b26"));
    const before = fetch.mock.calls.length;
    vi.advanceTimersByTime(3000);
    await Promise.resolve();
    expect(fetch.mock.calls.length).toBeGreaterThan(before);

    const next: OmarchyTheme = {
      ...okTheme, version: "v2", mode: "light", name: "tokyo-day",
      colors: { ...okTheme.colors, background: "#fafafa", foreground: "#383a42" },
    };
    const nextFetch = vi.fn(async () => ({ ok: true, json: async () => next }));
    vi.stubGlobal("fetch", nextFetch);
    await vi.waitFor(async () => {
      vi.advanceTimersByTime(3000);
      await Promise.resolve();
      expect(nextFetch).toHaveBeenCalled();
    });
    await vi.waitFor(() => expect(root.props.get("--bg")).toBe("#fafafa"));
    expect(root.attributes.get("data-theme")).toBe("light");
  });

  it("ignores a v1 cache so stale wrong colours never flash", async () => {
    const stale = {
      version: "old", name: "gruvbox", mode: "dark",
      tokens: { "--bg": "#111111", "--accent": "#6f9bf0", "--add": "#62b886" },
    };
    stubStorage({ [OMARCHY_CACHE_KEY]: JSON.stringify(stale) });
    const root = stubDom();
    stubFetch(okTheme);
    setThemePref("omarchy");
    // The cache is not applied: no stale inline tokens from the old mapping.
    expect(root.props.get("--bg")).toBeUndefined();
    await vi.waitFor(() => expect(root.props.get("--bg")).toBe("#1a1b26"));
  });

  it("is safe without DOM, fetch, storage or matchMedia", () => {
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("fetch", undefined);
    vi.stubGlobal("localStorage", undefined);
    vi.stubGlobal("matchMedia", undefined);
    expect(() => setThemePref("omarchy")).not.toThrow();
    expect(() => setThemePref("dark")).not.toThrow();
  });
});

describe("omarchy cleanup and polling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetOmarchyStateForTests();
    stubStorage();
    stubDom();
    stubFetch(okTheme);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("removes inline tokens and stops polling for every built-in scheme", async () => {
    const root = stubDom();
    const fetch = stubFetch(okTheme);
    setThemePref("omarchy");
    await vi.waitFor(() => expect(root.props.size).toBeGreaterThan(0));
    const before = fetch.mock.calls.length;
    setThemePref("system");
    expect(root.props.size).toBe(0);
    vi.advanceTimersByTime(9000);
    expect(fetch.mock.calls.length).toBe(before);
  });

  it("stops polling while hidden and resumes on visibilitychange", async () => {
    const fetch = stubFetch(okTheme);
    setThemePref("omarchy");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    const before = fetch.mock.calls.length;
    const doc = globalThis.document as Document & { visibilityState: string };
    doc.visibilityState = "hidden";
    vi.advanceTimersByTime(9000);
    await Promise.resolve();
    expect(fetch.mock.calls.length).toBe(before);
    doc.visibilityState = "visible";
    vi.advanceTimersByTime(3000);
    await Promise.resolve();
    expect(fetch.mock.calls.length).toBeGreaterThan(before);
  });

  it("does not refetch the version already applied from cache", async () => {
    stubStorage();
    const cache = {
      schema: OMARCHY_CACHE_VERSION, version: "v1", name: "tokyo-night", mode: "dark",
      tokens: { "--bg": "#1a1b26", "--text": "#a9b1d6" },
    };
    stubStorage({ [OMARCHY_CACHE_KEY]: JSON.stringify(cache) });
    const root = stubDom();
    const put = vi.fn();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => k === OMARCHY_CACHE_KEY ? JSON.stringify(cache) : null,
      setItem: put,
      removeItem: vi.fn(),
    });
    const fetch = stubFetch(okTheme);
    setThemePref("omarchy");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await Promise.resolve();
    expect(put).not.toHaveBeenCalledWith(OMARCHY_CACHE_KEY, expect.anything());
    expect(root.props.get("--bg")).toBe("#1a1b26");
  });
});
