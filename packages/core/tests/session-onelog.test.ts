import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
  SessionEntrySchema,
  SessionEntryKindSchema,
  extractSessionEntryChain,
  type SessionEntry,
} from "../src/index.js";

const base = (entryId: string, parentEntryId: string | null, timestamp: number) => ({
  entryId,
  parentEntryId,
  sessionId: "s1",
  timestamp,
});
const turn = (id: string, parent: string | null, ts: number): SessionEntry => ({
  ...base(id, parent, ts),
  kind: "turn",
  role: "user",
  content: id,
});
const marker = (id: string, parent: string | null, ts: number, seq: number): SessionEntry => ({
  ...base(id, parent, ts),
  kind: "read_marker",
  lastReadSeq: seq,
});
const head = (id: string, parent: string | null, ts: number): SessionEntry => ({
  ...base(id, parent, ts),
  kind: "branch_head",
});
const ids = (xs: readonly SessionEntry[]) => xs.map((e) => e.entryId);

describe("One Log session entries", () => {
  test("new kinds are in the kind schema and round-trip", () => {
    expect(Schema.is(SessionEntryKindSchema)("read_marker")).toBe(true);
    expect(Schema.is(SessionEntryKindSchema)("branch_head")).toBe(true);
    for (const e of [marker("m", "a", 2, 7), head("h", null, 3)]) {
      const enc = Schema.encodeSync(SessionEntrySchema)(e);
      expect(Schema.decodeUnknownSync(SessionEntrySchema)(enc)).toEqual(e);
    }
  });

  test("read_marker rejects negative lastReadSeq", () => {
    expect(() =>
      Schema.decodeUnknownSync(SessionEntrySchema)({ ...marker("m", "a", 2, -1) }),
    ).toThrow();
  });

  test("turn optional metadata round-trips; legacy payload still decodes", () => {
    const legacy = turn("a", null, 1);
    expect(Schema.decodeUnknownSync(SessionEntrySchema)(legacy)).toEqual(legacy);
    const rich: SessionEntry = {
      ...base("b", "a", 2),
      kind: "turn",
      role: "assistant",
      content: "hi",
      provider: "anthropic",
      model: "m1",
      costUsd: 0.01,
      costKnown: true,
      context: { a: "x", n: 1, f: false },
      traceMeta: { runId: "r1" },
      toolsUsed: ["web-search", "file-read"],
    };
    const enc = Schema.encodeSync(SessionEntrySchema)(rich);
    expect(Schema.decodeUnknownSync(SessionEntrySchema)(enc)).toEqual(rich);
    expect(() =>
      Schema.decodeUnknownSync(SessionEntrySchema)({ ...rich, context: { a: { nested: 1 } } }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(SessionEntrySchema)({ ...rich, toolsUsed: [123] }),
    ).toThrow();
  });

  test("turn toolsUsed supports empty array and round-trips", () => {
    const emptyTools: SessionEntry = {
      ...base("t-empty", null, 2),
      kind: "turn",
      role: "assistant",
      content: "no tools",
      toolsUsed: [],
    };
    const enc = Schema.encodeSync(SessionEntrySchema)(emptyTools);
    expect(Schema.decodeUnknownSync(SessionEntrySchema)(enc)).toEqual(emptyTools);
  });

  test("compact_boundary optional meta round-trips and embedded-history-blob rejection still holds", () => {
    const legacyCompact: SessionEntry = {
      ...base("cb-1", "a", 10),
      kind: "compact_boundary",
      summary: "Summary of turns",
      compactedUpToEntryId: "a",
      compactedCount: 3,
    };
    expect(Schema.decodeUnknownSync(SessionEntrySchema)(legacyCompact)).toEqual(legacyCompact);

    const richCompact: SessionEntry = {
      ...base("cb-2", "cb-1", 11),
      kind: "compact_boundary",
      summary: "Summary with metadata",
      compactedUpToEntryId: "cb-1",
      compactedCount: 5,
      tokensBefore: 12000,
      tokensAfter: 1800,
      meta: {
        costUsd: 0.0042,
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        auto: true,
      },
    };
    const enc = Schema.encodeSync(SessionEntrySchema)(richCompact);
    expect(Schema.decodeUnknownSync(SessionEntrySchema)(enc)).toEqual(richCompact);

    // Rejects nested/non-primitive meta values
    expect(() =>
      Schema.decodeUnknownSync(SessionEntrySchema)({
        ...richCompact,
        meta: { nested: { bad: true } },
      }),
    ).toThrow();

    // Still rejects forbidden history-blob keys even when meta is present
    expect(() =>
      Schema.decodeUnknownSync(SessionEntrySchema)({
        ...richCompact,
        replacement_history: [{ role: "user", content: "hi" }],
      }),
    ).toThrow();

    // Still rejects embedded SessionEntry-like arrays on arbitrary keys
    expect(() =>
      Schema.decodeUnknownSync(SessionEntrySchema)({
        ...richCompact,
        extra: [turn("a", null, 1)],
      }),
    ).toThrow();
  });

  test("chain unchanged without markers; read_marker never appears", () => {
    const log = [turn("a", null, 1), turn("b", "a", 2), marker("m", "b", 3, 2)];
    expect(ids(extractSessionEntryChain(log))).toEqual(["a", "b"]);
  });

  test("branch_head rewinds to the surviving turn", () => {
    const log = [turn("a", null, 1), turn("b", "a", 2), turn("c", "b", 3), head("h", "a", 4)];
    expect(ids(extractSessionEntryChain(log))).toEqual(["a"]);
  });

  test("turns appended after a rewind extend the rewound branch; last branch_head wins", () => {
    const log = [
      turn("a", null, 1),
      turn("b", "a", 2),
      head("h1", "a", 3),
      turn("c", "a", 4),
      marker("m", "c", 5, 4),
      turn("d", "c", 6),
    ];
    expect(ids(extractSessionEntryChain(log))).toEqual(["a", "c", "d"]);
    expect(ids(extractSessionEntryChain([...log, head("h2", "c", 7)]))).toEqual(["a", "c"]);
  });

  test("branch_head with null parent resets to empty, then restarts", () => {
    const log = [turn("a", null, 1), turn("b", "a", 2), head("h", null, 3)];
    expect(extractSessionEntryChain(log)).toEqual([]);
    expect(ids(extractSessionEntryChain([...log, turn("x", null, 4), turn("y", "x", 5)]))).toEqual([
      "x",
      "y",
    ]);
  });

  test("explicit headEntryId still wins over branch_head", () => {
    const log = [turn("a", null, 1), turn("b", "a", 2), head("h", "a", 3)];
    expect(ids(extractSessionEntryChain(log, "b"))).toEqual(["a", "b"]);
  });
});
