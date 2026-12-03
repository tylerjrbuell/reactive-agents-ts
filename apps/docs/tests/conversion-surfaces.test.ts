import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TRY_IT_PAGES, shouldShowTryIt } from "../src/content/try-it";

const DOCS = resolve(import.meta.dir, "..");
const REPO = resolve(DOCS, "../..");
const read = (p: string) => readFileSync(resolve(DOCS, p), "utf8");

/** Phase 1 CTA events (plan 2026-11-17-docs-adoption-readiness). */
const EVENTS = [
  "star_cta_click",
  "quickstart_click",
  "install_copy",
  "subscribe_view",
  "subscribe_submit",
  "subscribe_success",
  "subscribe_already",
  "subscribe_error",
  "docs_map_click",
  "docs_entry_click",
  "feedback_open",
  "feedback_submit",
  "copy_page",
  "agent_prompt_open",
  "agent_prompt_copy",
] as const;

describe("conversion surfaces", () => {
  const sources = [
    read("public/umami-deep.js"),
    read("src/components/EmailSubscribe.astro"),
    read("src/components/FeedbackModal.astro"),
    read("src/components/CopyPage.astro"),
    read("src/components/AgentPrompt.astro"),
  ].join("\n");
  const catalog = readFileSync(resolve(REPO, "wiki/Reference/Umami-Events.md"), "utf8");

  it.each(EVENTS)("event %s is emitted by the docs site and catalogued", (name) => {
    expect(sources).toContain(`"${name}"`);
    expect(catalog).toMatch(new RegExp(`^### .*\`${name}\``, "m"));
  });

  it("Open in Claude / ChatGPT count once: CopyPage opts out of outbound_click", () => {
    expect(read("src/components/CopyPage.astro")).toMatch(/data-ra-copy-page data-ra-self-tracked/);
    const deep = read("public/umami-deep.js");
    const outbound = deep.slice(deep.indexOf("/* ---------- Outbound links"), deep.indexOf('track("outbound_click"'));
    expect(outbound).toContain('a.closest("[data-ra-self-tracked]")) return;');
  });

  it("Star CTAs count once: every star_cta_click surface opts out of outbound_click", () => {
    for (const f of ["src/components/Header.astro", "src/components/PageSidebar.astro", "src/components/EndOfPage.astro"]) {
      const src = read(f);
      const tags = src.match(/<a\b[^>]*class="ra-star-cta[^"]*"[^>]*>/g) ?? [];
      expect(tags.length).toBeGreaterThanOrEqual(1);
      for (const t of tags) expect(t).toContain("data-ra-self-tracked");
    }
    const hero = read("src/content/docs/index.mdx");
    const star = hero.slice(hero.indexOf('text: "⭐ Star on GitHub"'), hero.indexOf("topic:"));
    expect(star).toMatch(/attrs:\s*\n\s*data-ra-self-tracked: true/);
    // the custom Hero override must forward frontmatter attrs, or the opt-out never renders
    expect(read("src/components/Hero.astro")).toContain("{...a.attrs}");
  });

  it("never sends the email address to analytics", () => {
    const sub = read("src/components/EmailSubscribe.astro");
    const calls = sub.match(/track\("subscribe_[a-z]+",[^)]*\)/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const c of calls) expect(c).not.toMatch(/email/i);
  });

  it("an already-subscribed reply (HTTP 409) is its own outcome, not subscribe_error", () => {
    const sub = read("src/components/EmailSubscribe.astro");
    const outcome = sub.slice(sub.indexOf('track("subscribe_success"'), sub.indexOf('showMsg(msg, "Check your inbox'));
    // success, then 409, then everything else: the error branch can no longer see a 409
    expect(outcome).toMatch(
      /\} else if \(res\.status === 409\) \{\s*track\("subscribe_already", \{ placement, path: location\.pathname \}\);\s*\} else \{\s*track\("subscribe_error"/,
    );
  });

  it("subscribe forms say what a subscriber gets", () => {
    const sub = read("src/components/EmailSubscribe.astro");
    expect(sub.match(/Release notes, about once a month/g)?.length).toBe(3);
  });

  it("the docs map and the header Docs link fire their events", () => {
    const deep = read("public/umami-deep.js");
    expect(deep).toContain('ev.target?.closest?.(".ra-docsmap a[href]")');
    expect(deep).toContain('group: map.getAttribute("data-ra-map-group")');
    expect(deep).toContain('ev.target?.closest?.("a.ra-docs-link")');
    const map = read("src/components/DocsMap.astro");
    // both renderings (wide grid, phone rows) label each page link and each
    // overview link (grid heading, first phone row) with its group
    expect(map.match(/data-ra-map-group=\{g\.name\}/g)?.length).toBe(4);
    expect(read("src/components/Header.astro")).toMatch(/<a class="ra-docs-link" href=\{DOCS_ENTRY_URL\}/);
  });

  it("Try it placement rule: allowlist shows, reference/release pages never do", () => {
    for (const id of ["guides/local-models", "guides/reasoning", "cookbook/local-agent-ollama"]) {
      expect(shouldShowTryIt(id)).toBe(true);
    }
    for (const id of [
      "guides/whats-new",
      "guides/whats-new/v0-18",
      "reference/cli",
      "reference/stability",
      "reference/builder-api/core-and-model",
      "guides/troubleshooting",
      "concepts/architecture",
    ]) {
      expect(shouldShowTryIt(id)).toBe(false);
      // the denylist wins even over a frontmatter force-show
      expect(shouldShowTryIt(id, true)).toBe(false);
    }
    expect(shouldShowTryIt("guides/local-models", false)).toBe(false);
    expect(shouldShowTryIt("guides/memory", true)).toBe(true);
    expect(shouldShowTryIt("guides/memory")).toBe(false);
  });

  it("PageTitle renders a first-screen Quickstart link on every page but the Quickstart", () => {
    const p = read("src/components/PageTitle.astro");
    expect(p).toMatch(/showQuickstart = pageId !== "guides\/quickstart"/);
    const tag = p.match(/<a\b[^>]*class="ra-title-quickstart"[^>]*>/)?.[0] ?? "";
    expect(tag).toContain('href="/guides/quickstart/"');
    expect(tag).toContain('data-ra-placement="title"');
    // quickstart_click matches any link to the Quickstart path; no self-tracking opt-out needed
    expect(read("public/umami-deep.js")).toMatch(/\/\^\\\/guides\\\/quickstart\\\/\?\$\/\.test\(path\)/);
  });

  it("PageTitle uses the shared rule, not a local list", () => {
    const p = read("src/components/PageTitle.astro");
    expect(p).toContain("shouldShowTryIt");
    expect(p).not.toContain("TRY_IT_PAGES");
  });

  it("every Try-it page id resolves to a content file", () => {
    const ids = [...TRY_IT_PAGES];
    expect(ids.length).toBeGreaterThanOrEqual(5);
    for (const id of ids) {
      const found = [".md", ".mdx"].some((ext) => existsSync(resolve(DOCS, "src/content/docs", id + ext)));
      expect(found).toBe(true);
    }
  });

  it("the Try-it snippet uses the canonical local-model setup", () => {
    const t = read("src/components/TryIt.astro");
    expect(t).toContain('provider: "ollama"');
    expect(t).toContain("createAgent");
    expect(t).toContain("/guides/quickstart/");
    const i = read("src/components/InstallSnippet.astro");
    expect(i).toContain("bun add reactive-agents");
    expect(i).toContain("npm install reactive-agents");
  });
});

describe("narrow-width header and overflow guards (Starlight 0.43)", () => {
  const header = read("src/components/Header.astro");
  const css = read("src/styles/custom.css");

  it("keeps the Star CTA unconditionally visible; the header has no Get started button", () => {
    expect(header).toMatch(/ra-star-cta ra-header-star/);
    expect(header).not.toMatch(/\.ra-header-star\s*\{[^}]*display:\s*none/);
    expect(header).not.toContain("ra-header-cta");
    expect(header).not.toContain("Get started");
  });

  it("hides the Playground button below 64rem so it never sits under the menu button", () => {
    // The unlayered `display: inline-flex` beats Starlight's layered sl-hidden utility.
    expect(header).toMatch(
      /@media \(max-width: 63\.99rem\)\s*\{\s*\.ra-playground-btn\s*\{\s*display:\s*none;/,
    );
  });

  it("wraps long inline code and clips reveal-transform overhang in page content", () => {
    expect(css).toMatch(/\.sl-markdown-content :not\(pre, th\) > code[^{]*\{\s*overflow-wrap:\s*anywhere;/);
    expect(css).toMatch(/\.sl-markdown-content \{\s*overflow-x:\s*clip;/);
  });
});
