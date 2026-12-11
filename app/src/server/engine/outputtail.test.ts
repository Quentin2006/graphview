import { describe, expect, it, vi } from "vitest";
import { OutputTail } from "./outputtail.ts";

const LIMIT = 64 * 1024;

describe("OutputTail", () => {
  it("keeps the last 64 KiB of a much larger stream", () => {
    const tail = new OutputTail(LIMIT);
    tail.append(Buffer.from("A".repeat(70_000) + "TAILMARK"));
    const bytes = tail.bytes();
    expect(bytes.length).toBe(LIMIT);
    expect(bytes.toString("utf8").endsWith("TAILMARK")).toBe(true);
  });

  it("keeps everything while under the limit", () => {
    const tail = new OutputTail(LIMIT);
    tail.append(Buffer.from("hello "));
    tail.append(Buffer.from("world"));
    expect(tail.bytes().toString("utf8")).toBe("hello world");
  });

  it("keeps the last 64 KiB across many chunks and an oversized one", () => {
    const tail = new OutputTail(LIMIT);
    const parts: string[] = [];
    for (let i = 0; i < 500; i++) { const s = `${i},`; parts.push(s); tail.append(Buffer.from(s)); }
    tail.append(Buffer.from("X".repeat(100_000)));
    for (let i = 0; i < 500; i++) { const s = `${i},`; parts.push(s); tail.append(Buffer.from(s)); }
    const expected = Buffer.from(parts.slice(0, 500).join("") + "X".repeat(100_000) + parts.slice(500).join("")).subarray(-LIMIT);
    expect(tail.bytes().equals(expected)).toBe(true);
  });

  it("copies only a bounded number of times for many small chunks", () => {
    const concat = vi.spyOn(Buffer, "concat");
    try {
      const tail = new OutputTail(LIMIT);
      for (let i = 0; i < 20_000; i++) tail.append(Buffer.from("0123456789abcdef")); // 320 KiB
      const duringAppend = concat.mock.calls.length;
      tail.bytes();
      // Copying the whole tail per chunk would be one concat per append (20,000); trimming at
      // twice the limit is a handful, plus the single concat when the result is read.
      expect(duringAppend).toBeLessThan(20);
    } finally {
      concat.mockRestore();
    }
  });
});
