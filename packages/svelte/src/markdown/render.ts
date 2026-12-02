import type { DOMPurify } from "dompurify";
import {
  EXTERNAL_LINK_ATTRS,
  MARKDOWN_ALLOWED_ATTR,
  MARKDOWN_ALLOWED_TAGS,
  escapeHtml,
  isCodeLanguageClass,
  linkPolicy,
  splitMarkdownAndDisplayMath,
} from "@reactive-agents/ui-core";

/**
 * Markdown to safe HTML. This subpath (`@reactive-agents/svelte/markdown`) is the only part of
 * the package that needs a markdown parser and an HTML sanitiser, and it takes both as OPTIONAL
 * peers: install `marked` and `dompurify` to use it. Nothing here runs at import time.
 *
 * SECURITY: the markdown is untrusted (model and user text). Every markdown segment goes through
 * `marked` and then DOMPurify with the ui-core allow-lists (`MARKDOWN_ALLOWED_TAGS`,
 * `MARKDOWN_ALLOWED_ATTR`): no scripts, styles, frames, forms or images, no `class`, `style` or
 * `on*` attributes, links keep an `href` only for http(s), mailto and in-page anchors and open in
 * a tab that cannot reach back, and the only input left is a disabled task-list checkbox. Raw
 * HTML in the markdown is sanitised like everything else. The one exception is display math: the
 * `math` function you pass is trusted (KaTeX does not execute scripts) and its output is not
 * re-sanitised, so never pass a function that echoes its input as HTML.
 */

/** A markdown parser: `marked`'s `parse`, or any function from markdown to HTML. */
export type MarkdownParse = (markdown: string) => string | Promise<string>;

/** Renders one `$$...$$` display equation to HTML. Trusted output (see the security note above). */
export type MathRenderer = (tex: string) => string | Promise<string>;

/** Options for {@link renderMarkdown}. */
export interface RenderMarkdownOptions {
  /** Renders `$$...$$` display math. Without it the `$$` text stays in the document as plain text. */
  readonly math?: MathRenderer;
  /** A parser; default is `marked`'s, loaded on first use. */
  readonly parse?: MarkdownParse;
  /** A DOMPurify instance; default is the browser's, loaded on first use. Pass `DOMPurify(window)` to sanitise outside a browser (tests, a server with a DOM). */
  readonly purify?: DOMPurify;
}

const hooked = new WeakSet<object>();

/**
 * Install the link and checkbox hooks on a DOMPurify instance (idempotent per instance): keeps
 * the fence language class on `<code>`, rewrites every `href` through `linkPolicy`, marks external
 * links `target="_blank" rel="noopener noreferrer nofollow"`, and lets only a disabled checkbox
 * survive as an `<input>`.
 */
export function installMarkdownHooks(purify: DOMPurify): void {
  if (hooked.has(purify)) return;
  hooked.add(purify);
  purify.addHook("uponSanitizeAttribute", (node, event) => {
    if (event.attrName === "class" && isCodeLanguageClass(node.nodeName, event.attrValue)) event.forceKeepAttr = true;
  });
  purify.addHook("afterSanitizeAttributes", (node) => {
    if (node.nodeName === "A") {
      const policy = linkPolicy(node.getAttribute("href"));
      if (policy.href === null) node.removeAttribute("href");
      else node.setAttribute("href", policy.href);
      if (policy.external) {
        node.setAttribute("target", EXTERNAL_LINK_ATTRS.target);
        node.setAttribute("rel", EXTERNAL_LINK_ATTRS.rel);
      } else {
        // A same-page anchor or mailto must not keep a target the markdown smuggled in.
        node.removeAttribute("target");
        node.removeAttribute("rel");
      }
    } else if (node.nodeName === "INPUT") {
      // Only the checkbox GFM emits for `- [x]`; any other input is removed, and it is never editable.
      if (node.getAttribute("type") !== "checkbox") node.remove();
      else node.setAttribute("disabled", "");
    }
  });
}

/** Sanitise an HTML string with the markdown policy. */
export function sanitizeMarkdownHtml(purify: DOMPurify, html: string): string {
  installMarkdownHooks(purify);
  return purify.sanitize(html, { ALLOWED_TAGS: [...MARKDOWN_ALLOWED_TAGS], ALLOWED_ATTR: [...MARKDOWN_ALLOWED_ATTR] });
}

/**
 * Render markdown (and `$$` display math, when `options.math` is given) to a safe HTML string.
 * Needs a DOM for DOMPurify: call it in the browser, or pass `options.purify`.
 */
export async function renderMarkdown(markdown: string, options: RenderMarkdownOptions = {}): Promise<string> {
  const parse = options.parse ?? (await import("marked")).parse;
  const purify = options.purify ?? (await import("dompurify")).default;
  // Without a math renderer the `$$` text must stay literal, so do not split on it.
  const segments = options.math ? splitMarkdownAndDisplayMath(markdown) : [{ kind: "markdown" as const, text: markdown }];
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "markdown") {
      if (seg.text.length === 0) continue;
      parts.push(sanitizeMarkdownHtml(purify, String(await parse(seg.text))));
      continue;
    }
    try {
      const rendered = await options.math!(seg.text);
      parts.push(`<div class="ra-md-math" role="img" aria-label="Equation">${rendered}</div>`);
    } catch {
      parts.push(`<pre class="ra-md-math-error">${escapeHtml(seg.text)}</pre>`);
    }
  }
  return parts.join("");
}
