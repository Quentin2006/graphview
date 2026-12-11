import { describe, expect, it } from "vitest";
import {
  WORKER_MAX_BUNDLE_BYTES, WORKER_MAX_FRAME_BYTES, WORKER_MUTATING_METHODS, WORKER_PROTOCOL_VERSION,
  encodeWorkerFrame, encodeWorkerRequest, parseWorkerFrame, parseWorkerRequest, workerEpochProblem,
} from "./worker-protocol.ts";

describe("worker protocol framing", () => {
  it("round-trips a request and keeps only known fields", () => {
    const line = encodeWorkerRequest({ id: "r1", method: "ping" });
    expect(line.endsWith("\n")).toBe(true);
    expect(parseWorkerRequest(line.trimEnd())).toEqual({ id: "r1", method: "ping", params: undefined });
    expect(parseWorkerRequest(JSON.stringify({ id: "r2", method: "exec", params: { container: "c" }, epoch: 3 })))
      .toEqual({ id: "r2", method: "exec", params: { container: "c" }, epoch: 3 });
  });

  it("rejects malformed requests, unknown methods and bad epochs", () => {
    for (const bad of [
      "not json", "[]", JSON.stringify({ id: "", method: "ping" }), JSON.stringify({ id: "r", method: "nope" }),
      JSON.stringify({ id: "r", method: "ping", epoch: -1 }), JSON.stringify({ id: "r", method: "ping", epoch: 1.5 }),
    ]) expect(parseWorkerRequest(bad), bad).toBeNull();
  });

  it("parses responses and streamed output, rejects junk", () => {
    expect(parseWorkerFrame(JSON.stringify({ id: "r", ok: true, result: { a: 1 } }))).toEqual({ id: "r", ok: true, result: { a: 1 } });
    expect(parseWorkerFrame(JSON.stringify({ id: "r", ok: false, error: "boom" }))).toEqual({ id: "r", ok: false, error: "boom" });
    expect(parseWorkerFrame(JSON.stringify({ id: "r", type: "output", stream: "stderr", chunk: "x" })))
      .toEqual({ id: "r", type: "output", stream: "stderr", chunk: "x" });
    for (const bad of ["", "{}", JSON.stringify({ id: "r" }), JSON.stringify({ id: "r", ok: "yes" }),
      JSON.stringify({ id: "r", type: "output", stream: "stdin", chunk: "x" })]) {
      expect(parseWorkerFrame(bad), bad).toBeNull();
    }
    expect(encodeWorkerFrame({ id: "r", ok: true })).toBe('{"id":"r","ok":true}\n');
  });

  it("requires an epoch on every mutating method and only there", () => {
    for (const method of WORKER_MUTATING_METHODS) {
      expect(workerEpochProblem(method, undefined)).toMatch(/epoch/);
      expect(workerEpochProblem(method, 0)).toBeNull();
    }
    expect(workerEpochProblem("ping", undefined)).toBeNull();
    expect(workerEpochProblem("exec", 2)).toBeNull();
  });

  it("has sane caps and a protocol version", () => {
    expect(WORKER_PROTOCOL_VERSION).toBeGreaterThan(0);
    expect(WORKER_MAX_FRAME_BYTES).toBeGreaterThan(WORKER_MAX_BUNDLE_BYTES);
    expect(WORKER_MAX_BUNDLE_BYTES).toBeGreaterThan(1024 * 1024);
  });
});
