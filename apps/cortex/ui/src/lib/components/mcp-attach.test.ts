/** Server-render pins for the shared attach list (Builder + chat Tools section), its tool picker and effects strip. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";

const file = join(import.meta.dir, "McpServerAttach.svelte");
const picker = join(import.meta.dir, "McpToolPicker.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const text = (html: string): string => markup(html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const checked = (html: string): number => (html.match(/<input[^>]*type="checkbox"[^>]*checked/g) ?? []).length;
const boxes = (html: string): number => (html.match(/<input[^>]*type="checkbox"/g) ?? []).length;

const cfg = (over: Record<string, unknown> = {}) => ({ tools: [] as string[], mcpServerIds: [] as string[], terminalTools: false, ...over });
const srv = (over: Record<string, unknown> = {}) => ({
  serverId: "s1", name: "files", tools: [{ toolName: "files/read", description: "Read" }, { toolName: "files/write" }], config: { readOnly: ["read"] }, ...over,
});
const big = (n: number) => ({
  serverId: "n1", name: "notion", config: {},
  tools: Array.from({ length: n }, (_, i) => ({ toolName: `notion/tool-${i}`, description: i === 3 ? "Search pages by title" : `does thing ${i}` })),
});

describe("McpServerAttach", () => {
  test("empty: points at Lab > Tools > Servers", async () => {
    const html = markup(await renderComponent(file, { config: cfg(), servers: [], onRefresh: () => {} }));
    expect(text(html)).toContain("No MCP servers saved. Add one in Lab > Tools > Servers.");
  });

  test("attached with no tool named: every tool available, boxes checked", async () => {
    const html = markup(await renderComponent(file, { config: cfg({ mcpServerIds: ["s1"] }), servers: [srv()], onRefresh: () => {} }));
    expect(text(html)).toContain("2 of 2");
    expect(text(html)).toContain("Every tool is available");
    expect(checked(html)).toBe(2);
  });

  test("a subset: only the named tool is checked", async () => {
    const html = markup(await renderComponent(file, { config: cfg({ mcpServerIds: ["s1"], tools: ["files/read"] }), servers: [srv()], onRefresh: () => {} }));
    expect(text(html)).toContain("1 of 2");
    expect(checked(html)).toBe(1);
    expect(boxes(html)).toBe(2);
  });

  test("a disabled server is dimmed, labelled and cannot be attached", async () => {
    const html = markup(await renderComponent(file, { config: cfg(), servers: [srv({ enabled: false })], onRefresh: () => {} }));
    expect(html).toMatch(/class="mtp-card[^"]*\bdim\b/);
    expect(text(html)).toContain("Disabled");
    expect(html).toMatch(/class="mtp-name[^"]*"[^>]*disabled/);
  });

  test("the effects strip lists read-only tools, approvals and shell; the link opens Lab", async () => {
    const html = markup(await renderComponent(file, { config: cfg({ mcpServerIds: ["s1"], terminalTools: true }), servers: [srv()], onRefresh: () => {} }));
    expect(html).toContain('data-testid="mcp-effects"');
    expect(text(html)).toContain("1 read-only MCP tool");
    expect(text(html)).toContain("Shell on this machine");
    expect(html).toContain('href="/lab#tools"');
  });
});

describe("McpToolPicker", () => {
  test("77 tools render a page at a time, with the count and a Show more button", async () => {
    const html = markup(await renderComponent(picker, { value: cfg({ mcpServerIds: ["n1"], tools: ["notion/tool-1", "notion/tool-2", "notion/tool-3"] }), servers: [big(77)] }));
    expect(text(html)).toContain("3 of 77");
    expect(boxes(html)).toBe(30);
    expect(text(html)).toContain("Show 30 more");
    expect(text(html)).toContain("77 shown");
  });

  test("the search filters by name or description; per-server bulk buttons and a search box are there", async () => {
    const html = markup(await renderComponent(picker, { value: cfg(), servers: [big(77)], initialQuery: "search pages" }));
    expect(boxes(html)).toBe(1);
    expect(text(html)).toContain("tool-3");
    expect(text(html)).toContain("Search pages by title");
    expect(text(html)).toContain("1 shown");
    expect(text(html)).toContain("Select all in view");
    expect(text(html)).toContain("Clear in view");
    expect(html).toContain('aria-label="Search MCP tools"');
    expect(html).toContain("aria-expanded=\"true\"");
  });

  test("a server with no cached tools offers no checklist, only its note", async () => {
    const html = markup(await renderComponent(picker, { value: cfg(), servers: [srv({ tools: [] })], onRefresh: () => {} }));
    expect(boxes(html)).toBe(0);
    expect(text(html)).toContain("No tools listed");
  });

  test("shows the read-only hint the catalog carries", async () => {
    const html = markup(await renderComponent(picker, { value: cfg({ mcpServerIds: ["s1"] }), servers: [srv()] }));
    expect(text(html)).toContain("read-only");
  });
});
