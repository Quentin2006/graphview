// Structured planning interview: the Architect may end a clarifying message with a
// fenced `graphview-questions` JSON block. The client renders it as a form and sends
// the answers back as one chat message. Anything that does not parse stays plain chat.

export interface PlanningQuestion {
  id: string;
  label: string;
  choices: string[];
  required: boolean;
}

export interface PlanningInterview {
  questions: PlanningQuestion[];
}

export const PLANNING_BLOCK_TAG = "graphview-questions";
export const MAX_PLANNING_QUESTIONS = 12;
export const MAX_PLANNING_CHOICES = 12;

/** The format instructions embedded in the Architect prompt (single source for prompt + parser). */
export const PLANNING_QUESTIONS_FORMAT = `To ask clarifying questions before proposing, end the message with ONE fenced block tagged ${PLANNING_BLOCK_TAG} containing JSON: {"questions":[{"id":"stack","label":"Which stack?","choices":["React","Vue"],"required":true},{"label":"Anything else?"}]}. Each question needs a label; "choices" is an optional list of short options; "required" is optional. The app shows a form and sends your answers back as one message, so do not ask the same questions again in prose. If you do not need answers, do not emit the block.`;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Locate the last questions block; `end` is -1 while the fence is still streaming open. */
function blockSpan(text: string): { start: number; end: number; body: string } | null {
  const re = new RegExp("```" + PLANNING_BLOCK_TAG + "\\s*\\n", "g");
  let open: RegExpExecArray | null = null;
  for (let m = re.exec(text); m; m = re.exec(text)) open = m;
  if (!open) return null;
  const bodyStart = open.index + open[0].length;
  const close = text.indexOf("```", bodyStart);
  if (close < 0) return { start: open.index, end: -1, body: text.slice(bodyStart) };
  return { start: open.index, end: close + 3, body: text.slice(bodyStart, close) };
}

/** The message with a parseable questions block removed; an invalid (or still streaming) block stays visible as plain chat. */
export function stripPlanningBlock(text: string): string {
  const span = blockSpan(text);
  if (!span || span.end < 0 || !parsePlanningInterview(text)) return text;
  return (text.slice(0, span.start) + text.slice(span.end)).replace(/\n{3,}/g, "\n\n").trim();
}

function slug(label: string, fallback: number): string {
  const s = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || `q${fallback}`;
}

/** Parse the questions block, or null when absent/invalid (caller falls back to plain chat). */
export function parsePlanningInterview(text: string): PlanningInterview | null {
  const span = blockSpan(text);
  if (!span || span.end < 0) return null;
  let raw: unknown;
  try { raw = JSON.parse(span.body); } catch { return null; }
  if (!isObj(raw) || !Array.isArray(raw.questions)) return null;
  const questions: PlanningQuestion[] = [];
  const used = new Set<string>();
  for (const entry of raw.questions) {
    if (questions.length >= MAX_PLANNING_QUESTIONS) break;
    if (!isObj(entry)) continue;
    const label = str(entry.label).slice(0, 500);
    if (!label) continue;
    let id = slug(str(entry.id) || label, questions.length + 1);
    let n = 2;
    while (used.has(id)) id = `${slug(str(entry.id) || label, questions.length + 1)}-${n++}`;
    used.add(id);
    const choices: string[] = [];
    if (Array.isArray(entry.choices)) {
      for (const c of entry.choices) {
        const choice = str(c).slice(0, 200);
        if (choice && !choices.includes(choice) && choices.length < MAX_PLANNING_CHOICES) choices.push(choice);
      }
    }
    questions.push({ id, label, choices, required: entry.required === true });
  }
  return questions.length ? { questions } : null;
}

/** Labels of required questions with no non-empty answer (empty = ready to submit). */
export function missingRequired(interview: PlanningInterview, answers: Record<string, string>): string[] {
  return interview.questions.filter((q) => q.required && !str(answers[q.id])).map((q) => q.label);
}

/** All answers as ONE chat message back to the Architect. Unanswered optional questions are omitted. */
export function formatPlanningAnswers(interview: PlanningInterview, answers: Record<string, string>): string {
  const lines = interview.questions.flatMap((q) => {
    const a = str(answers[q.id]);
    return a ? [`- ${q.label}: ${a}`] : [];
  });
  return `Answers to your planning questions:\n${lines.join("\n")}`;
}

/** The newest AI message carrying a parseable interview that no user message has answered yet. */
export function latestOpenInterview(items: readonly { id: string; kind: string; text?: string }[]): { itemId: string; interview: PlanningInterview } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "user") return null;
    if (item.kind !== "ai" || typeof item.text !== "string") continue;
    const interview = parsePlanningInterview(item.text);
    if (interview) return { itemId: item.id, interview };
  }
  return null;
}
