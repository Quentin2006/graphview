import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import type { ConvItem } from "../shared/runstate.ts";

/** Render `code` spans. */
export function rich(text: string): ReactNode {
  return text.split(/(`[^`]+`)/g).map((p, i) =>
    p.startsWith("`") && p.endsWith("`") && p.length > 2 ? <code key={i}>{p.slice(1, -1)}</code> : <Fragment key={i}>{p}</Fragment>,
  );
}

function Item({ item }: { item: ConvItem }) {
  const [pick, setPick] = useState(0);
  switch (item.kind) {
    case "user": return <div className="msg user">{item.text}</div>;
    case "ai": return <div className="msg ai">{item.text}</div>;
    case "sys": return <div className="msg sys">{item.text}</div>;
    case "tool": return <div className="tool">⚙ {item.text}</div>;
    case "graph-change":
      return (
        <div className="card arch"><h4>{item.title}</h4>
          <ul>{item.lines.map((l, i) => <li key={i} className="chg">{l}</li>)}</ul>
          <div className="btns"><button className="primary sm">Apply</button><button className="sm">Show on graph</button><button className="sm">Discard</button></div>
        </div>
      );
    case "proposal":
      return (
        <div className="card arch"><h4>{item.title}</h4>
          <ul>{item.lines.map((l, i) => <li key={i} className="add">{l}</li>)}</ul>
          <div className="btns"><button className="primary sm">Approve &amp; run</button><button className="sm">Show on graph</button><button className="sm">Discard</button></div>
        </div>
      );
    case "question":
      return (
        <div className="card you"><h4>? Question for you</h4>{item.text}
          {item.options?.map((o, i) => (
            <label key={i} className="opt"><input type="radio" name="q" checked={pick === i} onChange={() => setPick(i)} /> {o}</label>
          ))}
        </div>
      );
    case "checkpoint-card":
      return (
        <div className="card check"><h4>⛳ Checkpoint — output ready</h4>
          {item.check && <>Contract check passed ✓ <code>{item.check}</code></>}
          <ul>{item.files.map((f) => <li key={f}><code>{f}</code></li>)}</ul><div>{item.summary}</div>
          <div className="btns"><button className="sm">View diff</button></div>
        </div>
      );
    case "held-command":
      return (
        <div className="card you"><h4>⛔ Held command — needs your OK</h4>Wants to run: <code>{item.command}</code>
          <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 4 }}>{item.reason}</div>
          <div className="btns"><button className="primary sm">Allow once</button><button className="danger sm">Deny</button><button className="sm">Deny + tell it why…</button></div>
        </div>
      );
    case "fail-card":
      return <div className="card fail"><h4>Contract check failed</h4>{rich(item.text)}</div>;
    case "spec-issue":
      return (
        <div className="card you"><h4>⚑ Spec issue</h4>{item.text}
          {item.options.map((o, i) => (
            <label key={i} className="opt"><input type="radio" name="q" checked={pick === i} onChange={() => setPick(i)} /> {o}</label>
          ))}
        </div>
      );
  }
}

export function Conversation({ items, resetKey }: { items: ConvItem[]; resetKey: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { const c = ref.current; if (c) c.scrollTop = c.scrollHeight; }, [resetKey, items]);
  return <div id="convo" ref={ref}>{items.map((it, i) => <Item key={resetKey + i} item={it} />)}</div>;
}
