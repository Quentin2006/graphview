import "./timeline.css";
import "./proposal-diff.css";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ArchDiff } from "../shared/arch.ts";
import type { ArchitectAction } from "../shared/runstate.ts";
import { actionDiffLines, actionIcon, actionTime, hasFailed, reasoningLabel, formatDuration, splitPath, summaryLabel, type ActionIcon, type RaisedBlock, type StepItem, type StepsBlock, type ToolStep } from "./timeline.ts";

const Chevron = () => <svg className="tl-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5" /></svg>;
const FileIcon = () => <svg className="tl-ic tl-file" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.8h5L12.5 5.3V13a1.2 1.2 0 0 1-1.2 1.2H4.7A1.2 1.2 0 0 1 3.5 13V3A1.2 1.2 0 0 1 4 1.8Z" /><path d="M9 1.8v3.6h3.5" /></svg>;
/** "3 tools · shell, edit": the count stays muted, the tool names read brighter (same text content). */
function SummaryText({ label }: { label: string }) {
  const i = label.indexOf(" · ");
  return <span className="tl-sumtext">{i < 0 ? label : <>{label.slice(0, i)} · <span className="tl-sumnames">{label.slice(i + 3)}</span></>}</span>;
}
const Spinner = () => <span className="tl-spin" role="img" aria-label="running" />;

/** Syntax-free diff: lines are prefixed "+", "-" or " " (" …" marks skipped context).
 *  With `onLineComment`, a line click (or Enter/Space on a focused line) asks for a comment on it (D4). */
export function DiffView({ diff, onLineComment }: { diff: ArchDiff; onLineComment?: (lineIndex: number) => void }) {
  return (
    <div className="tl-diff">
      <div className="tl-diff-scroll">
        <div className="tl-diff-in">
          {diff.lines.map((l, i) => {
            const p = l[0] ?? " ";
            if (p === " " && l.trim() === "…") return <div key={i} className="tl-df gap"><span className="tl-dp">⋯</span></div>;
            const clickable = !!onLineComment;
            return <div key={i} className={"tl-df " + (p === "+" ? "add" : p === "-" ? "del" : "ctx") + (clickable ? " commentable" : "")}
              {...(clickable ? {
                role: "button", tabIndex: 0, title: "Comment on this line",
                onClick: () => onLineComment(i),
                onKeyDown: (e: { key: string; preventDefault: () => void }) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onLineComment(i); } },
              } : {})}>
              <span className="tl-dp">{p === " " ? "" : p}</span><span className="tl-dt">{l.slice(1) || " "}</span>
            </div>;
          })}
        </div>
      </div>
      {diff.truncated && <div className="tl-note">diff truncated</div>}
    </div>
  );
}

function ReasoningStep({ step, open, toggle }: { step: Extract<StepItem, { kind: "reasoning" }>; open: boolean; toggle: () => void }) {
  const has = step.text.trim().length > 0;
  return <>
    <button type="button" className="tl-row muted" aria-expanded={has ? open : undefined} disabled={!has} onClick={toggle}>
      {step.status === "running" && <Spinner />}
      <span className="tl-label">{reasoningLabel(step)}</span>
      {has && <Chevron />}
    </button>
    {open && has && <div className="tl-reasoning">{step.text}</div>}
  </>;
}

function ShellStep({ step }: { step: ToolStep }) {
  const [all, setAll] = useState(false);
  const [over, setOver] = useState(false);
  const out = useRef<HTMLPreElement>(null);
  const output = step.output ?? "";
  useLayoutEffect(() => {
    const el = out.current;
    if (el && !all) setOver(el.scrollHeight > el.clientHeight + 1);
  }, [output, all]);
  const failed = step.status === "error" || (step.exitCode !== undefined && step.exitCode !== 0);
  return (
    <div className={"tl-shell" + (failed ? " bad" : "")}>
      <div className="tl-cmd">
        <code className="tl-cmdtext"><span className="tl-prompt">$</span> {step.command ?? step.summary}</code>
        {step.status === "running" && <Spinner />}
        {step.exitCode !== undefined && step.exitCode !== 0 && <span className="tl-tag bad">exit {step.exitCode}</span>}
        {step.durationMs !== undefined && step.status !== "running" && <span className="tl-dur">{formatDuration(step.durationMs)}</span>}
      </div>
      {output && <pre ref={out} className={"tl-out" + (all ? " all" : "")} tabIndex={0}>{output}</pre>}
      {(over || all) && <button type="button" className="tl-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show less" : "Show all"}</button>}
    </div>
  );
}

function FileStep({ step, open, toggle }: { step: ToolStep; open: boolean; toggle: () => void }) {
  const path = step.path ?? step.diff?.path ?? step.summary;
  const [dir, file] = splitPath(path);
  const body = step.output ?? step.result ?? "";
  const expandable = !!step.diff?.lines.length || !!body.trim() || !!step.diff?.truncated;
  return <>
    <button type="button" className={"tl-row file" + (step.status === "error" ? " bad" : "")} aria-expanded={expandable ? open : undefined}
      disabled={!expandable} onClick={toggle} title={path}>
      {step.status === "running" ? <Spinner /> : <FileIcon />}
      <span className="tl-path"><span className="tl-dir">{dir}</span><span className="tl-fname">{file}</span></span>
      {step.diff && <span className="tl-counts"><span className="tl-add">+{step.diff.added}</span><span className="tl-del">-{step.diff.removed}</span></span>}
      {expandable && <Chevron />}
    </button>
    {open && expandable && (step.diff && step.diff.lines.length && step.status !== "error"
      ? <DiffView diff={step.diff} />
      : <>
          {body.trim() && <pre className="tl-out boxed" tabIndex={0}>{body}</pre>}
          {step.diff?.truncated && !step.diff.lines.length && <div className="tl-note">diff truncated</div>}
        </>)}
  </>;
}

function GenericStep({ step, open, toggle }: { step: ToolStep; open: boolean; toggle: () => void }) {
  const body = (step.output ?? step.result ?? "").trim();
  const expandable = body.length > 0 && body !== step.summary.trim();
  return <>
    <button type="button" className={"tl-row" + (step.status === "error" ? " bad" : "")} aria-expanded={expandable ? open : undefined}
      disabled={!expandable} onClick={toggle} title={step.summary}>
      {step.status === "running" && <Spinner />}
      <span className="tl-name">{step.name}</span>
      <span className="tl-sum">{step.summary}</span>
      {expandable && <Chevron />}
    </button>
    {open && expandable && <pre className="tl-out boxed" tabIndex={0}>{body}</pre>}
  </>;
}

function Step({ step, open, toggle }: { step: StepItem; open: boolean; toggle: () => void }) {
  const state = step.status === "running" ? " running" : step.status === "error" ? " bad" : "";
  let body;
  if (step.kind === "reasoning") body = <ReasoningStep step={step} open={open} toggle={toggle} />;
  else if (step.tool === "shell") body = <ShellStep step={step} />;
  else if (step.tool === "edit" || step.tool === "write") body = <FileStep step={step} open={open} toggle={toggle} />;
  else body = <GenericStep step={step} open={open} toggle={toggle} />;
  return <li className={"tl-step" + state}>{body}</li>;
}

/**
 * One run of reasoning/tool items: a compact collapsed summary row; expanded, a timeline of steps.
 * Expanded state lives here (per group and per step), collapsed by default and never auto-opened while streaming.
 */
export function StepsGroup({ block }: { block: StepsBlock }) {
  const [open, setOpen] = useState(false);
  const [openSteps, setOpenSteps] = useState<ReadonlySet<string>>(new Set());
  const bodyId = useId();
  const toggleStep = (id: string) => setOpenSteps((cur) => {
    const next = new Set(cur);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const failed = hasFailed(block);
  return (
    <div className={"tl" + (block.running ? " running" : "") + (failed ? " failed" : "")}>
      <button type="button" className="tl-sumrow" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        <Chevron />
        {block.running && <Spinner />}
        <SummaryText label={summaryLabel(block)} />
        {failed && <span className="tl-baddot" role="img" aria-label="a step failed" title="a step failed" />}
      </button>
      {open && (
        <ol className="tl-steps" id={bodyId}>
          {block.steps.map((s) => <Step key={s.id} step={s} open={openSteps.has(s.id)} toggle={() => toggleStep(s.id)} />)}
        </ol>
      )}
    </div>
  );
}

const ACTION_PATHS: Record<ActionIcon, string> = {
  pause: "M5.5 3.5v9M10.5 3.5v9",
  play: "M5 3.5v9l7-4.5-7-4.5Z",
  graph: "M4 4.5h3M4 11.5h3M9 8h3M7 4.5 9 8l-2 3.5",
  restart: "M12.5 8a4.5 4.5 0 1 1-1.4-3.3M12.5 2.8v2.6h-2.6",
  message: "M2.8 3.5h10.4v7H8l-3 2.4v-2.4H2.8v-7Z",
  release: "M4 8.5 7 11.5 12.5 5",
  bell: "M4.5 11V7.5a3.5 3.5 0 0 1 7 0V11l1 1h-9l1-1ZM6.8 13.5h2.4",
  dot: "M8 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z",
};
const ActionGlyph = ({ icon }: { icon: ActionIcon }) =>
  <svg className="tl-ic tl-aic" viewBox="0 0 16 16" aria-hidden="true"><path d={ACTION_PATHS[icon]} /></svg>;

/** What an action did: the graph diff (same +/-/~ lines and colours as the proposal diff) or the text that was sent. */
function ActionDetails({ action }: { action: ArchitectAction }) {
  const details = action.details.trim();
  if (!details) return null;
  if (action.tool === "edit_graph") {
    return <div className="pdiff-lists tl-adiff">{actionDiffLines(details).map((l, i) =>
      <div key={i} className={"pdiff-item" + (l.op === "add" ? " added" : l.op === "del" ? " removed" : "")}>
        {l.op === "add" ? "+ " : l.op === "del" ? "− " : l.op === "mod" ? "~ " : ""}{l.text}
      </div>)}</div>;
  }
  if (action.tool === "message_node" || action.tool === "notify_user") return <blockquote className="tl-amsg">{details}</blockquote>;
  return <pre className="tl-out boxed" tabIndex={0}>{details}</pre>;
}

/**
 * One Architect run-control action, inline in the chat like a tool call: icon, one-line title, time. Clicking it opens
 * the reasoning and the details. Never styled as a message of the user.
 */
export function ActionCard({ action }: { action: ArchitectAction }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const reasoning = action.reasoning.trim();
  const expandable = !!reasoning || !!action.details.trim();
  const time = actionTime(action.time);
  return (
    <div className={"tl tl-action " + action.tool}>
      <button type="button" className="tl-sumrow tl-arow" aria-expanded={expandable ? open : undefined} aria-controls={expandable ? bodyId : undefined}
        disabled={!expandable} onClick={() => setOpen(!open)} title={action.title}>
        <ActionGlyph icon={actionIcon(action.tool)} />
        <span className="tl-atitle">{action.title}</span>
        {time && <time className="tl-atime" dateTime={action.time}>{time}</time>}
        {expandable && <Chevron />}
      </button>
      {open && expandable && (
        <div className="tl-abody" id={bodyId}>
          {reasoning && <div className="tl-reasoning">{reasoning}</div>}
          <ActionDetails action={action} />
        </div>
      )}
    </div>
  );
}

/** "Raised: build - max-attempts": a muted line, never a chat bubble. */
export function RaisedMarker({ block }: { block: RaisedBlock }) {
  return <div className="tl tl-raised">{block.text}</div>;
}
