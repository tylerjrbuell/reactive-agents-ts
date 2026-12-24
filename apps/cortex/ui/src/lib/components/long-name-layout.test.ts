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

describe("Lab Agents list: row actions stay reachable with a long unbroken name", () => {
  const src = read("lab/SavedAgentsTab.svelte");
  test("the rows column may shrink (minmax(0, 1fr)) instead of growing to the name", () => {
    expect(rule(src, ".rows")).toContain("grid-template-columns: minmax(0, 1fr)");
  });
  test("the row, list and name can all shrink and the name wraps anywhere", () => {
    expect(rule(src, ".row")).toContain("min-width: 0");
    expect(rule(src, ".list")).toContain("min-width: 0");
    expect(rule(src, ".name")).toContain("min-width: 0");
    expect(rule(src, ".name")).toContain("overflow-wrap: anywhere");
  });
  test("the action cluster keeps its size", () => {
    expect(rule(src, ".actions")).toContain("flex: none");
  });
});

describe("Reflexes tab: long autonomic and reflex names wrap inside the card", () => {
  const src = read("autonomics/TriggersPanel.svelte");
  test("group link and reflex name can shrink and wrap", () => {
    const link = rule(src, ".tp-group-link");
    expect(link).toContain("min-width: 0");
    expect(link).toContain("overflow-wrap: anywhere");
    expect(link).toContain("flex-wrap: wrap");
    expect(rule(src, ".tp-name")).toContain("overflow-wrap: anywhere");
    expect(rule(src, ".tp-name")).toContain("min-width: 0");
  });
});

describe("Bot Team tab and Inspector header", () => {
  const team = read("autonomics/BotTeamTab.svelte");
  test("card title, role text and the concurrency control wrap instead of overflowing", () => {
    expect(rule(team, ".card-title")).toContain("overflow-wrap: anywhere");
    expect(rule(team, ".role-desc")).toContain("overflow-wrap: anywhere");
    const wrap = rule(team, ".parallel-select-wrap");
    expect(wrap).toContain("flex-wrap: wrap");
    expect(wrap).toContain("max-width: 100%");
  });
  test("the Inspector title wraps and the close button cannot be squeezed over it", () => {
    const drawer = read("ChatTraceDrawer.svelte");
    expect(drawer).toMatch(/<h3 class="[^"]*min-w-0[^"]*\[overflow-wrap:anywhere\]/);
    expect(drawer).toContain('<span class="flex-none"><IconButton icon="x" label="Close inspector"');
  });
});

describe("New chat / Chat settings dialog keeps its footer pinned", () => {
  const src = read("ChatSessionList.svelte");
  test("only the body scrolls; the footer is a sibling that never shrinks", () => {
    expect(src).toMatch(/max-h-\[85vh\][^"]*flex-col[^"]*overflow-hidden|flex max-h-\[85vh\] w-full max-w-3xl flex-col overflow-hidden/);
    expect(src).toMatch(/data-testid="chat-config-body"/);
    expect(src).toMatch(/min-h-0 flex-1 overflow-y-auto[^"]*"\s+data-testid="chat-config-body"/);
    expect(src).toMatch(/flex shrink-0 items-center justify-end[^"]*"\s+data-testid="chat-config-footer"/);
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
