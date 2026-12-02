import { describe, expect, test } from "bun:test";
import { allLocalModels, mixedLocalNote, barBasis, barWidths, bucketTitle, fetchRunCostBreakdown, partialNote, purposeLabel, spendText, tokensText, type CostBucket } from "./cost-rollup.js";

const b = (key: string, costUsd: number, tokens: number, over: Partial<CostBucket> = {}): CostBucket => ({
  key, calls: 1, runs: 1, tokensIn: 0, tokensOut: 0, tokens, costUsd, costComplete: true, ...over,
});

describe("cost-rollup view model", () => {
  test("names purposes and keeps an unknown one as recorded", () => {
    expect(purposeLabel("think")).toBe("Reasoning (think)");
    expect(purposeLabel("compaction")).toBe("compaction");
    expect(bucketTitle("agent", b("a1", 0, 0, { label: "Researcher" }))).toBe("Researcher");
    expect(bucketTitle("model", b("ollama/qwen3:4b", 0, 0))).toBe("ollama/qwen3:4b");
  });

  test("a partial total reads as a lower bound with a note; a complete one does not", () => {
    expect(spendText(b("x", 0.012, 1, { costComplete: false }))).toBe("≥ $0.012");
    expect(spendText(b("x", 0, 1, { costComplete: false }))).toBe("price unknown");
    expect(partialNote({ costComplete: false })).toContain("at least");
    expect(partialNote({ costComplete: true })).toBe("");
  });

  test("a zero spend on local models reads free (local), complete or not", () => {
    expect(spendText({ costUsd: 0, costComplete: false }, true)).toBe("free (local)");
    expect(spendText({ costUsd: 0, costComplete: true }, true)).toBe("free (local)");
    expect(partialNote({ costUsd: 0, costComplete: false }, true)).toBe("");
  });

  test("allLocalModels needs every model key to name a local provider", () => {
    expect(allLocalModels([{ key: "ollama/qwen3:4b" }])).toBe(true);
    expect(allLocalModels([{ key: "ollama/qwen3:4b" }, { key: "anthropic/claude" }])).toBe(false);
    expect(allLocalModels([{ key: "qwen3" }])).toBe(false);
    expect(allLocalModels([])).toBe(false);
  });

  test("tokens show the split when known", () => {
    expect(tokensText({ tokens: 1200, tokensIn: 900, tokensOut: 300 })).toBe("1.2k (900 in, 300 out)");
    expect(tokensText({ tokens: 500, tokensIn: 0, tokensOut: 0 })).toBe("500");
  });

  test("bars size by spend, and by tokens when nothing costs anything", () => {
    const priced = [b("a", 0.04, 10), b("b", 0.01, 9000)];
    expect(barBasis(priced)).toBe("spend");
    expect(barWidths(priced).get("a")).toBe(100);
    expect(barWidths(priced).get("b")).toBe(25);
    const free = [b("a", 0, 5000), b("b", 0, 1000), b("c", 0, 0)];
    expect(barBasis(free)).toBe("tokens");
    expect(barWidths(free).get("b")).toBe(20);
    expect(barWidths(free).get("c")).toBe(0);
  });

  test("an unknown run is null, a server error throws", async () => {
    expect(await fetchRunCostBreakdown("x", async () => new Response("", { status: 404 }))).toBeNull();
    await expect(fetchRunCostBreakdown("x", async () => new Response("", { status: 500 }))).rejects.toThrow("500");
  });
});

describe("mixedLocalNote", () => {
  test("only a mixed sample on a non-model group gets the note", () => {
    const mixed = [{ key: "ollama/qwen3:4b" }, { key: "anthropic/claude" }];
    expect(mixedLocalNote(mixed, "purpose")).toContain("mixes local and hosted");
    expect(mixedLocalNote(mixed, "agent")).not.toBe("");
    expect(mixedLocalNote(mixed, "model")).toBe("");
    expect(mixedLocalNote([{ key: "ollama/qwen3:4b" }], "purpose")).toBe("");
    expect(mixedLocalNote([{ key: "anthropic/claude" }], "day")).toBe("");
  });
});
