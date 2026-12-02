import { describe, test, expect } from "bun:test";
import { isNearDuplicateTitle, isOneTokenSwap, normalizeTitle } from "../src/types/checklist.js";
import type { AgentEvent } from "../src/types/agent-event.js";

describe("normalizeTitle", () => {
  test("drops case, punctuation, articles and tool hints", () => {
    expect([...normalizeTitle("Read the File (tool: file-read)")]).toEqual(["read", "file"]);
    expect([...normalizeTitle("Fetch data tools: web-search, http-get")]).toEqual(["fetch", "data"]);
  });
  test("drops the whole 'using tool: X' hint, including 'using'", () => {
    expect([...normalizeTitle("Research XRP market trends using tool: web-search")]).toEqual([
      "research",
      "xrp",
      "market",
      "trends",
    ]);
    expect([...normalizeTitle("Read notes via tools: file-read, grep")]).toEqual(["read", "notes"]);
    // "using" with no tool hint after it is a content word and stays.
    expect([...normalizeTitle("Sort rows using quicksort")]).toEqual(["sort", "rows", "using", "quicksort"]);
  });
  test("hostile input yields an empty set", () => {
    // @ts-expect-error hostile non-string input
    expect(normalizeTitle(undefined).size).toBe(0);
    // @ts-expect-error hostile non-string input
    expect(normalizeTitle(42).size).toBe(0);
    expect(normalizeTitle("").size).toBe(0);
    expect(normalizeTitle("!!! ... ???").size).toBe(0);
  });
});

describe("isNearDuplicateTitle", () => {
  test("padded restatement", () => {
    expect(isNearDuplicateTitle("Verify report", "Verify the report file content")).toBe(true);
    expect(isNearDuplicateTitle("Verify the report file content", "Verify report")).toBe(true);
  });
  test("hinted vs plain titles", () => {
    expect(isNearDuplicateTitle("Flip four coins (tool: code-execute)", "Flip four coins")).toBe(true);
    expect(isNearDuplicateTitle("Flip 4 coins tool: code-execute", "flip 4 coins.")).toBe(true);
  });
  test("high overlap and exact", () => {
    expect(isNearDuplicateTitle("Write summary of results to file now", "Write summary of results to file")).toBe(true);
  });
  test("distinct steps are not duplicates", () => {
    expect(isNearDuplicateTitle("Read the config", "Write the report")).toBe(false);
    expect(isNearDuplicateTitle("Search", "Search web for umami recipes")).toBe(false);
  });
  test("differing numeric tokens are never duplicates", () => {
    expect(isNearDuplicateTitle("Read notes-1.txt and write out-1.txt", "Read notes-2.txt and write out-2.txt")).toBe(false);
    expect(isNearDuplicateTitle("Write out-2.txt", "Write out-3.txt")).toBe(false);
    expect(isNearDuplicateTitle("Step 1: fetch the data", "Step 2: fetch the data")).toBe(false);
    expect(isNearDuplicateTitle("Q3 report", "Q4 report")).toBe(false);
  });
  test("equal numeric tokens still dedupe; one-sided digits keep old rules", () => {
    expect(isNearDuplicateTitle("Write out-2.txt now", "Write out-2.txt")).toBe(true);
    expect(isNearDuplicateTitle("Flip 4 coins", "Flip coins")).toBe(true);
  });
  test("one-word-swap per-item steps are distinct (C9, 2026-12-02)", () => {
    const xrp = "Research XRP market trends";
    const btc = "Research Bitcoin market trends";
    expect(isNearDuplicateTitle(xrp, btc)).toBe(false);
    expect(isNearDuplicateTitle(`${xrp} using tool: web-search`, `${btc} using tool: web-search`)).toBe(false);
    expect(isNearDuplicateTitle(`${btc} using tool: web-search`, `${xrp} using tool: web-search`)).toBe(false);
    // Five-token template, one item swapped: 4/5 overlap alone would merge them.
    expect(isNearDuplicateTitle("Research XRP market trends today", "Research Bitcoin market trends today")).toBe(false);
  });
  test("real rephrasings still dedupe", () => {
    expect(isNearDuplicateTitle("Fetch prices", "Fetch the prices")).toBe(true);
    expect(isNearDuplicateTitle("Research XRP market trends using tool: web-search", "Research XRP market trends")).toBe(true);
    expect(isNearDuplicateTitle("Research XRP market trends using tool: web-search", "Research XRP market trends (tool: http-get)")).toBe(true);
    expect(isNearDuplicateTitle("Flip four coins and record results", "Flip 4 coins and record results")).toBe(true);
    expect(isNearDuplicateTitle("Research XRP market trend today", "Research XRP market trends today")).toBe(true);
  });
  test("hostile input never throws and is not a duplicate", () => {
    expect(isNearDuplicateTitle("", "")).toBe(false);
    // @ts-expect-error hostile non-string input
    expect(isNearDuplicateTitle(undefined, "x y")).toBe(false);
    expect(isNearDuplicateTitle("\u0000\uD800 ", "a")).toBe(false);
  });
});

describe("isOneTokenSwap", () => {
  const s = (...w: string[]): ReadonlySet<string> => new Set(w);
  test("one content word swapped on an equal-size template", () => {
    expect(isOneTokenSwap(s("research", "xrp", "market"), s("research", "bitcoin", "market"))).toBe(true);
  });
  test("plural variants, one-char tokens, one-sided digits and size changes are not swaps", () => {
    expect(isOneTokenSwap(s("fetch", "trend"), s("fetch", "trends"))).toBe(false);
    expect(isOneTokenSwap(s("plan", "x"), s("plan", "y"))).toBe(false);
    expect(isOneTokenSwap(s("flip", "4", "coins"), s("flip", "four", "coins"))).toBe(false);
    expect(isOneTokenSwap(s("a", "b", "c"), s("a", "b"))).toBe(false);
    expect(isOneTokenSwap(s("read", "file"), s("read", "file"))).toBe(false);
    expect(isOneTokenSwap(s("read"), s("write"))).toBe(false);
  });
});

describe("channel inbox event members", () => {
  test("compile with their payloads", () => {
    const events: AgentEvent[] = [
      { _tag: "ChannelInboxRetried", adapterId: "a", attempts: 2 },
      { _tag: "ChannelInboxFailed", adapterId: "a", attempts: 3, reason: "max_attempts" },
      { _tag: "ChannelInboxBatched", routeId: "r", size: 2, sourceIds: ["1", "2"] },
      { _tag: "ChannelInboxFolded", routeId: "r", sourceId: "1" },
      { _tag: "ChannelInboxInterrupted", routeId: "r", sourceId: "1" },
    ];
    expect(events.map((e) => e._tag)).toHaveLength(5);
  });
});

describe("channel send and follow-up event members", () => {
  test("compile with their payloads", () => {
    const events: AgentEvent[] = [
      { _tag: "ChannelSendFailed", adapterId: "a", conversationId: "c", attempts: 3, kind: "rate_limited", retryable: true, exhausted: true },
      { _tag: "ChannelFollowUpScheduled", routeId: "r", timerId: "t", dueAt: 1700000000000 },
      { _tag: "ChannelFollowUpFired", routeId: "r", timerId: "t" },
      { _tag: "ChannelFollowUpCancelled", routeId: "r", timerId: "t" },
    ];
    expect(events.map((e) => e._tag)).toHaveLength(4);
  });
  test("required fields are enforced", () => {
    // @ts-expect-error timerId is required
    const bad: AgentEvent = { _tag: "ChannelFollowUpFired", routeId: "r" };
    expect(bad._tag).toBe("ChannelFollowUpFired");
  });
});
