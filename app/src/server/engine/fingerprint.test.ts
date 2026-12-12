import { describe, expect, it } from "vitest";
import {
  FP_MAX_BYTES, FP_VERSION, canonical, hashValue, inputFingerprint, outputFingerprint, specFingerprint, textSha,
  type SpecFpInput, type ParentFp,
} from "./fingerprint.ts";
import { clearProvenance, normalizeNodeRec } from "./run.ts";

const fpOf = (r: { ok: true; fp: string } | { ok: false; reason: string }): string => {
  if (!r.ok) throw new Error(`uncacheable: ${r.reason}`);
  return r.fp;
};

const spec = (over: Partial<SpecFpInput> = {}): SpecFpInput => ({
  kind: "agent", title: "build", prompt: "do it", inputFiles: [], outputFiles: ["out.txt"], check: null,
  join: null, condition: null, when: null, isolation: "container", mounts: [], secrets: [], model: "prov/m",
  skills: [], unknownSkills: [], architectSkills: [], container: { image: "img", dockerfile: "df", envFile: "env" },
  ...over,
});

describe("canonical", () => {
  it("is key-order independent", () => {
    expect(canonical({ b: 1, a: 2 })).toBe(canonical({ a: 2, b: 1 }));
  });
  it("length-prefixes so concatenation cannot collide", () => {
    expect(canonical(["ab", "c"])).not.toBe(canonical(["a", "bc"]));
    expect(canonical({ ab: "c" })).not.toBe(canonical({ a: "bc" }));
  });
  it("distinguishes unicode strings that look alike", () => {
    expect(hashValue("é")).not.toEqual(hashValue("e\u0301"));
  });
  it("keeps arrays ordered and objects sorted", () => {
    expect(hashValue([1, 2])).not.toEqual(hashValue([2, 1]));
  });
});

describe("specFingerprint", () => {
  it("is stable for the same spec", () => {
    expect(fpOf(specFingerprint(spec()))).toBe(fpOf(specFingerprint(spec())));
  });
  it("flips for every ingredient", () => {
    const base = fpOf(specFingerprint(spec()));
    const changes: Array<[string, Partial<SpecFpInput>]> = [
      ["kind", { kind: "condition" }],
      ["title", { title: "other" }],
      ["prompt", { prompt: "do it differently" }],
      ["inputFiles", { inputFiles: ["in.txt"] }],
      ["outputFiles", { outputFiles: ["out2.txt"] }],
      ["check", { check: "npm test" }],
      ["join", { join: { mode: "merge-all", pickBy: null, criteria: null } }],
      ["condition", { condition: { routes: [{ name: "yes", description: "go" }], default: "yes" } }],
      ["when", { when: "settled" }],
      ["isolation", { isolation: "host" }],
      ["mounts", { mounts: [{ path: "/tmp/x", mode: "ro" }] }],
      ["secrets", { secrets: ["DEPLOY_TOKEN"] }],
      ["model", { model: "prov/other" }],
      ["skills", { skills: [{ name: "review", sha256: "abc" }] }],
      ["architectSkills", { architectSkills: ["design"] }],
      ["container", { container: { image: "img2", dockerfile: "df", envFile: "env" } }],
    ];
    for (const [what, change] of changes) expect(fpOf(specFingerprint(spec(change))), what).not.toBe(base);
  });
  it("is insensitive to mount, skill and secret order", () => {
    const a = spec({ mounts: [{ path: "/a", mode: "ro" }, { path: "/b", mode: "rw" }], skills: [{ name: "x", sha256: "1" }, { name: "y", sha256: "2" }], secrets: ["A", "B"] });
    const b = spec({ mounts: [{ path: "/b", mode: "rw" }, { path: "/a", mode: "ro" }], skills: [{ name: "y", sha256: "2" }, { name: "x", sha256: "1" }], secrets: ["B", "A"] });
    expect(fpOf(specFingerprint(a))).toBe(fpOf(specFingerprint(b)));
  });
  it("includes Architect-only skill names, order-independently", () => {
    const base = fpOf(specFingerprint(spec()));
    expect(fpOf(specFingerprint(spec({ architectSkills: ["design"] })))).not.toBe(base);
    expect(fpOf(specFingerprint(spec({ architectSkills: ["a", "b"] }))))
      .toBe(fpOf(specFingerprint(spec({ architectSkills: ["b", "a"] }))));
  });
  it("is uncacheable without a resolved model or with unknown skills", () => {
    expect(specFingerprint(spec({ model: null }))).toEqual({ ok: false, reason: "model-unresolved" });
    expect(specFingerprint(spec({ unknownSkills: ["nope"] }))).toEqual({ ok: false, reason: "skills-unresolved" });
  });
  it("is uncacheable over the size cap", () => {
    expect(specFingerprint(spec({ prompt: "x".repeat(FP_MAX_BYTES) }))).toEqual({ ok: false, reason: "too-large" });
  });
});

describe("inputFingerprint", () => {
  const parent: ParentFp = { from: "a", route: null, status: "done", treeSha: "t1", outputFp: "o1", summarySha: textSha("summary") };
  const fp = (parents = [parent], specFp = "s") => fpOf(inputFingerprint({ graph: "g", specFp, parents }));

  it("is stable and covers graph, spec and each parent field", () => {
    const base = fp();
    expect(fp()).toBe(base);
    expect(fpOf(inputFingerprint({ graph: "g2", specFp: "s", parents: [parent] }))).not.toBe(base);
    expect(fp([{ ...parent }], "s2")).not.toBe(base);
    expect(fp([{ ...parent, from: "b" }])).not.toBe(base);
    expect(fp([{ ...parent, route: "yes" }])).not.toBe(base);
    expect(fp([{ ...parent, treeSha: "t2" }])).not.toBe(base);
    expect(fp([{ ...parent, outputFp: "o2" }])).not.toBe(base);
    expect(fp([{ ...parent, summarySha: textSha("reworded") }])).not.toBe(base);
  });
  it("distinguishes a skipped parent", () => {
    expect(fp([{ ...parent, status: "skipped", treeSha: "skipped", outputFp: null, summarySha: null }])).not.toBe(fp());
  });
});

describe("outputFingerprint", () => {
  const out = { tree: "t", summary: "s", files: [{ path: "b", blobSha: "2" }, { path: "a", blobSha: "1" }], route: null, routeReason: null, picked: null };
  const fp = (over = {}) => fpOf(outputFingerprint({ ...out, ...over }));
  it("is stable and file-order independent", () => {
    expect(fp()).toBe(fp());
    expect(fp({ files: [...out.files].reverse() })).toBe(fp());
  });
  it("flips for every field", () => {
    const base = fp();
    for (const over of [{ tree: "t2" }, { summary: "s2" }, { files: [{ path: "a", blobSha: "9" }] }, { route: "yes" }, { routeReason: "why" }, { picked: "root" }])
      expect(fp(over)).not.toBe(base);
  });
});

describe("record migration", () => {
  it("defaults the new fields on a legacy record", () => {
    const rec = normalizeNodeRec({ status: "done", summary: "old" });
    expect(rec.fpVersion).toBe(0);
    expect(rec.specFp).toBeNull();
    expect(rec.inputFp).toBeNull();
    expect(rec.outputFp).toBeNull();
    expect(rec.materialization).toBeNull();
    expect(rec.cacheState).toBeNull();
    expect(rec.invalidated).toBe(false);
    expect(rec.staleReasons).toEqual([]);
    expect(rec.materializedAt).toBeNull();
  });
  it("keeps the fingerprint version pinned: bumping it must be a deliberate migration", () => {
    expect(FP_VERSION).toBe(2);
  });
  it("clearProvenance drops every recorded and pending field", () => {
    const rec = normalizeNodeRec({ status: "waiting" });
    rec.specFp = "s"; rec.inputFp = "i"; rec.outputFp = "o"; rec.fpVersion = 1;
    rec.materialization = { fpVersion: 1, specFp: "s", inputFp: "i", outputFp: "o", commit: "c", tree: "t", outputBlobs: [], attempt: 1, route: null, routeReason: null, containerFp: null, recordedAt: "now" };
    rec.cacheState = "executed"; rec.invalidated = true; rec.staleReasons = ["upstream"]; rec.materializedAt = "now";
    clearProvenance(rec);
    expect(rec).toMatchObject({ specFp: null, inputFp: null, outputFp: null, materialization: null, cacheState: null, invalidated: false, staleReasons: [], materializedAt: null });
  });
});
