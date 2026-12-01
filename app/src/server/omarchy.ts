import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { OmarchyColors, OmarchyTheme } from "../shared/omarchy.ts";

/**
 * Omarchy stages the active theme under XDG state (see `omarchy-theme-set`),
 * not under ~/.config. Older releases used ~/.config/omarchy/current/theme;
 * both are probed, in that order. OMARCHY_THEME_DIR still wins outright.
 */
export function defaultOmarchyThemeDir(): string {
  const override = process.env.OMARCHY_THEME_DIR;
  if (override) return override;
  const home = homedir();
  const stateDir = join(process.env.XDG_STATE_HOME || join(home, ".local", "state"), "omarchy", "current", "theme");
  if (existsSync(stateDir)) return stateDir;
  return join(home, ".config/omarchy/current/theme");
}

/** Candidate active theme directories, newest layout first. Used to find theme.name. */
export function omarchyThemeDirs(): string[] {
  const override = process.env.OMARCHY_THEME_DIR;
  if (override) return [override];
  const home = homedir();
  const out = [join(process.env.XDG_STATE_HOME || join(home, ".local", "state"), "omarchy", "current", "theme")];
  const legacy = join(home, ".config/omarchy/current/theme");
  if (!out.includes(legacy)) out.push(legacy);
  return out;
}

type PartialColors = {
  background?: string;
  foreground?: string;
  accent?: string | null;
  cursor?: string | null;
  selectionBackground?: string | null;
  selectionForeground?: string | null;
  muted?: string | null;
  darkBackground?: string | null;
  darkerBackground?: string | null;
  lighterBackground?: string | null;
  darkForeground?: string | null;
  lightForeground?: string | null;
  brightForeground?: string | null;
  selection?: string | null;
  declaredMode?: "light" | "dark" | null;
  ansi: (string | null | undefined)[];
};

const emptyColors = (): PartialColors => ({ ansi: Array(16).fill(undefined) });

/** Accept #rgb, #rrggbb, #rrggbbaa and 0xrrggbb; anything else is null. */
export function normalizeColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim().replace(/^['"]|['"]$/g, "").trim();
  if (/^0x/i.test(value)) value = `#${value.slice(2)}`;
  const hex = value.startsWith("#") ? value.slice(1) : null;
  if (hex === null || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const short = hex.slice(0, 3);
  const full = hex.slice(0, 6);
  if (hex.length === 3 || hex.length === 4) return `#${short.toLowerCase().split("").map((c) => c + c).join("")}`;
  if (hex.length === 6 || hex.length === 8) return `#${full.toLowerCase()}`;
  return null;
}

/** Split a TOML-ish / conf line into key and value, ignoring comments and blank lines. */
function lineParts(line: string): { key: string; value: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";") || trimmed.startsWith("[")) return null;
  const eq = trimmed.indexOf("=");
  if (eq < 0) {
    // kitty.conf uses whitespace between key and value.
    const words = trimmed.split(/\s+/);
    if (words.length < 2) return null;
    return { key: words[0].toLowerCase(), value: words.slice(1).join(" ") };
  }
  return { key: trimmed.slice(0, eq).trim().toLowerCase(), value: trimmed.slice(eq + 1).trim() };
}

/** Strip a trailing comment when it is outside quotes (values here never contain '#' otherwise). */
function cleanValue(value: string): string {
  let out = value.trim();
  if (out.includes("#") && !out.startsWith("#") && !out.startsWith("'#") && !out.startsWith("\"#")) {
    // A '#rrggbb' value starts with #; an inline comment follows whitespace.
    const match = out.match(/\s+#/);
    if (match) out = out.slice(0, match.index).trim();
  }
  if ((out.startsWith("\"") && out.endsWith("\"")) || (out.startsWith("'") && out.endsWith("'"))) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

type ColorField = Exclude<keyof PartialColors, "ansi" | "declaredMode">;

function setOnce(target: PartialColors, field: ColorField, value: string | null | undefined): void {
  if (value == null || target[field] != null) return;
  (target as Record<string, unknown>)[field] = value;
}

function setAnsi(target: PartialColors, index: number, value: string | null | undefined): void {
  if (value == null || !Number.isInteger(index) || index < 0 || index > 15 || target.ansi[index] != null) return;
  target.ansi[index] = value;
}

const ANSI_NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
/** Omarchy's colors.toml names the palette after the terminal colours (black..white). */
const NATIVE_ANSI: Record<string, number> = {
  black: 0, red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, cyan: 6, white: 7,
  bright_black: 8, bright_red: 9, bright_green: 10, bright_yellow: 11,
  bright_blue: 12, bright_magenta: 13, bright_cyan: 14, bright_white: 15,
};

async function readText(dir: string, file: string): Promise<string | null> {
  try {
    return await readFile(join(dir, file), "utf8");
  } catch {
    return null;
  }
}

/**
 * Parse Omarchy's native colors.toml (the palette every generated app config
 * derives from). Keys are named colours — not `color0`..`color15` — and a
 * `mode = "light" | "dark"` key marks the variant.
 */
export function parseNativeColorsToml(text: string): PartialColors {
  const out = emptyColors();
  for (const line of text.split(/\r?\n/)) {
    const parts = lineParts(line);
    if (!parts) continue;
    const raw = cleanValue(parts.value);
    if (parts.key === "mode") {
      if (raw === "light" || raw === "dark") out.declaredMode = raw;
      continue;
    }
    const color = normalizeColor(raw);
    if (color === null) continue;
    switch (parts.key) {
      case "background": setOnce(out, "background", color); break;
      case "foreground": setOnce(out, "foreground", color); break;
      case "accent": setOnce(out, "accent", color); break;
      case "cursor": setOnce(out, "cursor", color); break;
      case "selection": setOnce(out, "selection", color); break;
      case "selection_background": setOnce(out, "selectionBackground", color); break;
      case "selection_foreground": setOnce(out, "selectionForeground", color); break;
      case "muted": setOnce(out, "muted", color); break;
      case "dark_background": setOnce(out, "darkBackground", color); break;
      case "darker_background": setOnce(out, "darkerBackground", color); break;
      case "lighter_background": setOnce(out, "lighterBackground", color); break;
      case "dark_foreground": setOnce(out, "darkForeground", color); break;
      case "light_foreground": setOnce(out, "lightForeground", color); break;
      case "bright_foreground": setOnce(out, "brightForeground", color); break;
      default: {
        const index = NATIVE_ANSI[parts.key];
        if (index !== undefined) setAnsi(out, index, color);
      }
    }
  }
  // colors.toml has no explicit cursor; the generated terminal configs do.
  return out;
}

/** Legacy colors.toml with color0..color15 keys, still accepted for compatibility. */
function parseColorsToml(text: string): PartialColors {
  const out = emptyColors();
  for (const line of text.split(/\r?\n/)) {
    const parts = lineParts(line);
    if (!parts) continue;
    const color = normalizeColor(cleanValue(parts.value));
    if (color === null) continue;
    switch (parts.key) {
      case "background": setOnce(out, "background", color); break;
      case "foreground": setOnce(out, "foreground", color); break;
      case "accent": setOnce(out, "accent", color); break;
      case "cursor": setOnce(out, "cursor", color); break;
      case "selection_background": setOnce(out, "selectionBackground", color); break;
      case "selection_foreground": setOnce(out, "selectionForeground", color); break;
      default: {
        const match = /^color(\d+)$/.exec(parts.key);
        if (match) setAnsi(out, Number(match[1]), color);
      }
    }
  }
  return out;
}

function parseAlacrittyToml(text: string): PartialColors {
  const out = emptyColors();
  let table = "";
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      table = trimmed.slice(1, -1).trim().toLowerCase();
      continue;
    }
    const parts = lineParts(line);
    if (!parts) continue;
    const value = normalizeColor(cleanValue(parts.value));
    if (value === null) continue;
    switch (table) {
      case "colors.primary":
        if (parts.key === "background") setOnce(out, "background", value);
        if (parts.key === "foreground") setOnce(out, "foreground", value);
        break;
      case "colors.normal":
      case "colors.bright": {
        const idx = ANSI_NAMES.indexOf(parts.key as typeof ANSI_NAMES[number]);
        if (idx >= 0) setAnsi(out, idx + (table === "colors.bright" ? 8 : 0), value);
        break;
      }
      case "colors.cursor":
        setOnce(out, "cursor", value);
        break;
      case "colors.selection":
        if (parts.key === "background") setOnce(out, "selectionBackground", value);
        if (parts.key === "text") setOnce(out, "selectionForeground", value);
        break;
    }
  }
  // Bright colours absent from the theme inherit the normal ones.
  for (let i = 0; i < 8; i++) if (out.ansi[i + 8] == null) out.ansi[i + 8] = out.ansi[i];
  return out;
}

function parseGhostty(text: string): PartialColors {
  const out = emptyColors();
  for (const line of text.split(/\r?\n/)) {
    const parts = lineParts(line);
    if (!parts) continue;
    switch (parts.key) {
      case "background": setOnce(out, "background", normalizeColor(cleanValue(parts.value))); break;
      case "foreground": setOnce(out, "foreground", normalizeColor(cleanValue(parts.value))); break;
      case "cursor-color": setOnce(out, "cursor", normalizeColor(cleanValue(parts.value))); break;
      case "selection-background": setOnce(out, "selectionBackground", normalizeColor(cleanValue(parts.value))); break;
      case "palette": {
        for (const entry of cleanValue(parts.value).split(",")) {
          const [index, color, ...rest] = entry.trim().split(/\s*=\s*/);
          const n = Number(index);
          if (rest.length > 0) continue;
          if (Number.isInteger(n) && n >= 0 && n < 16) setAnsi(out, n, normalizeColor(color));
        }
        break;
      }
    }
  }
  return out;
}

function parseKitty(text: string): PartialColors {
  const out = emptyColors();
  for (const line of text.split(/\r?\n/)) {
    const parts = lineParts(line);
    if (!parts) continue;
    const color = normalizeColor(cleanValue(parts.value));
    if (color === null) continue;
    switch (parts.key) {
      case "background": setOnce(out, "background", color); break;
      case "foreground": setOnce(out, "foreground", color); break;
      case "cursor": setOnce(out, "cursor", color); break;
      case "selection_background": setOnce(out, "selectionBackground", color); break;
      case "selection_foreground": setOnce(out, "selectionForeground", color); break;
      default: {
        const match = /^color(\d+)$/.exec(parts.key);
        if (match) setAnsi(out, Number(match[1]), color);
      }
    }
  }
  return out;
}

/** Relative luminance of an #rrggbb colour (sRGB gamma expanded), 0 (black) .. 1 (white). */
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = channels.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function unavailable(reason: string): OmarchyTheme {
  return { available: false, reason };
}

/** The active theme's name lives in the state dir beside `theme/`, not inside it. */
async function themeName(themeDir: string): Promise<string> {
  const dirs = [themeDir, ...omarchyThemeDirs().filter((d) => d !== themeDir)];
  for (const dir of dirs) {
    try {
      const raw = (await readFile(join(dirname(dir), "theme.name"), "utf8")).trim();
      if (raw) return raw;
    } catch {
      // keep looking in the other candidate layouts
    }
  }
  try { return basename(await realpath(themeDir)); } catch { return basename(themeDir); }
}

/** Read only active-state paths; no request input ever reaches this function. */
export async function readOmarchyTheme(themeDir: string): Promise<OmarchyTheme> {
  try {
    let dir = themeDir;
    if (!dir || !existsSync(dir)) {
      // Only the two fixed, internally-computed default locations count as
      // candidates. Arbitrary paths (tests, callers) must stay unavailable.
      const defaults = omarchyThemeDirs();
      const fallback = defaults.find((d) => d !== dir && existsSync(d));
      if (defaults.includes(dir) && fallback) dir = fallback;
      else return unavailable(`No Omarchy theme found at ${themeDir}`);
    }

    let colors: PartialColors | null = null;
    let source = "";
    const sources: [string, (text: string) => PartialColors][] = [
      ["colors.toml", parseNativeColorsToml],
      ["alacritty.toml", parseAlacrittyToml],
      ["ghostty.conf", parseGhostty],
      ["kitty.conf", parseKitty],
    ];
    for (const [file, parse] of sources) {
      const text = await readText(dir, file);
      if (text === null) continue;
      const parsed = parse(text);
      if (parsed.background && parsed.foreground) {
        colors = parsed;
        source = file;
        break;
      }
    }
    if (!colors?.background || !colors.foreground) return unavailable(`No Omarchy colours found in ${dir} (colors.toml, alacritty.toml, ghostty.conf or kitty.conf)`);

    // Older colors.toml files use color0..color15; parse them only when the
    // native palette did not supply the named colours.
    const active = colors;
    if (source === "colors.toml" && active.ansi.every((c) => c == null)) {
      const raw = await readText(dir, "colors.toml");
      if (raw) {
        const legacy = parseColorsToml(raw);
        const slots: (string | null | undefined)[] = active.ansi;
        for (let i = 0; i < 16; i++) {
          if (slots[i] == null) slots[i] = legacy.ansi[i] ?? null;
        }
      }
    }
    // Terminal configs carry cursor/selection details the native palette lacks.
    if (source === "colors.toml") {
      for (const [file, parse] of sources.slice(1)) {
        const text = await readText(dir, file);
        if (text === null) continue;
        const generated = parse(text);
        if (colors.cursor == null && generated.cursor != null) colors.cursor = generated.cursor;
        if (colors.selectionBackground == null && generated.selectionBackground != null) colors.selectionBackground = generated.selectionBackground;
        if (colors.selectionForeground == null && generated.selectionForeground != null) colors.selectionForeground = generated.selectionForeground;
      }
    }

    // Native colors.toml omits black/white: the theme's background and
    // foreground are exactly those terminals slots (see generated ghostty.conf).
    if (colors.ansi[0] == null) colors.ansi[0] = colors.background;
    if (colors.ansi[7] == null) colors.ansi[7] = colors.foreground;
    // Fill in any missing bright ANSI colours.
    for (let i = 0; i < 8; i++) if (colors.ansi[i + 8] == null) colors.ansi[i + 8] = colors.ansi[i];

    const name = await themeName(dir);
    const mode = colors.declaredMode ?? (existsSync(join(dir, "light.mode")) ? "light" : (luminance(colors.background) >= 0.4 ? "light" : "dark"));
    const finalColors: OmarchyColors = {
      background: colors.background,
      foreground: colors.foreground,
      accent: colors.accent ?? null,
      cursor: colors.cursor ?? null,
      selectionBackground: colors.selectionBackground ?? null,
      selectionForeground: colors.selectionForeground ?? null,
      ansi: colors.ansi.map((c) => c ?? null),
      muted: colors.muted ?? null,
      darkBackground: colors.darkBackground ?? null,
      darkerBackground: colors.darkerBackground ?? null,
      lighterBackground: colors.lighterBackground ?? null,
      darkForeground: colors.darkForeground ?? null,
      lightForeground: colors.lightForeground ?? null,
      brightForeground: colors.brightForeground ?? null,
      selection: colors.selection ?? null,
      declaredMode: colors.declaredMode ?? null,
    };
    const version = createHash("sha1").update(JSON.stringify({ name, mode, colors: finalColors })).digest("hex").slice(0, 12);
    return { available: true, name, mode, source, version, colors: finalColors };
  } catch (e) {
    return unavailable(`Could not read Omarchy theme: ${(e as Error)?.message ?? String(e)}`);
  }
}
