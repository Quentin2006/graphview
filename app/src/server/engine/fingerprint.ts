// Node fingerprints for incremental re-run (design B12 §3): pure, no I/O.
// A fingerprint is sha256 over a canonical, length-prefixed encoding of a plain value, under a
// versioned domain prefix. Nothing here reads files or git: callers collect the ingredients.
import { createHash } from "node:crypto";

/** Bump when the fingerprint definition changes: old records then simply never match. */
export const FP_VERSION = 2;
const FP_DOMAIN = "gv-node-fp-v1";
/** Encoded inputs larger than this are uncacheable instead of a slow, memory-hungry hash. */
export const FP_MAX_BYTES = 4 * 1024 * 1024;
/** A result with more output files than this is uncacheable (materializing its blob list is not worth it). */
export const FP_MAX_OUTPUT_FILES = 500;

export type FpResult = { ok: true; fp: string } | { ok: false; reason: string };

/**
 * Canonical encoding: object keys sorted, strings length-prefixed, arrays length-prefixed, so two
 * equal values encode identically and two different values never collide by concatenation.
 */
export function canonical(value: unknown): string {
  const enc = (v: unknown): string => {
    if (v === null || v === undefined) return "z";
    if (typeof v === "string") return `s${v.length}:${v}`;
    if (typeof v === "number") return `n${Number.isFinite(v) ? v : 0}`;
    if (typeof v === "boolean") return v ? "t" : "f";
    if (Array.isArray(v)) return `a${v.length}[${v.map(enc).join("")}]`;
    if (typeof v === "object") {
      const keys = Object.keys(v as Record<string, unknown>).sort();
      return `o${keys.length}{${keys.map((k) => `${enc(k)}${enc((v as Record<string, unknown>)[k])}`).join("")}}`;
    }
    return `s${String(v).length}:${String(v)}`;
  };
  return enc(value);
}

const finish = (encoded: string): FpResult => {
  if (new TextEncoder().encode(encoded).length > FP_MAX_BYTES) return { ok: false, reason: "too-large" };
  return { ok: true, fp: createHash("sha256").update(FP_DOMAIN).update("\0").update(encoded).digest("hex") };
};

/** Hash a canonical value (exported for tests and for callers with an ad-hoc shape). */
export const hashValue = (value: unknown): FpResult => finish(canonical(value));

/** Plain sha256 of text: skill bodies, summaries, env files (digests only, never the bytes). */
export const textSha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Everything about a node's own definition that shapes its output. */
export interface SpecFpInput {
  kind: string;
  title: string;
  prompt: string;
  inputFiles: string[];
  outputFiles: string[];
  check: string | null;
  join: { mode: string; pickBy: string | null; criteria: string | null } | null;
  condition: { routes: { name: string; description: string }[]; default: string | null } | null;
  /** Collector mode: changes when the node starts and what its first message contains. */
  when: string | null;
  isolation: string;
  mounts: { path: string; mode: string }[];
  /** Declared secret names: they change what the node's process receives. */
  secrets: string[];
  /** Resolved "provider/model", or null when it did not resolve (uncacheable). */
  model: string | null;
  skills: { name: string; sha256: string }[];
  unknownSkills: string[];
  /** Architect-only skill names: load_skill can read them, so they shape what a node can do. */
  architectSkills: string[];
  /** Container context: image identity plus Dockerfile and env-file digests; null for host nodes. */
  container: { image: string; dockerfile: string; envFile: string } | null;
}

export function specFingerprint(spec: SpecFpInput): FpResult {
  if (!spec.model) return { ok: false, reason: "model-unresolved" };
  if (spec.unknownSkills.length) return { ok: false, reason: "skills-unresolved" };
  return hashValue({
    fp: "spec", v: FP_VERSION, kind: spec.kind, title: spec.title, prompt: spec.prompt,
    inputFiles: spec.inputFiles, outputFiles: spec.outputFiles, check: spec.check,
    join: spec.join, condition: spec.condition, when: spec.when, isolation: spec.isolation,
    mounts: [...spec.mounts].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.mode < b.mode ? -1 : a.mode > b.mode ? 1 : 0),
    secrets: [...spec.secrets].sort(),
    model: spec.model, skills: [...spec.skills].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    unknownSkills: [...spec.unknownSkills].sort(), architectSkills: [...spec.architectSkills].sort(),
    container: spec.container,
  });
}

/** One upstream parent, in stable edge order. `treeSha` is the pre-merge parent head tree. */
export interface ParentFp {
  from: string;
  route: string | null;
  status: "done" | "skipped";
  /** Commit tree of the parent's published head, or the literal "skipped". */
  treeSha: string;
  outputFp: string | null;
  summarySha: string | null;
}

export interface InputFpInput {
  graph: string;
  specFp: string;
  parents: ParentFp[];
}

/** What a node receives: its spec plus the exact material handed over by each parent. */
export function inputFingerprint(input: InputFpInput): FpResult {
  return hashValue({ fp: "input", v: FP_VERSION, graph: input.graph, specFp: input.specFp, parents: input.parents });
}

export interface OutputFpInput {
  /** Accepted commit tree. */
  tree: string;
  summary: string;
  files: { path: string; blobSha: string }[];
  route: string | null;
  routeReason: string | null;
  picked: string | null;
}

/** What a node produced: the accepted tree, its summary, its output blobs and its routing. */
export function outputFingerprint(output: OutputFpInput): FpResult {
  return hashValue({
    fp: "output", v: FP_VERSION, tree: output.tree, summary: output.summary,
    files: [...output.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    route: output.route, routeReason: output.routeReason, picked: output.picked,
  });
}

/** The recorded proof of one accepted result (on NodeRunRec; never sent whole to the client). */
export type Materialization = {
  fpVersion: number;
  specFp: string | null;
  inputFp: string | null;
  outputFp: string;
  /** Accepted commit. */
  commit: string;
  /** Accepted commit tree. */
  tree: string;
  outputBlobs: { path: string; blobSha: string }[];
  attempt: number;
  route: string | null;
  routeReason: string | null;
  /** Container fingerprint of the lane when the result was accepted. */
  containerFp: string | null;
  recordedAt: string;
};
