// Run: bun test packages/reasoning/tests/assembly/compaction-digest.test.ts --timeout 20000
//
// Compaction never drops a tool result without leaving a digest of it.
//
// Live failure (2026-12-01, trace 01M8QY1A1FV32WYG3PXK4KHGF1): with 40 tool
// schemas billed against a 32K window, compaction cut the thread to its last
// exchange. The stub said "[history compacted: 4 earlier exchange(s)
// dropped...]" and named recall keys only for scratchpad refs; the 315-char
// crypto-price result (a non-recallable `res_*` ref) vanished, so the model
// called crypto-price six times and re-ran the same web searches.
//
// Rule pinned here: every dropped tool result leaves one line in the stub,
// oldest first: a small result whole, a larger one as a bounded one-line
// digest plus its recall key when it has one.
//
// RED-ON-CUT: render the stub without `digestLines` (compaction.ts) -> the
// "every earlier result" cells fail.
import { describe, it, expect } from "bun:test";
import { compact, type CompactMessage, type ResultInfo } from "../../src/assembly/compaction.js";
import { project } from "../../src/assembly/project.js";
import { EventLog } from "../../src/assembly/event-log.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { resolveCapability } from "../../src/assembly/capability.js";
import { schemaCostFor } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";

/** The trace's crypto-price result (iter 3), verbatim: 315 chars. */
const PRICE =
  '{"prices":[{"symbol":"BTC","name":"Bitcoin","price":60524,"currency":"usd"},{"symbol":"ETH","name":"Ethereum","price":1700.42,"currency":"usd"},{"symbol":"XRP","name":"XRP","price":0.952567,"currency":"usd"},{"symbol":"XLM","name":"Stellar","price":0.125719,"currency":"usd"}],"currency":"usd","source":"coingecko"}';
/** A web-search result shaped like the trace's (numbered hits, ~1.2K chars). */
const search = (coin: string) =>
  `1. ${coin} technical outlook: bear trend with oversold signals: https://example.com/${coin.toLowerCase()}\n   # ${coin} outlook\n` +
  `${coin} is down this month. ${"Analysis of the market trend continues here. ".repeat(25)}`;

const COINS = ["Bitcoin", "Ethereum", "XRP", "Stellar"];

/** iter-5 shape: goal, todo, 4 searches, crypto-price, 4 more searches (the turn being answered). */
function traceThread(): { messages: CompactMessage[]; resultInfo: Map<string, ResultInfo> } {
  const messages: CompactMessage[] = [{ role: "user", content: "Find the current price of BTC, XRP, ETH, XLM ..." }];
  const resultInfo = new Map<string, ResultInfo>();
  let n = 0;
  const exchange = (tools: readonly { tool: string; content: string; ref: string }[]) => {
    const calls = tools.map(() => ({ id: `c${n++}`, name: "x", arguments: {} }));
    messages.push({ role: "assistant", content: "", toolCalls: calls.map((c, i) => ({ ...c, name: tools[i]!.tool })) });
    tools.forEach((t, i) => {
      messages.push({ role: "tool_result", toolCallId: calls[i]!.id, toolName: t.tool, content: t.content });
      resultInfo.set(calls[i]!.id, { ref: t.ref, preserve: false });
    });
  };
  exchange([{ tool: "todo", content: "Added 3 items", ref: "res_todo00000001" }]);
  exchange(COINS.map((c, i) => ({ tool: "web-search", content: search(c), ref: `_tool_result_${i + 1}` })));
  exchange([{ tool: "crypto-price", content: PRICE, ref: "res_7f8038463378" }]);
  exchange(COINS.map((c, i) => ({ tool: "web-search", content: search(`${c} 2`), ref: `_tool_result_${i + 5}` })));
  return { messages, resultInfo };
}

const text = (m: CompactMessage) => (typeof m.content === "string" ? m.content : "");

describe("compaction keeps a digest of every dropped tool result", () => {
  const { messages, resultInfo } = traceThread();
  const r = compact({ messages, limitChars: 6000, resultInfo, recallCallable: true });
  const stub = r.messages.find((m) => m.role === "user" && text(m).startsWith("[history compacted:"));

  it("compaction ran and dropped the earlier exchanges (fixture sanity)", () => {
    expect(r.attempted).toBe(true);
    expect(r.droppedBlocks).toBeGreaterThanOrEqual(2);
    expect(stub).toBeDefined();
  });

  it("the small crypto-price result survives whole", () => {
    expect(text(stub!)).toContain(PRICE);
  });

  it("every dropped search has a one-line digest with its recall key", () => {
    for (const [i, coin] of COINS.entries()) {
      const line = text(stub!).split("\n").find((l) => l.includes(`${coin} technical outlook`));
      expect(line).toBeDefined();
      expect(line!.length).toBeLessThan(400);
      expect(line).toContain(`recall({"key": "_tool_result_${i + 1}", "full": true})`);
    }
  });

  it("the thread still shrinks and the last exchange is whole", () => {
    expect(r.shrank).toBe(true);
    for (const c of COINS) expect(r.messages.some((m) => m.role === "tool_result" && text(m) === search(`${c} 2`))).toBe(true);
  });

  it("recall not offered: digests stay, no recall instruction", () => {
    const off = compact({ messages, limitChars: 6000, resultInfo, recallCallable: false });
    const s = off.messages.find((m) => m.role === "user" && text(m).startsWith("[history compacted:"));
    expect(text(s!)).toContain(PRICE);
    expect(text(s!)).toContain("Bitcoin technical outlook");
    expect(text(s!)).not.toContain("recall(");
  });
});

describe("project(): a large schema load still leaves every earlier result in the request", () => {
  it("40 heavy schemas on a 32K window: each earlier result is in the next request, whole or as a digest", () => {
    const store = new ResultStore();
    let log = new EventLog().append({ kind: "goal", text: "Find crypto prices, research trends, write a Notion page" });
    const results: { tool: string; content: string }[] = [
      ...COINS.map((c) => ({ tool: "web-search", content: search(c) })),
      { tool: "crypto-price", content: PRICE },
      ...COINS.map((c) => ({ tool: "web-search", content: search(`${c} 2`) })),
    ];
    results.forEach((res, i) => {
      const ref = `_tool_result_${i + 1}`;
      store.putWithRef(ref, res.tool, res.content);
      log = log
        .append({ kind: "tool_called", tool: res.tool, callId: `c${i}`, args: {} })
        .append({ kind: "tool_result", callId: `c${i}`, ref, shape: "result" });
    });
    // 40 schemas of ~2.7K chars: ~28K wire tokens (~112K chars at x4) billed
    // against a 32K window. Billed in wire tokens since I5 (compact-history.ts
    // `messageLimitChars`); for prose-only schemas that runs ~2% over the old
    // kernel-JSON chars, so the repeat count went 110 -> 105 to keep the load.
    const schemas = Array.from({ length: 40 }, (_, i) => ({
      name: `notion/tool-${i}`,
      description: "Usage notes and examples. ".repeat(105),
      parameters: [],
    }));
    const capability = resolveCapability({ window: 32_768, outputBudget: 2000, dialect: "native-fc", tier: "local" });
    // Compaction reserves the tool schema allocator's spend (since 2026-12-01):
    // these 40 schemas at full, in the allocator's unit.
    const full = schemaCostFor({ nativeFC: true }).full;
    const schemaTokens = schemas.reduce((n, s) => n + full(s), 0);
    const { request, trace } = project({ log, capability, store, persona: { system: "Agent" }, tools: { schemas: [...schemas, { name: "recall" }], schemaTokens } });
    expect(trace.compaction).toBeDefined();
    const all = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(all).toContain(PRICE);
    for (const c of COINS) expect(all).toContain(`${c} technical outlook`);
  });
});
