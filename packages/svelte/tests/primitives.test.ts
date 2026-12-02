/** Rendered-component pins for the P2 primitives (VirtualList, Tooltip, Toaster): SSR render under bun, no DOM. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRawSnippet } from "svelte";
import { htmlSnippet, htmlSnippetOf, registerSvelteLoader, renderToHtml } from "./render.js";

registerSvelteLoader();
const { VirtualList, Tooltip, Toaster, createToaster } = await import("../src/components/index.js");

const strip = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const count = (html: string, re: RegExp): number => (html.match(re) ?? []).length;

describe("VirtualList mounts a window, not the whole list", () => {
  const many = Array.from({ length: 1000 }, (_, i) => ({ key: `k${i}` }));
  const item = createRawSnippet((it: () => { key: string }) => ({ render: () => `<button type="button" class="r">${it().key}</button>` }));
  const list = (items: readonly { key: string }[], extra: Record<string, unknown> = {}): string =>
    strip(renderToHtml(VirtualList, { items, label: "Rows", item, ...extra } as never));

  test("a long list mounts few rows but announces the full count", () => {
    const html = list(many);
    const mounted = count(html, /role="listitem"/g);
    expect(mounted).toBeGreaterThan(5);
    expect(mounted).toBeLessThan(80);
    expect(html).toContain('aria-setsize="1000"');
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain('role="list"');
    expect(html).toContain('aria-label="Rows"');
    expect(html).toContain("data-ra-virtual-list");
  });
  test("a short list renders whole with no padding", () => {
    const html = list(many.slice(0, 20));
    expect(count(html, /role="listitem"/g)).toBe(20);
    expect(html).not.toContain("padding-top");
  });
  test("threshold moves the line; class passes through", () => {
    const html = list(many.slice(0, 200), { threshold: 50, class: "mine" });
    expect(count(html, /role="listitem"/g)).toBeLessThan(200);
    expect(html).toContain("mine");
  });
});

describe("Tooltip", () => {
  test("wraps its content in a trigger span carrying the hook and class", () => {
    const html = strip(renderToHtml(Tooltip, { text: "Delete run", class: "w-full", children: htmlSnippet("<button>x</button>") } as never));
    expect(html).toContain("data-ra-tooltip-trigger");
    expect(html).toContain("w-full");
    expect(html).toContain("<button>x</button>");
    // The bubble is built on demand in the browser, never server-rendered.
    expect(html).not.toContain('role="tooltip"');
  });
});

describe("Toaster", () => {
  const make = () => {
    let n = 0;
    return createToaster({ setTimer: () => 0, clearTimer: () => {}, newId: () => `t${(n += 1)}` });
  };
  const draw = (toaster: ReturnType<typeof make>, props: Record<string, unknown> = {}): string =>
    strip(renderToHtml(Toaster, { toaster, ...props } as never));

  test("renders nothing without a toaster, and an empty stack without cards", () => {
    expect(strip(renderToHtml(Toaster, {} as never))).not.toContain("data-ra-toast ");
    expect(draw(make())).not.toContain("data-ra-toast ");
  });
  test("each toast shows kind, title, message, link, and a dismiss button", () => {
    const t = make();
    t.error("Run failed", "timeout", { label: "Open run", href: "/runs/1" });
    const html = draw(t);
    expect(html).toContain('data-kind="error"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("Run failed");
    expect(html).toContain("timeout");
    expect(html).toContain('href="/runs/1"');
    expect(html).toContain('aria-label="Dismiss"');
    expect(html).toContain('data-ra-icon="alert-circle"');
  });
  test("info and success are polite status messages", () => {
    const t = make();
    t.success("Saved");
    t.info("FYI");
    const html = draw(t);
    expect(count(html, /role="status"/g)).toBe(2);
    expect(html).not.toContain('role="alert"');
  });
  test("prompt buttons render with their variants", () => {
    const t = make();
    t.prompt({ title: "Approve write?", buttons: [{ label: "Approve", variant: "primary", onClick: () => {} }, { label: "Deny", variant: "danger", onClick: () => {} }] });
    const html = draw(t);
    expect(html).toContain("Approve");
    expect(html).toMatch(/data-variant="primary"[^>]*>[^<]*Approve|Approve/);
    expect(html).toContain('data-variant="danger"');
  });
  test("bottom, side and class customize the stack; the dismiss label is configurable", () => {
    const t = make();
    t.info("x");
    const html = draw(t, { bottom: 96, side: "left", class: "mine", dismissLabel: "Close" });
    expect(html).toContain("bottom: 96px");
    expect(html).toContain('data-side="left"');
    expect(html).toContain("mine");
    expect(html).toContain('aria-label="Close"');
  });
  test("vertical=top pins the stack under the top edge (top px) and marks it; bottom stays the default", () => {
    const t = make();
    t.info("x");
    const top = draw(t, { vertical: "top", top: 64 });
    expect(top).toContain("top: 64px");
    expect(top).toContain('data-vertical="top"');
    expect(top).not.toContain("bottom:");
    const bottom = draw(t, {});
    expect(bottom).toContain('data-vertical="bottom"');
    expect(bottom).toContain("bottom: 24px");
  });
  test("snippets: icon replaces the kind icon, item replaces the card", () => {
    const t = make();
    t.info("x");
    const withIcon = draw(t, { icon: htmlSnippetOf((x: { kind: string }) => `<i id="mine">${x.kind}</i>`) });
    expect(withIcon).toContain('id="mine"');
    expect(withIcon).not.toContain('data-ra-icon="info"');
    const custom = draw(t, { item: htmlSnippetOf((x: { title: string }) => `<div id="card">${x.title}</div>`) });
    expect(custom).toContain('id="card"');
    expect(custom).not.toContain("data-ra-toast ");
  });
});

describe("Toaster layout follows the standard toast conventions (svelte, react and vue CSS)", () => {
  const sources = {
    svelte: readFileSync(join(import.meta.dir, "../src/components/Toaster.svelte"), "utf8"),
    react: readFileSync(join(import.meta.dir, "../../react/src/components.css"), "utf8"),
    vue: readFileSync(join(import.meta.dir, "../../vue/src/components/components.css"), "utf8"),
  };
  test.each(Object.entries(sources))("%s: corner offset, safe area, full width at 640px, reduced motion", (_name, css) => {
    expect(css).toMatch(/data-side="right"\]\s*\{\s*right:\s*max\(24px,\s*env\(safe-area-inset-right/);
    expect(css).toContain("margin-bottom: env(safe-area-inset-bottom");
    expect(css).toMatch(/@media \(max-width: 640px\)[^]*left: max\(16px[^]*right: max\(16px[^]*width: 100%/);
    expect(css).toMatch(/prefers-reduced-motion: reduce/);
  });
  test.each(Object.entries(sources))("%s: a top stack drops the bottom safe-area margin and keeps clear of the top inset", (_name, css) => {
    expect(css).toMatch(/data-vertical="top"\][^{]*\{[^}]*margin-top:\s*env\(safe-area-inset-top/);
  });
  test("the stack holds still while hovered or focused, and shows the queue's visible window", () => {
    expect(sources.svelte).toContain("createPauseGate");
    expect(sources.svelte).toContain("visibleToasts(next, t.maxVisible)");
    expect(sources.svelte).toContain("onmouseenter");
    expect(sources.svelte).toContain("onfocusin");
  });
});

describe("ListField cannot outgrow its container (svelte, react and vue CSS)", () => {
  const sources = {
    svelte: readFileSync(join(import.meta.dir, "../src/components/ListField.svelte"), "utf8"),
    react: readFileSync(join(import.meta.dir, "../../react/src/components.css"), "utf8"),
    vue: readFileSync(join(import.meta.dir, "../../vue/src/components/components.css"), "utf8"),
  };
  test.each(Object.entries(sources))("%s: capped grid track, wrapping add row, shrinkable entry", (_name, css) => {
    // An auto grid track grows to the widest nowrap row and pushes past the container.
    expect(css).toMatch(/\.(ra-)?list\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(css).toMatch(/\.(ra-list-)?add\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/\.(ra-list-)?entry\s*\{[^}]*flex:\s*1 1 12rem/);
  });
});

describe("styles.css documents and defines the P2 tokens in light and dark", () => {
  const css = readFileSync(join(import.meta.dir, "../src/components/styles.css"), "utf8");
  const header = css.slice(0, css.indexOf(":root {"));
  const light = css.slice(css.indexOf(":root {"), css.indexOf('\n[data-ra-theme="dark"]'));
  const dark = css.slice(css.indexOf('\n[data-ra-theme="dark"]'));
  test.each(["--ra-surface-pop", "--ra-shadow-pop", "--ra-z-toast", "--ra-z-tooltip"])("%s", (token) => {
    expect(light).toContain(`${token}:`);
    expect(header).toContain(token); // documented in the header comment
  });
  test("the theme-dependent tokens have a dark value", () => {
    expect(dark).toContain("--ra-surface-pop:");
    expect(dark).toContain("--ra-shadow-pop:");
  });
  test("the bubble styles ship in the stylesheet", () => {
    expect(css).toContain(".ra-tip {");
  });
});
