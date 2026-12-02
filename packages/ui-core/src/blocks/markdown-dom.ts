import { calloutKindOf, type OutlineEntry } from "../state/answer-outline.js";
import {
  EXTERNAL_LINK_ATTRS,
  MARKDOWN_ALLOWED_ATTR,
  MARKDOWN_ALLOWED_TAGS,
  codeLanguageOf,
  escapeHtml,
  isCodeLanguageClass,
  linkPolicy,
  splitMarkdownAndDisplayMath,
} from "../markdown/markdown-policy.js";

/**
 * The binding-independent half of rendering markdown: the sanitising pipeline and the post-render
 * touches. The parser (`marked`) and the sanitiser (DOMPurify) are the binding's optional peers, so
 * they are passed IN here; nothing in this module imports them. Each binding's markdown subpath
 * supplies defaults by loading them on first use.
 */

/** A markdown parser: `marked`'s `parse`, or any function from markdown to HTML. */
export type MarkdownParse = (markdown: string) => string | Promise<string>;

/** Renders one `$$...$$` display equation to HTML. Trusted output (see {@link renderMarkdownWith}). */
export type MathRenderer = (tex: string) => string | Promise<string>;

/** What a sanitiser hook sees for one attribute (the subset of DOMPurify's event that the policy reads). */
export interface SanitizeAttributeEvent {
  readonly attrName: string;
  readonly attrValue: string;
  forceKeepAttr?: boolean;
}

/** The subset of a DOMPurify instance the markdown policy uses. A real `DOMPurify` instance satisfies it. */
export interface MarkdownSanitizer {
  addHook(hook: "uponSanitizeAttribute", cb: (node: Element, event: SanitizeAttributeEvent) => void): void;
  addHook(hook: "afterSanitizeAttributes", cb: (node: Element) => void): void;
  sanitize(html: string, config: { ALLOWED_TAGS: string[]; ALLOWED_ATTR: string[] }): string | { toString(): string };
}

const hooked = new WeakSet<object>();

/**
 * Install the link and checkbox hooks on a sanitiser (idempotent per instance): keeps the fence
 * language class on `<code>`, rewrites every `href` through `linkPolicy`, marks external links
 * `target="_blank" rel="noopener noreferrer nofollow"`, and lets only a disabled checkbox survive
 * as an `<input>`.
 */
export function installMarkdownHooks(purify: MarkdownSanitizer): void {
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
export function sanitizeMarkdownHtml(purify: MarkdownSanitizer, html: string): string {
  installMarkdownHooks(purify);
  return String(purify.sanitize(html, { ALLOWED_TAGS: [...MARKDOWN_ALLOWED_TAGS], ALLOWED_ATTR: [...MARKDOWN_ALLOWED_ATTR] }));
}

/** The pieces {@link renderMarkdownWith} needs. */
export interface MarkdownPipeline {
  readonly parse: MarkdownParse;
  readonly purify: MarkdownSanitizer;
  /** Renders `$$...$$` display math. Without it the `$$` text stays in the document as plain text. */
  readonly math?: MathRenderer | undefined;
}

/**
 * Markdown to safe HTML through the given parser and sanitiser.
 *
 * SECURITY: the markdown is untrusted (model and user text). Every markdown segment goes through
 * the parser and then the sanitiser with the ui-core allow-lists (`MARKDOWN_ALLOWED_TAGS`,
 * `MARKDOWN_ALLOWED_ATTR`): no scripts, styles, frames, forms or images, no `class`, `style` or
 * `on*` attributes, links keep an `href` only for http(s), mailto and in-page anchors and open in
 * a tab that cannot reach back, and the only input left is a disabled task-list checkbox. Raw HTML
 * in the markdown is sanitised like everything else. The one exception is display math: the `math`
 * function you pass is trusted (KaTeX does not execute scripts) and its output is not re-sanitised,
 * so never pass a function that echoes its input as HTML.
 */
export async function renderMarkdownWith(markdown: string, pipeline: MarkdownPipeline): Promise<string> {
  const { parse, purify, math } = pipeline;
  // Without a math renderer the `$$` text must stay literal, so do not split on it.
  const segments = math ? splitMarkdownAndDisplayMath(markdown) : [{ kind: "markdown" as const, text: markdown }];
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "markdown") {
      if (seg.text.length === 0) continue;
      parts.push(sanitizeMarkdownHtml(purify, String(await parse(seg.text))));
      continue;
    }
    try {
      const rendered = math ? await math(seg.text) : "";
      parts.push(`<div class="ra-md-math" role="img" aria-label="Equation">${rendered}</div>`);
    } catch {
      parts.push(`<pre class="ra-md-math-error">${escapeHtml(seg.text)}</pre>`);
    }
  }
  return parts.join("");
}

const CALLOUT_TITLE: Readonly<Record<string, string>> = { note: "Note", tip: "Tip", important: "Important", warning: "Warning", caution: "Caution" };

/**
 * Post-render touches on sanitised markdown HTML: GitHub-style callouts (`> [!NOTE]`), a language
 * label on code blocks, and anchor ids on headings so an outline can scroll to them. DOM-only; the
 * decisions are ui-core's (`calloutKindOf`, `outlineOf`, `codeLanguageOf`). Nothing here inserts
 * HTML: only attributes, classes and text nodes, so sanitised output stays sanitised.
 */
export function decorateRendered(root: HTMLElement, outline: readonly OutlineEntry[] = []): void {
  for (const bq of Array.from(root.querySelectorAll("blockquote"))) {
    const first = bq.firstElementChild;
    const kind = first ? calloutKindOf(first.textContent ?? "") : null;
    if (!first || kind === null || bq.classList.contains("callout")) continue;
    bq.classList.add("callout", `callout-${kind}`);
    bq.setAttribute("data-callout", CALLOUT_TITLE[kind] ?? kind);
    // Drop the `[!KIND]` marker from the first text node.
    const SHOW_TEXT = 4; // NodeFilter.SHOW_TEXT, without needing the global
    const walker = root.ownerDocument.createTreeWalker(first, SHOW_TEXT);
    const node = walker.nextNode();
    if (node?.textContent) node.textContent = node.textContent.replace(/^\s*\[![A-Za-z]+\]\s*/, "");
  }
  for (const code of Array.from(root.querySelectorAll("pre > code"))) {
    const lang = codeLanguageOf(code.className);
    if (lang) code.parentElement?.setAttribute("data-lang", lang);
  }
  let next = 0;
  for (const h of Array.from(root.querySelectorAll("h1, h2, h3"))) {
    // Headings are matched to the outline by their text, in order (a heading inside a quote or list is skipped).
    const text = (h.textContent ?? "").trim();
    const at = outline.findIndex((e, idx) => idx >= next && e.text === text);
    const hit = at >= 0 ? outline[at] : undefined;
    if (hit) {
      h.setAttribute("id", hit.id);
      next = at + 1;
    }
  }
}
