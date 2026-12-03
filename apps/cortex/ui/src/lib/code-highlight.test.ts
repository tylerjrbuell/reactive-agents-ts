/**
 * Pins for syntax highlighting of fenced code blocks (`code-highlight.ts`, wired in
 * `MarkdownRich.svelte`). The DOM under test has the shape the sanitised markdown block emits:
 * `<pre><code class="language-ts">escaped text</code></pre>`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import {
  MAX_HIGHLIGHT_CHARS,
  fenceLanguageOf,
  grammarOf,
  hasUnclosedFence,
  highlightCode,
  highlightCodeBlocks,
  readableColor,
  tokensNow,
} from "./code-highlight.js";

const win = new Window();
const doc = win.document;

/** A rendered markdown body holding one `<pre><code>` per `[language, code]` pair, attached to the document. */
function body(...blocks: readonly (readonly [string | null, string])[]): { root: ParentNode; codes: Element[] } {
  const root = doc.createElement("div");
  for (const [lang, text] of blocks) {
    const pre = doc.createElement("pre");
    const code = doc.createElement("code");
    if (lang !== null) code.className = `language-${lang}`;
    code.textContent = text;
    pre.appendChild(code);
    root.appendChild(pre);
  }
  doc.body.appendChild(root);
  const el: unknown = root;
  if (!isParent(el)) throw new Error("happy-dom element has no query surface");
  return { root: el, codes: Array.from(el.querySelectorAll("pre > code")) };
}
// happy-dom's classes are structurally close to the lib DOM types but not assignable; narrow, no cast.
const isParent = (e: unknown): e is ParentNode => typeof e === "object" && e !== null && "querySelectorAll" in e;

const highlighted = (code: Element): boolean => code.hasAttribute("data-highlighted");
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
}
/** Let any pending highlight settle: load the same grammar, then give the block's own callback a turn. */
async function settle(language: string): Promise<void> {
  await highlightCode("x", language);
  await new Promise((r) => setTimeout(r, 20));
}

const TS = 'const greeting: string = "hi";\n// done\n';

describe("a known language is highlighted", () => {
  // First in the file on purpose: it needs a grammar nothing has loaded yet.
  test("a block that grew while its grammar loaded is not painted with stale tokens", async () => {
    const { root, codes } = body(["go", "package main\n"]);
    expect(tokensNow("package main\n", "go")).toBeNull();
    highlightCodeBlocks(root, "```go\npackage main\n```\n");
    codes[0]!.textContent = "package main\nfunc main() {}\n";
    await settle("go");
    expect(highlighted(codes[0]!)).toBe(false);
    expect(codes[0]!.textContent).toBe("package main\nfunc main() {}\n");
  });

  test("tokens carry both theme colours and the text is unchanged", async () => {
    const { codes } = body(["ts", TS]);
    const code = codes[0]!;
    highlightCodeBlocks(code.parentElement!.parentElement!, "```ts\n" + TS + "```\n");
    await until(() => highlighted(code));
    expect(highlighted(code)).toBe(true);
    expect(code.textContent).toBe(TS);
    const spans = Array.from(code.querySelectorAll("span"));
    expect(spans.length).toBeGreaterThan(3);
    const styles = spans.map((s) => s.getAttribute("style") ?? "");
    expect(styles.some((s) => /--shiki-light:\s*#[0-9a-f]{6}/.test(s))).toBe(true);
    expect(styles.some((s) => /--shiki-dark:\s*#[0-9a-f]{6}/.test(s))).toBe(true);
    // More than one colour: real grammar scopes, not one flat colour.
    expect(new Set(styles).size).toBeGreaterThan(2);
  });

  test("every listed language and common alias loads and tokenises", async () => {
    const names = ["ts", "tsx", "js", "jsx", "json", "bash", "python", "yaml", "sql", "diff", "html", "css", "svelte", "markdown", "rust", "go", "sh", "py", "yml", "md", "rs", "TypeScript"];
    for (const name of names) {
      const lines = await highlightCode("a = 1\n", name);
      expect(lines, name).not.toBeNull();
      expect(lines!.map((l) => l.map((t) => t.text).join("")).join("\n"), name).toBe("a = 1\n");
    }
  });

  test("once the grammar is loaded a re-rendered block repaints in the same tick (no flash while streaming)", async () => {
    await highlightCode(TS, "ts");
    const { root, codes } = body(["ts", TS]);
    highlightCodeBlocks(root, "```ts\n" + TS + "```\n");
    expect(highlighted(codes[0]!)).toBe(true);
  });
});

describe("anything else stays plain and never throws", () => {
  test("an unknown language, and a block with no language, are left untouched", async () => {
    const { root, codes } = body(["brainfuck", "+++[>+<-]"], [null, "plain text"], ["constructor", "x"], ["__proto__", "y"]);
    const before = codes.map((c) => c.innerHTML);
    highlightCodeBlocks(root, "irrelevant");
    await settle("ts");
    expect(codes.map((c) => c.innerHTML)).toEqual(before);
    expect(codes.some(highlighted)).toBe(false);
    expect(await highlightCode("+++", "brainfuck")).toBeNull();
    expect(await highlightCode("x", null)).toBeNull();
    expect(grammarOf("constructor")).toBeNull();
    expect(grammarOf("toString")).toBeNull();
  });

  test("an over-long block stays plain", async () => {
    const long = "a".repeat(MAX_HIGHLIGHT_CHARS + 1);
    expect(await highlightCode(long, "ts")).toBeNull();
    expect(tokensNow(long, "typescript")).toBeNull();
  });

  test("language names resolve case-insensitively through the alias list", () => {
    expect(grammarOf("TS")).toBe("typescript");
    expect(grammarOf(" shell ")).toBe("bash");
    expect(grammarOf("")).toBeNull();
    expect(fenceLanguageOf("language-ts")).toBe("ts");
    expect(fenceLanguageOf("")).toBeNull();
  });
});

describe("model text never becomes markup", () => {
  const HOSTILE = '<script>alert(1)</script>\n<img src=x onerror="alert(2)">\n<span style="color:red" onclick="x()">hi</span>\n';

  test("HTML and script inside a highlighted block stay text", async () => {
    for (const lang of ["html", "ts", "markdown", "svelte"]) {
      const { codes } = body([lang, HOSTILE]);
      const code = codes[0]!;
      highlightCodeBlocks(code.parentElement!.parentElement!, "```" + lang + "\n" + HOSTILE + "```\n");
      await until(() => highlighted(code));
      expect(highlighted(code), lang).toBe(true);
      expect(code.textContent, lang).toBe(HOSTILE);
      expect(code.querySelector("script, img"), lang).toBeNull();
      expect(code.innerHTML, lang).toContain("&lt;");
      // No tag other than our own spans.
      expect(code.innerHTML, lang).not.toMatch(/<(?!\/?span[ >])/);
      expect(code.innerHTML, lang).not.toContain("<script");
      expect(code.innerHTML, lang).not.toContain("<img");
      // The only elements are our spans, and the only attribute on them is the colour style.
      for (const el of Array.from(code.querySelectorAll("*"))) {
        expect(el.tagName, lang).toBe("SPAN");
        expect(el.getAttributeNames().filter((n) => n !== "style"), lang).toEqual([]);
        expect(el.getAttribute("style") ?? "", lang).toMatch(/^(\s*--shiki-(light|dark):\s*#[0-9a-f]{3,8};?)+\s*$/);
        expect(el.hasAttribute("onclick"), lang).toBe(false);
      }
    }
  });

  test("only plain hex colours reach a style value", () => {
    expect(readableColor("light", "#0550ae")).toBe("#0550ae");
    expect(readableColor("dark", "#FF7B72")).toBe("#ff7b72");
    expect(readableColor("light", "red; background: url(x)")).toBeUndefined();
    expect(readableColor("light", "var(--x)")).toBeUndefined();
    expect(readableColor("light", undefined)).toBeUndefined();
    // The theme's own default text colour is dropped: plain code keeps the Cortex text colour.
    expect(readableColor("light", "#1f2328")).toBeUndefined();
    expect(readableColor("dark", "#e6edf3")).toBeUndefined();
  });
});

describe("streaming: a fence that is still open renders plain", () => {
  test("the open block is skipped, closed blocks before it are highlighted, and it highlights once closed", async () => {
    const partial = "const a = 1;\nconst b";
    const streaming = "Intro\n\n```ts\n" + TS + "```\n\nNext:\n\n```ts\n" + partial;
    const { root, codes } = body(["ts", TS], ["ts", partial]);
    highlightCodeBlocks(root, streaming);
    await until(() => highlighted(codes[0]!));
    await settle("ts");
    expect(highlighted(codes[0]!)).toBe(true);
    expect(highlighted(codes[1]!)).toBe(false);
    expect(codes[1]!.innerHTML).toBe(partial);

    highlightCodeBlocks(root, streaming + "\n```\n");
    await until(() => highlighted(codes[1]!));
    expect(highlighted(codes[1]!)).toBe(true);
    expect(codes[1]!.textContent).toBe(partial);
  });

  test("hasUnclosedFence", () => {
    expect(hasUnclosedFence("```ts\nconst a")).toBe(true);
    expect(hasUnclosedFence("```ts\nconst a\n```")).toBe(false);
    expect(hasUnclosedFence("```ts\nconst a\n```\n\n~~~py\nx")).toBe(true);
    expect(hasUnclosedFence("no code here, `inline` only")).toBe(false);
    // A shorter run, or the other fence character, does not close it.
    expect(hasUnclosedFence("````md\n```ts\nx\n```\n")).toBe(true);
    expect(hasUnclosedFence("````md\n```ts\nx\n```\n````")).toBe(false);
    expect(hasUnclosedFence("```ts\n~~~\n")).toBe(true);
    // A closing fence has nothing after it; this line is still code.
    expect(hasUnclosedFence("```ts\n``` not a close")).toBe(true);
    // Inside a list item or a quote.
    expect(hasUnclosedFence("- item\n\n    ```sh\n    ls")).toBe(true);
    expect(hasUnclosedFence("> ```sh\n> ls\n> ```")).toBe(false);
    // Inline code that starts a line with three backticks is not a fence.
    expect(hasUnclosedFence("```not a fence``` in a sentence")).toBe(false);
  });
});

describe("theme colours", () => {
  const lum = (hex: string): number => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
  };
  const contrast = (a: string, b: string): number => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
  };

  test("every colour of both themes is WCAG AA (4.5:1) on the Cortex code block background", async () => {
    // --cortex-surface-2 (the code block background) in app.css, light and dark.
    const css = readFileSync(join(import.meta.dir, "../app.css"), "utf8");
    const rgb = Array.from(css.matchAll(/--cortex-surface-2-rgb:\s*(\d+) (\d+) (\d+);/g)).map((m) => "#" + m.slice(1, 4).map((n) => Number(n).toString(16).padStart(2, "0")).join(""));
    expect(rgb).toEqual(["#f0f1f4", "#23262e"]);
    const cases = [
      ["light", (await import("shiki/themes/github-light-default.mjs")).default, rgb[0]!],
      ["dark", (await import("shiki/themes/github-dark-default.mjs")).default, rgb[1]!],
    ] as const;
    for (const [mode, theme, bg] of cases) {
      const colors = new Set<string>();
      for (const rule of theme.tokenColors ?? []) if (rule.settings.foreground) colors.add(rule.settings.foreground);
      expect(colors.size).toBeGreaterThan(8);
      for (const c of colors) {
        const shown = readableColor(mode, c);
        if (shown === undefined) continue; // falls back to the block's text colour, AA by the app's own tokens
        expect(shown, `${mode} ${c}`).toMatch(/^#[0-9a-f]{6}$/);
        expect(contrast(shown, bg), `${mode} ${c} shown as ${shown} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("bundle shape", () => {
  const src = readFileSync(join(import.meta.dir, "code-highlight.ts"), "utf8");

  test("Shiki is only ever imported dynamically (type imports aside), so it stays off the initial path", () => {
    const staticImports = src.split("\n").filter((l) => /^\s*(import|export)\b.*from\s+"/.test(l) && /"(shiki|@shikijs)/.test(l));
    expect(staticImports.every((l) => /^\s*import type /.test(l))).toBe(true);
    expect(src).toContain('import("shiki/core")');
    expect(src).toContain('import("shiki/engine/javascript")');
    // The fine-grained core only: no full bundle, no WASM engine.
    expect(src).not.toMatch(/from "shiki"|import\("shiki"\)|shiki\/bundle|shiki\/wasm|engine\/oniguruma/);
  });

  test("Shiki is the only highlighter dependency", () => {
    const pkg = readFileSync(join(import.meta.dir, "../../package.json"), "utf8");
    expect(pkg).toContain('"shiki"');
    expect(pkg).not.toMatch(/highlight\.js|prismjs|"prism"|lowlight|refractor|starry-night/);
  });

  test("MarkdownRich highlights at the one markdown boundary", () => {
    const s = readFileSync(join(import.meta.dir, "components/MarkdownRich.svelte"), "utf8");
    expect(s).toContain("highlightCodeBlocks(root, markdown)");
  });
});
