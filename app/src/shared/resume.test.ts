import { describe, expect, it } from "vitest";
import { RETURN_DIGEST_GAP_MS, shouldRenderDigestBanner, shouldShowReturnDigest } from "./resume.ts";

describe("return digest trigger", () => {
  it("shows after 30 minutes away, but not before or without a saved activity time", () => {
    const now = 1_000_000_000;
    expect(shouldShowReturnDigest(now - RETURN_DIGEST_GAP_MS, now)).toBe(true);
    expect(shouldShowReturnDigest(now - RETURN_DIGEST_GAP_MS + 1, now)).toBe(false);
    expect(shouldShowReturnDigest(0, now)).toBe(false);
  });

  it("renders the banner only when there are digest events and it has not been dismissed", () => {
    expect(shouldRenderDigestBanner(1, false)).toBe(true);
    expect(shouldRenderDigestBanner(0, false)).toBe(false);
    expect(shouldRenderDigestBanner(1, true)).toBe(false);
  });
});
