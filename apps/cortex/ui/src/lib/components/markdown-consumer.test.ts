/**
 * Consumer pin: Cortex renders markdown with the package `Markdown` (sanitised in the package, XSS
 * cases in `packages/svelte/tests/markdown.test.ts`) and keeps only the KaTeX hook and the toast
 * wiring. Proves the subpath resolves from the built `dist` and that no sanitiser or parser import
 * is left in Cortex's own source.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { render } from "svelte/server";
import { registerSvelteLoader } from "./kit/test-render.js";

registerSvelteLoader();
const { Markdown } = await import("@reactive-agents/svelte/markdown");

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : /\.(svelte|ts)$/.test(f) && !f.endsWith(".test.ts") ? [p] : [];
  });

describe("Cortex consumes the markdown block from @reactive-agents/svelte/markdown", () => {
  test("the subpath renders the raw text escaped on the server, never model markup", () => {
    const html = render(Markdown, { props: { markdown: "<script>alert(1)</script>" } }).body;
    expect(html).toContain("data-ra-markdown");
    expect(html).not.toContain("<script>");
  });

  test("MarkdownRich is an adapter: package Markdown plus KaTeX and toasts", () => {
    const s = readFileSync(join(import.meta.dir, "MarkdownRich.svelte"), "utf8");
    expect(s).toContain('from "@reactive-agents/svelte/markdown"');
    expect(s).toContain("{math}");
    expect(s).toContain("{onCopy}");
  });

  test("no sanitiser, parser or link policy is left in Cortex's source", () => {
    const srcRoot = join(import.meta.dir, "../..");
    for (const f of walk(srcRoot)) {
      const s = readFileSync(f, "utf8");
      expect(s, f).not.toMatch(/from "(dompurify|marked)"|import\("(dompurify|marked)"\)|linkPolicy|ALLOWED_TAGS/);
    }
  });
});
