/**
 * The markdown subpath: sanitising pinned with XSS payloads (marked + DOMPurify over a happy-dom
 * window), parity with the Svelte pipeline on the same payloads, the decorations, and the
 * component (server render shows raw text, never unsanitised HTML; client render decorates).
 */
import { describe, expect, test } from "bun:test";
import { outlineOf } from "@reactive-agents/ui-core";
import { renderMarkdown as renderSvelteMarkdown } from "../../svelte/src/markdown/render.js";
import { Markdown, decorateRendered, renderMarkdown, sanitizeMarkdownHtml } from "../src/markdown/index.js";
import { browserLikePurify, parseHtml as dom } from "./purify-env.js";
import { renderToHtml, withDom } from "./render.js";

const purify = browserLikePurify();
const md = (src: string, math?: (tex: string) => string): Promise<string> => renderMarkdown(src, { purify, ...(math ? { math } : {}) });

const PAYLOADS = [
  '<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n<div onclick="alert(1)">hi</div>\n\n<b onmouseover="alert(1)">b</b>',
  "[x](javascript:alert(1))",
  "[x](JaVaScRiPt:alert(1))",
  "[x](&#106;avascript:alert(1))",
  "[x](<javascript:alert(1)>)",
  '<a href="javascript:alert(1)">x</a>',
  '<a href=" javascript:alert(1)">x</a>',
  '<a href="java&#x09;script:alert(1)">x</a>',
  '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>',
  '<a href="vbscript:msgbox(1)">x</a>',
  "![alt](https://evil.example/pixel.png)",
  '<img src="https://evil.example/p.png">',
  '<svg onload="alert(1)"><circle/></svg>',
  "<video src=x onerror=alert(1)>",
  '<iframe src="https://evil.example"></iframe>',
  '<object data="x"></object>',
  '<embed src="x">',
  '<form action="https://evil.example"><input name=p></form>',
  "<style>body{display:none}</style>",
  '<link rel=stylesheet href="https://evil.example/x.css">',
  '<meta http-equiv=refresh content="0;url=https://evil.example">',
  '<base href="https://evil.example/">',
  '<span style="position:fixed;inset:0" class="fixed inset-0">x</span>\n\n<p style="color:red" class="ra-live-glow" id="top">y</p>',
  '```ts\nx\n```\n\n<code class="language-ts evil">y</code>',
  '<input type="text" value="x">\n\n<input type="password">\n\n<input type="checkbox" checked>',
  '[a](https://example.com/x) [b](mailto:a@b.com) [c](#sec) <a href="#sec2" target="_blank" rel="opener">d</a>',
  "[x](/api/runs)",
  "[x](../up)",
  "[x](//evil.example/x)",
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
  "<svg><style><img src=x onerror=alert(1)></style></svg>",
  '<a href="https://example.com" onclick="alert(1)" style="x">ok</a>',
  "<table onclick=alert(1)><tr><td onmouseover=alert(1)>x</td></tr></table>",
  "`<script>alert(1)</script>`",
  "# Title\n\n**bold** and `code`\n\n- a\n- b\n\n| h |\n|---|\n| c |\n\n- [x] done\n\n```ts\nconst a = 1;\n```",
];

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
    const html = await md(PAYLOADS[0] ?? "");
    const root = dom(html);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("onmouseover");
  });
  test("javascript: links lose their href, in every disguise", async () => {
    for (const p of PAYLOADS.slice(1, 10)) expect(dom(await md(p)).querySelector("a")?.getAttribute("href") ?? null, p).toBeNull();
  });
  test("images, frames, forms, styles and meta tags are off", async () => {
    for (const p of PAYLOADS.slice(10, 22)) {
      const root = dom(await md(p));
      for (const tag of ["img", "svg", "video", "iframe", "object", "embed", "form", "style", "link", "meta", "base", "script"]) expect(root.querySelector(tag), `${p} -> ${tag}`).toBeNull();
    }
  });
  test("style, class and id attributes from the text are dropped; only the fence language class survives, on <code>", async () => {
    const root = dom(await md(PAYLOADS[22] ?? ""));
    for (const el of Array.from(root.querySelectorAll("*"))) for (const a of ["style", "class", "id"]) expect(el.hasAttribute(a)).toBe(false);
    const code = dom(await md(PAYLOADS[23] ?? "")).querySelectorAll("code");
    expect(code[0]?.className).toBe("language-ts");
    expect(code[1]?.hasAttribute("class")).toBe(false);
  });
  test("a non-checkbox input is removed and a checkbox is never editable", async () => {
    const root = dom(await md(PAYLOADS[24] ?? ""));
    expect(root.querySelectorAll("input").length).toBe(1);
    expect(root.querySelector("input")?.hasAttribute("disabled")).toBe(true);
  });
  test("external links open in a tab that cannot reach back; mailto and anchors carry no target; relative links are removed", async () => {
    const [ext, mail, anchor, smuggled] = Array.from(dom(await md(PAYLOADS[25] ?? "")).querySelectorAll("a"));
    expect(ext?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(ext?.getAttribute("target")).toBe("_blank");
    for (const a of [mail, anchor, smuggled]) expect(a?.hasAttribute("target")).toBe(false);
    for (const p of PAYLOADS.slice(26, 29)) expect(dom(await md(p)).querySelector("a")?.getAttribute("href") ?? null, p).toBeNull();
  });
  test("mutation-XSS shapes inside allowed tags are neutralised", async () => {
    for (const p of PAYLOADS.slice(29, 35)) {
      const root = dom(await md(p));
      expect(root.querySelector("img, script, svg, math, style"), p).toBeNull();
      for (const el of Array.from(root.querySelectorAll("*"))) for (const a of Array.from(el.attributes)) expect(a.name.startsWith("on"), `${p} -> ${a.name}`).toBe(false);
    }
    expect(dom(await md("`<script>alert(1)</script>`")).querySelector("code")?.textContent).toBe("<script>alert(1)</script>");
  });
  test("sanitizeMarkdownHtml applies the same policy to a hand-built string", () => {
    const out = sanitizeMarkdownHtml(purify, '<p onclick="x">a<script>b</script></p><a href="javascript:1">c</a>');
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("<script");
    expect(out).not.toContain("javascript:");
  });
  test("the Vue pipeline's output is identical to the Svelte pipeline's on every payload", async () => {
    for (const p of PAYLOADS) {
      const vue = await md(p);
      const svelte = await renderSvelteMarkdown(p, { purify });
      expect(vue, p).toBe(svelte);
    }
  });
});

describe("renderMarkdown: display math", () => {
  test("$$ blocks go to the host's renderer and come back in an accessible wrapper", async () => {
    const m = dom(await md("Intro\n\n$$a+b$$\n\nOutro", (tex) => `<span class="katex">${tex}</span>`)).querySelector(".ra-md-math");
    expect(m?.getAttribute("role")).toBe("img");
    expect(m?.getAttribute("aria-label")).toBe("Equation");
    expect(m?.textContent).toBe("a+b");
  });
  test("a throwing renderer falls back to escaped text, never raw HTML; without a renderer $$ stays literal", async () => {
    const root = dom(
      await md("$$<img src=x onerror=alert(1)>$$", () => {
        throw new Error("bad tex");
      }),
    );
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector(".ra-md-math-error")?.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(dom(await md("price is $$5 and $$6")).textContent).toContain("$$5 and $$6");
  });
});

describe("decorateRendered", () => {
  test("callouts, language labels and outline ids; decorating twice changes nothing", async () => {
    const src = "# Intro\n\n> [!WARNING]\n> careful\n\n## Next\n\n```ts\nx\n```";
    const root = dom(await md(src));
    decorateRendered(root, outlineOf(src, { minEntries: 0 }));
    const q = root.querySelector("blockquote");
    expect(q?.classList.contains("callout-warning")).toBe(true);
    expect(q?.getAttribute("data-callout")).toBe("Warning");
    expect(q?.textContent).not.toContain("[!WARNING]");
    expect(root.querySelector("pre")?.getAttribute("data-lang")).toBe("ts");
    expect(root.querySelector("h1")?.getAttribute("id")).toBeTruthy();
    const once = root.innerHTML;
    decorateRendered(root, outlineOf(src, { minEntries: 0 }));
    expect(root.innerHTML).toBe(once);
  });
});

describe("Markdown component", () => {
  test("server render: the raw text, escaped, never markup the model wrote", async () => {
    const html = await renderToHtml(Markdown, { markdown: "<script>alert(1)</script> **x**" });
    expect(html).toContain("data-ra-markdown");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; **x**");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("data-ra-markdown-body");
  });
  test("an empty document draws no text; showCopy adds the copy-source button only when there is text, and labels reword it", async () => {
    expect(await renderToHtml(Markdown, { markdown: "  " })).not.toContain("<p");
    expect(await renderToHtml(Markdown, { markdown: "  ", showCopy: true })).not.toContain("data-ra-markdown-copy");
    const html = await renderToHtml(Markdown, { markdown: "hi", showCopy: true });
    expect(html).toContain("data-ra-markdown-copy");
    expect(html).toContain('aria-label="Copy markdown source"');
    expect(await renderToHtml(Markdown, { markdown: "hi", showCopy: true, labels: { copySourceLabel: "Copier la source" } })).toContain('aria-label="Copier la source"');
  });
  test("client render: sanitised HTML replaces the raw text, with callouts, heading ids, a copy button per code block, and no script", async () => {
    await withDom(async (mount) => {
      const copies: unknown[] = [];
      const m = mount(Markdown, {
        markdown: "# Title\n\n> [!NOTE]\n> hi\n\n```ts\nx\n```\n\n<script>alert(1)</script><img src=x onerror=alert(1)>",
        render: (src: string) => renderMarkdown(src, { purify }),
        onCopy: (r: unknown) => copies.push(r),
      });
      await new Promise((r) => setTimeout(r, 50));
      const body = m.root.querySelector("[data-ra-markdown-body]");
      expect(body).not.toBeNull();
      expect(m.root.querySelector("script")).toBeNull();
      expect(m.root.querySelector("img")).toBeNull();
      expect(m.root.querySelector("h1")?.getAttribute("id")).toBeTruthy();
      expect(m.root.querySelector("blockquote")?.getAttribute("data-callout")).toBe("Note");
      expect(m.root.querySelector("pre")?.getAttribute("data-lang")).toBe("ts");
      expect(m.root.querySelectorAll("[data-ra-code-copy]").length).toBe(1);
      expect(m.root.querySelector("[data-ra-code-copy]")?.getAttribute("aria-label")).toBe("Copy code block");
      expect(copies).toEqual([]);
    });
  });
  test("a failing render falls back to the raw text, escaped", async () => {
    await withDom(async (mount) => {
      const m = mount(Markdown, {
        markdown: "<b>x</b>",
        render: () => Promise.reject(new Error("no parser")),
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(m.root.querySelector("b")).toBeNull();
      expect(m.root.textContent).toContain("<b>x</b>");
    });
  });
});
