import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown.tsx";
import { parseInline, parseMarkdown, safeUrl } from "./markdown.ts";
import type { Block, Inline } from "./markdown.ts";

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));
const one = (text: string): Block => {
  const b = parseMarkdown(text);
  expect(b).toHaveLength(1);
  return b[0];
};
const plain = (nodes: Inline[]): string =>
  nodes.map((n) => (n.t === "text" || n.t === "code" ? n.text : n.t === "br" ? "\n" : plain(n.children))).join("");

describe("blocks", () => {
  it("parses paragraphs and hard line breaks", () => {
    const b = parseMarkdown("one\ntwo\n\nthree");
    expect(b.map((x) => x.t)).toEqual(["paragraph", "paragraph"]);
    expect(b[0].t === "paragraph" && b[0].children.map((c) => c.t)).toEqual(["text", "br", "text"]);
  });

  it("parses ATX headings", () => {
    const b = one("### Title ##");
    expect(b).toMatchObject({ t: "heading", level: 3 });
    expect(b.t === "heading" && plain(b.children)).toBe("Title");
    expect(parseMarkdown("#nospace")[0].t).toBe("paragraph");
  });

  it("parses fenced code with language, ~~~ fences and keeps markdown inside literal", () => {
    expect(one("```ts\nconst a = **1**;\n```")).toEqual({ t: "code", lang: "ts", text: "const a = **1**;", closed: true });
    expect(one("~~~\nx\n~~~")).toMatchObject({ t: "code", lang: "", text: "x", closed: true });
    // a longer outer fence may contain a shorter one
    expect(one("````\n```\ninner\n```\n````")).toMatchObject({ t: "code", text: "```\ninner\n```", closed: true });
  });

  it("renders an unterminated fence as code", () => {
    expect(one("```py\nprint(1)\nprint(2)")).toEqual({ t: "code", lang: "py", text: "print(1)\nprint(2)", closed: false });
    expect(one("```")).toMatchObject({ t: "code", text: "", closed: false });
  });

  it("parses lists, nesting by indentation and ordered start", () => {
    const b = one("- a\n  - b\n  - c\n- d");
    expect(b.t).toBe("list");
    if (b.t !== "list") return;
    expect(b.items).toHaveLength(2);
    const nested = b.items[0].blocks[1];
    expect(nested.t === "list" && nested.items).toHaveLength(2);

    const o = one("3. x\n4. y");
    expect(o).toMatchObject({ t: "list", ordered: true, start: 3 });
    // 2-space nesting under an ordered marker (common in model output)
    const o2 = one("1. a\n  - b\n2. c");
    expect(o2.t === "list" && o2.items).toHaveLength(2);
    expect(o2.t === "list" && o2.items[0].blocks.map((x) => x.t)).toEqual(["paragraph", "list"]);
  });

  it("parses task lists", () => {
    const b = one("- [ ] todo\n- [x] done\n- plain");
    expect(b.t === "list" && b.items.map((i) => i.checked)).toEqual([false, true, null]);
    expect(b.t === "list" && plain((b.items[1].blocks[0] as { children: Inline[] }).children)).toBe("done");
  });

  it("parses blockquotes and rules", () => {
    expect(one("> a\n> **b**")).toMatchObject({ t: "quote" });
    expect(parseMarkdown("a\n\n---\n\nb").map((x) => x.t)).toEqual(["paragraph", "hr", "paragraph"]);
    expect(parseMarkdown("***")[0].t).toBe("hr");
    expect(parseMarkdown("- - -")[0].t).toBe("hr");
  });

  it("parses GFM tables with alignment", () => {
    const b = one("| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |\n| x | `y|z` |");
    expect(b.t).toBe("table");
    if (b.t !== "table") return;
    expect(b.align).toEqual(["left", "center", "right"]);
    expect(b.head.map(plain)).toEqual(["a", "b", "c"]);
    expect(b.rows).toHaveLength(2);
    expect(b.rows[1]).toHaveLength(3);
    expect(parseMarkdown("a | b\n--- | ---\n1 | 2")[0].t).toBe("table");
    // header + non-table second line is just text
    expect(parseMarkdown("a | b\nnot a delimiter")[0].t).toBe("paragraph");
  });

  it("lets a list or heading interrupt a paragraph", () => {
    expect(parseMarkdown("intro\n- a\n- b").map((x) => x.t)).toEqual(["paragraph", "list"]);
    expect(parseMarkdown("intro\n# h").map((x) => x.t)).toEqual(["paragraph", "heading"]);
  });
});

describe("inline", () => {
  it("parses code, strong, em, strike", () => {
    expect(parseInline("a `b` **c** *d* _e_ ~~f~~ ***g***").map((n) => n.t)).toEqual([
      "text", "code", "text", "strong", "text", "em", "text", "em", "text", "del", "text", "strong",
    ]);
  });

  it("does not treat snake_case or math-like stars as emphasis", () => {
    expect(plain(parseInline("use snake_case_name and 2 * 3 * 4"))).toBe("use snake_case_name and 2 * 3 * 4");
    expect(parseInline("snake_case_name").every((n) => n.t === "text")).toBe(true);
  });

  it("keeps unclosed delimiters visible", () => {
    expect(plain(parseInline("**bold but unfinished"))).toBe("**bold but unfinished");
    expect(plain(parseInline("a `code"))).toBe("a `code");
    expect(plain(parseInline("~~x and [link](http://x"))).toBe("~~x and [link](http://x");
  });

  it("honours backslash escapes and code spans shielding", () => {
    expect(plain(parseInline("\\*not em\\*"))).toBe("*not em*");
    expect(parseInline("`**x**`")).toEqual([{ t: "code", text: "**x**" }]);
  });

  it("parses links and bare urls, trimming trailing punctuation", () => {
    expect(parseInline("[hi](https://a.dev/x)")).toMatchObject([{ t: "link", href: "https://a.dev/x" }]);
    expect(parseInline("[rel](./a/b.md)")).toMatchObject([{ t: "link", href: "./a/b.md" }]);
    expect(parseInline("[m](mailto:a@b.co)")).toMatchObject([{ t: "link", href: "mailto:a@b.co" }]);
    const n = parseInline("see https://example.com/a_(b), ok");
    expect(n[1]).toMatchObject({ t: "link", href: "https://example.com/a_(b)" });
    expect(plain(n)).toBe("see https://example.com/a_(b), ok");
    expect(parseInline("(https://x.dev/a)")[1]).toMatchObject({ t: "link", href: "https://x.dev/a" });
  });

  it("rejects unsafe urls", () => {
    for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "data:text/html,x", "vbscript:x", "//evil.com", " javascript:x"]) {
      expect(safeUrl(bad)).toBeNull();
    }
    expect(safeUrl("/a/b?c=1#d")).toBe("/a/b?c=1#d");
    expect(parseInline("[x](javascript:alert(1))").some((n) => n.t === "link")).toBe(false);
  });

  it("is fast on pathological streamed input", () => {
    const t0 = performance.now();
    parseMarkdown("**a ".repeat(5000) + "\n" + "[x](".repeat(2000) + "\n" + "`".repeat(3000));
    parseMarkdown("- a\n".repeat(3000));
    expect(performance.now() - t0).toBeLessThan(1500);
  });

  it("never throws on odd input", () => {
    for (const s of ["", "\n\n", "|", "|-|", "> > > >", "- - - a", "1) ", "[", "[]()", "![a](b)", "\t- x\n\t\t- y", "```\n```\n```", "*", "**", "_", "~~"]) {
      expect(() => parseMarkdown(s)).not.toThrow();
    }
  });

  it("limits nesting depth", () => {
    expect(() => parseMarkdown("> ".repeat(500) + "deep")).not.toThrow();
    expect(() => parseMarkdown(Array.from({ length: 200 }, (_, i) => " ".repeat(i * 2) + "- x").join("\n"))).not.toThrow();
  });
});

describe("Markdown component (html)", () => {
  it("wraps output in .md and escapes html", () => {
    const out = html("hello <script>alert(1)</script> & <b>x</b>");
    expect(out.startsWith('<div class="md">')).toBe(true);
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("<b>");
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("escapes html in code blocks, inline code, link text and table cells", () => {
    const out = html("`<i>`\n\n```html\n<script>x</script>\n```\n\n[<img src=x onerror=1>](https://a.dev)\n\n| <u> |\n|--|\n| <s> |");
    expect(out).not.toMatch(/<(script|img|i|u|s)[ >]/);
    expect(out).toContain("&lt;script&gt;x&lt;/script&gt;");
  });

  it("does not render javascript: links as anchors", () => {
    for (const t of ["[click](javascript:alert(1))", "[x](  JAVASCRIPT:alert(1))", "[x](data:text/html;base64,AAAA)", "<a href=\"javascript:alert(1)\">x</a>"]) {
      const out = html(t);
      expect(out).not.toContain("<a");
      expect(out.toLowerCase()).not.toMatch(/href="javascript/);
    }
  });

  it("renders safe links with target and rel", () => {
    const out = html("[docs](https://example.com) and https://b.dev/x.");
    expect(out).toContain('<a href="https://example.com" target="_blank" rel="noreferrer noopener">docs</a>');
    expect(out).toContain('href="https://b.dev/x"');
  });

  it("renders attribute-breaking urls safely", () => {
    const out = html('[x](https://a.dev/"onmouseover="alert(1))');
    expect(out).not.toMatch(/ onmouseover=/);
  });

  it("renders tables with alignment", () => {
    const out = html("| a | b |\n|:-:|--:|\n| 1 | 2 |");
    expect(out).toContain('<div class="md-table"><table>');
    expect(out).toContain('<th style="text-align:center">a</th>');
    expect(out).toContain('<td style="text-align:right">2</td>');
  });

  it("renders nested lists", () => {
    const out = html("- a\n  - b\n    - c\n- d");
    expect(out).toBe('<div class="md"><ul><li><p>a</p><ul><li><p>b</p><ul><li><p>c</p></li></ul></li></ul></li><li><p>d</p></li></ul></div>');
  });

  it("renders task lists as disabled checkboxes", () => {
    const out = html("- [x] done\n- [ ] todo");
    expect(out).toContain('<li class="task"><input type="checkbox"');
    expect(out.match(/disabled=""/g)).toHaveLength(2);
    expect(out.match(/type="checkbox"/g)).toHaveLength(2);
    expect(out.match(/checked=""/g)).toHaveLength(1);
  });

  it("renders an unterminated fence as a code block with header and copy button", () => {
    const out = html("Here:\n```ts\nconst a = 1;\nconst b = <T>(x: T) => x");
    expect(out).toContain('<pre><code class="language-ts">const a = 1;\nconst b = &lt;T&gt;(x: T) =&gt; x</code></pre>');
    expect(out).toContain('<span class="md-code-lang">ts</span>');
    expect(out).toContain("Copy");
  });

  it("renders unclosed bold text without losing it", () => {
    expect(html("so **this is")).toContain("so **this is");
  });

  it("renders headings, quotes, rules, strike, ordered start", () => {
    const out = html("## Hi\n\n> q\n\n---\n\n~~gone~~\n\n5. five");
    expect(out).toContain("<h2>Hi</h2>");
    expect(out).toContain("<blockquote><p>q</p></blockquote>");
    expect(out).toContain("<hr/>");
    expect(out).toContain("<del>gone</del>");
    expect(out).toContain('<ol start="5">');
  });

  it("returns an empty wrapper for empty text", () => {
    expect(html("")).toBe('<div class="md"></div>');
  });
});
