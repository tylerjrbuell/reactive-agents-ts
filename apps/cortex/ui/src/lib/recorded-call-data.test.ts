/**
 * Recorded per-call data. Fixtures are built by hand from the documented `llm-exchange` shape
 * (`packages/core/src/types/context-attribution.ts`): no recorded trace with these fields existed
 * when this was written. The mirrors are pinned to the framework's own readers on the same fixtures.
 */
import { describe, expect, test } from "bun:test";
import { apportionSectionTokens, cachedInputTokens, exchangePurpose, resolveToolSchemaBodies, type TraceEvent } from "@reactive-agents/trace";
import { apportionRecorded, contextChangeTimeline, laneFromPurpose, readRecordedCallData } from "./recorded-call-data.js";

const ex = (callId: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: "llm-exchange",
  runId: "r",
  timestamp: 1,
  iter: 1,
  seq: 1,
  provider: "anthropic",
  model: "m",
  requestKind: "stream",
  systemPrompt: "x",
  messages: [],
  toolSchemaNames: [],
  purpose: "think",
  callId,
  response: { content: "", tokensIn: 1000, tokensOut: 10, cacheReadTokensIn: 400 },
  ...over,
});

const sections = [
  { section: "persona", chars: 400, tokens: 100, tokenSource: "estimate" },
  { section: "guidance", chars: 200, tokens: 50, tokenSource: "estimate" },
  { section: "history", chars: 1200, tokens: 300, tokenSource: "estimate" },
  { section: "tool-results", chars: 800, tokens: 200, tokenSource: "estimate" },
  { section: "weird-new-kind", chars: 100, tokens: 25, tokenSource: "estimate" },
];
const tools = [{ name: "web-search", wireChars: 400 }, { name: "final-answer", wireChars: 200 }];
const bodies = [{ name: "web-search", schema: { type: "object" } }, { name: "final-answer", schema: { type: "object", x: 1 } }];

describe("apportionRecorded", () => {
  test("slices sum to the provider tokensIn and match the framework's apportionment", () => {
    const e = ex("c1", { context: { sections }, toolSchemas: { hash: "h1", tools, bodies } });
    const [rec] = readRecordedCallData([e]);
    const slices = apportionRecorded(rec, 1000);
    const sum = (slices ?? []).reduce((n, s) => n + s.tokens, 0);
    expect(Math.abs(sum - 1000)).toBeLessThanOrEqual(slices?.length ?? 0);
    // Same per-part numbers as the framework function (different grouping: the mirror folds parts into slices).
    const fw = apportionSectionTokens(e as unknown as Parameters<typeof apportionSectionTokens>[0]) ?? [];
    const fwTools = fw.find((p) => p.section === "tool-schemas")?.tokens;
    expect(slices?.find((s) => s.slice === "tools")?.tokens).toBe(fwTools ?? -1);
    expect(slices?.find((s) => s.slice === "toolResults")?.tokens).toBe(fw.find((p) => p.section === "tool-results")?.tokens ?? -1);
    // system = persona only here
    expect(slices?.find((s) => s.slice === "system")?.tokens).toBe(fw.find((p) => p.section === "persona")?.tokens ?? -1);
  });

  test("an unknown section kind lands in other and is never dropped", () => {
    const [rec] = readRecordedCallData([ex("c1", { context: { sections } })]);
    const slices = apportionRecorded(rec, 1000) ?? [];
    expect(slices.find((s) => s.slice === "other")?.tokens).toBeGreaterThan(0);
    expect(slices.reduce((n, s) => n + s.tokens, 0)).toBeGreaterThanOrEqual(999);
  });

  test("anchored to tokensIn is recorded; without it an estimate-only source stays estimated", () => {
    const [rec] = readRecordedCallData([ex("c1", { context: { sections } })]);
    expect(apportionRecorded(rec, 1000)?.every((s) => s.source === "recorded")).toBe(true);
    expect(apportionRecorded(rec, undefined)?.every((s) => s.source === "estimated")).toBe(true);
    const [tok] = readRecordedCallData([ex("c1", { context: { sections: [{ section: "persona", chars: 8, tokens: 2, tokenSource: "tokenizer" }] } })]);
    expect(apportionRecorded(tok, undefined)?.[0]?.source).toBe("recorded");
    expect(apportionRecorded(tok, undefined)?.[0]?.tokens).toBe(2);
  });

  test("no sections means nothing to attribute", () => {
    expect(apportionRecorded(undefined, 1000)).toBeUndefined();
    expect(apportionRecorded(readRecordedCallData([ex("c1")])[0], 1000)).toBeUndefined();
  });
});

describe("readRecordedCallData", () => {
  test("an old exchange reads as undefined", () => {
    expect(readRecordedCallData([ex("x", { callId: undefined })])).toEqual([undefined]);
    expect(readRecordedCallData([{ kind: "llm-exchange" }, null, "junk"])).toEqual([undefined, undefined, undefined]);
  });

  test("malformed fields are ignored, not thrown on", () => {
    const [r] = readRecordedCallData([ex("c", { context: { sections: [{ section: 3 }, null] }, contextWindow: { tokens: -1, source: "provider" }, toolSchemas: { hash: 1 } })]);
    expect(r?.callId).toBe("c");
    expect(r?.sections).toEqual([]);
    expect(r?.window).toBeUndefined();
    expect(r?.toolSchemas).toBeUndefined();
  });

  test("reads the window with its source", () => {
    const [r] = readRecordedCallData([ex("c", { contextWindow: { tokens: 32768, source: "provider" } })]);
    expect(r?.window).toEqual({ tokens: 32768, source: "provider" });
  });

  test("a guessed (estimated) window is read with its source, not dropped", () => {
    const [r] = readRecordedCallData([ex("c", { contextWindow: { tokens: 4096, source: "estimated" } })]);
    expect(r?.window).toEqual({ tokens: 4096, source: "estimated" });
  });

  test("tool schema bodies are inherited across calls and match the framework resolver; hash change is flagged", () => {
    const events = [
      ex("a", { toolSchemas: { hash: "h1", tools, bodies } }),
      ex("b", { toolSchemas: { hash: "h1", tools } }),
      ex("c", { toolSchemas: { hash: "h2", tools: [tools[0]], bodies: [bodies[0]] } }),
      ex("d", { toolSchemas: { hash: "h2", tools: [tools[0]] } }),
      ex("e", { toolSchemas: { hash: "h9", tools: [tools[0]] } }),
    ];
    const r = readRecordedCallData(events);
    expect(r.map((x) => x?.toolSchemas?.changedSinceLast)).toEqual([undefined, false, true, false, true]);
    expect(r[1]?.toolSchemas?.tools.map((t) => t.schema)).toEqual(bodies.map((b) => b.schema));
    expect(r[1]?.toolSchemas?.tools.every((t) => t.hasBody)).toBe(true);
    expect(r[3]?.toolSchemas?.tools[0]?.schema).toEqual({ type: "object" });
    // hash h9 never recorded a body
    expect(r[4]?.toolSchemas?.tools[0]?.hasBody).toBe(false);
    expect(r[4]?.toolSchemas?.totalChars).toBe(400);
    for (const id of ["a", "b", "c", "d", "e"]) {
      const i = id.charCodeAt(0) - 97;
      const fw = resolveToolSchemaBodies(events as unknown as TraceEvent[], id);
      expect(r[i]?.toolSchemas?.tools.flatMap((t) => (t.hasBody ? [{ name: t.name, schema: t.schema }] : []))).toEqual([...(fw ?? [])]);
    }
  });
});

describe("laneFromPurpose and fallbacks", () => {
  test("recorded purposes decide the lane; absent or unknown fall back", () => {
    expect(laneFromPurpose("think")).toBe("main");
    expect(laneFromPurpose("synthesize")).toBe("main");
    expect(laneFromPurpose("classify")).toBe("aux");
    expect(laneFromPurpose("extract")).toBe("aux");
    expect(laneFromPurpose(undefined)).toBeUndefined();
    expect(laneFromPurpose("brand-new")).toBeUndefined();
    expect(exchangePurpose(ex("c", { purpose: undefined }) as unknown as Parameters<typeof exchangePurpose>[0])).toBe("unknown");
  });

  test("cached input tokens: a reported count, never a defaulted zero", () => {
    expect(cachedInputTokens(ex("c") as unknown as Parameters<typeof cachedInputTokens>[0])).toBe(400);
  });
});

describe("contextChangeTimeline", () => {
  test("groups changed calls in order and sums freed chars where both sides were measured", () => {
    const [a, b] = readRecordedCallData([
      ex("a"),
      ex("b", { context: { sections: [], changes: [{ change: "dropped", section: "history", charsBefore: 900, charsAfter: 0 }, { change: "compacted", section: "tool-results", tool: "web-search", ref: "r1" }, { change: "bogus", section: "x" }] } }),
    ]);
    const groups = contextChangeTimeline([{ id: 1, iteration: 1, position: 1, recorded: a }, { id: 2, iteration: 2, position: 2, recorded: b }]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ callId: 2, iteration: 2, charsFreed: 900 });
    expect(groups[0]?.changes).toHaveLength(2);
  });
});
