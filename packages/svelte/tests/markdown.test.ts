/**
 * The markdown subpath: sanitising pinned with XSS payloads (marked + DOMPurify over a happy-dom
 * window), the decorations, and the component's server render (raw text, never unsanitised HTML).
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { outlineOf } from "@reactive-agents/ui-core";
import { registerSvelteLoader, renderToHtml } from "./render.js";
import { browserLikePurify, parseHtml as dom } from "./purify-env.js";
import { decorateRendered } from "../src/markdown/decorate.js";
import { renderMarkdown, sanitizeMarkdownHtml } from "../src/markdown/render.js";

registerSvelteLoader();
const { Markdown } = await import("../src/markdown/index.js");

describe("Markdown list markers", () => {
  // A host reset (Tailwind preflight) sets `list-style: none`; the component brings its own markers.
  const source = readFileSync(new URL("../src/markdown/Markdown.svelte", import.meta.url), "utf8");
  test("ul shows bullets, ol numbers, and nested lists change style", () => {
    expect(source).toMatch(/:global\(ul\) \{ list-style: disc/);
    expect(source).toMatch(/:global\(ol\) \{ list-style: decimal/);
    expect(source).toMatch(/:global\(ul ul\) \{ list-style-type: circle/);
    expect(source).toMatch(/:global\(ol ol\) \{ list-style-type: lower-alpha/);
  });
});

const purify = browserLikePurify();
const md = (src: string, math?: (tex: string) => string): Promise<string> => renderMarkdown(src, { purify, ...(math ? { math } : {}) });

describe("renderMarkdown: ordinary markdown", () => {
  test("headings, emphasis, lists, tables, code and task lists render", async () => {
    const root = dom(await md("# Title\n\n**bold** and `code`\n\n- a\n- b\n\n| h |\n|---|\n| c |\n\n- [x] done\n\n```ts\nconst a = 1;\n```"));
    expect(root.querySelector("h1")?.textContent).toBe("Title");
    expect(root.querySelector("strong")?.textContent).toBe("bold");
    expect(root.querySelectorAll("li").length).toBe(3);
    expect(root.querySelector("table td")?.textContent).toBe("c");
    expect(root.querySelector("pre > code")?.className).toBe("language-ts");
    const box = root.querySelector('input[type="checkbox"]');
    expect(box?.hasAttribute("disabled")).toBe(true);
    expect(box?.hasAttribute("checked")).toBe(true);
  });

  test("an empty string renders nothing", async () => {
    expect(await md("")).toBe("");
  });
});

describe("renderMarkdown: XSS payloads never reach the output", () => {
  test("script tags and event handlers are stripped", async () => {
    const html = await md('<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n<div onclick="alert(1)">hi</div>\n\n<b onmouseover="alert(1)">b</b>');
    const root = dom(html);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("onmouseover");
    expect(html).not.toContain("alert(1)</script>");
  });

  test("javascript: links lose their href, in every disguise and through markdown link syntax", async () => {
    const payloads = [
      "[x](javascript:alert(1))",
      "[x](JaVaScRiPt:alert(1))",
      "[x](&#106;avascript:alert(1))",
      "[x](<javascript:alert(1)>)",
      '<a href="javascript:alert(1)">x</a>',
      '<a href=" javascript:alert(1)">x</a>',
      '<a href="java&#x09;script:alert(1)">x</a>',
      '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>',
      '<a href="vbscript:msgbox(1)">x</a>',
    ];
    for (const p of payloads) {
      const a = dom(await md(p)).querySelector("a");
      expect(a?.getAttribute("href") ?? null, p).toBeNull();
    }
  });

  test("images are off: markdown images and raw <img> both vanish (no tracking beacons)", async () => {
    for (const p of ["![alt](https://evil.example/pixel.png)", '<img src="https://evil.example/p.png">', '<svg onload="alert(1)"><circle/></svg>', "<video src=x onerror=alert(1)>", "<iframe src=\"https://evil.example\"></iframe>", "<object data=\"x\"></object>", "<embed src=\"x\">", "<form action=\"https://evil.example\"><input name=p></form>", "<style>body{display:none}</style>", "<link rel=stylesheet href=\"https://evil.example/x.css\">", "<meta http-equiv=refresh content=\"0;url=https://evil.example\">", "<base href=\"https://evil.example/\">"]) {
      const root = dom(await md(p));
      for (const tag of ["img", "svg", "video", "iframe", "object", "embed", "form", "style", "link", "meta", "base", "script"]) expect(root.querySelector(tag), `${p} -> ${tag}`).toBeNull();
    }
  });

  test("style and class attributes from the text are dropped (it cannot restyle the host app)", async () => {
    const root = dom(await md('<span style="position:fixed;inset:0" class="fixed inset-0">x</span>\n\n<p style="color:red" class="ra-live-glow" id="top">y</p>'));
    for (const el of Array.from(root.querySelectorAll("*"))) {
      expect(el.hasAttribute("style")).toBe(false);
      expect(el.hasAttribute("class")).toBe(false);
      expect(el.hasAttribute("id")).toBe(false);
    }
  });

  test("only the fence language class survives, and only on <code>", async () => {
    const root = dom(await md('```ts\nx\n```\n\n<code class="language-ts evil">y</code>'));
    const codes = Array.from(root.querySelectorAll("code"));
    expect(codes[0]?.className).toBe("language-ts");
    expect(codes[1]?.hasAttribute("class")).toBe(false);
  });

  test("an input that is not a checkbox is removed, and a checkbox is never editable", async () => {
    const root = dom(await md('<input type="text" value="x">\n\n<input type="password">\n\n<input type="checkbox" checked>'));
    expect(root.querySelectorAll("input").length).toBe(1);
    expect(root.querySelector("input")?.getAttribute("type")).toBe("checkbox");
    expect(root.querySelector("input")?.hasAttribute("disabled")).toBe(true);
  });

  test("external links open in a tab that cannot reach back; mailto and anchors carry no target", async () => {
    const root = dom(await md('[a](https://example.com/x) [b](mailto:a@b.com) [c](#sec) <a href="#sec2" target="_blank" rel="opener">d</a>'));
    const [ext, mail, anchor, smuggled] = Array.from(root.querySelectorAll("a"));
    expect(ext?.getAttribute("href")).toBe("https://example.com/x");
    expect(ext?.getAttribute("target")).toBe("_blank");
    expect(ext?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(mail?.hasAttribute("target")).toBe(false);
    expect(anchor?.getAttribute("href")).toBe("#sec");
    expect(anchor?.hasAttribute("target")).toBe(false);
    expect(smuggled?.hasAttribute("target")).toBe(false);
    expect(smuggled?.getAttribute("rel")).toBeNull();
  });

  test("relative and protocol-relative links are removed", async () => {
    for (const p of ["[x](/api/runs)", "[x](../up)", "[x](//evil.example/x)"]) expect(dom(await md(p)).querySelector("a")?.getAttribute("href") ?? null, p).toBeNull();
  });

  test("mutation-XSS shapes and nested payloads inside allowed tags are neutralised", async () => {
    const payloads = [
      "<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\">",
      "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
      "<svg><style><img src=x onerror=alert(1)></style></svg>",
      "<a href=\"https://example.com\" onclick=\"alert(1)\" style=\"x\">ok</a>",
      "<table onclick=alert(1)><tr><td onmouseover=alert(1)>x</td></tr></table>",
      "`<script>alert(1)</script>`",
    ];
    for (const p of payloads) {
      const html = await md(p);
      const root = dom(html);
      expect(root.querySelector("img, script, svg, math, style"), p).toBeNull();
      for (const el of Array.from(root.querySelectorAll("*"))) for (const a of Array.from(el.attributes)) expect(a.name.startsWith("on"), `${p} -> ${a.name}`).toBe(false);
    }
  });

  test("code spans show the angle brackets as text, not as markup", async () => {
    const root = dom(await md("`<script>alert(1)</script>`"));
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("code")?.textContent).toBe("<script>alert(1)</script>");
  });

  test("sanitizeMarkdownHtml applies the same policy to a hand-built string", () => {
    const out = sanitizeMarkdownHtml(purify, '<p onclick="x">a<script>b</script></p><a href="javascript:1">c</a>');
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("<script");
    expect(out).not.toContain("javascript:");
  });
});

describe("renderMarkdown: display math", () => {
  test("$$ blocks go to the host's math renderer and come back in an accessible wrapper", async () => {
    const root = dom(await md("Intro\n\n$$a+b$$\n\nOutro", (tex) => `<span class="katex">${tex}</span>`));
    const m = root.querySelector(".ra-md-math");
    expect(m?.getAttribute("role")).toBe("img");
    expect(m?.getAttribute("aria-label")).toBe("Equation");
    expect(m?.textContent).toBe("a+b");
    expect(root.querySelectorAll("p").length).toBe(2);
  });

  test("a throwing renderer falls back to escaped text, never raw HTML", async () => {
    const html = await md("$$<img src=x onerror=alert(1)>$$", () => {
      throw new Error("bad tex");
    });
    const root = dom(html);
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector(".ra-md-math-error")?.textContent).toBe("<img src=x onerror=alert(1)>");
  });

  test("without a renderer the $$ text stays literal", async () => {
    expect(dom(await md("price is $$5 and $$6")).textContent).toContain("$$5 and $$6");
  });

  test("dollars inside fenced code are never treated as math", async () => {
    const root = dom(await md("```\n$$x$$\n```", () => "<b>m</b>"));
    expect(root.querySelector(".ra-md-math")).toBeNull();
    expect(root.querySelector("pre code")?.textContent).toContain("$$x$$");
  });
});

describe("decorateRendered", () => {
  test("callouts get a kind class and title, the marker text goes; code gets a language label; headings get outline ids", async () => {
    const src = "# Intro\n\n> [!WARNING]\n> careful\n\n## Next\n\n```ts\nx\n```";
    const root = dom(await md(src));
    decorateRendered(root, outlineOf(src, { minEntries: 0 }));
    const q = root.querySelector("blockquote");
    expect(q?.classList.contains("callout-warning")).toBe(true);
    expect(q?.getAttribute("data-callout")).toBe("Warning");
    expect(q?.textContent).not.toContain("[!WARNING]");
    expect(q?.textContent).toContain("careful");
    expect(root.querySelector("pre")?.getAttribute("data-lang")).toBe("ts");
    expect(root.querySelector("h1")?.getAttribute("id")).toBeTruthy();
    expect(root.querySelector("h2")?.getAttribute("id")).toBeTruthy();
    // decorating twice changes nothing
    const once = root.innerHTML;
    decorateRendered(root, outlineOf(src, { minEntries: 0 }));
    expect(root.innerHTML).toBe(once);
  });
});

describe("Markdown component (server render)", () => {
  test("renders the raw text, escaped, never markup the model wrote", () => {
    const html = renderToHtml(Markdown, { markdown: "<script>alert(1)</script> **x**" });
    expect(html).toContain('data-ra-markdown');
    expect(html).toContain("&lt;script>alert(1)&lt;/script> **x**");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("data-ra-markdown-body");
  });

  test("an empty document draws no text; showCopy adds the copy-source button only when there is text", () => {
    expect(renderToHtml(Markdown, { markdown: "  " })).not.toContain("<p");
    expect(renderToHtml(Markdown, { markdown: "  ", showCopy: true })).not.toContain("data-ra-markdown-copy");
    const html = renderToHtml(Markdown, { markdown: "hi", showCopy: true });
    expect(html).toContain("data-ra-markdown-copy");
    expect(html).toContain('aria-label="Copy markdown source"');
  });

  test("labels reword the copy button", () => {
    expect(renderToHtml(Markdown, { markdown: "hi", showCopy: true, labels: { copySourceLabel: "Copier la source" } })).toContain('aria-label="Copier la source"');
  });
});
