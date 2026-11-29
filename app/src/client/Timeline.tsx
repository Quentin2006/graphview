import "./timeline.css";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ArchDiff } from "../shared/arch.ts";
import { hasFailed, reasoningLabel, formatDuration, splitPath, summaryLabel, type StepItem, type StepsBlock, type ToolStep } from "./timeline.ts";

const Chevron = () => <svg className="tl-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5" /></svg>;
const FileIcon = () => <svg className="tl-ic tl-file" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.8h5L12.5 5.3V13a1.2 1.2 0 0 1-1.2 1.2H4.7A1.2 1.2 0 0 1 3.5 13V3A1.2 1.2 0 0 1 4 1.8Z" /><path d="M9 1.8v3.6h3.5" /></svg>;
/** "3 tools · shell, edit": the count stays muted, the tool names read brighter (same text content). */
function SummaryText({ label }: { label: string }) {
  const i = label.indexOf(" · ");
  return <span className="tl-sumtext">{i < 0 ? label : <>{label.slice(0, i)} · <span className="tl-sumnames">{label.slice(i + 3)}</span></>}</span>;
}
const Spinner = () => <span className="tl-spin" role="img" aria-label="running" />;

/** Syntax-free diff: lines are prefixed "+", "-" or " " (" …" marks skipped context). */
export function DiffView({ diff }: { diff: ArchDiff }) {
  return (
    <div className="tl-diff">
      <div className="tl-diff-scroll">
        <div className="tl-diff-in">
          {diff.lines.map((l, i) => {
            const p = l[0] ?? " ";
            if (p === " " && l.trim() === "…") return <div key={i} className="tl-df gap"><span className="tl-dp">⋯</span></div>;
            return <div key={i} className={"tl-df " + (p === "+" ? "add" : p === "-" ? "del" : "ctx")}>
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
