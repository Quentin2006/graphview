import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parseCsv, renderArtifactContent } from "./ArtifactViewer.tsx";

describe("artifact viewer rendering", () => {
  it("renders Markdown through the safe markdown renderer", () => {
    const html = renderToStaticMarkup(createElement("div", null,
      renderArtifactContent("text/markdown", "# Hello\n\n<script>bad()</script>", "/file.md", "file.md")));
    expect(html).toContain("<h1>Hello</h1>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("pretty displays JSON as an expandable object tree", () => {
    const html = renderToStaticMarkup(createElement("div", null,
      renderArtifactContent("application/json", '{"ok":true,"nested":{"n":2}}', "/data.json", "data.json")));
    expect(html).toContain("<details");
    expect(html).toContain("Object(2)");
    expect(html).toContain("nested");
    expect(html).toContain("true");
  });

  it("renders quoted CSV cells in a table and parses embedded commas and newlines", () => {
    expect(parseCsv('name,note\nAda,"hello,\nworld"')).toEqual([["name", "note"], ["Ada", "hello,\nworld"]]);
    const html = renderToStaticMarkup(createElement("div", null,
      renderArtifactContent("text/csv", 'name,note\nAda,"hello, world"', "/rows.csv", "rows.csv")));
    expect(html).toContain("<table");
    expect(html).toContain("<th>name</th>");
    expect(html).toContain("hello, world");
  });

  it("caps CSV display at the header and first 1000 rows", () => {
    const csv = `value\n${Array.from({ length: 1002 }, (_, i) => i).join("\n")}`;
    const html = renderToStaticMarkup(createElement("div", null,
      renderArtifactContent("text/csv", csv, "/rows.csv", "rows.csv")));
    expect((html.match(/<tr>/g) ?? []).length).toBe(1001);
    expect(html).toContain("Showing the first 1,000 rows.");
  });

  it("renders images inline and PDFs in a sandboxed iframe", () => {
    const image = renderToStaticMarkup(createElement("div", null,
      renderArtifactContent("image/png", "", "/plot.png", "plot.png")));
    expect(image).toContain('<img class="artifact-image" src="/plot.png" alt="plot.png"');
    const pdf = renderToStaticMarkup(createElement("div", null,
      renderArtifactContent("application/pdf", "", "/report.pdf", "report.pdf")));
    expect(pdf).toContain('title="report.pdf" sandbox="allow-scripts"');
    expect(pdf).toContain("<iframe");
  });

  it("keeps HTML and SVG in inert plain text and offers ordinary text as text", () => {
    const html = renderToStaticMarkup(createElement("div", null,
      renderArtifactContent("text/plain", "<svg><script>no()</script></svg>", "/icon.svg", "icon.svg")));
    expect(html).toContain("<pre");
    expect(html).not.toContain("<svg>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;svg&gt;");
  });
});
