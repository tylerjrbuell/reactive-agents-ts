import { renderMarkdownWith, type MarkdownParse, type MarkdownSanitizer, type MathRenderer } from "@reactive-agents/ui-core";

export {
  decorateRendered,
  installMarkdownHooks,
  sanitizeMarkdownHtml,
  type MarkdownParse,
  type MarkdownSanitizer,
  type MathRenderer,
} from "@reactive-agents/ui-core";

/** Options for {@link renderMarkdown}. */
export interface RenderMarkdownOptions {
  /** Renders `$$...$$` display math. Without it the `$$` text stays in the document as plain text. */
  readonly math?: MathRenderer;
  /** A parser; default is `marked`'s, loaded on first use. */
  readonly parse?: MarkdownParse;
  /** A DOMPurify instance; default is the browser's, loaded on first use. Pass `DOMPurify(window)` to sanitise outside a browser (tests, a server with a DOM). */
  readonly purify?: MarkdownSanitizer;
}

/**
 * Render markdown (and `$$` display math, when `options.math` is given) to a safe HTML string.
 * `marked` and `dompurify` are OPTIONAL peer dependencies of `@reactive-agents/react`, loaded here on
 * first use; install them to use this subpath. Needs a DOM for DOMPurify: call it in the browser,
 * or pass `options.purify`. Nothing runs at import time.
 *
 * SECURITY: the markdown is untrusted (model and user text). Sanitising is always on: see
 * ui-core `renderMarkdownWith` for the policy (no scripts, images, frames, forms or
 * `class`/`style`/`on*` attributes; links only http(s), mailto and in-page, external links open
 * with `rel="noopener noreferrer nofollow"`).
 */
export async function renderMarkdown(markdown: string, options: RenderMarkdownOptions = {}): Promise<string> {
  const parse = options.parse ?? (await import("marked")).parse;
  const purify = options.purify ?? (await import("dompurify")).default;
  return renderMarkdownWith(markdown, { parse, purify, math: options.math });
}
