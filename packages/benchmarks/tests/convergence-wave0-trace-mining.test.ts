/**
 * Wave 0 trace mining: synthetic-fixture pins for the chrome-frequency table.
 * The fixture is written as JSONL and loaded through `parseTrace`, so a line the
 * trace schema rejects fails the test instead of silently dropping out.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTrace } from "@reactive-agents/trace";
import { factsOf, looksLikeTrace, mine, rank, renderMarkdown, scan } from "../src/convergence-wave0-trace-mining";

const base = (runId: string, seq: number, iter = 0) => ({ runId, seq, iter, timestamp: 1_000 + seq });
const jsonl = (lines: readonly object[]): string => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";

const toolEnd = (runId: string, seq: number, toolName: string, result: string) => ({
  ...base(runId, seq),
  kind: "tool-call-end",
  toolName,
  result,
  ok: true,
});

const exchange = (runId: string, seq: number, extra: object) => ({
  ...base(runId, seq),
  kind: "llm-exchange",
  provider: "test",
  model: "m",
  requestKind: "stream",
  systemPrompt: "sys",
  messages: [],
  toolSchemaNames: [],
  purpose: "think",
  response: { content: "x", tokensIn: 1000, tokensOut: 10 },
  ...extra,
});

/** Run A: attributed exchange with standing frame + guidance + tail, a cache read, an actReminder snapshot, a nudge signal, six results (one older 500-char). */
const runA = jsonl([
  exchange("a", 0, {
    context: {
      sections: [
        { section: "standing-frame", chars: 120, tokens: 30, tokenSource: "estimate" },
        { section: "guidance", chars: 200, tokens: 50, tokenSource: "estimate" },
      ],
      harnessTail: "x".repeat(120),
    },
    response: { content: "x", tokensIn: 1000, tokensOut: 10, cacheReadTokensIn: 400, cacheCreationTokensIn: 50 },
  }),
  {
    ...base("a", 1),
    kind: "kernel-state-snapshot",
    status: "thinking",
    toolsUsed: [],
    scratchpadKeys: [],
    stepsCount: 0,
    stepsByType: {},
    outputPreview: null,
    outputLen: 0,
    messagesCount: 1,
    tokens: 0,
    cost: 0,
    llmCalls: 1,
    terminatedBy: undefined,
    pendingGuidance: { actReminder: "do the thing", loopDetected: true, requiredToolsPending: [] },
  },
  { ...base("a", 2), kind: "harness-signal-injected", signalKind: "nudge", origin: "t:1", contentPreview: "n", contentLen: 77 },
  toolEnd("a", 3, "web-search", "r".repeat(500)),
  toolEnd("a", 4, "web-search", "short"),
  toolEnd("a", 5, "web-search", "short"),
  toolEnd("a", 6, "web-search", "short"),
  toolEnd("a", 7, "web-search", "short"),
  toolEnd("a", 8, "web-search", "short"),
]);

/** Run B: legacy shape: no context attribution, no cache figure, three short results. */
const runB = jsonl([exchange("b", 0, {}), toolEnd("b", 1, "web-search", "short")]);

describe("wave 0 trace mining", () => {
  it("factsOf reads each chrome metric from an attributed trace", () => {
    const f = factsOf(parseTrace(runA));
    expect(f.attributedExchanges).toBe(1);
    expect(f.standingFrameExchanges).toBe(1);
    expect(f.standingFrameChars).toBe(120);
    expect(f.guidanceSectionChars).toBe(200);
    expect(f.harnessTailChars).toBe(120);
    expect(f.snapshotKinds["actReminder"]).toEqual({ events: 1, chars: "do the thing".length });
    expect(f.snapshotKinds["loopDetected"]).toEqual({ events: 1, chars: 0 });
    expect(f.snapshotKinds["requiredToolsPending"]).toBeUndefined();
    expect(f.signalKinds["nudge"]).toEqual({ events: 1, chars: 77 });
    expect(f.executedToolResults).toBe(6);
    expect(f.maskingEligible).toBe(true);
    expect(f.cacheReadTokens).toBe(400);
    expect(f.cacheReportingExchanges).toBe(1);
  });

  it("masking needs the large result to be OLDER than the newest four; the loose test needs five large ones", () => {
    const newest = jsonl([
      ...Array.from({ length: 5 }, (_, i) => toolEnd("c", i, "web-search", "short")),
      toolEnd("c", 9, "web-search", "r".repeat(500)),
    ]);
    const f = factsOf(parseTrace(newest));
    expect(f.executedToolResults).toBe(6);
    expect(f.maskingEligible).toBe(false);
    expect(f.looseMaskingEligible).toBe(false);
    const meta = jsonl([toolEnd("d", 0, "final-answer", "r".repeat(500)), ...Array.from({ length: 5 }, (_, i) => toolEnd("d", i + 1, "web-search", "s"))]);
    expect(factsOf(parseTrace(meta)).maskingEligible).toBe(false);
  });

  it("a trace without a field drops out of that row's denominator instead of counting as not fired", () => {
    const rows = rank([factsOf(parseTrace(runA)), factsOf(parseTrace(runB))]);
    const standing = rows.find((r) => r.metric === "standing-frame section present");
    expect(standing).toMatchObject({ applicable: 1, firing: 1, rate: 1 });
    const cache = rows.find((r) => r.metric === "cache_read tokens > 0");
    expect(cache).toMatchObject({ applicable: 1, firing: 1 });
    const masking = rows.find((r) => r.group === "observation-masking" && r.metric.startsWith("eligible"));
    expect(masking).toMatchObject({ applicable: 2, firing: 1, rate: 0.5 });
  });

  it("n/a rows sort last and say why; measurable rows sort by rate", () => {
    const rows = rank([factsOf(parseTrace(runA)), factsOf(parseTrace(runB))]);
    const last = rows[rows.length - 1]!;
    expect(last.metric).toBe("stableMessageCount vs cache_read");
    expect(last.rate).toBeUndefined();
    expect(last.note).toContain("n/a");
    const rates = rows.flatMap((r) => (r.rate === undefined ? [] : [r.rate]));
    expect(rates).toEqual([...rates].sort((a, b) => b - a));
  });

  it("looksLikeTrace tells a trace from other JSONL", () => {
    expect(looksLikeTrace(runA)).toBe(true);
    expect(looksLikeTrace('{"task":"x"}\n')).toBe(false);
    expect(looksLikeTrace("")).toBe(false);
    expect(looksLikeTrace("not json\n")).toBe(false);
  });

  describe("scan", () => {
    let dir = "";
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("counts traces by source, tolerates a missing root and a non-trace jsonl", () => {
      dir = mkdtempSync(join(tmpdir(), "w0-mining-"));
      mkdirSync(join(dir, "one", "deep"), { recursive: true });
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      writeFileSync(join(dir, "one", "a.jsonl"), runA);
      writeFileSync(join(dir, "one", "deep", "b.jsonl"), runB);
      writeFileSync(join(dir, "one", "other.jsonl"), '{"task":"x"}\n');
      writeFileSync(join(dir, "node_modules", "skip.jsonl"), runA);
      const result = mine([
        { label: "one", path: join(dir, "one") },
        { label: "absent", path: join(dir, "nope") },
      ]);
      expect(result.tracesScanned).toBe(2);
      expect(result.bySource).toEqual({ one: 2 });
      const [one, absent] = result.sources;
      expect(one).toMatchObject({ present: true, jsonlFiles: 3, traces: 2, notTrace: 1 });
      expect(absent).toMatchObject({ present: false, traces: 0 });
      expect(scan([{ label: "nm", path: join(dir, "node_modules") }]).sources[0]?.traces).toBe(1);
      const md = renderMarkdown(result);
      expect(md).toContain("| absent | no |");
      expect(md).toContain("standing-frame section present");
    });
  });
});
