/**
 * Syntax highlighting for fenced code blocks in rendered markdown, with Shiki (TextMate grammars,
 * the engine behind the docs site's code blocks).
 *
 * How it stays cheap and safe:
 * - Nothing from Shiki is imported statically. The highlighter (`shiki/core` + the JavaScript regex
 *   engine, no WASM), the two themes and each grammar load by dynamic import the first time a
 *   block needs them, so a page with no code block downloads none of it.
 * - It works on the DOM the markdown block already sanitised. It reads a block's text and replaces
 *   it with `<span>` elements built with `createElement` and `textContent`; no HTML string is ever
 *   parsed, so model text cannot become markup here. The block's text is unchanged (the copy
 *   button reads it).
 * - Every failure (unknown language, a chunk that fails to load, a grammar error) leaves the block
 *   as the plain escaped text it already was. Nothing here throws.
 * - While a chat turn streams, the block whose fence is still open stays plain; closed blocks
 *   repaint from a cache in the same tick, so they do not flash on each new token.
 *
 * Both themes are rendered at once as CSS variables (`--shiki-light`, `--shiki-dark`) on each
 * token; `app.css` picks one by `html.dark`, so switching the theme needs no re-highlight.
 */
import type { HighlighterCore, LanguageInput } from "shiki/core";

/** The grammars Cortex ships. Anything else renders as plain text. */
const LOADERS = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
} satisfies Record<string, () => LanguageInput>;

/** A grammar id Cortex can load. */
export type Grammar = keyof typeof LOADERS;

/** Fence names people and models write for the grammars above. */
const ALIASES: Readonly<Record<string, Grammar>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsonc: "json",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  shellscript: "bash",
  py: "python",
  yml: "yaml",
  patch: "diff",
  md: "markdown",
  rs: "rust",
  golang: "go",
};

const isGrammar = (name: string): name is Grammar => Object.prototype.hasOwnProperty.call(LOADERS, name);

/** The grammar for a fence's language name (`ts`, `TypeScript`, `sh`), or `null` for one Cortex does not highlight. */
export function grammarOf(language: string | null | undefined): Grammar | null {
  const name = (language ?? "").trim().toLowerCase();
  if (isGrammar(name)) return name;
  return Object.prototype.hasOwnProperty.call(ALIASES, name) ? (ALIASES[name] ?? null) : null;
}

/** Language name from the `language-ts` class the markdown parser puts on a fenced block's `<code>`. */
export function fenceLanguageOf(className: string): string | null {
  return /(?:^|\s)language-([A-Za-z0-9_+#-]+)/.exec(className)?.[1] ?? null;
}

/**
 * True when the markdown ends inside a fenced code block (a turn still streaming its code). A fence
 * opens with three or more backticks or tildes and closes with at least as many of the same
 * character on a line of their own. Leading spaces and `>` markers are ignored, so fences inside
 * lists and quotes count.
 */
export function hasUnclosedFence(markdown: string): boolean {
  let open: { char: string; length: number } | null = null;
  for (const line of markdown.split("\n")) {
    const m = /^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(line);
    const run = m?.[1];
    if (m === null || run === undefined) continue;
    const char = run.charAt(0);
    if (open === null) {
      // A backtick fence's info string cannot contain a backtick (that is inline code).
      if (char === "`" && (m[2] ?? "").includes("`")) continue;
      open = { char, length: run.length };
    } else if (char === open.char && run.length >= open.length && (m[2] ?? "").trim() === "") {
      open = null;
    }
  }
  return open !== null;
}

/** One coloured run of text. A token with neither colour takes the code block's own text colour. */
export interface CodeToken {
  readonly text: string;
  readonly light?: string;
  readonly dark?: string;
}

/** The two colour themes: GitHub's current palettes, the same family the docs site's code blocks use. */
const THEMES = { light: "github-light-default", dark: "github-dark-default" } as const;

/**
 * Theme colours that fall under WCAG AA (4.5:1) on the Cortex code block background (`#f0f1f4`
 * light, `#23262e` dark), with what replaces them. The two themes are designed for their own
 * backgrounds; Cortex's light surface is a little darker, and three colours are meant to sit on a
 * token background Cortex does not draw. `""` means "use the block's text colour", which is also
 * what each theme's own default text colour maps to (plain code keeps `--cortex-md-pre-fg`).
 * Pinned by `code-highlight.test.ts`, which checks every colour of both themes.
 */
const READABLE: Readonly<Record<"light" | "dark", Readonly<Record<string, string>>>> = {
  light: {
    "#6e7781": "#5f6571", // comments: Cortex's muted text (5.2:1)
    "#8250df": "#7745d4", // functions: same hue, 5.2:1
    "#eaeef2": "",
    "#f6f8fa": "",
    "#1f2328": "", // the theme's default text
  },
  dark: { "#161b22": "", "#e6edf3": "" },
};

/** The colour Cortex paints for a theme colour: itself, a readable stand-in, or `undefined` for the block's text colour. */
export function readableColor(theme: "light" | "dark", color: string | undefined): string | undefined {
  // Only plain hex reaches a style value; anything else falls back to the block's text colour.
  if (color === undefined || !/^#[0-9a-fA-F]{3,8}$/.test(color)) return undefined;
  const key = color.toLowerCase();
  const swap = Object.prototype.hasOwnProperty.call(READABLE[theme], key) ? READABLE[theme][key] : key;
  return swap === "" ? undefined : swap;
}

/** Blocks longer than this stay plain: tokenising runs on the main thread. */
export const MAX_HIGHLIGHT_CHARS = 50_000;
const CACHE_LIMIT = 64;

let highlighter: Promise<HighlighterCore | null> | null = null;
let ready: HighlighterCore | null = null;
const loaded = new Set<Grammar>();
const loading = new Map<Grammar, Promise<boolean>>();
const cache = new Map<string, readonly (readonly CodeToken[])[]>();

/** The one highlighter, created on first use. Resolves `null` when its chunks cannot load; later calls stay plain. */
function loadHighlighter(): Promise<HighlighterCore | null> {
  highlighter ??= (async () => {
    try {
      const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
        import("shiki/core"),
        import("shiki/engine/javascript"),
      ]);
      ready = await createHighlighterCore({
        engine: createJavaScriptRegexEngine(),
        themes: [import("shiki/themes/github-light-default.mjs"), import("shiki/themes/github-dark-default.mjs")],
        langs: [],
      });
      return ready;
    } catch {
      return null;
    }
  })();
  return highlighter;
}

function loadGrammar(grammar: Grammar): Promise<boolean> {
  const pending = loading.get(grammar);
  if (pending) return pending;
  const p = (async () => {
    try {
      const h = await loadHighlighter();
      if (h === null) return false;
      await h.loadLanguage(LOADERS[grammar]());
      loaded.add(grammar);
      return true;
    } catch {
      return false;
    }
  })();
  loading.set(grammar, p);
  return p;
}

/**
 * Tokens for `code` when the highlighter and the grammar are already loaded (or the result is
 * cached), else `null`. Synchronous, so a re-render can repaint in the same tick. Never throws.
 */
export function tokensNow(code: string, grammar: Grammar): readonly (readonly CodeToken[])[] | null {
  if (code.length > MAX_HIGHLIGHT_CHARS) return null;
  const key = `${grammar}\n${code}`;
  const hit = cache.get(key);
  if (hit) return hit;
  if (ready === null || !loaded.has(grammar)) return null;
  try {
    const lines = ready.codeToTokensWithThemes(code, { lang: grammar, themes: THEMES }).map((line) =>
      line.map((t): CodeToken => {
        const light = readableColor("light", t.variants.light?.color);
        const dark = readableColor("dark", t.variants.dark?.color);
        return { text: t.content, ...(light ? { light } : {}), ...(dark ? { dark } : {}) };
      }),
    );
    // Highlighting may only colour the text, never change it.
    if (lines.map((l) => l.map((t) => t.text).join("")).join("\n") !== code) return null;
    if (cache.size >= CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(key, lines);
    return lines;
  } catch {
    return null;
  }
}

/**
 * Tokens for `code` in a fence language, loading the highlighter and the grammar on first use.
 * Resolves `null` (render plain) for a language outside the list, an over-long block or any load
 * or grammar failure. Never rejects.
 */
export async function highlightCode(code: string, language: string | null | undefined): Promise<readonly (readonly CodeToken[])[] | null> {
  const grammar = grammarOf(language);
  if (grammar === null || code.length > MAX_HIGHLIGHT_CHARS) return null;
  return tokensNow(code, grammar) ?? ((await loadGrammar(grammar)) ? tokensNow(code, grammar) : null);
}

/** Replace a `<code>` element's text with coloured spans. Elements and text nodes only, never parsed HTML. */
function paint(code: Element, lines: readonly (readonly CodeToken[])[]): void {
  const doc = code.ownerDocument;
  const frag = doc.createDocumentFragment();
  lines.forEach((line, i) => {
    if (i > 0) frag.appendChild(doc.createTextNode("\n"));
    for (const t of line) {
      if (t.light === undefined && t.dark === undefined) {
        frag.appendChild(doc.createTextNode(t.text));
        continue;
      }
      const span = doc.createElement("span");
      span.textContent = t.text;
      if (t.light !== undefined) span.style.setProperty("--shiki-light", t.light);
      if (t.dark !== undefined) span.style.setProperty("--shiki-dark", t.dark);
      frag.appendChild(span);
    }
  });
  code.replaceChildren(frag);
  code.setAttribute("data-highlighted", "");
}

/**
 * Highlight the fenced code blocks under `root` (the rendered, sanitised markdown) in place.
 * `markdown` is the source that produced it: when it ends inside an open fence (a turn still
 * streaming), the last block is left plain until the fence closes. Safe to call after every
 * render; a block that is already highlighted, has no known language, or fails stays as it is.
 */
export function highlightCodeBlocks(root: ParentNode, markdown: string): void {
  const blocks = Array.from(root.querySelectorAll("pre > code"));
  if (hasUnclosedFence(markdown)) blocks.pop();
  for (const code of blocks) {
    if (code.hasAttribute("data-highlighted")) continue;
    const grammar = grammarOf(fenceLanguageOf(code.className));
    if (grammar === null) continue;
    const text = code.textContent ?? "";
    const now = tokensNow(text, grammar);
    if (now) {
      paint(code, now);
      continue;
    }
    void highlightCode(text, grammar).then((lines) => {
      // The block may have been re-rendered or have grown while the grammar loaded.
      if (lines && code.isConnected && !code.hasAttribute("data-highlighted") && code.textContent === text) paint(code, lines);
    });
  }
}
