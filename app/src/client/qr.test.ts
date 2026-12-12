import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { qrMatrix } from "./qr.ts";

const bitsOf = (m: boolean[][]) => m.map((r) => r.map((v) => (v ? "1" : "0")).join("")).join("");
const hashOf = (s: string) => {
  const m = qrMatrix(s);
  if (!m) throw new Error("expected a matrix");
  return createHash("sha256").update(bitsOf(m)).digest("hex");
};

describe("qrMatrix (dependency-free client QR encoder)", () => {
  // Hashes captured from a byte-identical cross-check against the reference `qrcode`
  // encoder (EC level M, byte mode) for these example URLs.
  it("matches the reference encoder for a LAN-style URL", () => {
    expect(hashOf("http://192.0.2.10:4317/")).toBe("3d7f79867662ef40487189b4c621fc85f93d8ef9ccfd3853a1dbc6c68680deeb");
  });

  it("matches the reference encoder for the phone (tailnet-style) URL and loopback", () => {
    expect(hashOf("https://example.invalid/")).toBe("499dd0d0b11cc9bbf08ce23bb28b777dbabbaee4dbbf6981383d6aaad42501df");
    expect(hashOf("http://127.0.0.1:4317/")).toBe("fd4012d8a1bdd4e9c0ef90d4f6c4e2f8a4bbd9b502769ef68a4be003339e2720");
  });

  it("sizes the matrix as 4*version+17 and draws finder patterns", () => {
    const m = qrMatrix("https://example.invalid/")!;
    expect(m.length).toBe(25); // version 2
    expect(m.every((r) => r.length === 25)).toBe(true);
    // Top-left finder: dark ring, light ring, dark 3x3 core.
    expect(m[0]!.slice(0, 7)).toEqual([true, true, true, true, true, true, true]);
    expect(m[1]![1]).toBe(false);
    expect(m[3]!.slice(2, 5)).toEqual([true, true, true]);
  });

  it("returns null when the text exceeds version 10 at EC M", () => {
    expect(qrMatrix("x".repeat(300))).toBeNull();
    expect(qrMatrix("x".repeat(200))).not.toBeNull();
  });
});
