import { describe, expect, it } from "vitest";
import type { OmarchyColors } from "../shared/omarchy.ts";
import { OMARCHY_COLOR_TOKENS, contrast, omarchyTokens, parseHex } from "./omarchyPalette.ts";

function theme(overrides: Partial<OmarchyColors> = {}): OmarchyColors {
  return {
    background: "#1a1b26", foreground: "#a9b1d6", accent: "#7aa2f7", cursor: null,
    selectionBackground: null, selectionForeground: null,
    ansi: ["#15161e", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
      null, null, null, null, null, null, null, null],
    muted: null, darkBackground: null, darkerBackground: null, lighterBackground: null,
    darkForeground: null, lightForeground: null, brightForeground: null,
    selection: null, declaredMode: null,
    ...overrides,
  };
}

const light = theme({ background: "#fafafa", foreground: "#383a42", accent: "#4078f2" });
const ugly = theme({
  background: "#777777", foreground: "#808080", accent: "#888888",
  ansi: Array(16).fill(null),
});

/** The user's active theme, as read from ~/.local/state/omarchy/current/theme. */
const gruvbox = theme({
  background: "#282828", foreground: "#d4be98", accent: "#7daea3",
  muted: "#665c54", darkBackground: "#1e1e1e", lighterBackground: "#3c3836",
  lightForeground: "#bdae93", selectionBackground: "#504945", declaredMode: "dark",
  ansi: ["#282828", "#ea6962", "#a9b665", "#d8a657", "#7daea3", "#d3869b", "#89b482", "#d4be98",
    "#665c54", "#ea6962", "#a9b665", "#d8a657", "#7daea3", "#d3869b", "#89b482", "#d4be98"],
});

describe("omarchyTokens", () => {
  it("returns every colour token as a valid colour string", () => {
    for (const [label, colors, mode] of [
      ["dark", theme(), "dark"], ["light", light, "light"], ["ugly", ugly, "dark"],
    ] as const) {
      const tokens = omarchyTokens(colors, mode);
      expect(Object.keys(tokens).sort()).toEqual([...OMARCHY_COLOR_TOKENS].sort());
      for (const key of OMARCHY_COLOR_TOKENS) {
        expect(tokens[key], `${label} ${key}`).toMatch(/^(#[0-9a-f]{6}|rgba\(\d+, \d+, \d+, [\d.]+\)|0 8px 24px rgba.*|0\.\d+)$/i);
      }
    }
  });

  it("uses theme background and foreground for surfaces and text", () => {
    const tokens = omarchyTokens(theme(), "dark");
    expect(tokens["--bg"]).toBe("#1a1b26");
    expect(tokens["--text"]).toBe("#a9b1d6");
    expect(tokens["--panel"]).not.toBe(tokens["--bg"]);
  });

  it("guarantees contrast for text, muted, accent text and accent foreground", () => {
    for (const [label, colors, mode] of [
      ["dark", theme(), "dark"], ["light", light, "light"], ["ugly", ugly, "dark"], ["gruvbox", gruvbox, "dark"],
    ] as const) {
      const tokens = omarchyTokens(colors, mode);
      expect(contrast(tokens["--text"], tokens["--bg"]), `${label} text/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens["--muted"], tokens["--bg"]), `${label} muted/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens["--muted"], tokens["--surface"]), `${label} muted/surface`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens["--accent-text"], tokens["--bg"]), `${label} accent-text/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens["--accent-fg"], tokens["--accent"]), `${label} accent-fg/accent`).toBeGreaterThanOrEqual(4.5);
      for (const key of ["--add", "--del", "--file", "--waiting", "--ready", "--running", "--done", "--you", "--check", "--failed", "--attention", "--arch"]) {
        expect(contrast(tokens[key], tokens["--bg"]), `${label} ${key}/bg`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("maps ANSI colours to status and diff tokens", () => {
    const tokens = omarchyTokens(theme(), "dark");
    expect(tokens["--add"]).toBe(tokens["--done"]);
    expect(tokens["--del"]).toBe(tokens["--failed"]);
    expect(tokens["--you"]).toBe(tokens["--del"]);
    expect(tokens["--check"]).toBe(tokens["--attention"]);
    expect(tokens["--running"]).toBe(tokens["--arch"]);
    expect(tokens["--on-status"]).toMatch(/^#/);
  });

  it("falls back to built-in palette values for null ANSI entries", () => {
    const dark = omarchyTokens(theme({ ansi: Array(16).fill(null) }), "dark");
    const lightTokens = omarchyTokens(light, "light");
    expect(dark["--add"]).toBe(contrast("#62b886", dark["--bg"]) >= 3 ? "#62b886" : dark["--add"]);
    expect(lightTokens["--file"]).not.toBe(dark["--file"]);
    expect(dark["--running"]).not.toBe(dark["--add"]);
  });

  it("prefers colors.accent, then ansi[4]", () => {
    expect(omarchyTokens(theme({ accent: "#ff0000" }), "dark")["--accent"]).toBe("#ff0000");
    expect(omarchyTokens(theme({ accent: null }), "dark")["--accent"]).toBe("#7aa2f7");
    expect(omarchyTokens(theme({ accent: null, ansi: Array(16).fill(null) }), "dark")["--accent"]).toBe("#6f9bf0");
  });

  it("uses the user's gruvbox palette instead of the built-in blue/green/purple", () => {
    const tokens = omarchyTokens(gruvbox, "dark");
    expect(tokens["--bg"]).toBe("#282828");
    expect(tokens["--text"]).toBe("#d4be98");
    expect(tokens["--accent"]).toBe("#7daea3");
    // The theme's own ANSI colours, not Graphview's old defaults.
    expect(tokens["--add"]).toBe("#a9b665");
    expect(tokens["--del"]).toBe("#ea6962");
    expect(tokens["--file"]).toBe("#7daea3");
    expect(tokens["--check"]).toBe("#d8a657");
    expect(tokens["--running"]).toBe("#d3869b");
    // waiting derives from the theme's muted brown, nudged only to reach 3:1.
    expect(tokens["--waiting"]).not.toMatch(/^#62b886$/);
    expect(contrast(tokens["--waiting"], "#282828")).toBeGreaterThanOrEqual(3);
    expect(parseHex(tokens["--waiting"])!.r).toBeGreaterThan(parseHex(tokens["--waiting"])!.b);
    // Native surface shades from colors.toml, not neutral greys.
    expect(tokens["--panel"]).toBe("#1e1e1e");
    expect(tokens["--surface"]).toBe("#3c3836");
    expect(tokens["--bubble"]).toBe("#3c3836");
  });

  it("keeps a theme accent unchanged even when contrast nudging is needed for text", () => {
    const tokens = omarchyTokens(gruvbox, "dark");
    // --accent is verbatim; only the text-on-background variant is nudged.
    expect(tokens["--accent"]).toBe("#7daea3");
    expect(contrast(tokens["--accent-text"], "#282828")).toBeGreaterThanOrEqual(4.5);
  });
});

describe("colour helpers", () => {
  it("parses short, long and 0x hex and rejects junk", () => {
    expect(parseHex("#abc")).toEqual({ r: 170, g: 187, b: 204 });
    expect(parseHex("0x1a1b26")).toEqual({ r: 26, g: 27, b: 38 });
    expect(parseHex("#gggggg")).toBeNull();
    expect(parseHex(null)).toBeNull();
  });

  it("computes known contrast ratios", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 1);
    expect(contrast("#777777", "#777777")).toBeCloseTo(1, 2);
  });
});
