import type { DOMPurify } from "dompurify";
import { renderMarkdownWith, sanitizeMarkdownHtml as sanitizeWith, type MarkdownParse, type MathRenderer } from "@reactive-agents/ui-core";

/**
 * Markdown to safe HTML. This subpath (`@reactive-agents/svelte/markdown`) is the only part of
 * the package that needs a markdown parser and an HTML sanitiser, and it takes both as OPTIONAL
 * peers: install `marked` and `dompurify` to use it. Nothing here runs at import time.
 *
 * SECURITY: the markdown is untrusted (model and user text). The sanitising pipeline and its
 * allow-lists are ui-core's `renderMarkdownWith` (shared by every binding): no scripts, styles,
 * frames, forms or images, no `class`, `style` or `on*` attributes, links keep an `href` only for
 * http(s), mailto and in-page anchors and open in a tab that cannot reach back, and the only input
 * left is a disabled task-list checkbox. The one exception is display math: the `math` function
 * you pass is trusted (KaTeX does not execute scripts) and its output is not re-sanitised, so
 * never pass a function that echoes its input as HTML.
 */

export { installMarkdownHooks, type MarkdownParse, type MathRenderer } from "@reactive-agents/ui-core";

/** Options for {@link renderMarkdown}. */
export interface RenderMarkdownOptions {
  /** Renders `$$...$$` display math. Without it the `$$` text stays in the document as plain text. */
  readonly math?: MathRenderer;
  /** A parser; default is `marked`'s, loaded on first use. */
  readonly parse?: MarkdownParse;
  /** A DOMPurify instance; default is the browser's, loaded on first use. Pass `DOMPurify(window)` to sanitise outside a browser (tests, a server with a DOM). */
  readonly purify?: DOMPurify;
}

/** Sanitise an HTML string with the markdown policy. */
export function sanitizeMarkdownHtml(purify: DOMPurify, html: string): string {
  return sanitizeWith(purify, html);
}

/**
 * Render markdown (and `$$` display math, when `options.math` is given) to a safe HTML string.
 * Needs a DOM for DOMPurify: call it in the browser, or pass `options.purify`.
 */
export async function renderMarkdown(markdown: string, options: RenderMarkdownOptions = {}): Promise<string> {
  const parse = options.parse ?? (await import("marked")).parse;
  const purify = options.purify ?? (await import("dompurify")).default;
  return renderMarkdownWith(markdown, { parse, purify, math: options.math });
}
