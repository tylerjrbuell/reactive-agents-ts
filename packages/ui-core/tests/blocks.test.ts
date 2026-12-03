import { describe, expect, test } from "bun:test";
import {
  CONTEXT_SERIES_VAR,
  DEFAULT_CONTEXT_LABELS,
  DEFAULT_RECEIPT_LABELS,
  MARKDOWN_ALLOWED_ATTR,
  MARKDOWN_ALLOWED_TAGS,
  RA_DEFAULT_ICONS,
  contextSeriesColor,
  countLabelParts,
  fillLabel,
  iconMarkup,
  installMarkdownHooks,
  renderMarkdownWith,
  sanitizeMarkdownHtml,
  type MarkdownSanitizer,
} from "../src/index.js";

describe("icon registry", () => {
  test("the first registry that defines the id wins, then the built-in set; unknown ids are undefined", () => {
    expect(iconMarkup("send", { send: "<a/>" }, { send: "<b/>" })).toBe("<a/>");
    expect(iconMarkup("send", undefined, { send: "<b/>" })).toBe("<b/>");
    expect(iconMarkup("send")).toBe(RA_DEFAULT_ICONS.send!);
    expect(iconMarkup("nope", {})).toBeUndefined();
  });
  test("the built-in ids the blocks use are all defined", () => {
    for (const id of ["play", "retry", "pause", "stop", "x", "alert", "info", "bolt", "check-circle", "alert-circle", "send", "steps", "back", "check", "down", "copy", "clock"]) {
      expect(RA_DEFAULT_ICONS[id], id).toBeString();
    }
  });
});

describe("labels and series", () => {
  test("fillLabel replaces named slots and blanks missing ones", () => {
    expect(fillLabel("Iteration {i} of {max}", { i: 3, max: 10 })).toBe("Iteration 3 of 10");
    expect(fillLabel("{a}-{b}", { a: "x" })).toBe("x-");
    expect(fillLabel(DEFAULT_CONTEXT_LABELS.showAll, { n: 7 })).toBe("Show all 7 findings");
  });
  test("the receipt's call counts read right for one call, none and many", () => {
    const text = (template: string, n: number): string => {
      const p = countLabelParts(template, n);
      return `${p.before}${p.count}${p.after}`;
    };
    expect(text(DEFAULT_RECEIPT_LABELS.callsOk, 1)).toBe("calls ok: 1");
    expect(text(DEFAULT_RECEIPT_LABELS.callsOk, 0)).toBe("calls ok: 0");
    expect(text(DEFAULT_RECEIPT_LABELS.callsFailed, 3)).toBe("calls failed: 3");
    // The default wording puts no count next to a noun, so no count reads "1 calls".
    for (const template of [DEFAULT_RECEIPT_LABELS.callsOk, DEFAULT_RECEIPT_LABELS.callsFailed]) {
      expect(template).toContain("{n}");
      expect(text(template, 1)).not.toMatch(/\b1 calls\b/);
    }
  });
  test("countLabelParts cuts around {n} so the number can be styled; a label with no {n} follows the number", () => {
    expect(countLabelParts("{n} Aufrufe ok", 2)).toEqual({ before: "", count: "2", after: " Aufrufe ok" });
    expect(countLabelParts("ok: {n} (of {n})", 2)).toEqual({ before: "ok: ", count: "2", after: " (of 2)" });
    expect(countLabelParts("calls ok", 2)).toEqual({ before: "", count: "2", after: " calls ok" });
  });
  test("every context section has a documented colour variable", () => {
    expect(contextSeriesColor("toolResults")).toBe("var(--ra-ctx-tool-results)");
    for (const v of Object.values(CONTEXT_SERIES_VAR)) expect(v).toMatch(/^--ra-ctx-[a-z-]+$/);
  });
});

/** A sanitiser stub that records its hooks and the policy it is called with, and strips `<script>` so output differs from input. */
function stubPurify(): { purify: MarkdownSanitizer; hooks: string[]; configs: { ALLOWED_TAGS: string[]; ALLOWED_ATTR: string[] }[] } {
  const hooks: string[] = [];
  const configs: { ALLOWED_TAGS: string[]; ALLOWED_ATTR: string[] }[] = [];
  const purify: MarkdownSanitizer = {
    addHook(hook: string): void {
      hooks.push(hook);
    },
    sanitize(html, config) {
      configs.push(config);
      return html.replace(/<script>.*?<\/script>/g, "");
    },
  };
  return { purify, hooks, configs };
}

describe("markdown pipeline (parser and sanitiser injected)", () => {
  test("hooks install once per sanitiser instance, and the sanitiser gets the ui-core allow-lists", () => {
    const { purify, hooks, configs } = stubPurify();
    installMarkdownHooks(purify);
    installMarkdownHooks(purify);
    expect(hooks).toEqual(["uponSanitizeAttribute", "afterSanitizeAttributes"]);
    expect(sanitizeMarkdownHtml(purify, "<p>a</p><script>x</script>")).toBe("<p>a</p>");
    expect(configs[0]?.ALLOWED_TAGS).toEqual([...MARKDOWN_ALLOWED_TAGS]);
    expect(configs[0]?.ALLOWED_ATTR).toEqual([...MARKDOWN_ALLOWED_ATTR]);
  });
  test("every markdown segment goes through the parser AND the sanitiser", async () => {
    const { purify } = stubPurify();
    const out = await renderMarkdownWith("a <script>x</script>", { parse: (m) => `<p>${m}</p>`, purify });
    expect(out).toBe("<p>a </p>");
  });
  test("an async parser works; an empty source renders nothing", async () => {
    const { purify } = stubPurify();
    expect(await renderMarkdownWith("x", { parse: async (m) => `<i>${m}</i>`, purify })).toBe("<i>x</i>");
    expect(await renderMarkdownWith("", { parse: (m) => m, purify })).toBe("");
  });
  test("display math is split out only when a renderer is given; its wrapper is accessible", async () => {
    const { purify } = stubPurify();
    const parse = (m: string): string => `<p>${m.trim()}</p>`;
    const withMath = await renderMarkdownWith("Intro\n\n$$a+b$$\n\nOutro", { parse, purify, math: (t) => `<k>${t}</k>` });
    expect(withMath).toContain('<div class="ra-md-math" role="img" aria-label="Equation"><k>a+b</k></div>');
    expect(withMath).toContain("<p>Intro</p>");
    expect(withMath).toContain("<p>Outro</p>");
    const literal = await renderMarkdownWith("price $$5 and $$6", { parse, purify });
    expect(literal).toBe("<p>price $$5 and $$6</p>");
  });
  test("a throwing math renderer falls back to escaped text, never raw HTML", async () => {
    const { purify } = stubPurify();
    const out = await renderMarkdownWith("$$<img src=x onerror=alert(1)>$$", {
      parse: (m) => m,
      purify,
      math: () => {
        throw new Error("bad");
      },
    });
    expect(out).toBe('<pre class="ra-md-math-error">&lt;img src=x onerror=alert(1)&gt;</pre>');
  });
});
