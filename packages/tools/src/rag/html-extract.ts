/**
 * HTML main-content extraction for the RAG html loader.
 *
 * Pure, dependency-free, regex-based. Not a conformant HTML parser: it targets
 * the shape of documentation/article pages (Starlight, Docusaurus, blogs).
 */

/** Elements removed wholesale (content included). */
const DROP_ELEMENTS = [
  "head",
  "script",
  "style",
  "noscript",
  "svg",
  "template",
  "iframe",
  "nav",
  "header",
  "footer",
  "aside",
  "form",
  "button",
  "select",
  "dialog",
  "starlight-menu-button",
  "starlight-search",
  "starlight-theme-select",
];

const BLOCK_TAGS =
  "p|div|br|h[1-6]|li|ul|ol|tr|td|th|blockquote|pre|hr|section|article|main|table|dt|dd";

const HTTP_BLOCK_TAGS = `${BLOCK_TAGS}|header|footer|nav|aside`;

const ENTITIES: Readonly<Record<string, string>> = {
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

/**
 * Remove `<style>` and `<script>` blocks (including multiline content,
 * attributes, and unclosed trailing blocks from truncated responses).
 */
function stripScriptAndStyleBlocks(html: string): string {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?(?:<\/style\s*>|$)/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/gi, "");
}

/**
 * Strip an HTML document to readable plain text for HTTP tool responses.
 *
 * Removes HTML comments, `<style>`, `<script>`, `<noscript>`, `<svg>`, and
 * `<template>` blocks (including multiline, attributed, and unclosed trailing
 * blocks) before stripping remaining tags, so SSR pages do not flood model
 * context with minified CSS variables or hydration JSON. Unlike
 * {@link extractHtmlText}, preserves non-`<main>` visible regions (headers,
 * pricing cards, listings) that may carry key data on web pages.
 *
 * @param html - Raw HTML source.
 * @returns Plain text with collapsed whitespace (may be empty).
 */
export function stripHtmlToText(html: string): string {
  let text = html.replace(/<!--[\s\S]*?-->/g, "");
  text = stripScriptAndStyleBlocks(text)
    .replace(/<(noscript|svg|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(new RegExp(`</?(?:${HTTP_BLOCK_TAGS})(?:\\s[^>]*)?/?>`, "gi"), "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:lt|gt|quot|apos|nbsp|#39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/&amp;/g, "&")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text;
}

/** Return the outermost `<main>` or `<article>` inner HTML, or undefined. */
function findMainRegion(html: string): string | undefined {
  for (const tag of ["main", "article"]) {
    const open = new RegExp(`<${tag}(?:\\s[^>]*)?>`, "i").exec(html);
    if (!open) continue;
    const start = open.index + open[0].length;
    const end = html.toLowerCase().lastIndexOf(`</${tag}>`);
    if (end > start) return html.slice(start, end);
  }
  return undefined;
}

/**
 * Convert an HTML document to readable main-content text.
 *
 * Prefers the `<main>` (else `<article>`) region; drops script/style/noscript/svg,
 * nav/header/footer/aside, forms/buttons/selects, screen-reader-only spans and
 * "skip to" links. Block elements become newlines; common entities are decoded.
 * Text appearing in headings, lists and code blocks is preserved.
 *
 * @param html - Raw HTML source.
 * @returns Plain text with collapsed blank lines (may be empty).
 */
export function extractHtmlText(html: string): string {
  // Comments and script/style blocks first so commented-out markup or JS
  // string literals (e.g. `"<main>"`) cannot confuse region detection.
  let region = stripScriptAndStyleBlocks(html.replace(/<!--[\s\S]*?-->/g, ""));
  region = findMainRegion(region) ?? region;

  for (const tag of DROP_ELEMENTS) {
    region = region.replace(
      new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}\\s*>`, "gi"),
      "",
    );
  }

  return region
    // screen-reader-only spans (e.g. Starlight heading-anchor labels)
    .replace(/<span\s[^>]*class="[^"]*\bsr-only\b[^"]*"[^>]*>[\s\S]*?<\/span>/gi, "")
    // in-page "skip to ..." links
    .replace(/<a\s[^>]*href="#[^"]*"[^>]*>\s*skip to[\s\S]*?<\/a>/gi, "")
    .replace(new RegExp(`</?(?:${BLOCK_TAGS})(?:\\s[^>]*)?/?>`, "gi"), "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:lt|gt|quot|apos|nbsp|#39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
