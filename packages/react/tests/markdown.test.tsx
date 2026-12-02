/**
 * The React markdown subpath. Sanitising is pinned two ways: (1) the same XSS payloads run through
 * the React and the Svelte `renderMarkdown` must produce byte-identical output (one policy, two
 * bindings), and (2) the React output is checked directly for what must never appear. Then the
 * `Markdown` component under a DOM: rendered HTML, decorations, copy buttons, failure fallback.
 */
import { cleanup, fireEvent, render, useDom, waitFor } from "./dom-harness.js"; // first: see dom-harness.ts
import { afterEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { outlineOf } from "@reactive-agents/ui-core";
import { browserLikePurify, parseHtml as dom } from "../../svelte/tests/purify-env.js";
import { renderMarkdown as svelteRender } from "../../svelte/src/markdown/render.js";
import { Markdown, decorateRendered, renderMarkdown, sanitizeMarkdownHtml } from "../src/markdown/index.js";

useDom();
afterEach(cleanup);

const purify = browserLikePurify();
const sveltePurify = browserLikePurify();
const md = (src: string, math?: (tex: string) => string): Promise<string> => renderMarkdown(src, { purify, ...(math ? { math } : {}) });
const svelteMd = (src: string, math?: (tex: string) => string): Promise<string> => svelteRender(src, { purify: sveltePurify, ...(math ? { math } : {}) });

const PAYLOADS: readonly string[] = [
  "# Title\n\n**bold** and `code`\n\n- a\n- b\n\n| h |\n|---|\n| c |\n\n- [x] done\n\n```ts\nconst a = 1;\n```",
  '<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n<div onclick="alert(1)">hi</div>\n\n<b onmouseover="alert(1)">b</b>',
  "[x](javascript:alert(1))",
  "[x](JaVaScRiPt:alert(1))",
  "[x](&#106;avascript:alert(1))",
  '<a href="javascript:alert(1)">x</a>',
  '<a href=" javascript:alert(1)">x</a>',
  '<a href="java&#x09;script:alert(1)">x</a>',
  '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>',
  '<a href="vbscript:msgbox(1)">x</a>',
  "![alt](https://evil.example/pixel.png)",
  '<svg onload="alert(1)"><circle/></svg>',
  "<video src=x onerror=alert(1)>",
  '<iframe src="https://evil.example"></iframe>',
  '<form action="https://evil.example"><input name=p></form>',
  "<style>body{display:none}</style>",
  '<meta http-equiv=refresh content="0;url=https://evil.example">',
  '<span style="position:fixed;inset:0" class="fixed inset-0">x</span>\n\n<p style="color:red" class="ra-live-glow" id="top">y</p>',
  '```ts\nx\n```\n\n<code class="language-ts evil">y</code>',
  '<input type="text" value="x">\n\n<input type="password">\n\n<input type="checkbox" checked>',
  '[a](https://example.com/x) [b](mailto:a@b.com) [c](#sec) <a href="#sec2" target="_blank" rel="opener">d</a>',
  "[x](/api/runs)",
  "[x](//evil.example/x)",
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
  "<svg><style><img src=x onerror=alert(1)></style></svg>",
  '<a href="https://example.com" onclick="alert(1)" style="x">ok</a>',
  "<table onclick=alert(1)><tr><td onmouseover=alert(1)>x</td></tr></table>",
  "`<script>alert(1)</script>`",
  "price is $$5 and $$6",
  "```\n$$x$$\n```",
  "",
];

describe("renderMarkdown: one policy across bindings", () => {
  test("every payload sanitises to exactly what the Svelte binding produces", async () => {
    for (const p of PAYLOADS) expect(await md(p), p).toBe(await svelteMd(p));
  });
  test("display math: renderer output, accessible wrapper, escaped fallback, literal without a renderer", async () => {
    const katex = (tex: string): string => `<span class="katex">${tex}</span>`;
    const throwing = (): string => {
      throw new Error("bad tex");
    };
    for (const [src, fn] of [["Intro\n\n$$a+b$$\n\nOutro", katex], ["$$<img src=x onerror=alert(1)>$$", throwing], ["```\n$$x$$\n```", katex]] as const) {
      expect(await md(src, fn), src).toBe(await svelteMd(src, fn));
    }
    const root = dom(await md("Intro\n\n$$a+b$$\n\nOutro", katex));
    expect(root.querySelector(".ra-md-math")?.getAttribute("role")).toBe("img");
    expect(root.querySelector(".ra-md-math")?.getAttribute("aria-label")).toBe("Equation");
    const bad = dom(await md("$$<img src=x onerror=alert(1)>$$", throwing));
    expect(bad.querySelector("img")).toBeNull();
    expect(bad.querySelector(".ra-md-math-error")?.textContent).toBe("<img src=x onerror=alert(1)>");
  });
});

describe("renderMarkdown: nothing dangerous reaches the output", () => {
  test("scripts, frames, images, forms, styles and every on* handler are gone", async () => {
    for (const p of PAYLOADS) {
      const root = dom(await md(p));
      expect(root.querySelector("script, img, svg, math, video, iframe, object, embed, form, style, link, meta, base"), p).toBeNull();
      for (const el of Array.from(root.querySelectorAll("*"))) {
        for (const a of Array.from(el.attributes)) expect(a.name.startsWith("on"), `${p} -> ${a.name}`).toBe(false);
        expect(el.hasAttribute("style"), p).toBe(false);
        expect(el.hasAttribute("id"), p).toBe(false);
      }
    }
  });
  test("javascript:, data: and vbscript: links lose their href; relative links are removed; external links cannot reach back", async () => {
    for (const p of PAYLOADS.slice(2, 10)) expect(dom(await md(p)).querySelector("a")?.getAttribute("href") ?? null, p).toBeNull();
    const root = dom(await md('[a](https://example.com/x) [b](mailto:a@b.com) <a href="#s" target="_blank" rel="opener">d</a>'));
    const [ext, mail, anchor] = Array.from(root.querySelectorAll("a"));
    expect(ext?.getAttribute("target")).toBe("_blank");
    expect(ext?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(mail?.hasAttribute("target")).toBe(false);
    expect(anchor?.hasAttribute("target")).toBe(false);
    expect(anchor?.getAttribute("rel")).toBeNull();
  });
  test("only the fence language class survives; a checkbox is never editable; other inputs vanish", async () => {
    const root = dom(await md('```ts\nx\n```\n\n<code class="language-ts evil">y</code>\n\n<input type="text">\n\n<input type="checkbox" checked>'));
    const codes = Array.from(root.querySelectorAll("code"));
    expect(codes[0]?.className).toBe("language-ts");
    expect(codes[1]?.hasAttribute("class")).toBe(false);
    expect(root.querySelectorAll("input")).toHaveLength(1);
    expect(root.querySelector("input")?.hasAttribute("disabled")).toBe(true);
  });
  test("sanitizeMarkdownHtml applies the policy to a hand-built string", () => {
    const out = sanitizeMarkdownHtml(purify, '<p onclick="x">a<script>b</script></p><a href="javascript:1">c</a>');
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("<script");
    expect(out).not.toContain("javascript:");
  });
});

describe("decorateRendered", () => {
  test("callouts, code language labels and heading ids; applying twice changes nothing", async () => {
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
  const safe = (src: string): Promise<string> => md(src);
  test("renders sanitised HTML into the body; an XSS payload leaves no live element or handler in the page", async () => {
    const { container } = render(<Markdown markdown={'# Hi\n\n<img src=x onerror="window.__pwned=1"> **bold**'} render={safe} />);
    await waitFor(() => expect(container.querySelector("[data-ra-markdown-body]")).not.toBeNull());
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("h1")?.textContent).toBe("Hi");
    expect((globalThis as { __pwned?: number }).__pwned).toBeUndefined();
  });
  test("the first paint is the raw text; empty markdown renders nothing", async () => {
    const { container, rerender } = render(<Markdown markdown="# raw" render={safe} />);
    expect(container.querySelector("p.ra-md-raw")?.textContent).toBe("# raw");
    await waitFor(() => expect(container.querySelector("[data-ra-markdown-body]")).not.toBeNull());
    rerender(<Markdown markdown="  " render={safe} />);
    await waitFor(() => expect(container.querySelector("[data-ra-markdown-body]")).toBeNull());
    expect(container.querySelector(".ra-md-raw")).toBeNull();
  });
  test("a failing render falls back to the raw text in a pre, never to unsanitised HTML", async () => {
    const { container } = render(
      <Markdown
        markdown="<img src=x onerror=alert(1)>"
        render={async () => {
          throw new Error("parser down");
        }}
      />,
    );
    await waitFor(() => expect(container.querySelector("pre.ra-md-raw.err")).not.toBeNull());
    expect(container.querySelector("img")).toBeNull();
  });
  test("decorates: callout, code language, heading ids; a copy button on each code block copies its code", async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void copied.push(t) }, configurable: true });
    const results: { kind: string; ok: boolean }[] = [];
    let rendered = 0;
    const src = "# Intro\n\n> [!NOTE]\n> hello\n\n```ts\nconst a = 1;\n```";
    const { container } = render(<Markdown markdown={src} render={safe} onCopy={(r) => results.push(r)} onRendered={() => (rendered += 1)} />);
    await waitFor(() => expect(container.querySelector("[data-ra-code-copy]")).not.toBeNull());
    expect(container.querySelector("blockquote")?.getAttribute("data-callout")).toBe("Note");
    expect(container.querySelector("pre")?.getAttribute("data-lang")).toBe("ts");
    expect(container.querySelector("h1")?.getAttribute("id")).toBeTruthy();
    expect(container.querySelectorAll("[data-ra-code-copy]")).toHaveLength(1);
    expect(rendered).toBeGreaterThan(0);
    fireEvent.click(container.querySelector("[data-ra-code-copy]")!);
    await waitFor(() => expect(results).toEqual([{ kind: "code", ok: true }]));
    expect(copied[0]).toContain("const a = 1;");
  });
  test("codeCopy off draws no per-block button; showCopy adds a source button that copies the markdown", async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void copied.push(t) }, configurable: true });
    const { container } = render(<Markdown markdown={"```\nx\n```"} render={safe} codeCopy={false} showCopy />);
    await waitFor(() => expect(container.querySelector("[data-ra-markdown-body]")).not.toBeNull());
    expect(container.querySelector("[data-ra-code-copy]")).toBeNull();
    fireEvent.click(container.querySelector("[data-ra-markdown-copy]")!);
    await waitFor(() => expect(copied).toEqual(["```\nx\n```"]));
  });
  test("a clipboard failure is reported, not thrown", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async () => {
          throw new Error("denied");
        },
      },
      configurable: true,
    });
    const results: { kind: string; ok: boolean }[] = [];
    const { container } = render(<Markdown markdown="x" render={safe} showCopy onCopy={(r) => results.push(r)} />);
    fireEvent.click(container.querySelector("[data-ra-markdown-copy]")!);
    await waitFor(() => expect(results).toEqual([{ kind: "source", ok: false }]));
  });
  test("labels reword the copy strings", async () => {
    const { container } = render(<Markdown markdown="x" render={safe} showCopy labels={{ copy: "Copier", copySourceLabel: "Copier la source" }} />);
    expect(container.querySelector("[data-ra-markdown-copy]")?.getAttribute("aria-label")).toBe("Copier la source");
    expect(container.querySelector("[data-ra-markdown-copy]")?.textContent).toContain("Copier");
  });
});
