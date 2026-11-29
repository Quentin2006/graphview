/**
 * Dependency-free markdown parser for chat text. Pure (no React, no DOM): string in, small AST out.
 *
 * Design goals: never throws, never drops text (unclosed `**` or ``` stay visible), cheap enough to
 * re-run on every streaming delta, and XSS-safe by construction: the AST carries only text plus
 * sanitised link targets (see safeUrl); the renderer never needs raw HTML.
 *
 * Notes on deliberate deviations from CommonMark (chat-oriented, tolerant):
 *  - every newline inside a paragraph is a hard line break (models rarely hard-wrap);
 *  - list nesting is by indentation (a marker indented 2+ more than its parent is a child);
 *  - raw HTML is plain text; images are not rendered (`![a](u)` -> "!" + link);
 *  - no setext headings, no indented code blocks, no reference links.
 */

// --- AST ------------------------------------------------------------------

export type Inline =
  | { t: "text"; text: string }
  | { t: "code"; text: string }
  | { t: "strong"; children: Inline[] }
  | { t: "em"; children: Inline[] }
  | { t: "del"; children: Inline[] }
  | { t: "link"; href: string; title?: string; children: Inline[] }
  | { t: "br" };

export type Align = "left" | "center" | "right" | null;

export interface ListItem {
  /** null = ordinary item, true/false = task-list checkbox state. */
  checked: boolean | null;
  blocks: Block[];
}

export type Block =
  | { t: "paragraph"; children: Inline[] }
  | { t: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: Inline[] }
  /** `closed` is false for a fence that never terminated (typical while streaming). */
  | { t: "code"; lang: string; text: string; closed: boolean }
  | { t: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { t: "quote"; children: Block[] }
  | { t: "hr" }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] };

// --- URL safety -------------------------------------------------------------

/**
 * Returns the url if it is an http(s)/mailto link or a relative reference, else null.
 * Rejects whitespace/control characters (browsers strip them, enabling "java\tscript:" tricks),
 * any other scheme (javascript:, data:, vbscript:, ...) and protocol-relative `//host` urls.
 */
export function safeUrl(raw: string): string | null {
  const url = raw.trim();
  if (!url) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f-\u009f\u2028\u2029\\]/.test(url)) return null;
  if (/^(https?:|mailto:)/i.test(url)) return url.length > url.indexOf(":") + 1 ? url : null;
  if (url.startsWith("//")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return null;
  return url;
}

// --- Inline -----------------------------------------------------------------

const isSpace = (c: string | undefined): boolean => c === undefined || c === "" || /\s/.test(c);
const isAlnum = (c: string | undefined): boolean => c !== undefined && c !== "" && /[\p{L}\p{N}]/u.test(c);
const ESCAPABLE = "\\`*_{}[]()#+-.!|~<>\"'$%&,/:;=?@^";

/** Index of the start of a backtick run of exactly `len` at or after `from`, or -1. */
function findBacktickRun(s: string, from: number, len: number): number {
  const n = s.length;
  let j = s.indexOf("`", from);
  while (j !== -1) {
    let k = j;
    while (k < n && s.charCodeAt(k) === 96) k++;
    if (k - j === len) return j;
    j = s.indexOf("`", k);
  }
  return -1;
}

/** Find the closing delimiter for an emphasis-like opener whose content starts at `from`. */
function findClose(s: string, from: number, delim: string): number {
  const n = s.length;
  for (let j = from; j < n; j++) {
    const c = s.charCodeAt(j);
    if (c === 92) { j++; continue; }
    if (c === 96) {
      let k = j;
      while (k < n && s.charCodeAt(k) === 96) k++;
      const close = findBacktickRun(s, k, k - j);
      j = close === -1 ? k - 1 : close + (k - j) - 1;
      continue;
    }
    if (s[j] !== delim[0]) continue;
    if (delim.length === 1) {
      if (s[j + 1] === delim) { while (s[j + 1] === delim) j++; continue; }
      if (j > from && !isSpace(s[j - 1]) && (delim === "*" || !isAlnum(s[j + 1]))) return j;
    } else if (s.startsWith(delim, j)) {
      if (j > from && !isSpace(s[j - 1]) && (delim !== "__" || !isAlnum(s[j + 2]))) return j;
    }
  }
  return -1;
}

/** Parse a `[label](dest "title")` starting at s[i] === "[". */
function parseLink(s: string, i: number): { end: number; label: string; href: string; title?: string } | null {
  const n = s.length;
  let depth = 0;
  let j = i;
  for (; j < n; j++) {
    const c = s.charCodeAt(j);
    if (c === 92) { j++; continue; }
    if (c === 96) {
      let k = j;
      while (k < n && s.charCodeAt(k) === 96) k++;
      const close = findBacktickRun(s, k, k - j);
      j = close === -1 ? k - 1 : close + (k - j) - 1;
      continue;
    }
    if (c === 91) depth++;
    else if (c === 93 && --depth === 0) break;
  }
  if (j >= n || s[j + 1] !== "(") return null;
  const label = s.slice(i + 1, j);
  let p = j + 2;
  while (s[p] === " ") p++;
  let href: string;
  if (s[p] === "<") {
    const e = s.indexOf(">", p);
    if (e === -1 || s.slice(p, e).includes("\n")) return null;
    href = s.slice(p + 1, e);
    p = e + 1;
  } else {
    let parens = 0;
    const st = p;
    for (; p < n; p++) {
      const ch = s[p];
      if (ch === "\\") { p++; continue; }
      if (/\s/.test(ch)) break;
      if (ch === "(") parens++;
      else if (ch === ")") { if (parens === 0) break; parens--; }
    }
    href = s.slice(st, p);
  }
  while (s[p] === " ") p++;
  let title: string | undefined;
  if (s[p] === '"' || s[p] === "'") {
    const q = s[p];
    const e = s.indexOf(q, p + 1);
    if (e === -1) return null;
    title = s.slice(p + 1, e);
    p = e + 1;
    while (s[p] === " ") p++;
  }
  if (s[p] !== ")") return null;
  return { end: p + 1, label, href: href.replace(/\\([()])/g, "$1"), title };
}

/** Length of a bare http(s) url starting at s[i] (0 if none). */
function bareUrlLength(s: string, i: number): number {
  const m = /^https?:\/\//i.exec(s.slice(i, i + 8));
  if (!m) return 0;
  let e = i + m[0].length;
  while (e < s.length && !/[\s<>]/.test(s[e])) e++;
  // trim trailing punctuation; keep a closing bracket only when it is balanced inside the url
  for (;;) {
    const ch = s[e - 1];
    if (/[.,;:!?'"*_~]/.test(ch)) e--;
    else if (ch === ")" || ch === "]") {
      const open = ch === ")" ? "(" : "[";
      const body = s.slice(i, e);
      if (body.split(open).length >= body.split(ch).length) break;
      e--;
    } else break;
    if (e <= i + m[0].length) return 0;
  }
  return e - i > m[0].length ? e - i : 0;
}

function parseInlineImpl(s: string, noLinks: boolean, depth: number): Inline[] {
  const out: Inline[] = [];
  const n = s.length;
  let buf = "";
  const failed = new Set<string>();
  const flush = () => {
    if (buf) { out.push({ t: "text", text: buf }); buf = ""; }
  };
  const nest = (inner: string): Inline[] => (depth > 8 ? [{ t: "text", text: inner }] : parseInlineImpl(inner, noLinks, depth + 1));

  /** Try `delim ... delim` at i; returns new index or -1. */
  const emphasis = (i: number, delim: string, make: (c: Inline[]) => Inline): number => {
    const from = i + delim.length;
    if (failed.has(delim) || from >= n || isSpace(s[from])) return -1;
    const close = findClose(s, from, delim);
    if (close === -1) { failed.add(delim); return -1; }
    flush();
    out.push(make(nest(s.slice(from, close))));
    return close + delim.length;
  };

  let i = 0;
  while (i < n) {
    const c = s[i];
    switch (c) {
      case "\\": {
        const next = s[i + 1];
        if (next === "\n") { flush(); out.push({ t: "br" }); i += 2; continue; }
        if (next !== undefined && ESCAPABLE.includes(next)) { buf += next; i += 2; continue; }
        buf += c; i++; continue;
      }
      case "\n": {
        flush(); out.push({ t: "br" }); i++; continue;
      }
      case "`": {
        let k = i;
        while (k < n && s[k] === "`") k++;
        const len = k - i;
        const close = findBacktickRun(s, k, len);
        if (close === -1) { buf += s.slice(i, k); i = k; continue; }
        let text = s.slice(k, close).replace(/\n/g, " ");
        if (text.length > 2 && text[0] === " " && text[text.length - 1] === " " && text.trim()) text = text.slice(1, -1);
        flush(); out.push({ t: "code", text });
        i = close + len;
        continue;
      }
      case "*": {
        let r = -1;
        if (s.startsWith("***", i) && !failed.has("***")) {
          const from = i + 3;
          const close = from < n && !isSpace(s[from]) ? findClose(s, from, "***") : -1;
          if (close === -1) failed.add("***");
          else {
            flush();
            out.push({ t: "strong", children: [{ t: "em", children: nest(s.slice(from, close)) }] });
            r = close + 3;
          }
        }
        if (r === -1 && s.startsWith("**", i)) {
          r = emphasis(i, "**", (children) => ({ t: "strong", children }));
          if (r === -1) { buf += "**"; i += 2; continue; }
        } else if (r === -1) {
          r = emphasis(i, "*", (children) => ({ t: "em", children }));
          if (r === -1) { buf += "*"; i++; continue; }
        }
        i = r;
        continue;
      }
      case "_": {
        if (isAlnum(s[i - 1])) { buf += c; i++; continue; }
        const double = s.startsWith("__", i);
        const r = double
          ? emphasis(i, "__", (children) => ({ t: "strong", children }))
          : emphasis(i, "_", (children) => ({ t: "em", children }));
        if (r === -1) { const w = double ? 2 : 1; buf += s.slice(i, i + w); i += w; continue; }
        i = r;
        continue;
      }
      case "~": {
        if (s.startsWith("~~", i)) {
          const r = emphasis(i, "~~", (children) => ({ t: "del", children }));
          if (r === -1) { buf += "~~"; i += 2; continue; }
          i = r;
          continue;
        }
        buf += c; i++; continue;
      }
      case "[": {
        if (noLinks) { buf += c; i++; continue; }
        const link = parseLink(s, i);
        if (!link) { buf += c; i++; continue; }
        const href = safeUrl(link.href);
        if (href === null) {
          // unsafe target: keep the source visible as plain text, never an anchor
          buf += s.slice(i, link.end);
        } else {
          flush();
          out.push({ t: "link", href, title: link.title, children: parseInlineImpl(link.label, true, depth + 1) });
        }
        i = link.end;
        continue;
      }
      case "h":
      case "H": {
        if (!noLinks && !isAlnum(s[i - 1])) {
          const len = bareUrlLength(s, i);
          if (len) {
            const url = s.slice(i, i + len);
            const href = safeUrl(url);
            if (href) {
              flush();
              out.push({ t: "link", href, children: [{ t: "text", text: url }] });
              i += len;
              continue;
            }
          }
        }
        buf += c; i++; continue;
      }
      default: {
        // fast path: copy a run of ordinary characters at once
        let k = i + 1;
        while (k < n && !"\\\n`*_~[hH".includes(s[k])) k++;
        buf += s.slice(i, k);
        i = k;
      }
    }
  }
  flush();
  return out;
}

/** Parse inline markdown (no block structure). Newlines become hard breaks. */
export function parseInline(text: string): Inline[] {
  return parseInlineImpl(text, false, 0);
}

// --- Blocks -----------------------------------------------------------------

const MAX_DEPTH = 12;
const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_RE = /^ {0,3}>/;
const LIST_RE = /^( *)([-*+]|\d{1,9}[.)])( +|$)(.*)$/;
const TABLE_DELIM_RE = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;

const indentOf = (line: string): number => {
  let k = 0;
  while (k < line.length && line.charCodeAt(k) === 32) k++;
  return k;
};
const isBlank = (line: string): boolean => line.trim() === "";

function fenceOpen(line: string): { indent: number; ch: string; len: number; lang: string } | null {
  const m = FENCE_RE.exec(line);
  if (!m) return null;
  const info = m[3].trim();
  if (m[2][0] === "`" && info.includes("`")) return null;
  const lang = info.split(/\s+/)[0].replace(/[^\w+#.-]/g, "").slice(0, 32);
  return { indent: m[1].length, ch: m[2][0], len: m[2].length, lang };
}

function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "\\" && t[i + 1] === "|") { cur += "|"; i++; }
    else if (c === "|") { cells.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines: string[], i: number): boolean {
  const head = lines[i];
  const delim = lines[i + 1];
  if (delim === undefined || !head.includes("|") || !delim.includes("-") || !TABLE_DELIM_RE.test(delim)) return false;
  if (!delim.includes("|") && !head.includes("|")) return false;
  return splitRow(head).length === splitRow(delim).length;
}

/** Could `line` begin a block that interrupts a paragraph? */
function interrupts(lines: string[], i: number): boolean {
  const line = lines[i];
  if (fenceOpen(line) || HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line)) return true;
  const m = LIST_RE.exec(line);
  if (m && m[4].trim() !== "" && (m[2].length === 1 || m[2].startsWith("1"))) return true;
  return isTableStart(lines, i);
}

function parseBlocks(lines: string[], depth: number): Block[] {
  const blocks: Block[] = [];
  const n = lines.length;
  if (depth > MAX_DEPTH) {
    const text = lines.map((l) => l.trim()).join("\n").trim();
    return text ? [{ t: "paragraph", children: parseInline(text) }] : [];
  }
  let i = 0;
  while (i < n) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    const fence = fenceOpen(line);
    if (fence) {
      const body: string[] = [];
      let closed = false;
      i++;
      while (i < n) {
        const l = lines[i];
        const t = l.trim();
        if (indentOf(l) <= 3 && t.length >= fence.len && t[0] === fence.ch && /^(.)\1*$/.test(t)) { closed = true; i++; break; }
        body.push(l.slice(Math.min(indentOf(l), fence.indent)));
        i++;
      }
      blocks.push({ t: "code", lang: fence.lang, text: body.join("\n"), closed });
      continue;
    }

    const h = HEADING_RE.exec(line);
    if (h && h[2] !== "") {
      blocks.push({ t: "heading", level: h[1].length as 1, children: parseInline(h[2]) });
      i++;
      continue;
    }

    if (HR_RE.test(line)) { blocks.push({ t: "hr" }); i++; continue; }

    if (QUOTE_RE.test(line)) {
      const inner: string[] = [];
      while (i < n && !isBlank(lines[i])) {
        const l = lines[i];
        if (QUOTE_RE.test(l)) inner.push(l.replace(/^ {0,3}> ?/, ""));
        else if (interrupts(lines, i)) break;
        else inner.push(l); // lazy continuation
        i++;
      }
      blocks.push({ t: "quote", children: parseBlocks(inner, depth + 1) });
      continue;
    }

    if (LIST_RE.test(line)) {
      const [block, next] = parseList(lines, i, depth);
      blocks.push(block);
      i = next;
      continue;
    }

    if (isTableStart(lines, i)) {
      const align = splitRow(lines[i + 1]).map((c): Align => {
        const l = c.startsWith(":");
        const r = c.endsWith(":");
        return l && r ? "center" : r ? "right" : l ? "left" : null;
      });
      const cols = align.length;
      const head = splitRow(lines[i]).map(parseInline);
      i += 2;
      const rows: Inline[][][] = [];
      while (i < n && !isBlank(lines[i]) && lines[i].includes("|") && !fenceOpen(lines[i]) && !QUOTE_RE.test(lines[i])) {
        const cells = splitRow(lines[i]).map(parseInline);
        while (cells.length < cols) cells.push([]);
        rows.push(cells.slice(0, cols));
        i++;
      }
      blocks.push({ t: "table", align, head, rows });
      continue;
    }

    // paragraph: consecutive non-blank lines until something interrupts
    const para: string[] = [line.trim()];
    i++;
    while (i < n && !isBlank(lines[i]) && !interrupts(lines, i)) { para.push(lines[i].trim()); i++; }
    blocks.push({ t: "paragraph", children: parseInline(para.join("\n")) });
  }
  return blocks;
}

function parseList(lines: string[], start: number, depth: number): [Block, number] {
  const n = lines.length;
  const first = LIST_RE.exec(lines[start])!;
  const ordered = /\d/.test(first[2][0]);
  const startNum = ordered ? parseInt(first[2], 10) : 1;
  const items: ListItem[] = [];
  let i = start;

  while (i < n) {
    const line = lines[i];
    const m = LIST_RE.exec(line);
    if (!m || HR_RE.test(line) || /\d/.test(m[2][0]) !== ordered) break;
    const indent = m[1].length;
    const spaces = m[3].length;
    const contentIndent = indent + m[2].length + (spaces > 4 || spaces === 0 ? 1 : spaces);
    const itemLines: string[] = [m[4]];
    i++;

    while (i < n) {
      const l = lines[i];
      if (isBlank(l)) {
        let j = i;
        while (j < n && isBlank(lines[j])) j++;
        if (j < n && indentOf(lines[j]) > indent) {
          for (; i < j; i++) itemLines.push("");
          continue;
        }
        break;
      }
      const ind = indentOf(l);
      const marker = LIST_RE.test(l);
      if (ind > indent + (marker ? 1 : 0)) {
        itemLines.push(l.slice(Math.min(ind, contentIndent)));
        i++;
        continue;
      }
      if (marker || interrupts(lines, i)) break;
      itemLines.push(l.trim()); // lazy continuation of the item's paragraph
      i++;
    }

    let checked: boolean | null = null;
    const task = /^\[([ xX])\](?:[ \t]+(.*)|$)/.exec(itemLines[0]);
    if (task) { checked = task[1] !== " "; itemLines[0] = task[2] ?? ""; }
    items.push({ checked, blocks: parseBlocks(itemLines, depth + 1) });

    // blank lines between siblings keep the list going
    let j = i;
    while (j < n && isBlank(lines[j])) j++;
    if (j > i && j < n) {
      const nm = LIST_RE.exec(lines[j]);
      if (nm && !HR_RE.test(lines[j]) && nm[1].length <= indent + 1 && /\d/.test(nm[2][0]) === ordered) i = j;
      else break;
    }
  }
  return [{ t: "list", ordered, start: startNum, items }, i];
}

/** Parse a markdown document into blocks. Total: never throws, tolerant of unfinished input. */
export function parseMarkdown(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((l) => (l.includes("\t") ? l.replace(/^[ \t]+/, (w) => w.replace(/\t/g, "    ")) : l));
  try {
    return parseBlocks(lines, 0);
  } catch {
    // defensive: if a parser bug ever slips through, show the raw text rather than nothing
    return text.trim() ? [{ t: "paragraph", children: [{ t: "text", text }] }] : [];
  }
}
