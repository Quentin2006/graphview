import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OMARCHY_THEME_PATH } from "../shared/omarchy.ts";
import { defaultOmarchyThemeDir, normalizeColor, omarchyThemeDirs, readOmarchyTheme } from "./omarchy.ts";
import { createApp } from "./app.ts";

const dirs: string[] = [];
const tempRoot = (name: string): string => {
  const root = mkdtempSync(join(tmpdir(), `omarchy-${name}-`));
  dirs.push(root);
  return root;
};
const theme = (name: string): string => {
  const dir = join(tempRoot(name), "theme");
  mkdirSync(dir);
  return dir;
};
const write = (dir: string, file: string, text: string): void => writeFileSync(join(dir, file), text);

beforeEach(() => {
  const home = tempRoot("home");
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_STATE_HOME", undefined);
  vi.stubEnv("OMARCHY_THEME_DIR", join(home, "missing-theme"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const bgDark = "#101010";
const fgLight = "#eeeeee";

describe("readOmarchyTheme", () => {
  it("reads colors.toml with short names, alpha and 0x values", async () => {
    const dir = theme("colors");
    write(dir, "colors.toml", [
      "# Omarchy palette",
      "background = '#101010'",
      "foreground = \"#EEEEEE\"",
      "accent = \"#ff000080\"",
      "cursor = 0xabcdef",
      "selection_background = \"#abc\"",
      "selection_foreground = \"#123456\"",
      "color0 = \"#010101\"",
      "color15 = \"#ffffff\"",
      "color99 = \"#bad\"",
      "nonsense = \"not-a-colour\"",
    ].join("\n"));
    const result = await readOmarchyTheme(dir);
    expect(result.available).toBe(true);
    if (!result.available) return;
    expect(result.source).toBe("colors.toml");
    expect(result.name).toBe("theme");
    expect(result.mode).toBe("dark");
    expect(result.colors).toMatchObject({
      background: bgDark,
      foreground: fgLight,
      accent: "#ff0000",
      cursor: "#abcdef",
      selectionBackground: "#aabbcc",
      selectionForeground: "#123456",
    });
    expect(result.colors.ansi).toHaveLength(16);
    expect(result.colors.ansi[0]).toBe("#010101");
    expect(result.colors.ansi[15]).toBe("#ffffff");
    expect(result.colors.ansi[1]).toBeNull();
  });

  it("reads alacritty.toml tables, converts 0x values and copies missing bright colours", async () => {
    const dir = theme("alacritty");
    write(dir, "alacritty.toml", [
      "[colors.primary]",
      `background = "0x101010"`,
      `foreground = '0xEEEEEE'`,
      "[colors.normal]",
      `black = "#000000"`,
      "red = 0xff0000",
      "green = '#00ff00'",
      "[colors.bright]",
      "black = '#555555'",
      "red = 0xff5555",
      "[colors.cursor]",
      "cursor = '#ffffff'",
      "[colors.selection]",
      "background = '#334455'",
      "text = '#ffeecc'",
    ].join("\n"));
    const result = await readOmarchyTheme(dir);
    expect(result.available).toBe(true);
    if (!result.available) return;
    expect(result.source).toBe("alacritty.toml");
    expect(result.colors.background).toBe(bgDark);
    expect(result.colors.foreground).toBe(fgLight);
    // ANSI 0/7 are filled from the theme's background/foreground, as Omarchy's
    // generated terminal configs do; bright slots inherit the normal ones.
    expect(result.colors.ansi.slice(0, 8)).toEqual(["#000000", "#ff0000", "#00ff00", null, null, null, null, "#eeeeee"]);
    expect(result.colors.ansi.slice(8)).toEqual(["#555555", "#ff5555", "#00ff00", null, null, null, null, "#eeeeee"]);
    expect(result.colors.cursor).toBe("#ffffff");
    expect(result.colors.selectionBackground).toBe("#334455");
    expect(result.colors.selectionForeground).toBe("#ffeecc");
  });

  it("falls back to ghostty.conf and then kitty.conf", async () => {
    const ghostty = theme("ghostty");
    write(ghostty, "ghostty.conf", [
      "# comment",
      "background = #101010",
      "foreground = #eeeeee",
      "cursor-color = #00ff00",
      "selection-background = #223344",
      "palette = 0=#000000",
      "palette = 1=#ff0000",
      "palette = 15=#ffffff",
    ].join("\n"));
    const g = await readOmarchyTheme(ghostty);
    expect(g.available).toBe(true);
    if (g.available) {
      expect(g.source).toBe("ghostty.conf");
      expect(g.colors.cursor).toBe("#00ff00");
      expect(g.colors.selectionBackground).toBe("#223344");
      expect(g.colors.ansi[0]).toBe("#000000");
      expect(g.colors.ansi[1]).toBe("#ff0000");
      expect(g.colors.ansi[15]).toBe("#ffffff");
    }

    const kitty = theme("kitty");
    write(kitty, "kitty.conf", [
      "background #101010",
      "foreground #EEEEEE",
      "color0 #010203",
      "color15 #fefefe",
      "selection_background #123456",
      "cursor #abcdef",
      "unknown #000000",
    ].join("\n"));
    const k = await readOmarchyTheme(kitty);
    expect(k.available).toBe(true);
    if (k.available) {
      expect(k.source).toBe("kitty.conf");
      expect(k.colors.background).toBe(bgDark);
      expect(k.colors.ansi[0]).toBe("#010203");
      expect(k.colors.ansi[8]).toBe("#010203");
      expect(k.colors.selectionBackground).toBe("#123456");
      expect(k.colors.cursor).toBe("#abcdef");
    }
  });

  it("prefers the first source with both background and foreground", async () => {
    const dir = theme("priority");
    write(dir, "colors.toml", "background = '#101010'\nforeground = '#eeeeee'\naccent = '#ff0000'\n");
    write(dir, "alacritty.toml", "[colors.primary]\nbackground = '#ffffff'\nforeground = '#000000'\n");
    const result = await readOmarchyTheme(dir);
    expect(result.available && result.source).toBe("colors.toml");
    expect(result.available && result.colors.accent).toBe("#ff0000");
  });

  it("uses light.mode or infers light from luminance", async () => {
    const dark = theme("dark");
    write(dark, "colors.toml", `background = "${bgDark}"\nforeground = "${fgLight}"\n`);
    const darkResult = await readOmarchyTheme(dark);
    expect(darkResult.available && darkResult.mode).toBe("dark");

    const light = theme("light");
    write(light, "colors.toml", `background = "${bgDark}"\nforeground = "${fgLight}"\n`);
    write(light, "light.mode", "");
    const withMarker = await readOmarchyTheme(light);
    expect(withMarker.available && withMarker.mode).toBe("light");

    const bright = theme("bright");
    write(bright, "colors.toml", "background = '#fafafa'\nforeground = '#111111'\n");
    const inferred = await readOmarchyTheme(bright);
    expect(inferred.available && inferred.mode).toBe("light");
  });

  it("uses theme.name beside the dir, else the realpath basename", async () => {
    const dir = theme("name");
    write(dir, "colors.toml", `background = "${bgDark}"\nforeground = "${fgLight}"\n`);
    const target = join(dir, "actual-theme");
    mkdirSync(target);
    write(target, "colors.toml", `background = "${bgDark}"\nforeground = "${fgLight}"\n`);
    const link = join(dir, "current");
    symlinkSync(target, link, "dir");
    const fromLink = await readOmarchyTheme(link);
    expect(fromLink.available && fromLink.name).toBe("actual-theme");

    writeFileSync(join(dir, "theme.name"), "  My Theme  \n");
    const withName = await readOmarchyTheme(link);
    expect(withName.available && withName.name).toBe("My Theme");
  });

  it("returns unavailable for missing dirs and missing colours without throwing", async () => {
    const missing = await readOmarchyTheme(join(tempRoot("missing"), "theme"));
    expect(missing).toMatchObject({ available: false });
    expect(missing.available === false && missing.reason).toMatch(/No Omarchy theme found/);

    const empty = theme("empty");
    const noColors = await readOmarchyTheme(empty);
    expect(noColors.available).toBe(false);
    if (!noColors.available) expect(noColors.reason).toMatch(/No Omarchy colours/);
  });

  it("changes the version when a colour changes", async () => {
    const dir = theme("version");
    write(dir, "colors.toml", `background = "${bgDark}"\nforeground = "${fgLight}"\naccent = "#ff0000"\n`);
    const first = await readOmarchyTheme(dir);
    const second = await readOmarchyTheme(dir);
    expect(first.available && second.available && first.version === second.version).toBe(true);
    write(dir, "colors.toml", `background = "${bgDark}"\nforeground = "${fgLight}"\naccent = "#00ff00"\n`);
    const third = await readOmarchyTheme(dir);
    expect(first.available && third.available && first.version !== third.version).toBe(true);
  });

  it("honours OMARCHY_THEME_DIR in the default", () => {
    const custom = theme("custom");
    vi.stubEnv("OMARCHY_THEME_DIR", custom);
    expect(defaultOmarchyThemeDir()).toBe(custom);
    expect(omarchyThemeDirs()).toEqual([custom]);
  });

  it.each([undefined, "custom-state"])("prefers the XDG state theme (override: %s), with legacy config as fallback", async (stateOverride) => {
    vi.stubEnv("OMARCHY_THEME_DIR", undefined);
    const home = process.env.HOME!;
    const stateHome = stateOverride ? join(home, stateOverride) : undefined;
    vi.stubEnv("XDG_STATE_HOME", stateHome);
    const state = join(stateHome ?? join(home, ".local", "state"), "omarchy/current/theme");
    const legacy = join(home, ".config/omarchy/current/theme");
    const palette = `background = "${bgDark}"\nforeground = "${fgLight}"\n`;
    expect(omarchyThemeDirs()).toEqual([state, legacy]);
    expect(defaultOmarchyThemeDir()).toBe(legacy); // no state theme on a fresh HOME

    mkdirSync(legacy, { recursive: true });
    write(legacy, "colors.toml", palette);
    write(join(legacy, ".."), "theme.name", "legacy");
    expect(defaultOmarchyThemeDir()).toBe(legacy);
    expect(await readOmarchyTheme(defaultOmarchyThemeDir())).toMatchObject({ available: true, name: "legacy" });

    mkdirSync(state, { recursive: true });
    write(state, "colors.toml", palette);
    write(join(state, ".."), "theme.name", "state");
    expect(defaultOmarchyThemeDir()).toBe(state);
    expect(await readOmarchyTheme(defaultOmarchyThemeDir())).toMatchObject({ available: true, name: "state" });
  });

  it("reads the user's real gruvbox theme (Omarchy native colors.toml)", async () => {
    // Fixture reproduces ~/.local/state/omarchy/current/theme from the user's
    // machine: named palette keys, mode marker, no color0..color15 entries.
    const dir = theme("gruvbox");
    write(dir, "colors.toml", [
      'mode = "dark"',
      '',
      'accent = "#7daea3"',
      'selection = "#504945"',
      'muted = "#665c54"',
      '',
      'background = "#282828"',
      'dark_background = "#1e1e1e"',
      'darker_background = "#161616"',
      'lighter_background = "#3c3836"',
      '',
      'foreground = "#d4be98"',
      'dark_foreground = "#7c6f64"',
      'light_foreground = "#bdae93"',
      'bright_foreground = "#d4be98"',
      '',
      'red = "#ea6962"',
      'yellow = "#d8a657"',
      'orange = "#e1875c"',
      'green = "#a9b665"',
      'cyan = "#89b482"',
      'blue = "#7daea3"',
      'magenta = "#d3869b"',
      'brown = "#70432e"',
      '',
      'bright_red = "#ea6962"',
      'bright_yellow = "#d8a657"',
      'bright_green = "#a9b665"',
      'bright_cyan = "#89b482"',
      'bright_blue = "#7daea3"',
      'bright_magenta = "#d3869b"',
    ].join("\n"));
    write(dir, "alacritty.toml", [
      "[colors.primary]", 'background = "#282828"', 'foreground = "#d4be98"',
      "[colors.cursor]", 'cursor = "#d4be98"',
      "[colors.selection]", 'background = "#504945"', 'text = "#d4be98"',
    ].join("\n"));
    write(join(dir, ".."), "theme.name", "gruvbox\n");

    const result = await readOmarchyTheme(dir);
    expect(result.available).toBe(true);
    if (!result.available) return;
    expect(result.name).toBe("gruvbox");
    expect(result.mode).toBe("dark");
    expect(result.source).toBe("colors.toml");
    expect(result.colors).toMatchObject({
      background: "#282828",
      foreground: "#d4be98",
      accent: "#7daea3",
      muted: "#665c54",
      darkBackground: "#1e1e1e",
      lighterBackground: "#3c3836",
      lightForeground: "#bdae93",
      selectionBackground: "#504945",
      cursor: "#d4be98",
      declaredMode: "dark",
    });
    expect(result.colors.ansi.slice(0, 8)).toEqual([
      "#282828", "#ea6962", "#a9b665", "#d8a657",
      "#7daea3", "#d3869b", "#89b482", "#d4be98",
    ]);
  });

  it("honours mode = light in colors.toml over luminance guessing", async () => {
    const dir = theme("light-mode");
    write(dir, "colors.toml", [
      'mode = "light"',
      'background = "#282828"',
      'foreground = "#d4be98"',
      'accent = "#d8a657"',
      'red = "#ea6962"',
    ].join("\n"));
    const result = await readOmarchyTheme(dir);
    expect(result.available && result.mode).toBe("light");
    expect(result.available && result.colors.ansi[1]).toBe("#ea6962");
  });

  it("normalises colours", () => {
    expect(normalizeColor("#ABC")).toBe("#aabbcc");
    expect(normalizeColor("0x123456")).toBe("#123456");
    expect(normalizeColor("#12345678")).toBe("#123456");
    expect(normalizeColor("' #123456 '")).toBe("#123456");
    expect(normalizeColor("nope")).toBeNull();
  });
});

describe("Omarchy theme route", () => {
  it("GETs the active theme without caching", async () => {
    const dir = theme("route");
    write(dir, "colors.toml", `background = "${bgDark}"\nforeground = "${fgLight}"\n`);
    const app = createApp({ projectDir: dir, omarchyThemeDir: dir });
    const res = await app.request(OMARCHY_THEME_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({ available: true, source: "colors.toml", colors: { background: bgDark } });
    write(dir, "colors.toml", `background = "#ffffff"\nforeground = "${fgLight}"\n`);
    const again = await (await app.request(OMARCHY_THEME_PATH)).json();
    expect(again.available && again.colors.background).toBe("#ffffff");
    await app.close();
  });
});
