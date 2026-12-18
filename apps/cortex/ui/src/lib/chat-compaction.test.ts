import { describe, expect, test } from "bun:test";
import {
  COMPACTED_USER_MARKER,
  COMPACTION_SECTIONS,
  EMPTY_COMPACTION,
  compactionFinished,
  compactionFromStreamEvent,
  compactionLabel,
  compactionReset,
  compactionRows,
  compactionStarted,
  normalizeSectionHeading,
  parseCompactionSections,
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
  });
});
