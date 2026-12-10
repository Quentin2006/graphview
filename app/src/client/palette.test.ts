import { describe, expect, it } from "vitest";
import { parsePaletteQuery } from "./Palette.tsx";

describe("parsePaletteQuery", () => {
  it("treats a leading > as actions mode, after trimming", () => {
    expect(parsePaletteQuery(">run")).toEqual({ actionMode: true, needle: "run" });
    expect(parsePaletteQuery(" >Run ")).toEqual({ actionMode: true, needle: "run" });
    expect(parsePaletteQuery(">")).toEqual({ actionMode: true, needle: "" });
  });

  it("escapes >> to a literal > search", () => {
    expect(parsePaletteQuery(">>run")).toEqual({ actionMode: false, needle: ">run" });
    expect(parsePaletteQuery(" >> ")).toEqual({ actionMode: false, needle: ">" });
  });

  it("leaves plain queries as trimmed lowercase search", () => {
    expect(parsePaletteQuery("  Foo ")).toEqual({ actionMode: false, needle: "foo" });
    expect(parsePaletteQuery("")).toEqual({ actionMode: false, needle: "" });
  });
});
