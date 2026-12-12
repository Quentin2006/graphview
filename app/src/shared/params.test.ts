import { describe, expect, it } from "vitest";
import {
  deleteProfile, interpolateParams, missingRequiredParams, paramDefaults, readProfiles, resolveGraphParams, sameParams, saveProfile,
} from "./params.ts";
import type { GraphParam } from "./types.ts";

const params: GraphParam[] = [
  { name: "target", label: "Target", default: "src" },
  { name: "note", required: true },
];

const store = () => {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
};

describe("graph parameters", () => {
  it("interpolates declared values and leaves unknown placeholders alone", () => {
    expect(interpolateParams("edit ${target}/app.ts and ${HOME}", { target: "lib" })).toBe("edit lib/app.ts and ${HOME}");
    expect(interpolateParams("no placeholders", { target: "lib" })).toBe("no placeholders");
  });

  it("fills defaults and rejects missing required values", () => {
    expect(resolveGraphParams(params, { note: "hello" })).toEqual({ ok: true, values: { target: "src", note: "hello" } });
    const missing = resolveGraphParams(params, {});
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.errors).toEqual(['parameter "note" is required']);
  });

  it("rejects unknown names", () => {
    const result = resolveGraphParams(params, { note: "x", typo: "y" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual(['unknown parameter "typo"']);
  });

  it("fills defaults without enforcing required when resuming an older run", () => {
    const result = resolveGraphParams(params, undefined, { enforceRequired: false });
    expect(result).toEqual({ ok: true, values: { target: "src" } });
    expect(resolveGraphParams(params, undefined).ok).toBe(false);
  });

  it("compares values regardless of key order", () => {
    expect(sameParams({ a: "1", b: "2" }, { b: "2", a: "1" })).toBe(true);
    expect(sameParams({ a: "1" }, { a: "2" })).toBe(false);
    expect(sameParams({ a: "1" }, { a: "1", b: "2" })).toBe(false);
  });

  it("keeps a __proto__ value as an own key instead of dropping it", () => {
    const values = Object.create(null) as Record<string, string>;
    values.__proto__ = "x";
    const resolved = resolveGraphParams([{ name: "__proto__" }], values);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(interpolateParams("${__proto__}", resolved.values)).toBe("x");
  });

  it("starts the form from defaults and reports what is still required", () => {
    expect(paramDefaults(params)).toEqual({ target: "src" });
    expect(missingRequiredParams(params, { target: "src" })).toEqual(["note"]);
    expect(missingRequiredParams(params, { target: "src", note: "done" })).toEqual([]);
  });

  it("saves, replaces and deletes launch profiles", () => {
    const s = store();
    saveProfile(s, "profiles", { name: "small", values: { target: "src" } });
    saveProfile(s, "profiles", { name: "big", values: { target: "all" } });
    saveProfile(s, "profiles", { name: "small", values: { target: "tiny" } });
    expect(readProfiles(s, "profiles")).toEqual([
      { name: "big", values: { target: "all" } },
      { name: "small", values: { target: "tiny" } },
    ]);
    expect(deleteProfile(s, "profiles", "big")).toEqual([{ name: "small", values: { target: "tiny" } }]);
    expect(readProfiles(s, "missing")).toEqual([]);
  });

  it("drops malformed profiles instead of failing the form", () => {
    const s = store();
    s.setItem("profiles", JSON.stringify([{ name: "" }, { name: "ok", values: { a: 1, b: "two" } }, "nope"]));
    expect(readProfiles(s, "profiles")).toEqual([{ name: "ok", values: { b: "two" } }]);
  });
});
