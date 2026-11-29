// Auto-generated graph names: a tiny title-model call, a strict sanitiser and a slug fallback. Never throws.
import { randomUUID } from "node:crypto";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "./settings.ts";

/** The graph name rule of the HTTP API (letters, digits, - and _, starting alphanumeric). */
export const GRAPH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const MAX_NAME_LENGTH = 40;
export const TITLE_TIMEOUT_MS = 10_000;
const MAX_WORDS = 4;

export interface GenerateNameOptions {
  models?: Pick<Models, "getModel" | "completeSimple">;
  /** Undefined: no title model is configured, so the slug fallback is used. */
  titleModel?: ModelRef;
  existingNames: Iterable<string>;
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
  const picked = (meaningful.length ? meaningful : all).slice(0, MAX_WORDS);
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

const SYSTEM = "You name software projects. Reply with ONLY a 2 to 4 word kebab-case name for the goal (lowercase letters, digits and hyphens), nothing else.";

/** Ask the title model for a name. Returns "" on any failure. */
async function askModel(goal: string, opts: GenerateNameOptions): Promise<string> {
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
      { systemPrompt: SYSTEM, messages: [{ role: "user", content: `Goal: ${goal.trim().slice(0, 600)}\nName:`, timestamp: Date.now() }] },
      { maxTokens: 24, signal: controller.signal, sessionId: randomUUID() },
    );
    call.catch(() => {}); // a late rejection after the timeout must not go unhandled
    const reply = await Promise.race([call, timedOut]);
    if (reply === "timeout" || reply.stopReason === "error" || reply.stopReason === "aborted") return "";
    const text = reply.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    const firstLine = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
    const words4 = words(firstLine).slice(0, MAX_WORDS);
    return sanitizeName(words4.join("-"));
  } catch {
    return "";
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * A unique, valid graph name for a goal: the title model's 2-4 word kebab-case suggestion, or a slug of the goal's
 * first words when there is no model, it errors or it takes more than 10 s. Never throws.
 */
export async function generateGraphName(goal: string, opts: GenerateNameOptions): Promise<string> {
  let existing: string[] = [];
  try { existing = [...opts.existingNames]; } catch {}
  try {
    const suggested = await askModel(String(goal ?? ""), opts);
    return uniqueName(suggested || slugFromGoal(String(goal ?? "")), existing);
  } catch {
    return uniqueName("graph", existing);
  }
}
