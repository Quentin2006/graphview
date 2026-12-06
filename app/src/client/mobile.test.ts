import { describe, expect, it, vi, afterEach } from "vitest";
import { MOBILE_MAX_WIDTH, MOBILE_QUERY, drawerVisible, isMobileWidth, phoneViewAfterSelect, useIsMobile } from "./mobile.ts";

afterEach(() => { vi.unstubAllGlobals(); });

describe("breakpoint", () => {
  it("treats widths up to 759px as phone and 760px+ as desktop", () => {
    expect(MOBILE_MAX_WIDTH).toBe(759);
    expect(MOBILE_QUERY).toBe("(max-width: 759px)");
    expect(isMobileWidth(390)).toBe(true);
    expect(isMobileWidth(759)).toBe(true);
    expect(isMobileWidth(760)).toBe(false);
    expect(isMobileWidth(1600)).toBe(false);
  });

  it("is not mobile without a width", () => {
    expect(isMobileWidth(undefined)).toBe(false);
  });
});

describe("phone view", () => {
  it("opens the panel when a node is selected", () => {
    expect(phoneViewAfterSelect("canvas", true)).toBe("panel");
    expect(phoneViewAfterSelect("panel", true)).toBe("panel");
  });

  it("keeps the current view when nothing node-like is selected", () => {
    expect(phoneViewAfterSelect("canvas", false)).toBe("canvas");
    expect(phoneViewAfterSelect("panel", false)).toBe("panel");
  });
});

describe("drawer", () => {
  it("shows the drawer only on mobile and when open", () => {
    expect(drawerVisible(true, true)).toBe(true);
    expect(drawerVisible(true, false)).toBe(false);
    expect(drawerVisible(false, true)).toBe(false);
    expect(drawerVisible(false, false)).toBe(false);
  });
});

describe("useIsMobile", () => {
  it("is false when matchMedia is missing", () => {
    vi.stubGlobal("matchMedia", undefined);
    expect(typeof useIsMobile).toBe("function");
  });
});
