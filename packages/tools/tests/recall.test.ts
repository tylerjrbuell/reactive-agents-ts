import { describe, it, expect, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Ref } from "effect";
import {
  DEFAULT_RECALL_FULL_RETURN_CAP_CHARS,
  RECALL_KEY_ALIASES,
  RECALL_REF_PATTERN,
  healRecallArgs,
  makeRecallHandler,
  recallTool,
} from "../src/skills/recall.js";
import { setScratchpadBounded } from "../src/scratchpad-spill.js";
import { validateToolInput } from "../src/validation/input-validator.js";

let storeRef: Ref.Ref<Map<string, string>>;
let handler: ReturnType<typeof makeRecallHandler>;

beforeEach(() => Effect.runSync(Effect.gen(function* () {
  storeRef = yield* Ref.make(new Map<string, string>());
  handler = makeRecallHandler(storeRef, {});
})));

describe("recall tool definition", () => {
  it("has name 'recall'", () => expect(recallTool.name).toBe("recall"));
  it("advertises the four modes plus the segmented-read and structured-query params the handler honors", () => {
    // 2026-11-19: the validator keeps only advertised params, so unadvertised
    // segmented params never reached the handler and every segmented-recall
    // hint the harness emits was dead. They are advertised again.
    const names = recallTool.parameters.map(p => p.name);
    expect(names.sort()).toEqual([
      "aggregate", "arrayCount", "arrayStart", "content", "filter", "full", "key",
      "lineCount", "lineStart", "maxChars", "query", "start",
    ]);
  });
});

describe("recall segmented params survive validation (execute path: validate, then handler)", () => {
  const validateThenRun = (args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.flatMap(validateToolInput(recallTool, args), (validated) => handler(validated)),
    ) as Promise<any>;
  const body = "0123456789".repeat(100);
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const arr = JSON.stringify(Array.from({ length: 50 }, (_, i) => i));

  beforeEach(() => Effect.runSync(Ref.set(storeRef, new Map([["doc", body], ["log", lines], ["arr", arr]]))));

  it("start/maxChars reach the handler (char section)", async () => {
    const r = await validateThenRun({ key: "doc", start: 500, maxChars: 30 });
    expect(r.mode).toBe("chars");
    expect(r.start).toBe(500);
    expect(r.content).toBe(body.slice(500, 530));
    expect(r.nextStart).toBe(530);
  });

  it("full: true + start: N (the recall-read hint shape) reaches the handler as a section read", async () => {
    const r = await validateThenRun({ key: "doc", full: true, start: 900 });
    expect(r.mode).toBe("chars");
    expect(r.start).toBe(900);
  });

  it("stringified numbers from small models are coerced, not dropped", async () => {
    const r = await validateThenRun({ key: "doc", start: "10", maxChars: "5" });
    expect(r.content).toBe(body.slice(10, 15));
  });

  it("lineStart/lineCount reach the handler (line section)", async () => {
    const r = await validateThenRun({ key: "log", lineStart: 10, lineCount: 2 });
    expect(r.mode).toBe("lines");
    expect(r.content).toBe("line 10\nline 11");
  });

  it("arrayStart/arrayCount reach the handler (array slice)", async () => {
    const r = await validateThenRun({ key: "arr", arrayStart: 45, arrayCount: 3 });
    expect(r.mode).toBe("array");
    expect(r.items).toEqual([45, 46, 47]);
  });
});

// Cortex traces 2026-11-30: 01M8QXTKE96Z6MA4YKZFJ6X9SD (mimo-v2.6, aborted
// after 14 recall calls) and 01M8QY1A1FV32WYG3PXK4KHGF1 (bonsai-2:27b).
describe("recall argument shapes seen in Cortex traces", () => {
  const validateThenRun = (args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.flatMap(validateToolInput(recallTool, args), (validated) => handler(validated)),
    ) as Promise<any>;
  const validateThenFail = (args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.flip(Effect.flatMap(validateToolInput(recallTool, args), (validated) => handler(validated))),
    ) as Promise<{ _tag: string; message: string }>;
  const entry = "r".repeat(2159);

  beforeEach(() => Effect.runSync(Ref.set(storeRef, new Map([["_tool_result_2", entry], ["_tool_result_6", entry]]))));

  it("maxChars alone reads the first N chars: a 2159-char entry under maxChars 3000 comes back whole", async () => {
    // Trace: recall({key:"_tool_result_2", maxChars:3000}) returned a 200-char preview, truncated: true.
    const r = await validateThenRun({ key: "_tool_result_2", maxChars: 3000 });
    expect(r.content).toBe(entry);
    expect(r.truncated).toBe(false);
    expect(r.preview).toBeUndefined();
  });

  it("maxChars alone shorter than the entry returns exactly N chars, truncated, with where to continue", async () => {
    const r = await validateThenRun({ key: "_tool_result_2", maxChars: 1000 });
    expect(r.content).toBe(entry.slice(0, 1000));
    expect(r.truncated).toBe(true);
    expect(r.bytes).toBe(2159);
    expect(r.nextStart).toBe(1000);
  });

  it("maxChars alone is still bounded by fullReturnCapChars", async () => {
    const capped = makeRecallHandler(storeRef, { fullReturnCapChars: 500 });
    const r = (await Effect.runPromise(capped({ key: "_tool_result_2", maxChars: 3000 }))) as any;
    expect(r.content.length).toBe(500);
    expect(r.truncated).toBe(true);
  });

  it("the stored key used as the argument name is an error naming key and full, not a LIST", async () => {
    // Trace: recall({"_tool_result_6": "full: true"}) silently returned the entry index.
    const e = await validateThenFail({ _tool_result_6: "full: true" });
    expect(e.message).toContain("_tool_result_6");
    expect(e.message).toContain("key: string?");
    expect(e.message).toContain("full: boolean?");
  });

  // Trace: recall({"_tool_result_10": "2", maxChars: 2500}) silently returned the
  // entry index (2026-11-30), so it became an error. Cortex run
  // 01M8SV7GWQ4QESSHQEZNEFJ3TN (2026-12-01): three recall({start, maxChars})
  // calls failed in a row on that error. A read without a key now lists the
  // entries with a leading hint naming "key": never silent, never a dead end.
  it("a section argument without a key lists the entries with a hint naming key, not an error", async () => {
    const r = await validateThenRun({ _tool_result_10: "2", maxChars: 2500 });
    expect(r.hint).toContain('"key"');
    expect(r.hint).toContain("maxChars");
    expect(Object.keys(r)[0]).toBe("hint");
    expect(r.totalEntries).toBe(2);
  });

  it("start + maxChars without a key: no error string, hint shows the read shape", async () => {
    const r = await validateThenRun({ start: 0, maxChars: 2000 });
    expect(r.error).toBeUndefined();
    expect(r.hint).toContain('recall({"key": "<entry name from the list>", "start": 0, "maxChars": 2000})');
    expect(r.entries.map((e: { key: string }) => e.key).sort()).toEqual(["_tool_result_2", "_tool_result_6"]);
  });

  it("full: true without a key lists the entries with a hint naming key and full", async () => {
    const r = await validateThenRun({ full: true });
    expect(r.hint).toContain('"key"');
    expect(r.hint).toContain('"full": true');
    expect(r.totalEntries).toBe(2);
  });

  it("content without a key is an error, not a LIST", async () => {
    // Trace shape (cogito:14b, 60-day sweep): recall({content}) returned the index.
    const e = await validateThenFail({ content: "notes" });
    expect(e.message).toContain('"key"');
    expect(e.message).toContain("content");
  });

  it("a bare recall() still lists", async () => {
    const r = await validateThenRun({});
    expect(r.totalEntries).toBe(2);
  });
});

describe("recall write mode", () => {
  it("stores content and returns preview", async () => {
    const result = await Effect.runPromise(handler({ key: "plan", content: "Step 1\nStep 2" })) as any;
    expect(result.saved).toBe(true);
    expect(result.key).toBe("plan");
    expect(result.bytes).toBe(13);
    expect(result.preview).toContain("Step 1");
  });

  it("stores large content in full without truncation", async () => {
    const big = "x".repeat(2000);
    await Effect.runPromise(handler({ key: "big", content: big }));
    const store = await Effect.runPromise(Ref.get(storeRef));
    expect(store.get("big")).toBe(big);
  });
});

describe("recall write mode limits (maxEntries and maxTotalBytes)", () => {
  it("enforces maxEntries by evicting oldest entries (FIFO)", async () => {
    const limited = makeRecallHandler(storeRef, { maxEntries: 2 });
    const r1 = (await Effect.runPromise(limited({ key: "k1", content: "one" }))) as any;
    const r2 = (await Effect.runPromise(limited({ key: "k2", content: "two" }))) as any;
    const r3 = (await Effect.runPromise(limited({ key: "k3", content: "three" }))) as any;

    expect(r1.saved).toBe(true);
    expect(r1.evicted).toBeUndefined();
    expect(r2.saved).toBe(true);
    expect(r2.evicted).toBeUndefined();
    expect(r3.saved).toBe(true);
    expect(r3.evicted).toEqual(["k1"]);

    const store = await Effect.runPromise(Ref.get(storeRef));
    expect([...store.keys()]).toEqual(["k2", "k3"]);
  });

  it("enforces maxTotalBytes by evicting oldest entries until within UTF-8 byte budget", async () => {
    // Each emoji is 4 UTF-8 bytes; "🔥🔥" = 8 bytes.
    const limited = makeRecallHandler(storeRef, { maxTotalBytes: 12 });
    await Effect.runPromise(limited({ key: "a", content: "aaaa" })); // 4 bytes
    await Effect.runPromise(limited({ key: "b", content: "bbbb" })); // 8 bytes total
    const r3 = (await Effect.runPromise(limited({ key: "c", content: "🔥🔥" }))) as any; // 8 bytes -> must evict "a" (4+8=12 <= 12)

    expect(r3.saved).toBe(true);
    expect(r3.evicted).toEqual(["a"]);

    const store = await Effect.runPromise(Ref.get(storeRef));
    expect([...store.keys()]).toEqual(["b", "c"]);
    expect(store.get("c")).toBe("🔥🔥");
  });

  it("evicts multiple oldest entries when needed to fit maxTotalBytes", async () => {
    const limited = makeRecallHandler(storeRef, { maxTotalBytes: 10 });
    await Effect.runPromise(limited({ key: "a", content: "1234" })); // 4
    await Effect.runPromise(limited({ key: "b", content: "5678" })); // 8
    const r3 = (await Effect.runPromise(limited({ key: "c", content: "1234567890" }))) as any; // 10 -> evicts a & b

    expect(r3.saved).toBe(true);
    expect(r3.evicted).toEqual(["a", "b"]);

    const store = await Effect.runPromise(Ref.get(storeRef));
    expect([...store.keys()]).toEqual(["c"]);
  });

  it("rejects a single entry exceeding maxTotalBytes without mutating the store", async () => {
    const limited = makeRecallHandler(storeRef, { maxTotalBytes: 10 });
    await Effect.runPromise(limited({ key: "existing", content: "hello" }));

    // 4 emojis = 16 UTF-8 bytes > 10 (even though .length is 8)
    const r = (await Effect.runPromise(limited({ key: "too-big", content: "🔥🔥🔥🔥" }))) as any;
    expect(r.saved).toBe(false);
    expect(r.key).toBe("too-big");
    expect(typeof r.error).toBe("string");
    expect(r.error).toContain("maxTotalBytes");

    const store = await Effect.runPromise(Ref.get(storeRef));
    expect([...store.keys()]).toEqual(["existing"]);
    expect(store.get("existing")).toBe("hello");
  });

  it("refreshes recency when updating an existing key under limits", async () => {
    const limited = makeRecallHandler(storeRef, { maxEntries: 2 });
    await Effect.runPromise(limited({ key: "k1", content: "v1" }));
    await Effect.runPromise(limited({ key: "k2", content: "v2" }));

    // Update k1 -> should not evict k2, and k1 becomes most-recent
    const rUpdate = (await Effect.runPromise(limited({ key: "k1", content: "v1-updated" }))) as any;
    expect(rUpdate.saved).toBe(true);
    expect(rUpdate.evicted).toBeUndefined();

    // Now write k3 -> k2 (now oldest) should be evicted, not k1
    const r3 = (await Effect.runPromise(limited({ key: "k3", content: "v3" }))) as any;
    expect(r3.saved).toBe(true);
    expect(r3.evicted).toEqual(["k2"]);

    const store = await Effect.runPromise(Ref.get(storeRef));
    expect([...store.keys()]).toEqual(["k1", "k3"]);
    expect(store.get("k1")).toBe("v1-updated");
  });

  it("evicts older keys when updating an existing key grows total bytes past maxTotalBytes", async () => {
    const limited = makeRecallHandler(storeRef, { maxTotalBytes: 10 });
    await Effect.runPromise(limited({ key: "k1", content: "1234" })); // 4
    await Effect.runPromise(limited({ key: "k2", content: "5678" })); // 8

    // Growing k1 to 8 bytes puts total at 12 > 10 -> k2 (now oldest) is evicted, k1 is kept
    const rUpdate = (await Effect.runPromise(limited({ key: "k1", content: "12345678" }))) as any;
    expect(rUpdate.saved).toBe(true);
    expect(rUpdate.evicted).toEqual(["k2"]);

    const store = await Effect.runPromise(Ref.get(storeRef));
    expect([...store.keys()]).toEqual(["k1"]);
    expect(store.get("k1")).toBe("12345678");
  });
});

describe("recall read mode", () => {
  it("returns preview by default for large entries", async () => {
    const big = "a".repeat(500);
    await Effect.runPromise(handler({ key: "data", content: big }));
    const result = await Effect.runPromise(handler({ key: "data" })) as any;
    expect(result.truncated).toBe(true);
    expect(result.preview.length).toBeLessThanOrEqual(210);
  });

  it("returns full content when full: true", async () => {
    const big = "a".repeat(500);
    await Effect.runPromise(handler({ key: "data", content: big }));
    const result = await Effect.runPromise(handler({ key: "data", full: true })) as any;
    expect(result.truncated).toBe(false);
    expect(result.content.length).toBe(500);
  });

  it("always returns full for entries below autoFullThreshold", async () => {
    await Effect.runPromise(handler({ key: "small", content: "tiny" }));
    const result = await Effect.runPromise(handler({ key: "small" })) as any;
    expect(result.truncated).toBe(false);
    expect(result.content).toBe("tiny");
  });

  it("returns found: false for missing key", async () => {
    const result = await Effect.runPromise(handler({ key: "missing" })) as any;
    expect(result.found).toBe(false);
  });

  // 2026-09-03: recall(full: true) was uncapped — a stored http-get result
  // measured live at 731K tokens for one fetched page rode out in a single
  // tool response, able to blow the model's context window in one call.
  it("caps full: true at fullReturnCapChars (default 16_000), with strict JSON pagination and query hints", async () => {
    const huge = "x".repeat(30_000);
    await Effect.runPromise(handler({ key: "huge", content: huge }));
    const result = await Effect.runPromise(handler({ key: "huge", full: true })) as any;
    expect(DEFAULT_RECALL_FULL_RETURN_CAP_CHARS).toBe(16_000);
    expect(result.truncated).toBe(true);
    expect(result.content.length).toBe(16_000);
    expect(result.cappedAt).toBe(16_000);
    expect(result.hint).toContain('recall({"key": "huge", "start": 16000, "maxChars": 16000})');
    expect(result.hint).toContain('recall({"key": "huge", "query": "<keywords>"})');
    expect(result.hint).not.toContain('recall("huge"');
  });

  it("honors a custom fullReturnCapChars from config", async () => {
    const customHandler = makeRecallHandler(storeRef, { fullReturnCapChars: 50 });
    await Effect.runPromise(customHandler({ key: "big", content: "y".repeat(10_000) }));
    const result = await Effect.runPromise(customHandler({ key: "big", full: true })) as any;
    expect(result.truncated).toBe(true);
    expect(result.content.length).toBe(50);
    expect(result.cappedAt).toBe(50);
  });

  it("does not cap full: true when content is within the cap", async () => {
    const ok = "z".repeat(15_000);
    await Effect.runPromise(handler({ key: "ok", content: ok }));
    const result = await Effect.runPromise(handler({ key: "ok", full: true })) as any;
    expect(result.truncated).toBe(false);
    expect(result.content.length).toBe(15_000);
    expect(result.cappedAt).toBeUndefined();
  });
});

describe("recall list mode", () => {
  it("returns all entries with metadata", async () => {
    await Effect.runPromise(handler({ key: "a", content: "hello" }));
    await Effect.runPromise(
      Ref.update(storeRef, (m) => new Map(m).set("_tool_result_1", "auto result")),
    );
    const result = await Effect.runPromise(handler({})) as any;
    expect(result.totalEntries).toBe(2);
    const aEntry = result.entries.find((e: any) => e.key === "a");
    expect(aEntry?.type).toBe("agent");
    const autoEntry = result.entries.find((e: any) => e.key === "_tool_result_1");
    expect(autoEntry?.type).toBe("auto");
  });
});

describe("recall search mode", () => {
  it("finds entries by keyword", async () => {
    await Effect.runPromise(handler({ key: "react", content: "TypeScript React components" }));
    await Effect.runPromise(handler({ key: "python", content: "Python data science numpy" }));
    const result = await Effect.runPromise(handler({ query: "TypeScript React" })) as any;
    expect(result.totalMatches).toBeGreaterThanOrEqual(1);
    expect(result.matches[0].key).toBe("react");
  });

  it("returns zero matches for unrelated query", async () => {
    await Effect.runPromise(handler({ key: "data", content: "apples oranges" }));
    const result = await Effect.runPromise(handler({ query: "quantum neutron" })) as any;
    expect(result.totalMatches).toBe(0);
  });

  it("supports in-entry search when key + query are provided", async () => {
    const text = [
      "alpha line",
      "beta match line",
      "gamma",
      "delta match line",
    ].join("\n");
    await Effect.runPromise(handler({ key: "notes", content: text }));
    const result = await Effect.runPromise(handler({ key: "notes", query: "match" })) as any;
    expect(result.mode).toBe("in-entry-search");
    expect(result.totalMatches).toBe(2);
    expect(result.matches[0].line).toContain("match");
  });

  // Post-v0.23.0 forensic audit Rank #1 (Domain 2D): multi-keyword in-entry
  // search previously used literal line.includes(query), returning matches: []
  // whenever query keywords spanned multiple lines.
  it("in-entry search matches multi-keyword queries spanning multiple lines and ranks by distinct matched tokens", async () => {
    const doc = [
      "# Workspace Notes",
      "Last updated: 2026-12-25",
      "Unrelated intro paragraph",
      "## Backlog",
      "Top items in the current queue: open work status review",
      "Assigned to tools-warden",
      "## Other Sections",
      "Archive of closed tickets",
      "Single hit: status only",
    ].join("\n");
    await Effect.runPromise(handler({ key: "backlog-doc", content: doc }));

    const result = (await Effect.runPromise(
      handler({
        key: "backlog-doc",
        query: "Backlog top current queue 2026-12-25 open work sections status",
      }),
    )) as any;

    expect(result.found).toBe(true);
    expect(result.mode).toBe("in-entry-search");
    expect(result.matches.length).toBeGreaterThan(0);
    expect(result.totalMatches).toBe(result.matches.length);

    // Line 4 matches 6 distinct tokens (top, current, queue, open, work, status),
    // so it must rank strictly above single-token lines like line 1 (2026-12-25) or line 8 (status).
    expect(result.matches[0].lineNumber).toBe(4);
    expect(result.matches[0].line).toBe("Top items in the current queue: open work status review");
    expect(result.matches.some((m: { lineNumber: number }) => m.lineNumber === 1)).toBe(true);
    expect(result.matches.some((m: { lineNumber: number }) => m.lineNumber === 3)).toBe(true);
    expect(result.matches.some((m: { lineNumber: number }) => m.lineNumber === 6)).toBe(true);
    // Unrelated lines do not match.
    expect(result.matches.some((m: { lineNumber: number }) => m.lineNumber === 2)).toBe(false);
    expect(result.matches.some((m: { lineNumber: number }) => m.lineNumber === 7)).toBe(false);
  });

  it("in-entry search ranks exact-phrase strictly above out-of-order AND matches and suppresses partial-only noise", async () => {
    const doc = [
      "header line",
      "queue status for open work items", // all 3 tokens, out of order (Tier 2 AND)
      "separator one",
      "only open items here", // 1 token (Tier 3 partial — suppressed when Tier 1/2 exist)
      "separator two",
      "review the open work queue today", // exact phrase (Tier 1)
      "footer line",
    ].join("\n");
    await Effect.runPromise(handler({ key: "phrase-doc", content: doc }));

    const result = (await Effect.runPromise(
      handler({ key: "phrase-doc", query: "open work queue" }),
    )) as any;

    expect(result.mode).toBe("in-entry-search");
    expect(result.totalMatches).toBe(2);
    // Exact phrase match ranks #1, all-tokens out-of-order ranks #2; partial-only line 3 is excluded.
    expect(result.matches.map((m: { lineNumber: number }) => m.lineNumber)).toEqual([5, 1]);
    expect(result.matches[0].line).toBe("review the open work queue today");
    expect(result.matches[0].exactPhrase).toBe(true);
    expect(result.matches[1].exactPhrase).toBeUndefined();
  });

  it("in-entry search includes deduplicated +/-1 line context without inflating totalMatches", async () => {
    const doc = [
      "line 0: before first",
      "line 1: alpha target",
      "line 2: shared middle",
      "line 3: beta target",
      "line 4: after second",
      "line 5: filler",
      "line 6: adjacent match A target",
      "line 7: adjacent match B target",
      "line 8: after adjacent",
    ].join("\n");
    await Effect.runPromise(handler({ key: "ctx-doc", content: doc }));

    const result = (await Effect.runPromise(
      handler({ key: "ctx-doc", query: "target" }),
    )) as any;

    expect(result.totalMatches).toBe(4);
    expect(result.matches.map((m: { lineNumber: number }) => m.lineNumber)).toEqual([1, 3, 6, 7]);

    // First match (line 1) gets both line 0 and line 2 as +/-1 context.
    expect(result.matches[0].context).toEqual([
      { lineNumber: 0, line: "line 0: before first" },
      { lineNumber: 2, line: "line 2: shared middle" },
    ]);
    // Second match (line 3) does NOT duplicate shared line 2, only adds line 4.
    expect(result.matches[1].context).toEqual([
      { lineNumber: 4, line: "line 4: after second" },
    ]);
    // Adjacent matches (lines 6 & 7) do not include each other as context.
    expect(result.matches[2].context).toEqual([
      { lineNumber: 5, line: "line 5: filler" },
    ]);
    expect(result.matches[3].context).toEqual([
      { lineNumber: 8, line: "line 8: after adjacent" },
    ]);

    // Global deduplication invariant: every emitted line number appears at most once.
    const emittedLineNumbers: number[] = [];
    for (const m of result.matches) {
      emittedLineNumbers.push(m.lineNumber);
      for (const c of m.context ?? []) {
        emittedLineNumbers.push(c.lineNumber);
      }
    }
    expect(new Set(emittedLineNumbers).size).toBe(emittedLineNumbers.length);
  });

  it("in-entry search and cross-entry search handle empty, whitespace, 2-char, and numeric queries cleanly", async () => {
    const doc = [
      "Milestone R1 shipped",
      "Issue 42 resolved in TS",
      "Plain filler row",
    ].join("\n");
    await Effect.runPromise(handler({ key: "short-doc", content: doc }));

    // Empty / whitespace queries return empty matches cleanly.
    const emptyRes = (await Effect.runPromise(handler({ key: "short-doc", query: "   " }))) as any;
    expect(emptyRes.found).toBe(true);
    expect(emptyRes.mode).toBe("in-entry-search");
    expect(emptyRes.matches).toEqual([]);
    expect(emptyRes.totalMatches).toBe(0);

    // Meaningful 2-char and numeric tokens match in-entry and cross-entry.
    const numRes = (await Effect.runPromise(handler({ key: "short-doc", query: "R1 42 TS" }))) as any;
    expect(numRes.totalMatches).toBe(2);
    expect(numRes.matches[0].lineNumber).toBe(1); // matches both "42" and "ts"
    expect(numRes.matches[1].lineNumber).toBe(0); // matches "r1"

    const crossRes = (await Effect.runPromise(handler({ query: "R1 42" }))) as any;
    expect(crossRes.totalMatches).toBe(1);
    expect(crossRes.matches[0].key).toBe("short-doc");

    // All-short/stopword query falls back cleanly instead of returning empty.
    const fallbackRes = (await Effect.runPromise(handler({ key: "short-doc", query: "in" }))) as any;
    expect(fallbackRes.totalMatches).toBe(2);
    expect(fallbackRes.matches.map((m: { lineNumber: number }) => m.lineNumber)).toEqual([1, 2]);

    // Multi-word query with a short stopword ("in") does not match unrelated lines containing "in" (like "Plain").
    const stopwordRes = (await Effect.runPromise(handler({ key: "short-doc", query: "in Milestone" }))) as any;
    expect(stopwordRes.totalMatches).toBe(1);
    expect(stopwordRes.matches[0].lineNumber).toBe(0);
  });
});

describe("recall segmented retrieval", () => {
  it("supports char-range retrieval with nextStart", async () => {
    const big = "x".repeat(300);
    await Effect.runPromise(handler({ key: "blob", content: big }));
    const result = await Effect.runPromise(
      handler({ key: "blob", start: 50, maxChars: 80 }),
    ) as any;
    expect(result.mode).toBe("chars");
    expect(result.content.length).toBe(80);
    expect(result.start).toBe(50);
    expect(result.nextStart).toBe(130);
    expect(result.hasMore).toBe(true);
  });

  it("supports line-range retrieval", async () => {
    const lines = Array.from({ length: 120 }, (_, i) => `line-${i}`);
    await Effect.runPromise(handler({ key: "log", content: lines.join("\n") }));
    const result = await Effect.runPromise(
      handler({ key: "log", lineStart: 10, lineCount: 5 }),
    ) as any;
    expect(result.mode).toBe("lines");
    expect(result.content).toContain("line-10");
    expect(result.content).toContain("line-14");
    expect(result.totalLines).toBe(120);
    expect(result.nextLineStart).toBe(15);
  });

  it("supports JSON array slicing", async () => {
    const arr = Array.from({ length: 30 }, (_, i) => ({ id: i }));
    await Effect.runPromise(handler({ key: "arr", content: JSON.stringify(arr) }));
    const result = await Effect.runPromise(
      handler({ key: "arr", arrayStart: 5, arrayCount: 4 }),
    ) as any;
    expect(result.mode).toBe("array");
    expect(result.items.length).toBe(4);
    expect(result.items[0].id).toBe(5);
    expect(result.items[3].id).toBe(8);
    expect(result.totalItems).toBe(30);
    expect(result.nextArrayStart).toBe(9);
  });
});

describe("recall key alias healing", () => {
  const validateThenRun = (args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.flatMap(validateToolInput(recallTool, args), (validated) => handler(validated)),
    ) as Promise<any>;
  const validateThenFail = (args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.flip(Effect.flatMap(validateToolInput(recallTool, args), (validated) => handler(validated))),
    ) as Promise<{ _tag: string; message: string }>;

  beforeEach(() =>
    Effect.runSync(
      Ref.set(storeRef, new Map([["_tool_result_1", "alpha beta gamma"], ["res_deadbeef", "hex stored payload"]])),
    ),
  );

  it("keeps recallTool.parameters at exactly 12 parameters (no alias params advertised)", () => {
    expect(recallTool.parameters.length).toBe(12);
    for (const alias of RECALL_KEY_ALIASES) {
      expect(recallTool.parameters.some((p) => p.name === alias)).toBe(false);
    }
  });

  it("heals all 6 closed key aliases through validateToolInput + handler (with and without other params)", async () => {
    expect(RECALL_KEY_ALIASES).toEqual(["result_ref", "ref", "id", "name", "entry", "entry_key"]);
    for (const alias of RECALL_KEY_ALIASES) {
      const withFull = await validateThenRun({ [alias]: "_tool_result_1", full: true });
      expect(withFull.key).toBe("_tool_result_1");
      expect(withFull.content).toBe("alpha beta gamma");

      const alone = await validateThenRun({ [alias]: "_tool_result_1" });
      expect(alone.key).toBe("_tool_result_1");
      expect(alone.content).toBe("alpha beta gamma");
    }
  });

  it("heals all 6 closed key aliases in direct handler calls bypassing validateToolInput", async () => {
    for (const alias of RECALL_KEY_ALIASES) {
      const res = (await Effect.runPromise(handler({ [alias]: "res_deadbeef", full: true }))) as any;
      expect(res.key).toBe("res_deadbeef");
      expect(res.content).toBe("hex stored payload");
    }
  });

  it("canonical key wins over alias and healRecallArgs does not mutate input", () => {
    const raw: Record<string, unknown> = { result_ref: "_tool_result_1", full: true };
    const healed = healRecallArgs(raw);
    expect(healed).toEqual({ key: "_tool_result_1", full: true });
    expect("result_ref" in healed).toBe(false);
    expect(raw).toEqual({ result_ref: "_tool_result_1", full: true });

    const both = healRecallArgs({ key: "res_deadbeef", result_ref: "_tool_result_1" });
    expect(both.key).toBe("res_deadbeef");
  });

  it("rejects non-alias unknown keys like _tool_result_6 or bogus_key", async () => {
    const e1 = await validateThenFail({ _tool_result_6: "full: true" });
    expect(e1._tag).toBe("ToolValidationError");
    const e2 = await validateThenFail({ bogus_key: "_tool_result_1" });
    expect(e2._tag).toBe("ToolValidationError");
  });
});

describe("recall content-as-key healing vs malformed write error", () => {
  const validateThenRun = (args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.flatMap(validateToolInput(recallTool, args), (validated) => handler(validated)),
    ) as Promise<any>;
  const validateThenFail = (args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.flip(Effect.flatMap(validateToolInput(recallTool, args), (validated) => handler(validated))),
    ) as Promise<{ _tag: string; message: string }>;

  beforeEach(() =>
    Effect.runSync(
      Ref.set(
        storeRef,
        new Map([
          ["_tool_result_3", "line0\nline1 match\nline2"],
          ["res_01ab23cd", JSON.stringify(["a", "b", "c"])],
          ["my-saved-note", "0123456789abcdefghij"],
        ]),
      ),
    ),
  );

  it("heals content-as-key to READ when key is omitted, read flags are present, and content is a stored key or ref", async () => {
    const byFull = await validateThenRun({ content: "_tool_result_3", full: true });
    expect(byFull.key).toBe("_tool_result_3");
    expect(byFull.content).toBe("line0\nline1 match\nline2");

    const byQuery = await validateThenRun({ content: "_tool_result_3", query: "match" });
    expect(byQuery.mode).toBe("in-entry-search");
    expect(byQuery.key).toBe("_tool_result_3");
    expect(byQuery.totalMatches).toBe(1);

    const byStoredName = await validateThenRun({ content: "my-saved-note", start: 5, maxChars: 5 });
    expect(byStoredName.mode).toBe("chars");
    expect(byStoredName.content).toBe("56789");

    const byArray = await validateThenRun({ content: "res_01ab23cd", arrayStart: 1, arrayCount: 2 });
    expect(byArray.mode).toBe("array");
    expect(byArray.items).toEqual(["b", "c"]);

    // Matches RECALL_REF_PATTERN even when not yet in store -> clean found: false rather than write error.
    expect(RECALL_REF_PATTERN.test("_tool_result_99")).toBe(true);
    expect(RECALL_REF_PATTERN.test("res_cafe0123")).toBe(true);
    expect(RECALL_REF_PATTERN.test("plain-text")).toBe(false);
    const missingRef = await validateThenRun({ content: "res_cafe0123", full: true });
    expect(missingRef).toEqual({ found: false, key: "res_cafe0123" });
  });

  it("preserves valid-JSON write error when content is sent without read flags or does not match a stored key/ref", async () => {
    const noReadFlag = await validateThenFail({ content: "_tool_result_3" });
    expect(noReadFlag._tag).toBe("ToolExecutionError");
    expect(noReadFlag.message).toContain('recall({"key": "<name>", "content": "<text>"})');

    const arbitraryWithFull = await validateThenFail({ content: "unsaved draft notes", full: true });
    expect(arbitraryWithFull._tag).toBe("ToolExecutionError");
    expect(arbitraryWithFull.message).toContain('recall({"key": "<name>", "content": "<text>"})');
  });
});

describe("recall bounded caps and strict JSON pagination hints", () => {
  const extractRecallJsonArgs = (hint: string): Array<Record<string, unknown>> => {
    const matches = [...hint.matchAll(/recall\((\{[^)]+\})\)/g)];
    return matches.map((m) => JSON.parse(m[1]!) as Record<string, unknown>);
  };

  it("caps start + maxChars reads at DEFAULT_RECALL_FULL_RETURN_CAP_CHARS (16000) and emits valid JSON hints", async () => {
    const huge = "a".repeat(40_000);
    await Effect.runPromise(handler({ key: "big_doc", content: huge }));

    const result = (await Effect.runPromise(
      handler({ key: "big_doc", start: 0, maxChars: 140_000 }),
    )) as any;

    expect(result.mode).toBe("chars");
    expect(result.content.length).toBe(16_000);
    expect(result.maxChars).toBe(16_000);
    expect(result.nextStart).toBe(16_000);
    expect(result.hasMore).toBe(true);
    expect(typeof result.hint).toBe("string");

    const parsedCalls = extractRecallJsonArgs(result.hint);
    expect(parsedCalls).toContainEqual({ key: "big_doc", start: 16_000, maxChars: 16_000 });
    expect(parsedCalls).toContainEqual({ key: "big_doc", query: "<keywords>" });
  });

  it("omits pagination hint in start + maxChars mode when hasMore is false", async () => {
    await Effect.runPromise(handler({ key: "short_doc", content: "hello world" }));
    const result = (await Effect.runPromise(
      handler({ key: "short_doc", start: 0, maxChars: 100 }),
    )) as any;
    expect(result.hasMore).toBe(false);
    expect(result.hint).toBeUndefined();
  });

  it("honors custom fullReturnCapChars in start + maxChars mode", async () => {
    const capped = makeRecallHandler(storeRef, { fullReturnCapChars: 250 });
    await Effect.runPromise(capped({ key: "blob", content: "z".repeat(1000) }));
    const result = (await Effect.runPromise(
      capped({ key: "blob", start: 100, maxChars: 9999 }),
    )) as any;
    expect(result.content.length).toBe(250);
    expect(result.nextStart).toBe(350);
    expect(result.hasMore).toBe(true);
    const parsedCalls = extractRecallJsonArgs(result.hint);
    expect(parsedCalls).toContainEqual({ key: "blob", start: 350, maxChars: 250 });
  });

  it("emits parseable strict JSON calls in full: true cap hint", async () => {
    await Effect.runPromise(handler({ key: "giant", content: "q".repeat(25_000) }));
    const result = (await Effect.runPromise(handler({ key: "giant", full: true }))) as any;
    const parsedCalls = extractRecallJsonArgs(result.hint);
    expect(parsedCalls).toContainEqual({ key: "giant", start: 16_000, maxChars: 16_000 });
    expect(parsedCalls).toContainEqual({ key: "giant", query: "<keywords>" });
  });
});

describe("recall res_<hex> direct and tokenized query reads", () => {
  const validateThenRun = (args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.flatMap(validateToolInput(recallTool, args), (validated) => handler(validated)),
    ) as Promise<any>;

  beforeEach(() =>
    Effect.runSync(
      Ref.set(
        storeRef,
        new Map([
          [
            "res_a1b2c3d4",
            [
              "Report Header: Quarterly Metrics",
              "Region: us-west-2",
              "Latency p99 dropped to 42ms after cache tuning",
              "Throughput reached 12000 req/s",
            ].join("\n"),
          ],
        ]),
      ),
    ),
  );

  it("reads res_<hex> directly by key and via result_ref alias", async () => {
    const direct = await validateThenRun({ key: "res_a1b2c3d4", full: true });
    expect(direct.key).toBe("res_a1b2c3d4");
    expect(direct.content).toContain("Latency p99 dropped to 42ms");

    const viaAlias = await validateThenRun({ result_ref: "res_a1b2c3d4", start: 0, maxChars: 32 });
    expect(viaAlias.mode).toBe("chars");
    expect(viaAlias.content).toBe("Report Header: Quarterly Metrics");
  });

  it("supports tokenized in-entry query and cross-entry query on res_<hex> entries", async () => {
    const inEntry = await validateThenRun({ key: "res_a1b2c3d4", query: "latency cache 42ms" });
    expect(inEntry.found).toBe(true);
    expect(inEntry.mode).toBe("in-entry-search");
    expect(inEntry.totalMatches).toBe(1);
    expect(inEntry.matches[0].lineNumber).toBe(2);

    const crossEntry = await validateThenRun({ query: "Throughput 12000" });
    expect(crossEntry.totalMatches).toBe(1);
    expect(crossEntry.matches[0].key).toBe("res_a1b2c3d4");
  });
});

describe("recall overwrite protection and key+content+read-flags disambiguation (trace 01MAYP8G2HXMCAJQFG87RHWMQT)", () => {
  const validateThenRun = (args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.flatMap(validateToolInput(recallTool, args), (validated) => handler(validated)),
    ) as Promise<any>;

  const originalBody = "0123456789".repeat(3000); // 30,000 chars
  const originalHex = "line0: alpha\nline1: target needle\nline2: omega";

  beforeEach(() =>
    Effect.runSync(
      Ref.set(
        storeRef,
        new Map([
          ["_tool_result_3", originalBody],
          ["res_a1b2c3d4", originalHex],
          ["my-note", "original user note with needle"],
        ]),
      ),
    ),
  );

  it("treats key + stray content + read flags as READ without overwriting the stored entry", async () => {
    // Exact trace shape from 01MAYP8G2HXMCAJQFG87RHWMQT.jsonl
    const res = await validateThenRun({
      key: "_tool_result_3",
      content: '{"body": "",',
      full: true,
      start: 1000,
      maxChars: 55_000,
    });

    expect(res.found).toBe(true);
    expect(res.mode).toBe("chars");
    expect(res.start).toBe(1000);
    expect(res.content).toBe(originalBody.slice(1000, 1000 + DEFAULT_RECALL_FULL_RETURN_CAP_CHARS));
    expect(res.content.length).toBe(DEFAULT_RECALL_FULL_RETURN_CAP_CHARS);

    // Stored value must NOT have been overwritten by the stray content.
    const store = await Effect.runPromise(Ref.get(storeRef));
    expect(store.get("_tool_result_3")).toBe(originalBody);

    // Also works for custom keys when read flags (e.g. query) are present alongside stray content.
    const queryRes = await validateThenRun({
      key: "my-note",
      content: "accidental echo",
      query: "needle",
    });
    expect(queryRes.mode).toBe("in-entry-search");
    expect(queryRes.totalMatches).toBe(1);
    const storeAfterQuery = await Effect.runPromise(Ref.get(storeRef));
    expect(storeAfterQuery.get("my-note")).toBe("original user note with needle");
  });

  it("refuses model write overwrites to reserved _tool_result_N and res_<hex> keys without mutating storeRef", async () => {
    const r1 = await validateThenRun({
      key: "_tool_result_3",
      content: "clobbered content",
    });
    expect(r1.saved).toBe(false);
    expect(r1.key).toBe("_tool_result_3");
    expect(r1.error).toContain('recall({"key": "_tool_result_3", "full": true})');

    const r2 = await validateThenRun({
      key: "res_a1b2c3d4",
      content: "clobbered hex content",
    });
    expect(r2.saved).toBe(false);
    expect(r2.key).toBe("res_a1b2c3d4");
    expect(r2.error).toContain('recall({"key": "res_a1b2c3d4", "full": true})');

    // Original values remain untouched in storeRef.
    const store = await Effect.runPromise(Ref.get(storeRef));
    expect(store.get("_tool_result_3")).toBe(originalBody);
    expect(store.get("res_a1b2c3d4")).toBe(originalHex);

    // Writing to a custom key without read flags still succeeds normally.
    const r3 = await validateThenRun({
      key: "my-note",
      content: "updated user note",
    });
    expect(r3.saved).toBe(true);
    const storeAfter = await Effect.runPromise(Ref.get(storeRef));
    expect(storeAfter.get("my-note")).toBe("updated user note");
  });
});

describe("recall(key, query) regex, literal fallback, bounded char cap, and spilled-to-disk entries", () => {
  it("documents in-entry substring/regex line search in recallTool description and query parameter", () => {
    expect(recallTool.description).toMatch(/recall\(key,\s*query=/i);
    expect(recallTool.description).toMatch(/regex/i);
    const queryParam = recallTool.parameters.find((p) => p.name === "query");
    expect(queryParam?.description).toMatch(/with key/i);
    expect(queryParam?.description).toMatch(/regex/i);
  });

  it("supports case-insensitive regex line matching on in-memory entries", async () => {
    const ledger = [
      "INV-2026-01 | region=east | amount=100",
      "INV-2026-04 | region=west | amount=1250",
      "INV-2026-05 | region=north | amount=300",
      "inv-2026-09 | region=west | amount=850",
      "TOTAL: 2500 USD",
      "subtotal: 2100 USD",
    ].join("\n");
    await Effect.runPromise(handler({ key: "ledger", content: ledger }));

    const alt = (await Effect.runPromise(
      handler({ key: "ledger", query: "INV-2026-(04|09)" }),
    )) as {
      found: boolean;
      mode: string;
      matches: Array<{ lineNumber: number; line: string }>;
      totalMatches: number;
      truncated: boolean;
    };
    expect(alt.found).toBe(true);
    expect(alt.mode).toBe("in-entry-search");
    expect(alt.totalMatches).toBe(2);
    expect(alt.truncated).toBe(false);
    expect(alt.matches.map((m) => m.lineNumber)).toEqual([1, 3]);

    const anchored = (await Effect.runPromise(
      handler({ key: "ledger", query: "^TOTAL:\\s*\\d+" }),
    )) as {
      matches: Array<{ lineNumber: number; line: string }>;
      totalMatches: number;
      truncated: boolean;
    };
    expect(anchored.totalMatches).toBe(1);
    expect(anchored.truncated).toBe(false);
    expect(anchored.matches[0]?.lineNumber).toBe(4);
    expect(anchored.matches[0]?.line).toBe("TOTAL: 2500 USD");
  });

  it("safely falls back to literal substring matching when query is an invalid regex", async () => {
    const log = [
      "2026-12-01 INFO startup complete",
      "2026-12-01 WARN parser hit [unclosed bracket token",
      "2026-12-01 ERROR failed parsing foo(bar payload",
    ].join("\n");
    await Effect.runPromise(handler({ key: "errlog", content: log }));

    const r1 = (await Effect.runPromise(
      handler({ key: "errlog", query: "[unclosed" }),
    )) as { found: boolean; totalMatches: number; truncated: boolean; matches: Array<{ lineNumber: number }> };
    expect(r1.found).toBe(true);
    expect(r1.totalMatches).toBe(1);
    expect(r1.truncated).toBe(false);
    expect(r1.matches[0]?.lineNumber).toBe(1);

    const r2 = (await Effect.runPromise(
      handler({ key: "errlog", query: "foo(bar" }),
    )) as { found: boolean; totalMatches: number; truncated: boolean; matches: Array<{ lineNumber: number }> };
    expect(r2.found).toBe(true);
    expect(r2.totalMatches).toBe(1);
    expect(r2.truncated).toBe(false);
    expect(r2.matches[0]?.lineNumber).toBe(2);
  });

  it("returns explicit truncated: false on no-match and empty queries", async () => {
    await Effect.runPromise(handler({ key: "doc", content: "alpha\nbeta\ngamma" }));

    const noMatch = (await Effect.runPromise(
      handler({ key: "doc", query: "nonexistent-needle" }),
    )) as { found: boolean; mode: string; matches: unknown[]; totalMatches: number; truncated: boolean };
    expect(noMatch).toEqual({
      found: true,
      key: "doc",
      mode: "in-entry-search",
      query: "nonexistent-needle",
      matches: [],
      totalMatches: 0,
      truncated: false,
    });

    const empty = (await Effect.runPromise(
      handler({ key: "doc", query: "   " }),
    )) as { found: boolean; mode: string; matches: unknown[]; totalMatches: number; truncated: boolean };
    expect(empty.found).toBe(true);
    expect(empty.totalMatches).toBe(0);
    expect(empty.truncated).toBe(false);
  });

  it("bounds in-entry-search output by both line cap (50) and char cap (fullReturnCapChars)", async () => {
    // 1. Line cap: 80 matching lines -> capped at 50, totalMatches: 80, truncated: true
    const manyLines = Array.from({ length: 80 }, (_, i) => `row-${i}: needle`).join("\n");
    await Effect.runPromise(handler({ key: "many", content: manyLines }));
    const manyRes = (await Effect.runPromise(
      handler({ key: "many", query: "needle" }),
    )) as { matches: unknown[]; totalMatches: number; truncated: boolean };
    expect(manyRes.totalMatches).toBe(80);
    expect(manyRes.matches.length).toBe(50);
    expect(manyRes.truncated).toBe(true);

    // 2. Char cap: 20 matching lines of ~120 chars each under fullReturnCapChars: 350
    const longLines = Array.from({ length: 20 }, (_, i) => `record-${i}: needle ${"x".repeat(100)}`).join("\n");
    const cappedHandler = makeRecallHandler(storeRef, { fullReturnCapChars: 350 });
    await Effect.runPromise(cappedHandler({ key: "long", content: longLines }));
    const charRes = (await Effect.runPromise(
      cappedHandler({ key: "long", query: "needle" }),
    )) as {
      matches: Array<{ line: string; context?: Array<{ line: string }> }>;
      totalMatches: number;
      truncated: boolean;
    };
    expect(charRes.totalMatches).toBe(20);
    expect(charRes.truncated).toBe(true);
    expect(charRes.matches.length).toBeGreaterThanOrEqual(1);
    expect(charRes.matches.length).toBeLessThan(20);
    const totalReturnedChars = charRes.matches.reduce(
      (sum, m) => sum + m.line.length + (m.context?.reduce((c, ctx) => c + ctx.line.length, 0) ?? 0),
      0,
    );
    expect(totalReturnedChars).toBeLessThanOrEqual(351);

    // 3. Single oversized matching line still returns 1 truncated match rather than empty matches
    const singleHuge = `needle ${"z".repeat(1000)}`;
    await Effect.runPromise(cappedHandler({ key: "single-huge", content: singleHuge }));
    const hugeRes = (await Effect.runPromise(
      cappedHandler({ key: "single-huge", query: "needle" }),
    )) as { matches: Array<{ line: string }>; totalMatches: number; truncated: boolean };
    expect(hugeRes.totalMatches).toBe(1);
    expect(hugeRes.truncated).toBe(true);
    expect(hugeRes.matches.length).toBe(1);
    expect(hugeRes.matches[0]!.line.length).toBeLessThanOrEqual(351);
  });

  it("supports recall(key, query), recall(query), and recall(key) on spilled-to-disk entries", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "recall-spill-query-"));
    try {
      const spilledPayload = [
        ...Array.from({ length: 40 }, (_, i) => `ITEM-${String(i).padStart(3, "0")} | status=ok | cost=${i * 10}`),
        "ITEM-041 | status=FLAGGED | cost=9999 | code=ALPHA-77",
        ...Array.from({ length: 40 }, (_, i) => `ITEM-${String(i + 42).padStart(3, "0")} | status=ok | cost=${i * 5}`),
        "GRAND_TOTAL: 42150 USD",
      ].join("\n");

      const rawMap = new Map<string, string>();
      const writeRes = setScratchpadBounded(rawMap, "_tool_result_1", spilledPayload, "run-spill-test", 1, tempDir);
      expect(writeRes.spilled.length).toBe(1);
      expect(rawMap.get("_tool_result_1")).toMatch(/^\[SPILLED_TO_DISK:/);

      const spilledRef = await Effect.runPromise(Ref.make(rawMap));
      const spilledHandler = makeRecallHandler(spilledRef, { spillBaseDir: tempDir });

      // Substring query on spilled entry
      const subRes = (await Effect.runPromise(
        spilledHandler({ key: "_tool_result_1", query: "flagged" }),
      )) as { found: boolean; mode: string; matches: Array<{ line: string }>; totalMatches: number; truncated: boolean };
      expect(subRes.found).toBe(true);
      expect(subRes.mode).toBe("in-entry-search");
      expect(subRes.totalMatches).toBe(1);
      expect(subRes.truncated).toBe(false);
      expect(subRes.matches[0]?.line).toContain("ALPHA-77");

      // Regex query on spilled entry
      const rxRes = (await Effect.runPromise(
        spilledHandler({ key: "_tool_result_1", query: "(ALPHA-\\d+|^GRAND_TOTAL:)" }),
      )) as { matches: Array<{ line: string }>; totalMatches: number; truncated: boolean };
      expect(rxRes.totalMatches).toBe(2);
      expect(rxRes.truncated).toBe(false);
      expect(rxRes.matches.map((m) => m.line)).toEqual([
        "ITEM-041 | status=FLAGGED | cost=9999 | code=ALPHA-77",
        "GRAND_TOTAL: 42150 USD",
      ]);

      // Backward-compatible cross-entry recall(query) on spilled entry
      const crossRes = (await Effect.runPromise(
        spilledHandler({ query: "GRAND_TOTAL 42150" }),
      )) as { totalMatches: number; matches: Array<{ key: string }> };
      expect(crossRes.totalMatches).toBe(1);
      expect(crossRes.matches[0]?.key).toBe("_tool_result_1");

      // Backward-compatible recall(key) preview on spilled entry
      const previewRes = (await Effect.runPromise(
        spilledHandler({ key: "_tool_result_1" }),
      )) as { key: string; preview: string; truncated: boolean };
      expect(previewRes.key).toBe("_tool_result_1");
      expect(previewRes.truncated).toBe(true);
      expect(previewRes.preview).toContain("ITEM-000");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("ranks JSON array lookup '\"sku\": \"SKU-0731\"' with SKU-0731 as top hit instead of SKU-0001 across 100+ items", async () => {
    const items = Array.from({ length: 800 }, (_, i) => {
      const id = String(i + 1).padStart(4, "0");
      return `  {"sku": "SKU-${id}", "name": "Widget ${id}", "stock": ${i % 50}}`;
    });
    const prettyJson = `[\n${items.join(",\n")}\n]`;
    await Effect.runPromise(handler({ key: "catalog", content: prettyJson }));

    const exactRes = (await Effect.runPromise(
      handler({ key: "catalog", query: '"sku": "SKU-0731"' }),
    )) as {
      found: boolean;
      mode: string;
      matches: Array<{ lineNumber: number; line: string; exactPhrase?: boolean }>;
      totalMatches: number;
      truncated: boolean;
      hint?: string;
    };
    expect(exactRes.found).toBe(true);
    expect(exactRes.mode).toBe("in-entry-search");
    expect(exactRes.totalMatches).toBe(1);
    expect(exactRes.truncated).toBe(false);
    expect(exactRes.hint).toBeUndefined();
    expect(exactRes.matches.length).toBe(1);
    expect(exactRes.matches[0]!.line).toContain("SKU-0731");
    expect(exactRes.matches[0]!.line).not.toContain("SKU-0001");

    // Compact JSON (no space after colon) still resolves via Tier 2 AND (sku + sku-0731), suppressing 799 sku-only lines
    const compactItems = Array.from({ length: 800 }, (_, i) => {
      const id = String(i + 1).padStart(4, "0");
      return `{"sku":"SKU-${id}","name":"Widget ${id}"}`;
    });
    await Effect.runPromise(handler({ key: "catalog-compact", content: compactItems.join("\n") }));
    const andRes = (await Effect.runPromise(
      handler({ key: "catalog-compact", query: '"sku": "SKU-0731"' }),
    )) as { matches: Array<{ line: string }>; totalMatches: number; truncated: boolean };
    expect(andRes.totalMatches).toBe(1);
    expect(andRes.truncated).toBe(false);
    expect(andRes.matches[0]!.line).toContain("SKU-0731");
  });

  it("uses IDF/rarest-token weighted partial ranking ONLY when zero exact/AND matches exist", async () => {
    // 20 common lines share "status" and "active", only 1 line has the rare token "cobalt-99".
    // Query includes an absent token "nonexistent" so Tier 1 and Tier 2 yield 0 matches -> Tier 3 IDF fallback.
    const lines = [
      ...Array.from({ length: 20 }, (_, i) => `row-${i} status active normal`),
      "row-20 cobalt-99 special",
    ];
    await Effect.runPromise(handler({ key: "idf-doc", content: lines.join("\n") }));

    const res = (await Effect.runPromise(
      handler({ key: "idf-doc", query: "status active cobalt-99 nonexistent" }),
    )) as { matches: Array<{ lineNumber: number; line: string }>; totalMatches: number; truncated: boolean };
    expect(res.totalMatches).toBe(21);
    expect(res.truncated).toBe(false);
    // "cobalt-99" (df=1) has higher IDF than "status"+"active" (df=20 each) on a 21-line doc.
    expect(res.matches[0]!.lineNumber).toBe(20);
    expect(res.matches[0]!.line).toContain("cobalt-99");
  });

  it("reports totalMatches: 50, truncated: true, and a 1-line spill-path aggregation notice when a spilled multi-match query is truncated", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "recall-spill-trunc-"));
    try {
      const payload = Array.from(
        { length: 50 },
        (_, i) => `{"sku": "SKU-${String(i + 1).padStart(4, "0")}", "category": "electronics", "price": ${100 + i}}`,
      ).join("\n");

      const rawMap = new Map<string, string>();
      const writeRes = setScratchpadBounded(rawMap, "_tool_result_2", payload, "run-agg-test", 1, tempDir);
      expect(writeRes.spilled.length).toBe(1);
      const marker = rawMap.get("_tool_result_2")!;
      const expectedSpillPath = marker.slice("[SPILLED_TO_DISK:".length, -1);

      const spilledRef = await Effect.runPromise(Ref.make(rawMap));
      const spilledHandler = makeRecallHandler(spilledRef, { spillBaseDir: tempDir });

      // Limit via lineCount: 10 on a 50-match query -> totalMatches: 50, truncated: true, spill-path hint
      const res = (await Effect.runPromise(
        spilledHandler({ key: "_tool_result_2", query: "electronics", lineCount: 10 }),
      )) as {
        found: boolean;
        mode: string;
        matches: Array<{ line: string }>;
        totalMatches: number;
        truncated: boolean;
        hint?: string;
      };
      expect(res.found).toBe(true);
      expect(res.mode).toBe("in-entry-search");
      expect(res.totalMatches).toBe(50);
      expect(res.matches.length).toBe(10);
      expect(res.truncated).toBe(true);
      expect(typeof res.hint).toBe("string");
      expect(res.hint).not.toContain("\n");
      expect(res.hint).toContain("10");
      expect(res.hint).toContain("50");
      expect(res.hint).toContain(expectedSpillPath);
      expect(res.hint).toMatch(/shell-execute|jq|grep/i);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("recall escape-tolerant fallback search (Wave 7d Fix 1)", () => {
  const catalogLines = [
    "[",
    '  {"sku": "SKU-0001", "region": "us", "price": 10},',
    '  {"sku": "SKU-0731", "region": "emea", "price": 42.5},',
    '  {"sku": "SKU-0999", "region": "apac", "price": 99}',
    "]",
  ].join("\n");

  beforeEach(() =>
    Effect.runSync(
      Ref.set(
        storeRef,
        new Map([
          ["catalog", catalogLines],
          [
            "catalog-compact",
            [
              '{"sku":"SKU-0001","region":"us","price":10}',
              '{"sku":"SKU-0731","region":"emea","price":42.5}',
            ].join("\n"),
          ],
        ]),
      ),
    ),
  );

  it("matches single-escaped and double-escaped JSON regex queries with accurate totalMatches and lineNumber", async () => {
    // Single-escaped JSON quote + \s*
    const r1 = (await Effect.runPromise(
      handler({ key: "catalog", query: 'sku\\":\\s*"SKU-0731"' }),
    )) as {
      found: boolean;
      mode: string;
      totalMatches: number;
      truncated: boolean;
      matches: Array<{ lineNumber: number; line: string }>;
    };
    expect(r1.found).toBe(true);
    expect(r1.mode).toBe("in-entry-search");
    expect(r1.totalMatches).toBe(1);
    expect(r1.truncated).toBe(false);
    expect(r1.matches[0]?.lineNumber).toBe(2);
    expect(r1.matches[0]?.line).toContain("SKU-0731");

    // Double-escaped JSON quotes and double-escaped \s* (as emitted when models double-escape in JSON args)
    const r2 = (await Effect.runPromise(
      handler({ key: "catalog", query: 'sku\\\\":\\\\s*\\\\"SKU-0731\\\\"' }),
    )) as {
      found: boolean;
      mode: string;
      totalMatches: number;
      truncated: boolean;
      matches: Array<{ lineNumber: number; line: string }>;
    };
    expect(r2.found).toBe(true);
    expect(r2.mode).toBe("in-entry-search");
    expect(r2.totalMatches).toBe(1);
    expect(r2.truncated).toBe(false);
    expect(r2.matches[0]?.lineNumber).toBe(2);
    expect(r2.matches[0]?.line).toContain("SKU-0731");

    // Escaped quotes around key and value without regex shorthands
    const r3 = (await Effect.runPromise(
      handler({ key: "catalog", query: '\\\\"sku\\\\": \\\\"SKU-0731\\\\"' }),
    )) as { totalMatches: number; matches: Array<{ lineNumber: number }> };
    expect(r3.totalMatches).toBe(1);
    expect(r3.matches[0]?.lineNumber).toBe(2);
  });

  it("handles flex-whitespace and invalid escaped regex via safe unescaped token-AND fallback", async () => {
    // \s+ fails on compact JSON {"sku":"SKU-0731"} -> flex-whitespace / token-AND recovers it
    const compact = (await Effect.runPromise(
      handler({ key: "catalog-compact", query: 'sku\\\\":\\\\s+\\\\"SKU-0731\\\\"' }),
    )) as { totalMatches: number; matches: Array<{ lineNumber: number; line: string }> };
    expect(compact.totalMatches).toBe(1);
    expect(compact.matches[0]?.lineNumber).toBe(1);
    expect(compact.matches[0]?.line).toContain("SKU-0731");

    // Unbalanced bracket inside escaped pattern -> cannot compile as regex, falls back to token-AND
    const malformed = (await Effect.runPromise(
      handler({ key: "catalog", query: '\\\\"sku\\\\":\\\\s*["SKU-0731"' }),
    )) as { totalMatches: number; matches: Array<{ lineNumber: number; line: string }> };
    expect(malformed.totalMatches).toBe(1);
    expect(malformed.matches[0]?.lineNumber).toBe(2);
    expect(malformed.matches[0]?.line).toContain("SKU-0731");

    // Nested quantifier ReDoS pattern is rejected from RegExp compilation and never hangs
    const redos = (await Effect.runPromise(
      handler({ key: "catalog", query: '\\\\"sku\\\\":\\\\s*(a+)+SKU-0731' }),
    )) as { found: boolean; mode: string; totalMatches: number };
    expect(redos.found).toBe(true);
    expect(redos.mode).toBe("in-entry-search");
  });
});

describe("recall deterministic JSON/NDJSON filter and aggregate (Wave 7d Fix 2)", () => {
  const validateThenRun = (args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.flatMap(validateToolInput(recallTool, args), (validated) => handler(validated)),
    ) as Promise<any>;

  it("keeps recallTool wire-schema length <= 1262 chars (delta <= +220 over baseline 1042)", () => {
    const wireLen = JSON.stringify({
      name: recallTool.name,
      description: recallTool.description,
      parameters: recallTool.parameters,
    }).length;
    expect(wireLen).toBeLessThanOrEqual(1262);
    expect(recallTool.parameters.some((p) => p.name === "filter")).toBe(true);
    expect(recallTool.parameters.some((p) => p.name === "aggregate")).toBe(true);
  });

  it("filters and aggregates a top-level JSON array with <=5 sampleMatches and exact reducers", async () => {
    const records = Array.from({ length: 120 }, (_, i) => ({
      sku: `SKU-${String(i + 1).padStart(4, "0")}`,
      region: i % 3 === 0 ? "EMEA" : i % 3 === 1 ? "US" : "APAC",
      price: (i + 1) * 10,
      active: i % 2 === 0,
    }));
    await Effect.runPromise(handler({ key: "catalog", content: JSON.stringify(records) }));

    // 40 EMEA records: i = 0, 3, 6, ..., 117 -> price = 10, 40, 70, ..., 1180
    // sum = 40 * (10 + 1180) / 2 = 23800, avg = 595, min = 10, max = 1180
    const res = await validateThenRun({
      key: "catalog",
      filter: "region=emea",
      aggregate: "count,sum:price,avg:price,min:price,max:price",
    });

    expect(res.found).toBe(true);
    expect(res.key).toBe("catalog");
    expect(res.mode).toBe("query");
    expect(res.matchedCount).toBe(40);
    expect(res.totalRecords).toBe(120);
    expect(res.aggregates).toEqual({
      count: 40,
      "sum:price": 23800,
      "avg:price": 595,
      "min:price": 10,
      "max:price": 1180,
    });
    expect(res.sampleMatches.length).toBe(5);
    expect(res.sampleMatches[0].sku).toBe("SKU-0001");
    expect(res.truncated).toBe(false);
  });

  it("supports wrapper objects (items/records/rows/data/entries and largest array-of-objects)", async () => {
    for (const prop of ["items", "records", "rows", "data", "entries"] as const) {
      const payload = JSON.stringify({
        meta: { page: 1 },
        tags: ["a", "b", "c", "d", "e"],
        [prop]: [
          { region: "emea", price: 100 },
          { region: "us", price: 200 },
          { region: "emea", price: 50 },
        ],
      });
      await Effect.runPromise(handler({ key: `wrap-${prop}`, content: payload }));
      const res = await validateThenRun({
        key: `wrap-${prop}`,
        filter: "region=emea",
        aggregate: "count,sum:price",
      });
      expect(res.matchedCount).toBe(2);
      expect(res.totalRecords).toBe(3);
      expect(res.aggregates).toEqual({ count: 2, "sum:price": 150 });
    }

    // Custom largest array-of-objects property (ignoring larger primitive array)
    const customPayload = JSON.stringify({
      labels: ["a", "b", "c", "d", "e", "f"],
      smallList: [{ amount: 1 }],
      transactions: [
        { region: "emea", amount: 25 },
        { region: "emea", amount: 75 },
        { region: "us", amount: 500 },
      ],
    });
    await Effect.runPromise(handler({ key: "wrap-custom", content: customPayload }));
    const customRes = await validateThenRun({
      key: "wrap-custom",
      filter: "region=emea",
      aggregate: "sum:amount",
    });
    expect(customRes.matchedCount).toBe(2);
    expect(customRes.totalRecords).toBe(3);
    expect(customRes.aggregates).toEqual({ "sum:amount": 100 });
  });

  it("supports NDJSON payloads", async () => {
    const ndjson = [
      '{"sku": "A1", "region": "emea", "price": 15.5}',
      '{"sku": "A2", "region": "us", "price": 20}',
      '{"sku": "A3", "region": "emea", "price": 24.5}',
      "",
    ].join("\n");
    await Effect.runPromise(handler({ key: "nd", content: ndjson }));

    const res = await validateThenRun({
      key: "nd",
      filter: "region=emea",
      aggregate: "count,sum:price,avg:price",
    });
    expect(res.matchedCount).toBe(2);
    expect(res.totalRecords).toBe(3);
    expect(res.aggregates).toEqual({ count: 2, "sum:price": 40, "avg:price": 20 });
    expect(res.truncated).toBe(false);
  });

  it("supports nested dotted paths and all comparison operators (=, !=, <, <=, >, >=)", async () => {
    const rows = [
      { id: 1, meta: { region: "EMEA", tier: "pro" }, stats: { score: 80 } },
      { id: 2, meta: { region: "emea", tier: "free" }, stats: { score: 90 } },
      { id: 3, meta: { region: "EMEA", tier: "pro" }, stats: { score: 50 } },
      { id: 4, meta: { region: "US", tier: "pro" }, stats: { score: 95 } },
      { id: 5, meta: { region: "emea", tier: "enterprise" }, stats: { score: 80 } },
    ];
    await Effect.runPromise(handler({ key: "nested", content: JSON.stringify(rows) }));

    const gte = await validateThenRun({
      key: "nested",
      filter: "meta.region=emea,meta.tier!=free,stats.score>=80",
      aggregate: "count,sum:stats.score,min:stats.score,max:stats.score",
    });
    expect(gte.matchedCount).toBe(2);
    expect(gte.aggregates).toEqual({
      count: 2,
      "sum:stats.score": 160,
      "min:stats.score": 80,
      "max:stats.score": 80,
    });

    const lt = await validateThenRun({
      key: "nested",
      filter: "stats.score<80",
      aggregate: "count",
    });
    expect(lt.matchedCount).toBe(1);
    expect(lt.sampleMatches[0].id).toBe(3);

    const gt = await validateThenRun({
      key: "nested",
      filter: "stats.score>80",
      aggregate: "count",
    });
    expect(gt.matchedCount).toBe(2);

    const lte = await validateThenRun({
      key: "nested",
      filter: "stats.score<=80",
      aggregate: "count",
    });
    expect(lte.matchedCount).toBe(3);
  });

  it("returns structured error listing detected availableKeys when filter or aggregate field does not exist", async () => {
    const rows = [
      { sku: "SKU-1", price: 10, meta: { region: "emea" } },
      { sku: "SKU-2", price: 20, meta: { region: "us" } },
    ];
    await Effect.runPromise(handler({ key: "keys-check", content: JSON.stringify(rows) }));

    const badFilter = await validateThenRun({
      key: "keys-check",
      filter: "country=emea",
      aggregate: "count",
    });
    expect(badFilter.found).toBe(true);
    expect(badFilter.key).toBe("keys-check");
    expect(badFilter.mode).toBe("query");
    expect(typeof badFilter.error).toBe("string");
    expect(badFilter.error).toContain("country");
    expect(badFilter.availableKeys).toEqual(expect.arrayContaining(["sku", "price", "meta.region"]));

    const badAgg = await validateThenRun({
      key: "keys-check",
      filter: "meta.region=emea",
      aggregate: "sum:revenue",
    });
    expect(badAgg.found).toBe(true);
    expect(badAgg.mode).toBe("query");
    expect(badAgg.error).toContain("revenue");
    expect(badAgg.availableKeys).toEqual(expect.arrayContaining(["sku", "price", "meta.region"]));
  });

  it("handles spilled-to-disk 135 KB+ JSON catalog with exact filter+aggregate", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "recall-spill-agg-"));
    try {
      const items = Array.from({ length: 1200 }, (_, i) => ({
        sku: `SKU-${String(i + 1).padStart(4, "0")}`,
        region: i % 4 === 0 ? "emea" : "us",
        price: 100 + (i % 10),
        description: "Catalog item description padding for realistic spilled payload size",
      }));
      const payload = JSON.stringify({ items });
      expect(payload.length).toBeGreaterThan(135_000);

      const rawMap = new Map<string, string>();
      const writeRes = setScratchpadBounded(rawMap, "_tool_result_1", payload, "run-135k", 1, tempDir);
      expect(writeRes.spilled.length).toBe(1);

      const spilledRef = await Effect.runPromise(Ref.make(rawMap));
      const spilledHandler = makeRecallHandler(spilledRef, { spillBaseDir: tempDir });

      // 300 emea items (i = 0, 4, 8, ..., 1196).
      // i % 10 cycles over {0, 4, 8, 2, 6} (60 times each), sum of one cycle = 20 -> avg price = 104, sum = 31200
      const res = (await Effect.runPromise(
        spilledHandler({ key: "_tool_result_1", filter: "region=emea", aggregate: "count,sum:price,avg:price" }),
      )) as any;

      expect(res.found).toBe(true);
      expect(res.mode).toBe("query");
      expect(res.totalRecords).toBe(1200);
      expect(res.matchedCount).toBe(300);
      expect(res.aggregates).toEqual({ count: 300, "sum:price": 31200, "avg:price": 104 });
      expect(res.sampleMatches.length).toBe(5);
      expect(res.truncated).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("treats filter/aggregate as read flags (no overwrite with stray content; hint when key omitted)", async () => {
    const payload = JSON.stringify([{ region: "emea", price: 50 }]);
    await Effect.runPromise(handler({ key: "orders", content: payload }));

    // key + stray content + filter -> READ, does not overwrite
    const readRes = await validateThenRun({
      key: "orders",
      content: "stray overwrite attempt",
      filter: "region=emea",
      aggregate: "sum:price",
    });
    expect(readRes.mode).toBe("query");
    expect(readRes.aggregates).toEqual({ "sum:price": 50 });
    const store = await Effect.runPromise(Ref.get(storeRef));
    expect(store.get("orders")).toBe(payload);

    // filter without key -> lists entries with hint naming key and filter
    const noKey = await validateThenRun({ filter: "region=emea" });
    expect(noKey.hint).toContain('"key"');
    expect(noKey.hint).toContain("filter");
    expect(noKey.totalEntries).toBe(1);
  });

  it("unwraps http-get {status, statusText, body} envelopes for array, filter, and aggregate and accepts result. field prefix", async () => {
    const records = [
      { id: 1, status: "failed", duration: 10 },
      { id: 2, status: "ok", duration: 20 },
      { id: 3, status: "failed", duration: 30 },
    ];
    const httpArrayBody = JSON.stringify({ status: 200, statusText: "OK", body: records });
    const httpStringBody = JSON.stringify({ status: 200, statusText: "OK", body: JSON.stringify({ deployments: records }) });

    await Effect.runPromise(handler({ key: "http_arr", content: httpArrayBody }));
    await Effect.runPromise(handler({ key: "http_str", content: httpStringBody }));

    // arrayStart unwraps both array and JSON-stringified wrapper bodies.
    const arrRes = (await Effect.runPromise(handler({ key: "http_arr", arrayStart: 0, arrayCount: 2 }))) as any;
    expect(arrRes.mode).toBe("array");
    expect(arrRes.error).toBeUndefined();
    expect(arrRes.totalItems).toBe(3);
    expect(arrRes.items).toHaveLength(2);

    const strArrRes = (await Effect.runPromise(handler({ key: "http_str", arrayStart: 1, arrayCount: 2 }))) as any;
    expect(strArrRes.mode).toBe("array");
    expect(strArrRes.error).toBeUndefined();
    expect(strArrRes.totalItems).toBe(3);
    expect(strArrRes.items[0].id).toBe(2);

    // filter + aggregate unwrap http-get {body} and accept stripped `result.` prefix.
    const queryRes = (await Effect.runPromise(
      handler({
        key: "http_str",
        filter: "result.status=failed",
        aggregate: "count,avg:result.duration",
      }),
    )) as any;
    expect(queryRes.mode).toBe("query");
    expect(queryRes.error).toBeUndefined();
    expect(queryRes.matchedCount).toBe(2);
    expect(queryRes.totalRecords).toBe(3);
    expect(queryRes.aggregates).toEqual({ count: 2, "avg:duration": 20 });
  });

  it("hard-caps in-entry-search single-line snippets to <= 500 chars centered around match", async () => {
    const prefix = "a".repeat(8_500);
    const needle = "NEEDLE_DEPLOY_FAILURE_42";
    const suffix = "b".repeat(8_800);
    const hugeMinifiedLine = `${prefix}${needle}${suffix}`;
    expect(hugeMinifiedLine.length).toBeGreaterThan(17_000);

    await Effect.runPromise(handler({ key: "minified_blob", content: hugeMinifiedLine }));
    const res = (await Effect.runPromise(handler({ key: "minified_blob", query: needle }))) as any;
    expect(res.mode).toBe("in-entry-search");
    expect(res.totalMatches).toBe(1);
    expect(res.truncated).toBe(true);
    expect(res.matches[0].line.length).toBeLessThanOrEqual(500);
    expect(res.matches[0].line).toContain(needle);
    expect(res.matches[0].line.startsWith("…")).toBe(true);
    expect(res.matches[0].line.endsWith("…")).toBe(true);
  });
});

describe("recall deferred-tool hint on empty store / missing key (trace 01MBABWVNW)", () => {
  it("appends a 1-line discover-tools hint when recall({ key }) misses an empty store and matches a known tool name", async () => {
    const toolAware = makeRecallHandler(storeRef, {
      knownToolNames: ["crypto-price", "web-search"],
    });
    const res = (await Effect.runPromise(toolAware({ key: "crypto-price" }))) as any;

    expect(res.found).toBe(false);
    expect(res.key).toBe("crypto-price");
    expect(typeof res.hint).toBe("string");
    expect(res.hint).not.toContain("\n");
    expect(res.hint).toContain("discover-tools");
    expect(res.hint).toContain("crypto-price");
    expect(res.hint).toContain("recall");
  });

  it("omits the hint when recall({ key }) misses on a non-matching key or when knownToolNames is unset", async () => {
    const toolAware = makeRecallHandler(storeRef, {
      knownToolNames: ["crypto-price", "web-search"],
    });
    const nonMatching = (await Effect.runPromise(toolAware({ key: "notes" }))) as any;
    expect(nonMatching).toEqual({ found: false, key: "notes" });
    expect(nonMatching.hint).toBeUndefined();

    const defaultRes = (await Effect.runPromise(handler({ key: "crypto-price" }))) as any;
    expect(defaultRes).toEqual({ found: false, key: "crypto-price" });
    expect(defaultRes.hint).toBeUndefined();
  });

  it("appends the discover-tools hint on a non-empty store when the requested key is missing and matches a known tool", async () => {
    await Effect.runPromise(handler({ key: "existing_note", content: "hello" }));
    const toolAware = makeRecallHandler(storeRef, {
      knownToolNames: ["crypto-price", "web-search"],
    });

    const res = (await Effect.runPromise(toolAware({ key: "crypto-price" }))) as any;
    expect(res.found).toBe(false);
    expect(res.key).toBe("crypto-price");
    expect(res.hint).toContain("discover-tools");
    expect(res.hint).toContain("crypto-price");
  });

  it("appends a 1-line discover-tools hint in search mode when query matches a known tool name with zero matches", async () => {
    const toolAware = makeRecallHandler(storeRef, {
      knownToolNames: ["crypto-price", "web-search"],
    });

    const matched = (await Effect.runPromise(toolAware({ query: "crypto-price" }))) as any;
    expect(matched.totalMatches).toBe(0);
    expect(matched.matches).toEqual([]);
    expect(typeof matched.hint).toBe("string");
    expect(matched.hint).not.toContain("\n");
    expect(matched.hint).toContain("discover-tools");
    expect(matched.hint).toContain("crypto-price");

    const unmatched = (await Effect.runPromise(toolAware({ query: "quarterly report" }))) as any;
    expect(unmatched.totalMatches).toBe(0);
    expect(unmatched.hint).toBeUndefined();
  });

  it("supports lazy knownToolNames getter, separator/case normalization, namespaced MCP suffixes, and ignores 'recall' itself", async () => {
    const dynamicTools = ["market/crypto-price", "recall", "discover-tools"];
    const toolAware = makeRecallHandler(storeRef, {
      knownToolNames: () => dynamicTools,
    });

    // Unprefixed tool name matches namespaced MCP tool
    const suffixHit = (await Effect.runPromise(toolAware({ key: "crypto-price" }))) as any;
    expect(suffixHit.found).toBe(false);
    expect(suffixHit.hint).toContain("discover-tools");
    expect(suffixHit.hint).toContain("market/crypto-price");

    // Case + underscore variant matches hyphenated tool name
    const variantHit = (await Effect.runPromise(toolAware({ key: "CRYPTO_PRICE" }))) as any;
    expect(variantHit.found).toBe(false);
    expect(variantHit.hint).toContain("market/crypto-price");

    // Never suggests discover-tools for 'recall' or 'discover-tools' themselves
    const selfMiss = (await Effect.runPromise(toolAware({ key: "recall" }))) as any;
    expect(selfMiss.hint).toBeUndefined();
    const discoverSelfMiss = (await Effect.runPromise(toolAware({ key: "discover-tools" }))) as any;
    expect(discoverSelfMiss.hint).toBeUndefined();
  });
});
