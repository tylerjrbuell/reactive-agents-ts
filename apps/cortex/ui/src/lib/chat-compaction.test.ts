import { describe, expect, test } from "bun:test";
import {
  COMPACTED_USER_MARKER,
  COMPACTION_SECTIONS,
  EMPTY_COMPACTION,
  compactingAnchorIndex,
  compactionFinished,
  compactionFromStreamEvent,
  compactionLabel,
  compactionReset,
  compactionRows,
  compactionStarted,
  formatCompactionTokens,
  lastRealUserIndex,
  manualCompactionBoundaryIndex,
  normalizeSectionHeading,
  parseCompactionSections,
  splitBodyAtCompaction,
} from "./chat-compaction.js";

test("marker row and the summary after it are identified", () => {
  const { markers, summaries } = compactionRows([
    { role: "user", content: COMPACTED_USER_MARKER },
    { role: "assistant", content: "summary" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "yo" },
  ]);
  expect([...markers]).toEqual([0]);
  expect([...summaries]).toEqual([1]);
});

describe("compaction at the tail", () => {
  const tail = [
    { role: "user", content: COMPACTED_USER_MARKER },
    { role: "assistant", content: "summary" },
  ];
  test("after compacting everything, marker and summary are the final rows (also after a reload)", () => {
    const { markers, summaries } = compactionRows(tail);
    expect([...markers]).toEqual([tail.length - 2]);
    expect([...summaries]).toEqual([tail.length - 1]);
    // A reload re-reads the same stored rows, so the result is identical.
    expect(compactionRows(tail.map((t) => ({ ...t })))).toEqual({ markers, summaries });
  });
  test("the active animation anchors after the last turn only while compacting", () => {
    const turns = [
      { role: "user", content: "q" },
      { role: "assistant", content: "a" },
    ];
    expect(compactingAnchorIndex(turns, true)).toBe(2);
    expect(compactingAnchorIndex(turns, false)).toBeNull();
    expect(compactingAnchorIndex([], true)).toBeNull();
  });
  test("the last real user turn skips the compaction marker", () => {
    expect(lastRealUserIndex([{ role: "user", content: "q" }, ...tail])).toBe(0);
    expect(lastRealUserIndex(tail)).toBe(-1);
    expect(lastRealUserIndex([...tail, { role: "user", content: "next" }])).toBe(2);
  });
});

describe("parseCompactionSections", () => {
  test("splits the six structured sections in order", () => {
    const md = [
      "## Goal", "Ship the importer.", "",
      "## Decisions", "None.", "",
      "## Facts & identifiers", "- port 4321", "",
      "## Files & artifacts", "None.", "",
      "## Open questions", "None.", "",
      "## Next steps", "Run the tests.",
    ].join("\n");
    const sections = parseCompactionSections(md);
    expect(sections?.map((s) => s.heading)).toEqual([
      "Goal", "Decisions", "Facts & identifiers", "Files & artifacts", "Open questions", "Next steps",
    ]);
    expect(sections?.[0]?.body).toBe("Ship the importer.");
    expect(sections?.[1]?.body).toBe("None.");
  });
  test("returns null when there are no headings (plain render)", () => {
    expect(parseCompactionSections("Just prose, no headings.")).toBeNull();
  });
  test("keeps preamble text before the first heading as a heading-less section", () => {
    const sections = parseCompactionSections("Intro line\n\n## Goal\nDo it");
    expect(sections).toEqual([
      { heading: "", body: "Intro line" },
      { heading: "Goal", body: "Do it" },
    ]);
  });
  test("reads the observed live summary: drops the empty unstructured wrapper, names the guidance-laden heading canonically", () => {
    // Stored live 2026-11-10 by the old strict server check.
    const md = [
      "## Summary (unstructured)", "",
      "## Goal", "- List octopus facts.", "",
      "## Decisions", "None.", "",
      "## Facts & identifiers (names, numbers, file paths, IDs, versions, verbatim error strings)", "- 30 facts listed", "",
      "## Files & artifacts", "None.", "",
      "## Open questions", "None.", "",
      "## Next steps", "- Summarise in one sentence.",
    ].join("\n");
    const sections = parseCompactionSections(md);
    expect(sections?.map((s) => s.heading)).toEqual([...COMPACTION_SECTIONS]);
    expect(sections?.[2]?.body).toBe("- 30 facts listed");
  });
  test("normalizes case, spacing, trailing colon and parenthetical like the server", () => {
    expect(normalizeSectionHeading("  Facts &  Identifiers (names, IDs) : ")).toBe("facts & identifiers");
    expect(parseCompactionSections("## GOAL:\nDo it")?.[0]?.heading).toBe("Goal");
    expect(parseCompactionSections("## Something else\nx")?.[0]?.heading).toBe("Something else");
  });
  test("keeps an unstructured wrapper that has text under it", () => {
    expect(parseCompactionSections("## Summary (unstructured)\n\nprose")).toEqual([{ heading: "Summary (unstructured)", body: "prose" }]);
  });
  test("ignores ### headings and headings inside code fences", () => {
    expect(parseCompactionSections("### Not a section")).toBeNull();
    const sections = parseCompactionSections("## Goal\n```\n## not a heading\n```");
    expect(sections?.map((s) => s.heading)).toEqual(["Goal"]);
    expect(sections?.[0]?.body).toBe("```\n## not a heading\n```");
  });
});

describe("compaction state transitions", () => {
  test("transitions idle -> compacting -> done -> idle", () => {
    expect(EMPTY_COMPACTION).toEqual({ phase: "idle" });
    expect(compactionFinished(EMPTY_COMPACTION)).toBe(EMPTY_COMPACTION);

    const active = compactionStarted({ count: 3, iteration: 4, reason: "recency-window overflow" });
    expect(active).toEqual({ phase: "compacting", count: 3, iteration: 4, reason: "recency-window overflow" });

    const settled = compactionFinished(active);
    expect(settled).toEqual({ phase: "done", count: 3, iteration: 4, reason: "recency-window overflow" });
    expect(compactionReset()).toEqual(EMPTY_COMPACTION);
  });

  test("compactionFromStreamEvent transitions on LedgerEntry compaction-marker then settles on response/tool/end", () => {
    const marker = {
      _tag: "LedgerEntry",
      seq: 12,
      entry: { kind: "compaction-marker", iteration: 5, droppedRefs: ["ref-1", "ref-2"], reason: "recency-window overflow" },
    };
    const otherLedger = { _tag: "LedgerEntry", seq: 13, entry: { kind: "tool-invocation", iteration: 5 } };

    // Non-compaction events leave idle untouched
    expect(compactionFromStreamEvent(EMPTY_COMPACTION, otherLedger)).toBe(EMPTY_COMPACTION);
    expect(compactionFromStreamEvent(EMPTY_COMPACTION, { _tag: "TextDelta", text: "hi" })).toBe(EMPTY_COMPACTION);

    // Compaction marker starts compacting state
    const compacting = compactionFromStreamEvent(EMPTY_COMPACTION, marker);
    expect(compacting).toEqual({ phase: "compacting", count: 2, iteration: 5, reason: "recency-window overflow" });

    // First token, tool start, usage report, or terminal event transitions compacting -> done
    expect(compactionFromStreamEvent(compacting, { _tag: "TextDelta", text: "hello" }).phase).toBe("done");
    expect(compactionFromStreamEvent(compacting, { _tag: "ToolCallStarted", toolName: "web-search", callId: "c1" }).phase).toBe("done");
    expect(compactionFromStreamEvent(compacting, { _tag: "TokenUsage", callId: "1", tokensTotal: 10, estimated: false, model: "m", provider: "p", durationMs: 1 }).phase).toBe("done");
    expect(compactionFromStreamEvent(compacting, { _tag: "StreamCompleted", output: "ok", metadata: {} }).phase).toBe("done");
    expect(compactionFromStreamEvent(compacting, { _tag: "StreamCancelled", reason: "user", iterationsCompleted: 1 }).phase).toBe("done");
    expect(compactionFromStreamEvent(compacting, { _tag: "StreamError", cause: "boom" }).phase).toBe("done");

    // A later compaction marker in the same long run re-enters compacting
    const done = compactionFromStreamEvent(compacting, { _tag: "TextDelta", text: "hello" });
    const second = compactionFromStreamEvent(done, {
      _tag: "LedgerEntry",
      seq: 40,
      entry: { kind: "compaction-marker", iteration: 9, droppedRefs: ["ref-3"] },
    });
    expect(second).toEqual({ phase: "compacting", count: 1, iteration: 9 });
  });

  test("compactionLabel produces concise copy for each phase", () => {
    expect(compactionLabel(EMPTY_COMPACTION)).toBe("");
    expect(compactionLabel(compactionStarted())).toBe("Compacting context…");
    expect(compactionLabel(compactionStarted({ count: 3 }))).toBe("Compacting context (3 items)…");
    expect(compactionLabel(compactionStarted({ count: 1 }))).toBe("Compacting context (1 item)…");
    expect(compactionLabel(compactionFinished(compactionStarted()))).toBe("Context compacted");
    expect(compactionLabel(compactionFinished(compactionStarted({ count: 2 })))).toBe("Context compacted · 2 items archived");
    expect(compactionLabel({ phase: "done", tokensBefore: 210_700, tokensAfter: 16_800, count: 4 })).toBe(
      "Context compacted · 210.7k → 16.8k tokens",
    );
    expect(compactionLabel({ phase: "done", tokensBefore: 10_000, tokensAfter: 0 })).toBe(
      "Context compacted · 10k tokens saved",
    );
    expect(compactionLabel({ phase: "done", tokensAfter: 4_500 })).toBe("Context compacted · 4.5k tokens");
  });

  test("formatCompactionTokens formats integers, k, and M cleanly", () => {
    expect(formatCompactionTokens(850)).toBe("850");
    expect(formatCompactionTokens(210_700)).toBe("210.7k");
    expect(formatCompactionTokens(16_800)).toBe("16.8k");
    expect(formatCompactionTokens(10_000)).toBe("10k");
    expect(formatCompactionTokens(1_250_000)).toBe("1.3M");
    expect(formatCompactionTokens(2_000_000)).toBe("2M");
  });

  test("compactionFromStreamEvent pairs before/after tokens from ContextPressure and TokenUsage without overwriting", () => {
    const marker = {
      _tag: "LedgerEntry",
      seq: 12,
      entry: { kind: "compaction-marker", iteration: 4, droppedRefs: ["a", "b"], reason: "overflow" },
    };
    const active = compactionFromStreamEvent(EMPTY_COMPACTION, marker, 210_700);
    expect(active).toEqual({ phase: "compacting", count: 2, iteration: 4, reason: "overflow", tokensBefore: 210_700 });

    const settled = compactionFromStreamEvent(active, { _tag: "ContextPressure", tokensUsed: 16_800 });
    expect(settled).toEqual({
      phase: "done",
      count: 2,
      iteration: 4,
      reason: "overflow",
      tokensBefore: 210_700,
      tokensAfter: 16_800,
    });

    // Later ContextPressure readings in the same turn must not overwrite the compaction delta
    expect(compactionFromStreamEvent(settled, { _tag: "ContextPressure", tokensUsed: 48_000 })).toBe(settled);

    // If TextDelta settles before TokenUsage arrives, TokenUsage.tokensIn still fills tokensAfter once
    const settledNoAfter = compactionFromStreamEvent(active, { _tag: "TextDelta", text: "ok" });
    expect(settledNoAfter.phase).toBe("done");
    expect(settledNoAfter.tokensAfter).toBeUndefined();
    const withAfter = compactionFromStreamEvent(settledNoAfter, { _tag: "TokenUsage", tokensIn: 15_200, tokensTotal: 15_400 });
    expect(withAfter.tokensAfter).toBe(15_200);
    expect(compactionFromStreamEvent(withAfter, { _tag: "TokenUsage", tokensIn: 25_000, tokensTotal: 25_200 })).toBe(withAfter);
  });

  test("splitBodyAtCompaction splits prose and tool segments around compaction.iteration", () => {
    const segs = [
      { kind: "prose" as const, key: "p1", text: "step 1", iteration: 1, step: 1 },
      { kind: "tools" as const, key: "t1", steps: [{ iterations: [2] }], calls: [{ iteration: 2 }] },
      { kind: "prose" as const, key: "p3", text: "step 3", iteration: 3, step: 3 },
      { kind: "tools" as const, key: "t4", steps: [{ iterations: [4] }], calls: [{ iteration: 4 }] },
    ];
    const split = splitBodyAtCompaction(segs, { phase: "done", iteration: 3 });
    expect(split.before.map((s) => s.key)).toEqual(["p1", "t1"]);
    expect(split.after.map((s) => s.key)).toEqual(["p3", "t4"]);

    // Without iteration or when idle, all segments stay in before
    expect(splitBodyAtCompaction(segs, { phase: "done" })).toEqual({ before: segs, after: [] });
    expect(splitBodyAtCompaction(segs, EMPTY_COMPACTION)).toEqual({ before: segs, after: [] });
  });

  test("manualCompactionBoundaryIndex anchors at the tail by default and locates kept-tail boundary for explicit keepLast", () => {
    const mk = (n: number) =>
      Array.from({ length: n }, (_, i) => [
        { role: "user", content: `q${i}` },
        { role: "assistant", content: `a${i}` },
      ]).flat();

    expect(manualCompactionBoundaryIndex(mk(4))).toBe(8); // default keepLast 0 -> tail after last message
    expect(manualCompactionBoundaryIndex(mk(1))).toBe(2); // 1 exchange -> tail
    expect(manualCompactionBoundaryIndex(mk(4), 2)).toBe(4); // explicit keepLast 2 -> boundary at index 4
    expect(manualCompactionBoundaryIndex(mk(2), 1)).toBe(2); // explicit keepLast 1 -> boundary at index 2
    expect(manualCompactionBoundaryIndex(mk(4), 0)).toBe(8); // explicit keepLast 0 -> tail
  });
});
