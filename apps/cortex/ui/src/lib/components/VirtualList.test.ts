/**
 * Regression budget for the Timeline on a long run: the list mounts a window, not the run.
 * (SSR has no scroller, so it renders the first screen: the same code path a fresh mount takes.)
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createRawSnippet } from "svelte";
import { render } from "svelte/server";
import { registerSvelteLoader, renderComponent } from "./kit/test-render.js";
import { createTimelineStore } from "../stores/timeline-store.js";
import { flattenTimeline } from "../timeline-items.js";
import { largeRun, runStateOf } from "../large-run-fixture.js";
import { writable, get } from "svelte/store";

registerSvelteLoader();
const { VirtualList } = await import("@reactive-agents/svelte/components");
/** Render the framework's VirtualList (consumed from the package, as TracePanel does). */
const renderList = async (props: Record<string, unknown>): Promise<string> => render(VirtualList, { props: props as never }).body;
const row = join(import.meta.dir, "TimelineRow.svelte");
const strip = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const count = (html: string, re: RegExp): number => (html.match(re) ?? []).length;

const items = flattenTimeline(get(createTimelineStore(writable(runStateOf(largeRun({ loops: 30 }))))));
const item = createRawSnippet((it: () => { key: string }) => ({ render: () => `<button type="button" class="r">${it().key}</button>` }));

describe("VirtualList", () => {
  test("a long run mounts a window, not every row (node and byte budget)", async () => {
    expect(items.length).toBeGreaterThan(600);
    const html = strip(await renderList({ items, label: "Trace events", item }));
    const mounted = count(html, /role="listitem"/g);
    expect(mounted).toBeLessThan(80);
    expect(mounted).toBeGreaterThan(5);
    expect(html.length).toBeLessThan(20_000);
    // The full count is still announced to assistive tech.
    expect(html).toContain(`aria-setsize="${items.length}"`);
    expect(html).toContain('aria-posinset="1"');
    expect(html).toContain('role="list"');
  });

  test("a short list renders whole, no padding", async () => {
    const few = items.slice(0, 20);
    const html = strip(await renderList({ items: few, label: "x", item }));
    expect(count(html, /role="listitem"/g)).toBe(20);
    expect(html).not.toContain("padding-top");
  });

  test("the same rows rendered unwindowed are far larger (what the old Timeline mounted)", async () => {
    const rows = items.flatMap((i) => (i.kind === "row" ? [i.row] : []));
    let all = 0;
    for (const r of rows) all += strip(await renderComponent(row, { row: r, expanded: false, onToggle: () => {} })).length;
    const windowed = strip(await renderList({ items, label: "x", item })).length;
    expect(all).toBeGreaterThan(windowed * 5);
  });
});
