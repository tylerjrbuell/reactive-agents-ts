import { describe, expect, test } from "bun:test";
import {
  MARKDOWN_ALLOWED_ATTR,
  MARKDOWN_ALLOWED_TAGS,
  codeLanguageOf,
  escapeHtml,
  isCodeLanguageClass,
  linkPolicy,
  splitMarkdownAndDisplayMath,
} from "../src/index.js";

describe("sanitiser allow-lists", () => {
  test("nothing that executes or loads remote content is allowed", () => {
    for (const tag of ["script", "style", "iframe", "object", "embed", "img", "svg", "math", "form", "link", "meta", "base", "video", "audio", "details"]) {
      expect(MARKDOWN_ALLOWED_TAGS).not.toContain(tag);
    }
  });

  test("class, style, src and event handlers are not allowed attributes", () => {
    for (const a of ["class", "style", "src", "srcset", "id", "onclick", "onerror", "onload", "formaction", "xlink:href"]) {
      expect(MARKDOWN_ALLOWED_ATTR).not.toContain(a);
    }
  });

  test("only the fence language marker on <code> survives as a class", () => {
    expect(isCodeLanguageClass("CODE", "language-ts")).toBe(true);
    expect(isCodeLanguageClass("code", "language-c++")).toBe(true);
    expect(isCodeLanguageClass("CODE", "language-ts fixed inset-0")).toBe(false);
    expect(isCodeLanguageClass("DIV", "language-ts")).toBe(false);
    expect(isCodeLanguageClass("CODE", "fixed inset-0 z-50")).toBe(false);
  });

  test("codeLanguageOf reads the language off a class list", () => {
    expect(codeLanguageOf("language-ts")).toBe("ts");
    expect(codeLanguageOf("hljs language-c++")).toBe("c++");
    expect(codeLanguageOf("plain")).toBeNull();
  });
});

describe("linkPolicy", () => {
  test("http and https open externally; mailto and anchors stay in place", () => {
    expect(linkPolicy("https://example.com/a?b=1")).toEqual({ href: "https://example.com/a?b=1", external: true });
    expect(linkPolicy("http://example.com")).toMatchObject({ external: true });
    expect(linkPolicy("mailto:a@b.com")).toEqual({ href: "mailto:a@b.com", external: false });
    expect(linkPolicy("#section")).toEqual({ href: "#section", external: false });
  });

  test("script, data, file and vbscript schemes lose their href, including disguised ones", () => {
    for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "java\tscript:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd", "vbscript:x", "blob:https://x/y", "//evil.example/x"]) {
      expect(linkPolicy(bad)).toEqual({ href: null, external: false });
    }
  });

  test("relative paths would navigate the host app: removed", () => {
    expect(linkPolicy("/api/runs")).toEqual({ href: null, external: false });
    expect(linkPolicy("../x")).toEqual({ href: null, external: false });
    expect(linkPolicy(null)).toEqual({ href: null, external: false });
    expect(linkPolicy("")).toEqual({ href: null, external: false });
  });
});

describe("splitMarkdownAndDisplayMath", () => {
  test("extracts display math between dollars", () => {
    expect(splitMarkdownAndDisplayMath("Intro\n$$a+b$$\nOutro")).toEqual([
      { kind: "markdown", text: "Intro\n" },
      { kind: "math", text: "a+b" },
      { kind: "markdown", text: "\nOutro" },
    ]);
  });

  test("ignores dollars inside fenced code", () => {
    expect(splitMarkdownAndDisplayMath("```\n$$x$$\n```\nAfter $$y$$")).toEqual([
      { kind: "markdown", text: "```\n$$x$$\n```\nAfter " },
      { kind: "math", text: "y" },
    ]);
  });

  test("an unmatched close is a literal markdown tail", () => {
    expect(splitMarkdownAndDisplayMath("Hello $$ no end")).toEqual([{ kind: "markdown", text: "Hello $$ no end" }]);
  });
});

describe("escapeHtml", () => {
  test("escapes the four characters that open markup or attributes", () => {
    expect(escapeHtml(`<a href="x">&`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;");
  });
});
