import { useSyncExternalStore } from "react";
import { OMARCHY_THEME_PATH, type OmarchyTheme } from "../shared/omarchy.ts";
import { OMARCHY_COLOR_TOKENS, omarchyTokens } from "./omarchyPalette.ts";

export type ThemePref = "light" | "dark" | "system" | "omarchy";
export type ResolvedTheme = "light" | "dark";
export interface OmarchyStatus {
  status: "off" | "loading" | "ok" | "unavailable";
  name?: string;
  reason?: string;
}

export const THEME_PREFS: readonly ThemePref[] = ["system", "light", "dark", "omarchy"];
export const THEME_KEY = "graphview.theme";
export const OMARCHY_CACHE_KEY = "graphview.omarchy";
/** Bumped when the palette mapping changes so old cached colours are never reapplied. */
export const OMARCHY_CACHE_VERSION = 2;
const DARK_QUERY = "(prefers-color-scheme: dark)";
/** How often to re-read the desktop theme while the page is visible. */
const POLL_MS = 3000;

type Listener = () => void;
const listeners = new Set<Listener>();

/** Current preference held in memory, so subscribers can re-render after storage changes. */
let currentPref: ThemePref = "system";
let currentResolved: ResolvedTheme = "dark";
let initialized = false;
let mediaQuery: MediaQueryList | null = null;
let omarchyStatus: OmarchyStatus = { status: "off" };
let pollTimer: ReturnType<typeof setInterval> | null = null;
let lastVersion: string | null = null;
let appliedVersion: string | null = null;
let inFlight = false;
let eventsBound = false;

function isThemePref(value: unknown): value is ThemePref {
  return value === "light" || value === "dark" || value === "system" || value === "omarchy";
}

export function getThemePref(): ThemePref {
  try {
    const raw = globalThis.localStorage?.getItem(THEME_KEY);
    return isThemePref(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

/** Pure resolution: `systemPrefersDark` is the OS preference value. */
export function resolveTheme(pref: ThemePref, systemPrefersDark: boolean): ResolvedTheme {
  if (pref === "system" || pref === "omarchy") return systemPrefersDark ? "dark" : "light";
  return pref;
}

function systemPrefersDark(): boolean {
  try {
    if (typeof globalThis.matchMedia !== "function") return true;
    return globalThis.matchMedia(DARK_QUERY).matches;
  } catch {
    return true;
  }
}

interface CachedOmarchy {
  version?: unknown;
  name?: unknown;
  mode?: unknown;
  tokens?: unknown;
  schema?: unknown;
}

/** Read the cached theme; returns null unless it looks like a stored successful result. */
export function readOmarchyCache(): { version: string; name: string; mode: ResolvedTheme; tokens: Record<string, string> } | null {
  try {
    const raw = globalThis.localStorage?.getItem(OMARCHY_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedOmarchy;
    if (!parsed || typeof parsed !== "object") return null;
    const tokens: Record<string, string> = {};
    if (parsed.tokens && typeof parsed.tokens === "object") {
      for (const [k, v] of Object.entries(parsed.tokens)) {
        if (k.startsWith("--") && typeof v === "string") tokens[k] = v;
      }
    }
    // v1 cached tokens came from the old mapping (built-in status colours and
    // grey surfaces). Ignore them; the fresh fetch will write v2 tokens.
    if (parsed.schema !== OMARCHY_CACHE_VERSION) return null;
    if (typeof parsed.version !== "string" || typeof parsed.name !== "string") return null;
    if (parsed.mode !== "dark" && parsed.mode !== "light") return null;
    if (Object.keys(tokens).length === 0) return null;
    return { version: parsed.version, name: parsed.name, mode: parsed.mode, tokens };
  } catch {
    return null;
  }
}

function setStatus(next: OmarchyStatus): void {
  omarchyStatus = next;
  notify();
}

function clearOmarchyTokens(): void {
  try {
    const root = globalThis.document?.documentElement;
    if (!root?.style) return;
    // Remove every inline custom property we may have installed, including
    // tokens from older versions of the palette.
    const style = root.style as CSSStyleDeclaration & { length?: number; [key: string]: unknown };
    const names: string[] = [];
    if (typeof style.length === "number") {
      for (let i = 0; i < style.length; i++) {
        const name = style.item?.(i);
        if (name?.startsWith("--")) names.push(name);
      }
    }
    for (const name of names) style.removeProperty(name);
    for (const key of Object.keys(readOmarchyCache()?.tokens ?? {})) style.removeProperty(key);
    for (const key of OMARCHY_COLOR_TOKENS) style.removeProperty(key);
  } catch {
    // no DOM: nothing to clean up
  }
}

function applyTokens(tokens: Record<string, string>, mode: ResolvedTheme): void {
  try {
    const root = globalThis.document?.documentElement;
    if (!root) return;
    root.setAttribute("data-theme", mode);
    root.style.colorScheme = mode;
    for (const [key, value] of Object.entries(tokens)) {
      if (key.startsWith("--")) root.style.setProperty(key, value);
    }
  } catch {
    // DOM unavailable: keep in-memory state.
  }
}

function stopPolling(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** Apply the cached Omarchy theme synchronously, before any fetch resolves. */
function applyCached(): boolean {
  const cached = readOmarchyCache();
  if (!cached) return false;
  lastVersion = cached.version;
  appliedVersion = cached.version;
  applyTokens(cached.tokens, cached.mode);
  currentResolved = cached.mode;
  return true;
}

async function fetchOmarchy(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const response = await globalThis.fetch(OMARCHY_THEME_PATH, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const theme = (await response.json()) as OmarchyTheme;
    if (currentPref !== "omarchy") return;
    if (!theme.available) {
      setStatus({ status: "unavailable", reason: theme.reason });
      return;
    }
    if (theme.version === appliedVersion) {
      if (omarchyStatus.status !== "ok") {
        setStatus({ status: "ok", name: theme.name });
      }
      return;
    }
    const tokens = omarchyTokens(theme.colors, theme.mode);
    applyTokens(tokens, theme.mode);
    currentResolved = theme.mode;
    lastVersion = theme.version;
    appliedVersion = theme.version;
    try {
      globalThis.localStorage?.setItem(OMARCHY_CACHE_KEY, JSON.stringify({
        schema: OMARCHY_CACHE_VERSION, version: theme.version, name: theme.name, mode: theme.mode, tokens,
      }));
    } catch {
      // caching is best-effort
    }
    setStatus({ status: "ok", name: theme.name });
  } catch {
    if (currentPref === "omarchy") setStatus({ status: "unavailable", reason: "theme could not be read" });
  } finally {
    inFlight = false;
  }
}

function refreshOmarchy(): void {
  if (currentPref !== "omarchy" || typeof globalThis.fetch !== "function") return;
  void fetchOmarchy();
}

function startPolling(): void {
  stopPolling();
  if (typeof globalThis.setInterval !== "function") return;
  pollTimer = setInterval(() => {
    try {
      if (globalThis.document?.visibilityState === "hidden") return;
      refreshOmarchy();
    } catch {
      refreshOmarchy();
    }
  }, POLL_MS);
}

function bindOmarchyEvents(): void {
  if (eventsBound) return;
  try {
    globalThis.window?.addEventListener("focus", () => { if (currentPref === "omarchy") refreshOmarchy(); });
    globalThis.document?.addEventListener?.("visibilitychange", () => {
      if (currentPref !== "omarchy") { stopPolling(); return; }
      if (globalThis.document?.visibilityState === "hidden") stopPolling();
      else { refreshOmarchy(); startPolling(); }
    });
    eventsBound = true;
  } catch {
    // no event targets: polling still works
  }
}

/** Resolve, apply to <html>, and notify subscribers. No DOM is safe (e.g. tests). */
export function applyTheme(pref: ThemePref = currentPref): ResolvedTheme {
  if (pref !== "omarchy") {
    // Leaving Omarchy (or applying any built-in scheme) must leave no inline tokens behind.
    stopPolling();
    clearOmarchyTokens();
    lastVersion = null;
    appliedVersion = null;
    if (currentPref === "omarchy") setStatus({ status: "off" });
  }
  let resolved: ResolvedTheme;
  if (pref === "omarchy") {
    if (currentPref !== "omarchy") {
      lastVersion = null;
      appliedVersion = null;
    }
    // Apply the cached palette synchronously to avoid a flash, then let the
    // fresh fetch correct it. With no cache, fall back to system resolution.
    if (!applyCached()) {
      resolved = resolveTheme("omarchy", systemPrefersDark());
      try {
        const root = globalThis.document?.documentElement;
        if (root) {
          root.setAttribute("data-theme", resolved);
          root.style.colorScheme = resolved;
        }
      } catch { /* no DOM */ }
    } else {
      resolved = currentResolved;
    }
    if (!omarchyStatus || omarchyStatus.status === "off") {
      omarchyStatus = { status: readOmarchyCache() ? "ok" : "loading" };
    }
    startPolling();
    bindOmarchyEvents();
  } else {
    resolved = resolveTheme(pref, systemPrefersDark());
    try {
      const doc = globalThis.document;
      const root = doc?.documentElement;
      if (root) {
        root.setAttribute("data-theme", resolved);
        root.style.colorScheme = resolved;
      }
    } catch {
      // DOM unavailable: keep the in-memory state so hooks still work.
    }
  }
  currentPref = pref;
  currentResolved = resolved;
  if (pref === "omarchy") refreshOmarchy();
  notify();
  return resolved;
}

/** Reset in-memory Omarchy state. Used by tests to isolate theme switches. */
export function resetOmarchyStateForTests(): void {
  stopPolling();
  lastVersion = null;
  appliedVersion = null;
  inFlight = false;
  omarchyStatus = { status: "off" };
  currentPref = "system";
}

function notify(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* a broken subscriber must not stop the rest */ }
  }
}

/** Store the preference and apply it immediately. */
export function setThemePref(pref: ThemePref): void {
  try {
    globalThis.localStorage?.setItem(THEME_KEY, pref);
  } catch {
    // storage unavailable: still apply for this session
  }
  applyTheme(pref);
}

/**
 * Apply the stored preference once, then keep in sync with OS changes and
 * storage events from other tabs. Safe to call more than once.
 */
export function initTheme(): void {
  const pref = getThemePref();
  applyTheme(pref);
  if (initialized) return;
  initialized = true;

  try {
    if (typeof globalThis.matchMedia === "function") {
      const mq = globalThis.matchMedia(DARK_QUERY);
      mediaQuery = mq;
      const onChange = () => {
        if (currentPref === "system") applyTheme("system");
      };
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
      else if (typeof mq.addListener === "function") mq.addListener(onChange); // older browsers
    }
  } catch {
    // matchMedia unavailable: system mode stays at the resolved value at init.
  }

  try {
    globalThis.window?.addEventListener("storage", (event: StorageEvent) => {
      if (event.key !== null && event.key !== THEME_KEY && event.key !== OMARCHY_CACHE_KEY) return;
      if (event.key === OMARCHY_CACHE_KEY && currentPref !== "omarchy") return;
      const next = getThemePref();
      applyTheme(next);
    });
  } catch {
    // no window: nothing else to listen to.
  }
}

/** Keep the media query alive (and discoverable) for the lifetime of the page. */
export function themeMediaQuery(): MediaQueryList | null {
  return mediaQuery;
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function getPrefSnapshot(): ThemePref { return currentPref; }
function getResolvedSnapshot(): ResolvedTheme { return currentResolved; }
function getOmarchySnapshot(): OmarchyStatus { return omarchyStatus; }

/** { pref, resolved, omarchy, setPref } for Settings UI; initTheme() should run at startup. */
export function useTheme(): {
  pref: ThemePref;
  resolved: ResolvedTheme;
  omarchy: OmarchyStatus;
  setPref: (pref: ThemePref) => void;
} {
  const pref = useSyncExternalStore(subscribe, getPrefSnapshot, getPrefSnapshot);
  const resolved = useSyncExternalStore(subscribe, getResolvedSnapshot, getResolvedSnapshot);
  const omarchy = useSyncExternalStore(subscribe, getOmarchySnapshot, getOmarchySnapshot);
  return { pref, resolved, omarchy, setPref: setThemePref };
}
