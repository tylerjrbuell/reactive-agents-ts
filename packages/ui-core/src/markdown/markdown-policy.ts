/**
 * What rendered markdown may contain. Model and user text is not trusted: this is the policy a
 * binding's sanitiser enforces, kept here as plain data and pure functions so every binding
 * (and the tests) share one definition. Dependency-free: the parser and the sanitiser are the
 * binding's optional peers.
 *
 * Secure by default: no `<img>` (a remote image is a tracking beacon), no `<script>`, `<style>`,
 * `<iframe>` or forms, no `style` or `class` or `on*` attributes, and links keep an `href` only
 * for `http(s):`, `mailto:` and in-page `#anchors`, with external ones opened in a new tab that
 * cannot reach back.
 */

/** Tags untrusted markdown may produce. `input` survives only as a disabled checkbox (GFM task lists). */
export const MARKDOWN_ALLOWED_TAGS: readonly string[] = [
  "p", "br", "strong", "b", "em", "i", "u", "s",
  "h1", "h2", "h3", "h4", "h5", "h6",
  "ul", "ol", "li",
  "blockquote",
  "code", "pre",
  "a", "hr",
  "table", "thead", "tbody", "tr", "th", "td",
  "del", "ins", "span",
  "input",
];

/**
 * Attributes untrusted markdown may carry. `class` is not one of them: a class from model
 * output could select any app style (a fixed-position overlay, a "running now" glow). The one
 * class kept is the fence language marker, see {@link isCodeLanguageClass}.
 */
export const MARKDOWN_ALLOWED_ATTR: readonly string[] = ["href", "title", "colspan", "rowspan", "type", "checked", "disabled"];

/** True for the `language-ts` class a markdown parser puts on a fenced block's `<code>`, which the code label reads. */
export function isCodeLanguageClass(tagName: string, value: string): boolean {
  return tagName.toUpperCase() === "CODE" && /^language-[A-Za-z0-9_+#-]{1,40}$/.test(value);
}

/** Language name of a code block, from `class="language-ts"` on its `<code>`. */
export function codeLanguageOf(className: string): string | null {
  const m = /(?:^|\s)language-([A-Za-z0-9_+#-]+)/.exec(className);
  return m ? m[1]! : null;
}

/** What to do with an anchor's `href`. */
export interface LinkPolicy {
  /** The href to keep, or null to remove it. */
  readonly href: string | null;
  /** Open in a new tab with `rel="noopener noreferrer nofollow"`. */
  readonly external: boolean;
}

/**
 * Decide an anchor's `href`: `http(s)` opens externally, `mailto:` and `#anchors` stay,
 * everything else (`javascript:`, `data:`, `file:`, relative paths that would navigate the
 * host app, anything with control characters that could hide a scheme) loses its `href`.
 */
export function linkPolicy(href: string | null | undefined): LinkPolicy {
  const h = (href ?? "").trim();
  if (h === "") return { href: null, external: false };
  if (h.startsWith("#")) return { href: h, external: false };
  // Control characters hide schemes (`java\nscript:`); a URL with them is not a link.
  if (/[\u0000-\u001f\u007f]/.test(h)) return { href: null, external: false };
  try {
    const u = new URL(h);
    if (u.protocol === "http:" || u.protocol === "https:") return { href: u.href, external: true };
    if (u.protocol === "mailto:") return { href: u.href, external: false };
  } catch {
    /* relative or malformed */
  }
  return { href: null, external: false };
}

/** Attributes an anchor needs when the policy marks it external. */
export const EXTERNAL_LINK_ATTRS = { target: "_blank", rel: "noopener noreferrer nofollow" } as const;

/** A run of markdown or of `$$` display math. */
export type MarkdownMathSegment =
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "math"; readonly text: string };

/**
 * Split markdown so `$$...$$` display math can go to a math renderer while the rest goes
 * through the parser and the sanitiser. Fenced ``` code blocks are not scanned for `$$`; an
 * unmatched `$$` stays literal text.
 */
export function splitMarkdownAndDisplayMath(src: string): MarkdownMathSegment[] {
  const out: MarkdownMathSegment[] = [];
  let i = 0;
  let buf = "";
  let inFence = false;

  while (i < src.length) {
    if (!inFence && src.startsWith("```", i)) {
      const lineEnd = src.indexOf("\n", i + 3);
      if (lineEnd === -1) {
        buf += src.slice(i);
        break;
      }
      buf += src.slice(i, lineEnd + 1);
      i = lineEnd + 1;
      inFence = true;
      continue;
    }
    if (inFence) {
      const close = src.indexOf("```", i);
      if (close === -1) {
        buf += src.slice(i);
        break;
      }
      buf += src.slice(i, close + 3);
      i = close + 3;
      inFence = false;
      continue;
    }
    if (src.startsWith("$$", i)) {
      const end = src.indexOf("$$", i + 2);
      if (end === -1) {
        buf += "$$";
        i += 2;
        continue;
      }
      if (buf.length > 0) {
        out.push({ kind: "markdown", text: buf });
        buf = "";
      }
      i += 2;
      const tex = src.slice(i, end).trim();
      if (tex.length > 0) out.push({ kind: "math", text: tex });
      i = end + 2;
      continue;
    }
    buf += src[i]!;
    i++;
  }
  if (buf.length > 0) out.push({ kind: "markdown", text: buf });
  return out;
}

/** Escape text for HTML (the fallback when a math renderer throws). */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
