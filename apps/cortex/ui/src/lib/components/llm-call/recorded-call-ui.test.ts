/** Server-render of the recorded-data UI: tool schema list, context changes, recorded breakdown badges. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { TraceEvent } from "@reactive-agents/trace";
import { attributeContext } from "../../context-attribution.js";
import { buildCallInspections, type TracedEvent } from "../../llm-call-inspection.js";
import { contextChangeTimeline } from "../../recorded-call-data.js";
import { render } from "svelte/server";
import { renderComponent } from "../kit/test-render.js";

const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const ev = (seq: number, iteration: number, fields: Record<string, unknown>): TracedEvent => ({
  seq,
  iteration,
  event: { runId: "r", timestamp: seq, iter: iteration, seq, ...fields } as unknown as TraceEvent,
});
const sections = [{ section: "persona", chars: 400, tokens: 100, tokenSource: "estimate" }, { section: "history", chars: 800, tokens: 200, tokenSource: "estimate" }];
const tools = [{ name: "web-search", wireChars: 800 }, { name: "final-answer", wireChars: 200 }];
const calls = buildCallInspections([
  ev(1, 1, { kind: "llm-exchange", callId: "a", purpose: "think", model: "m", systemPrompt: "s", toolSchemaNames: ["web-search", "final-answer"], context: { sections }, contextWindow: { tokens: 8000, source: "capability" }, toolSchemas: { hash: "h1", tools, bodies: [{ name: "web-search", schema: { type: "object", title: "ZZ-body" } }, { name: "final-answer", schema: {} }] }, response: { content: "", tokensIn: 600, cacheReadTokensIn: 300 } }),
  ev(2, 2, { kind: "llm-exchange", callId: "b", purpose: "think", model: "m", systemPrompt: "s", toolSchemaNames: ["web-search"], context: { sections, changes: [{ change: "dropped", section: "history", charsBefore: 900, charsAfter: 0 }, { change: "compacted", section: "tool-results", tool: "web-search", ref: "r1", charsBefore: 5000, charsAfter: 200 }] }, toolSchemas: { hash: "h2", tools: [tools[0]] }, response: { content: "", tokensIn: 600 } }),
]);

describe("recorded call UI", () => {
  test("tools section shows sizes, bodies inherited across calls and the schema-changed marker", async () => {
    const first = markup(await renderComponent(join(import.meta.dir, "ToolsSection.svelte"), { call: calls[0], diff: null }));
    expect(first).toContain('data-testid="tool-schemas"');
    expect(first).toContain("1,000 chars as sent");
    expect(first).toContain("800 chars");
    expect(first).toContain("ZZ-body");
    expect(first).not.toContain('data-testid="schema-changed"');
    const second = markup(await renderComponent(join(import.meta.dir, "ToolsSection.svelte"), { call: calls[1], diff: null }));
    expect(second).toContain('data-testid="schema-changed"');
    expect(second).toContain("not recorded for this call");
  });

  test("an old call (names only) keeps the name chips", async () => {
    const [old] = buildCallInspections([ev(1, 1, { kind: "llm-exchange", toolSchemaNames: ["web-search"], response: { content: "" } })]);
    const html = markup(await renderComponent(join(import.meta.dir, "ToolsSection.svelte"), { call: old, diff: null }));
    expect(html).not.toContain('data-testid="tool-schemas"');
    expect(html).toContain("web-search");
  });

  test("context changes list one group per call with sizes and an inspect link", async () => {
    const html = markup(await renderComponent(join(import.meta.dir, "../context/ContextChanges.svelte"), { groups: contextChangeTimeline(calls), onInspect: () => {} }));
    expect(html).toContain('data-testid="context-changes"');
    expect(html).toContain("Before call 2, iteration 2");
    expect(html).toContain("dropped conversation history");
    expect(html).toContain("compacted web-search result");
    expect(html).toContain("freed");
    expect(html).toContain("Inspect call");
  });

  test("no changes renders nothing", async () => {
    const html = markup(await renderComponent(join(import.meta.dir, "../context/ContextChanges.svelte"), { groups: [], onInspect: () => {} }));
    expect(html).not.toContain("context-changes");
  });

  test("breakdown shows recorded, cached and window source", async () => {
    const { ContextAttribution } = await import("@reactive-agents/svelte/components");
    const html = markup(render(ContextAttribution, { props: { attribution: attributeContext(calls[0]!) } }).body);
    expect(html).toContain("recorded");
    expect(html).not.toContain("estimated</");
    expect(html).toContain("300 cached");
    expect(html).toContain("capability row");
  });
});
