/** Server-render of the inspector shell: a full call, a partial trace, a changed call, and the empty states. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { TraceEvent } from "@reactive-agents/trace";
import { buildCallInspections, type TracedEvent } from "../../llm-call-inspection.js";
import { renderComponent } from "../kit/test-render.js";

const file = join(import.meta.dir, "LlmCallInspector.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");

const ev = (seq: number, iteration: number, fields: Record<string, unknown>): TracedEvent => ({
  seq,
  iteration,
  event: { runId: "r", timestamp: seq, iter: iteration, seq, ...fields } as unknown as TraceEvent,
});

const calls = buildCallInspections([
  ev(1, 1, { kind: "llm-exchange", model: "m1", purpose: "think", systemPrompt: "A\nB", toolSchemaNames: ["web-search"], messages: [{ role: "user", content: "hi" }], response: { content: "ok", tokensIn: 10, tokensOut: 2 } }),
  ev(2, 1, { kind: "harness-signal-injected", signalKind: "nudge", origin: "think-guards.ts:1", contentPreview: "use notion", contentLen: 10, signalId: "s1" }),
  ev(3, 2, { kind: "llm-exchange", model: "m1", purpose: "think", systemPrompt: "A\nC", toolSchemaNames: ["notion-search"], response: { content: "next" } }),
  ev(4, 3, { kind: "llm-exchange" }),
]);

describe("LlmCallInspector", () => {
  test("shows position, purpose, tokens and the first call's sections", async () => {
    const html = markup(await renderComponent(file, { calls, selectedId: 1, onselect: () => {} }));
    expect(html).toContain("Call 1 of 3");
    expect(html).toContain("think");
    expect(html).toContain("in 10 / out 2");
    expect(html).toContain("Tools the model could call");
    expect(html).toContain("web-search");
    expect(html).not.toContain("Harness signals");
    expect(html).not.toContain('data-testid="call-changed"');
  });

  test("a later call shows the changed-since-last-call mark, the tool delta and its signal", async () => {
    const html = markup(await renderComponent(file, { calls, selectedId: 3, onselect: () => {} }));
    expect(html).toContain("Call 2 of 3");
    expect(html).toContain('data-testid="call-changed"');
    expect(html).toContain("Changed since call 1");
    expect(html).toContain('data-testid="tools-delta"');
    expect(html).toContain("+ notion-search");
    expect(html).toContain("- web-search");
    expect(html).toContain("Harness signals");
    expect(html).toContain("use notion");
  });

  test("a partial trace renders 'not recorded' and never throws", async () => {
    const html = markup(await renderComponent(file, { calls, selectedId: 4, onselect: () => {} }));
    expect(html).toContain("Call 3 of 3");
    expect(html).toContain("purpose not recorded");
    expect(html).toContain("model not recorded");
    expect(html).toContain("not recorded");
  });

  test("empty run and unknown call have their own states", async () => {
    expect(markup(await renderComponent(file, { calls: [], selectedId: 1, onselect: () => {} }))).toContain("This run recorded no LLM calls.");
    expect(markup(await renderComponent(file, { calls, selectedId: 99, onselect: () => {} }))).toContain("That call is not in this trace.");
  });
});
