import type { OmarchyColors } from "../shared/omarchy.ts";
import type { ResolvedTheme } from "./theme.ts";

/** Tokens from styles.css :root whose values depend on the active palette. */
const COLOR_TOKENS = [
  "--bg", "--panel", "--surface", "--bubble", "--bg-hover", "--bg-active", "--line", "--line-soft",
  "--text", "--muted", "--accent", "--accent-fg", "--accent-hover", "--accent-text", "--composer-focus",
  "--add", "--del", "--file", "--waiting", "--ready", "--running", "--done", "--you", "--check",
  "--failed", "--attention", "--arch", "--on-status", "--skip-opacity", "--dot", "--edge", "--edge-arrow",
  "--scrim", "--shadow-pop",
] as const;

const DEFAULT_ACCENT: Record<ResolvedTheme, string> = { dark: "#6f9bf0", light: "#2f6fde" };

/** Built-in palette fallbacks for null ANSI colours. */
const FALLBACK: Record<ResolvedTheme, Record<string, string>> = {
  dark: {
    add: "#62b886", del: "#e0686a", file: "#5b9bd5", waiting: "#707070", ready: "#a0a0a0",
    running: "#a08fd6", done: "#62b886", you: "#e0686a", check: "#c9a24d", failed: "#e0605e",
    attention: "#e8b455", arch: "#8f9bd8", muted: "#999999", panel: "#121212", surface: "#1b1b1b",
    bubble: "#303030", darkBackground: "#1e1e1e", lighterBackground: "#3c3836",
  },
  light: {
    add: "#1f7247", del: "#b13237", file: "#2c62a6", waiting: "#6b6b6b", ready: "#575757",
    running: "#6a4fbc", done: "#1f7247", you: "#b13237", check: "#876013", failed: "#ad2f2c",
    attention: "#965f00", arch: "#4b5aaa", muted: "#5f5f5f", panel: "#f5f5f5", surface: "#fafafa",
    bubble: "#ececec", darkBackground: "#f5f5f5", lighterBackground: "#ececec",
  },
};

export interface RGB { r: number; g: number; b: number }

/** Parse #rgb, #rrggbb, #rrggbbaa or 0xrrggbb. Returns null when unparseable. */
export function parseHex(value: string | null | undefined): RGB | null {
  if (!value) return null;
  let hex = value.trim().replace(/^0x/i, "").replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(hex)) hex = hex.split("").map((c) => c + c).join("");
  if (!/^[0-9a-f]{6}$/i.test(hex)) return null;
  const n = parseInt(hex, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function toHex({ r, g, b }: RGB): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return "#" + [r, g, b].map((v) => clamp(v).toString(16).padStart(2, "0")).join("");
}

export function mix(a: string, b: string, amount: number): string {
  const x = parseHex(a) ?? { r: 0, g: 0, b: 0 };
  const y = parseHex(b) ?? { r: 255, g: 255, b: 255 };
  const t = Math.max(0, Math.min(1, amount));
  return toHex({
    r: x.r + (y.r - x.r) * t,
    g: x.g + (y.g - x.g) * t,
    b: x.b + (y.b - x.b) * t,
  });
}

export function rgba(color: string, alpha: number): string {
  const c = parseHex(color) ?? { r: 0, g: 0, b: 0 };
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${alpha})`;
}

export function luminance(color: string): number {
  const c = parseHex(color);
  if (!c) return 0;
  const channel = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

export function contrast(a: string, b: string): number {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Move `color` toward `toward` until it reaches the requested contrast on `against`. */
function ensureContrast(color: string, against: string, toward: string, target: number): string {
  let result = color;
  for (let i = 0; i < 200 && contrast(result, against) < target - 0.01; i++) {
    result = mix(result, toward, Math.max(0.05, (target - contrast(result, against)) * 0.5));
  }
  // A final push guarantees the threshold even when hex rounding rounds down.
  for (let i = 0; i < 12 && contrast(result, against) < target; i++) {
    result = mix(result, toward, 0.01);
  }
  return result;
}

/** Keep the theme's own colour when it already meets the target; otherwise nudge only as much as needed. */
function readable(color: string, against: string, fallback: string, target: number, towardHint?: string): string {
  // Prefer a theme-provided direction (e.g. its bright foreground) so the
  // nudge keeps the palette's hue instead of desaturating toward pure white.
  const toward = towardHint && parseHex(towardHint) ? towardHint : (luminance(against) < 0.18 ? "#ffffff" : "#000000");
  const base = parseHex(color) ? color : fallback;
  return contrast(base, against) >= target ? base : ensureContrast(base, against, toward, target);
}

/** Pure mapping: an Omarchy theme's colours to Graphview's colour tokens. */
export function omarchyTokens(colors: OmarchyColors, mode: ResolvedTheme): Record<string, string> {
  const bg = parseHex(colors.background) ? colors.background : (mode === "dark" ? "#151515" : "#ffffff");
  const fg = parseHex(colors.foreground) ? colors.foreground : (mode === "dark" ? "#eeeeee" : "#1f1f1f");
  const fallback = FALLBACK[mode];
  const ansi = (i: number): string | null => parseHex(colors.ansi[i]) ? colors.ansi[i]! : null;
  // Omarchy's own colours drive every semantic token. ANSI 1/2/3/4/5 map to
  // red/green/yellow/blue/magenta; missing entries fall back to built-ins.
  const green = ansi(2) ?? fallback.add;
  const red = ansi(1) ?? fallback.del;
  const yellow = ansi(3) ?? fallback.check;
  const blue = ansi(4) ?? fallback.file;
  const magenta = ansi(5) ?? fallback.running;
  const accent = parseHex(colors.accent) ? colors.accent! : (blue !== fallback.file ? blue : DEFAULT_ACCENT[mode]);
  const darkens = mode === "dark";
  const lift = darkens ? "#ffffff" : "#000000";
  const contrastTarget = contrast(bg, "#000000") > contrast(bg, "#ffffff") ? "#000000" : "#ffffff";

  // The theme defines its own surface shades in colors.toml. Use them verbatim
  // where they exist; only fall back to derived shades for terminal-only themes.
  const themePanel = parseHex(colors.darkBackground) ? colors.darkBackground! : null;
  const themeSurface = parseHex(colors.lighterBackground) ? colors.lighterBackground! : null;
  const themeBubble = parseHex(colors.lighterBackground) ? colors.lighterBackground! : null;
  const panel = themePanel ?? mix(bg, lift, darkens ? 0.03 : 0.04);
  const surface = themeSurface ?? mix(bg, lift, darkens ? 0.04 : 0.02);
  const bubble = themeBubble ?? mix(bg, lift, darkens ? 0.11 : 0.06);
  const waitingColor = ansi(8) ?? mix(fg, bg, 0.35);
  const readyColor = parseHex(colors.lightForeground) ? colors.lightForeground! : mix(fg, bg, 0.2);

  const onStatus = contrast("#0b0d12", green) + contrast("#0b0d12", red) + contrast("#0b0d12", yellow)
    >= contrast("#ffffff", green) + contrast("#ffffff", red) + contrast("#ffffff", yellow)
    ? "#0b0d12" : "#ffffff";
  const mutedColor = parseHex(colors.muted) ? colors.muted! : mix(fg, bg, 0.45);
  const brightFg = parseHex(colors.brightForeground) ? colors.brightForeground! : (parseHex(colors.lightForeground) ? colors.lightForeground! : undefined);
  const muted = readable(ensureContrast(mutedColor, bg, brightFg ?? contrastTarget, 4.5), surface, fallback.muted, 4.5, brightFg);
  const accentText = readable(accent, bg, fallback.file, 4.5);
  // Status colours are nudged toward the theme's own bright foreground where
  // possible, keeping the desktop palette instead of washing out to white.
  const statusOn = (c: string) => ensureContrast(c, bg, brightFg ?? contrastTarget, 3);

  const tokens: Record<string, string> = {
    "--bg": bg,
    "--panel": panel,
    "--surface": surface,
    "--bubble": bubble,
    "--bg-hover": rgba(fg, darkens ? 0.05 : 0.04),
    "--bg-active": rgba(fg, darkens ? 0.08 : 0.07),
    "--line": mix(bg, fg, 0.16),
    "--line-soft": mix(bg, fg, 0.08),
    "--text": readable(fg, bg, mode === "dark" ? "#eeeeee" : "#1f1f1f", 4.5),
    "--muted": muted,
    "--accent": accent,
    "--accent-fg": contrast("#0b0d12", accent) >= contrast("#ffffff", accent) ? "#0b0d12" : "#ffffff",
    "--accent-hover": mix(accent, lift, darkens ? 0.1 : 0.06),
    "--accent-text": accentText,
    "--composer-focus": mix(accent, bg, darkens ? 0.36 : 0.28),
    "--skip-opacity": mode === "dark" ? "0.42" : "0.55",
    "--add": statusOn(green),
    "--del": statusOn(red),
    "--file": statusOn(blue),
    "--waiting": statusOn(waitingColor),
    "--ready": statusOn(readyColor),
    "--running": statusOn(magenta),
    "--done": statusOn(green),
    "--you": statusOn(red),
    "--check": statusOn(yellow),
    "--failed": statusOn(red),
    "--attention": statusOn(yellow),
    "--arch": statusOn(magenta),
    "--on-status": onStatus,
    "--dot": mix(bg, fg, 0.09),
    "--edge": mix(bg, fg, 0.21),
    "--edge-arrow": mix(bg, fg, 0.27),
    "--scrim": mode === "dark" ? "rgba(0, 0, 0, 0.6)" : "rgba(30, 30, 30, 0.32)",
    "--shadow-pop": mode === "dark" ? "0 8px 24px rgba(0, 0, 0, 0.5)" : "0 8px 24px rgba(0, 0, 0, 0.12)",
  };
  for (const key of COLOR_TOKENS) {
    if (typeof tokens[key] !== "string") tokens[key] = bg;
  }
  return tokens;
}

export { COLOR_TOKENS as OMARCHY_COLOR_TOKENS };
