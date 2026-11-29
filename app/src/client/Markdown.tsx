import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { parseMarkdown } from "./markdown.ts";
import type { Block, Inline } from "./markdown.ts";
import "./markdown.css";

function renderInline(nodes: Inline[]): ReactNode {
  return nodes.map((n, i) => {
    switch (n.t) {
      case "text": return <Fragment key={i}>{n.text}</Fragment>;
      case "code": return <code key={i}>{n.text}</code>;
      case "strong": return <strong key={i}>{renderInline(n.children)}</strong>;
      case "em": return <em key={i}>{renderInline(n.children)}</em>;
      case "del": return <del key={i}>{renderInline(n.children)}</del>;
      case "br": return <br key={i} />;
      case "link":
        return <a key={i} href={n.href} title={n.title} target="_blank" rel="noreferrer noopener">{renderInline(n.children)}</a>;
    }
  });
}

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard unavailable or denied: ignore */
    }
  };
  return (
    <div className="md-code">
      <div className="md-code-head">
        <span className="md-code-lang">{lang || "text"}</span>
        <button type="button" className="md-code-copy" onClick={copy} aria-label="Copy code">{copied ? "Copied" : "Copy"}</button>
      </div>
      <pre><code className={lang ? "language-" + lang : undefined}>{text}</code></pre>
    </div>
  );
}

function renderBlocks(blocks: Block[]): ReactNode {
  return blocks.map((b, i) => {
    switch (b.t) {
      case "paragraph": return <p key={i}>{renderInline(b.children)}</p>;
      case "heading": {
        const H = ("h" + b.level) as "h1";
        return <H key={i}>{renderInline(b.children)}</H>;
      }
      case "code": return <CodeBlock key={i} lang={b.lang} text={b.text} />;
      case "hr": return <hr key={i} />;
      case "quote": return <blockquote key={i}>{renderBlocks(b.children)}</blockquote>;
      case "list": {
        const items = b.items.map((it, j) => (
          <li key={j} className={it.checked === null ? undefined : "task"}>
            {it.checked !== null && <input type="checkbox" checked={it.checked} readOnly disabled />}
            {renderBlocks(it.blocks)}
          </li>
        ));
        return b.ordered
          ? <ol key={i} start={b.start !== 1 ? b.start : undefined}>{items}</ol>
          : <ul key={i}>{items}</ul>;
      }
      case "table":
        return (
          <div key={i} className="md-table">
            <table>
              <thead>
                <tr>{b.head.map((c, j) => <th key={j} style={b.align[j] ? { textAlign: b.align[j] } : undefined}>{renderInline(c)}</th>)}</tr>
              </thead>
              <tbody>
                {b.rows.map((r, k) => (
                  <tr key={k}>{r.map((c, j) => <td key={j} style={b.align[j] ? { textAlign: b.align[j] } : undefined}>{renderInline(c)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

/** Safe markdown renderer: React elements only (no raw HTML), memoized by text. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className="md">{renderBlocks(blocks)}</div>;
});
