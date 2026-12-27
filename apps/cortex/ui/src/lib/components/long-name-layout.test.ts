/**
 * Source-level layout pins for the long-name overflow fixes (release QA, worst-case populated
 * states): a 480-character unbroken name must wrap inside its row, never widen the list past its
 * actions. Svelte CSS cannot run under bun:test, so these read the component source.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (rel: string): string => readFileSync(resolve(import.meta.dir, rel), "utf8");
/** The declaration block of the first `selector { ... }` rule in a component's <style>. */
function rule(src: string, selector: string): string {
  const style = src.slice(src.indexOf("<style"));
  const start = style.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no rule for ${selector}`);
  return style.slice(start, style.indexOf("}", start));
}

/** True when some element in `src` carries both `own` and the shared `cx-wrap` class (class attribute order-free). */
function wraps(src: string, own: string): boolean {
  return [...src.matchAll(/class="([^"]*)"/g)].some((m) => {
    const names = (m[1] ?? "").split(/\s+/);
    return names.includes(own) && names.includes("cx-wrap");
  });
}

describe("one shared long-name mechanism: .cx-wrap in app.css", () => {
  const css = readFileSync(resolve(import.meta.dir, "../../app.css"), "utf8");
  const block = css.slice(css.indexOf(".cx-wrap {"), css.indexOf("}", css.indexOf(".cx-wrap {")));
  test("it lets a box shrink below its content, stay inside its parent and break anywhere", () => {
    expect(block).toContain("min-width: 0");
    expect(block).toContain("max-width: 100%");
    expect(block).toContain("overflow-wrap: anywhere");
  });
  test("no component re-declares the break-anywhere rule per component", () => {
    for (const f of ["lab/SavedAgentsTab.svelte", "autonomics/TriggersPanel.svelte", "autonomics/BotTeamTab.svelte"]) {
      const src = read(f);
      expect(src.slice(src.indexOf("<style"))).not.toContain("overflow-wrap: anywhere");
    }
    expect(read("ChatTraceDrawer.svelte")).not.toContain("[overflow-wrap:anywhere]");
  });
});

describe("Lab Agents list: row actions stay reachable with a long unbroken name", () => {
  const src = read("lab/SavedAgentsTab.svelte");
  test("the rows column may shrink (minmax(0, 1fr)) instead of growing to the name", () => {
    expect(rule(src, ".rows")).toContain("grid-template-columns: minmax(0, 1fr)");
  });
  test("the list, row, name and meta all use the shared mechanism", () => {
    for (const own of ["list-wrap", "list", "row", "name", "meta"]) expect(wraps(src, own)).toBe(true);
  });
  test("the action cluster keeps its size", () => {
    expect(rule(src, ".actions")).toContain("flex: none");
  });
});

describe("Reflexes tab: long autonomic and reflex names wrap inside the card", () => {
  const src = read("autonomics/TriggersPanel.svelte");
  test("group head, link, names and reflex name use the shared mechanism; the link still wraps its parts", () => {
    for (const own of ["tp-group-head", "tp-group-link", "tp-mono-dim", "tp-name"]) expect(wraps(src, own)).toBe(true);
    expect(rule(src, ".tp-group-link")).toContain("flex-wrap: wrap");
  });
});

describe("Bot Team tab and Inspector header", () => {
  const team = read("autonomics/BotTeamTab.svelte");
  test("tab, card title, role text and the concurrency control use the shared mechanism", () => {
    for (const own of ["team-tab", "card-title", "role-desc", "parallel-select-wrap"]) expect(wraps(team, own)).toBe(true);
    expect(rule(team, ".parallel-select-wrap")).toContain("flex-wrap: wrap");
  });
  test("the Inspector title uses it and the close button cannot be squeezed over it", () => {
    const drawer = read("ChatTraceDrawer.svelte");
    expect(drawer).toMatch(/<h3 class="[^"]*\bcx-wrap\b/);
    expect(drawer).toContain('<span class="flex-none"><IconButton icon="x" label="Close inspector"');
  });
});

describe("New chat / Chat settings dialog keeps its footer pinned", () => {
  const src = read("ChatSessionConfigModal.svelte");
  test("only the body scrolls; the footer is a sibling that never shrinks", () => {
    expect(src).toContain('data-testid="chat-config-dialog"');
    expect(src).toContain('data-testid="chat-config-body"');
    expect(src).toContain('data-testid="chat-config-footer"');
    expect(rule(src, ".ccm-dialog")).toContain("overflow: hidden");
    expect(rule(src, ".ccm-body")).toContain("min-height: 0");
    expect(rule(src, ".ccm-body")).toContain("overflow-y: auto");
    expect(rule(src, ".ccm-footer")).toContain("flex-shrink: 0");
  });
  test("the footer is not inside the scrolling body (body closes before the footer opens)", () => {
    const bodyAt = src.indexOf('data-testid="chat-config-body"');
    const footerAt = src.indexOf('data-testid="chat-config-footer"');
    expect(bodyAt).toBeGreaterThan(0);
    expect(footerAt).toBeGreaterThan(bodyAt);
    expect(src.slice(bodyAt, footerAt)).toContain("<AgentConfigPanel");
  });
});

describe("Chat session names show their full text on hover", () => {
  test("the rail row name carries the tooltip action", () => {
    expect(read("chat/ChatSessionRow.svelte")).toContain('<span class="name" use:tooltip={row.name}>');
  });
});

describe("Agent export dialog with a long unbroken agent name", () => {
  const modal = read("AgentExportModal.svelte");
  const overlay = read("kit/Overlay.svelte");
  test("the dialog title breaks anywhere instead of running under the close button", () => {
    expect(rule(overlay, ".cx-overlay-h h2")).toContain("overflow-wrap: anywhere");
  });
  test("the code block scrolls inside the dialog and the body may shrink", () => {
    expect(modal).toContain('class="flex min-w-0 flex-col gap-3"');
    expect(modal).toMatch(/<pre\s+class="[^"]*\bmin-w-0\b[^"]*\boverflow-auto\b/);
  });
  test("the download button truncates the file name; the footer wraps instead of overflowing", () => {
    const label = modal.match(/Download <span class="([^"]*)"/)?.[1] ?? "";
    expect(label).toContain("truncate");
    expect(label).toContain("max-w-[28ch]");
    expect(rule(overlay, ".cx-overlay-f")).toContain("flex-wrap: wrap");
  });
});

describe("Lab builder at a short, narrow desk (1024x768)", () => {
  const src = read("lab/BuilderTab.svelte");
  test("below 1100px wide and 800px tall the launch panel is capped and the form keeps the rest", () => {
    expect(src).toContain("@media (max-width: 1100px) and (max-height: 800px)");
    const at = src.indexOf("@media (max-width: 1100px) and (max-height: 800px)");
    const block = src.slice(at, src.indexOf("/* Phones", at));
    expect(block).toContain("grid-template-rows: minmax(0, 1fr) auto");
    expect(block).toContain("max-height: 34vh");
  });
});
