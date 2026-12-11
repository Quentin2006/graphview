// Human graph titles and the slugs used as graph ids.
import { randomUUID } from "node:crypto";
import type { Models } from "@earendil-works/pi-ai";
import { humanizeGraphId } from "../../shared/graphTitle.ts";
import type { ModelRef } from "./settings.ts";

/** The graph name rule of the HTTP API (letters, digits, - and _, starting alphanumeric). */
export const GRAPH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Entries directly under <project>/.graph/ that hold project data or files, never graph folders
 * (compared case-insensitively, like uniqueName, so a graph folder can never shadow them). */
export const RESERVED_GRAPH_NAMES = new Set([".gitignore", ".trash", "container.env", "dockerfile", "hooks.json", "library", "skills"]);
export const isReservedGraphName = (name: string): boolean => RESERVED_GRAPH_NAMES.has(name.trim().toLowerCase());
/** A generated slug that would collide with a reserved entry, made into a safe graph id instead. */
export const unreservedSlug = (slug: string): string => isReservedGraphName(slug) ? `${slug}-graph` : slug;
export const MAX_NAME_LENGTH = 40;
export const TITLE_TIMEOUT_MS = 10_000;
const MAX_FALLBACK_WORDS = 4;

export interface GenerateTitleOptions {
  models?: Pick<Models, "getModel" | "completeSimple">;
  /** Undefined: no title model is configured, so a title is derived from the goal. */
  titleModel?: ModelRef;
  signal?: AbortSignal;
  /** Test seam; defaults to TITLE_TIMEOUT_MS. */
  timeoutMs?: number;
}

const STOP_WORDS = new Set(["a", "an", "the", "to", "of", "for", "and", "or", "in", "on", "with", "my", "our", "please", "i", "we", "want", "need", "would", "like"]);

/** Lowercase kebab-case words from free text; letters and digits only. */
const words = (text: string): string[] =>
  text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Kebab-case, valid per GRAPH_NAME_RE, at most 40 chars (cut at a word boundary when possible); "" if nothing is left. */
export function sanitizeName(raw: string, maxLength = MAX_NAME_LENGTH): string {
  const joined = words(raw).join("-");
  if (joined.length <= maxLength) return joined;
  const cut = joined.slice(0, maxLength + 1);
  const at = cut.lastIndexOf("-");
  return (at > 0 ? cut.slice(0, at) : joined.slice(0, maxLength)).replace(/-+$/g, "");
}

/** A slug from the goal's first meaningful words. */
export function slugFromGoal(goal: string): string {
  const all = words(goal);
  const meaningful = all.filter((w) => !STOP_WORDS.has(w));
  const picked = (meaningful.length ? meaningful : all).slice(0, MAX_FALLBACK_WORDS);
  return sanitizeName(picked.join("-")) || "graph";
}

/** `base`, or `base-2`, `base-3` ... the first not in `existing` (compared case-insensitively), within 40 chars. */
export function uniqueName(base: string, existing: Iterable<string>): string {
  const taken = new Set([...existing].map((n) => n.toLowerCase()));
  const root = GRAPH_NAME_RE.test(base) ? base.slice(0, MAX_NAME_LENGTH) : slugFromGoal(base);
  if (!taken.has(root.toLowerCase())) return root;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${root.slice(0, MAX_NAME_LENGTH - suffix.length).replace(/-+$/g, "")}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

const SYSTEM = 'You name software projects. Reply with ONLY a short human title of 2 to 5 words, using spaces and normal capitalisation, e.g. "Simplify graph nodes". No quotes, Markdown or slug.';

function sanitizeTitle(raw: string): string {
  const line = raw.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  const cleaned = line.replace(/^title:\s*/i, "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}+]+$/gu, "");
  // Tolerate models that still reply with a slug; preserve hyphenated words in prose.
  const spaced = /^[\w-]+$/.test(cleaned) ? cleaned.replace(/[-_]+/g, " ") : cleaned;
  const parts = spaced.split(/\s+/).slice(0, 5);
  const text = parts.join(" ");
  if (parts.length < 2 || text.length > 100 || !sanitizeName(text)) return "";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Ask the title model for a title. Returns "" on failure. */
async function askModel(goal: string, opts: GenerateTitleOptions): Promise<string> {
  const { models, titleModel } = opts;
  if (!models || !titleModel) return "";
  const model = models.getModel(titleModel.provider, titleModel.modelId);
  if (!model) return "";
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (opts.signal?.aborted) return "";
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve("timeout"); }, opts.timeoutMs ?? TITLE_TIMEOUT_MS);
    });
    const call = models.completeSimple(
      model,
      { systemPrompt: SYSTEM, messages: [{ role: "user", content: `Goal: ${goal.trim().slice(0, 600)}\nTitle:`, timestamp: Date.now() }] },
      { maxTokens: 24, signal: controller.signal, sessionId: randomUUID() },
    );
    call.catch(() => {}); // a late rejection after the timeout must not go unhandled
    const reply = await Promise.race([call, timedOut]);
    if (reply === "timeout" || reply.stopReason === "error" || reply.stopReason === "aborted") return "";
    const text = reply.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    return sanitizeTitle(text);
  } catch {
    return "";
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** Model title, or a display title from the goal's first meaningful words. */
export async function generateGraphTitle(goal: string, opts: GenerateTitleOptions): Promise<string> {
  try {
    const title = await askModel(goal, opts);
    if (title) return title;
  } catch { /* fall back if model resolution throws */ }
  return humanizeGraphId(slugFromGoal(goal));
}
