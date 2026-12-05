// Run: bun test packages/diagnose/tests/attribute-surface-cache.test.ts --timeout 15000
// Cached input share split by tool-surface-change trigger, in `attribute --all`.
import { describe, it, expect, afterAll, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attributeCommand, attributeDirectories, mergeSurfaceCache, renderSurfaceCache } from "../src/commands/attribute.js";

const tmp = mkdtempSync(join(tmpdir(), "attribute-surface-cache-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const line = (o: Record<string, unknown>): string => JSON.stringify(o);
const exchange = (runId: string, seq: number, provider: string, response: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  line({
    kind: "llm-exchange", runId, iter: seq, seq, timestamp: 10 + seq, provider, model: "m", requestKind: "stream",
    systemPrompt: "s", messages: [{ role: "user", content: "t" }], toolSchemaNames: ["a"],
    response: { content: "ok", ...response }, ...extra,
  });
const header = (runId: string, provider: string) =>
  line({ kind: "run-started", runId, iter: -1, seq: 0, timestamp: 1, task: "t", model: "m", provider, config: {} });
const done = (runId: string, seq: number) =>
  line({ kind: "run-completed", runId, iter: -1, seq, timestamp: 99, status: "success", terminatedBy: "end_turn", totalTokens: 0, totalCostUsd: 0, durationMs: 1, outcome: { status: "completed", success: true, terminatedBy: "end_turn", provenance: "model-final", verdict: null, answerSatisfied: null } });

// Anthropic run carrying the new fields: one unchanged call, one discover-tools change, one unknown change.
writeFileSync(
  join(tmp, "new.jsonl"),
  [
    header("new", "anthropic"),
    exchange("new", 1, "anthropic", { tokensIn: 1000, cacheReadTokensIn: 900 }),
    exchange("new", 2, "anthropic", { tokensIn: 1000, cacheReadTokensIn: 100 }, { toolSurfaceChange: { trigger: "discover-tools", added: ["x"] } }),
    exchange("new", 3, "anthropic", { tokensIn: 1000, cacheReadTokensIn: 0 }, { toolSurfaceChange: { trigger: "unknown" } }),
    done("new", 4),
  ].join("\n") + "\n",
);
// Gemini run: absent cache count is a real 0 miss; recorded before the fields existed.
writeFileSync(
  join(tmp, "old.jsonl"),
  [header("old", "gemini"), exchange("old", 1, "gemini", { tokensIn: 1000 }), done("old", 2)].join("\n") + "\n",
);
// Ollama never reports a cache count: counted as a call, left out of the share.
writeFileSync(
  join(tmp, "ollama.jsonl"),
  [header("oll", "ollama"), exchange("oll", 1, "ollama", { tokensIn: 500 }), done("oll", 2)].join("\n") + "\n",
);

describe("attribute --all cached share by tool-surface change", () => {
  it("splits cached share by trigger, applying the Gemini absent=0 rule and skipping unreported providers", async () => {
    const cohort = await attributeDirectories([tmp]);
    const merged = mergeSurfaceCache(cohort.map((c) => c.surfaceCache));
    const by = Object.fromEntries(merged.map((b) => [b.bucket, b]));
    // none: anthropic 900/1000 + gemini 0/1000 = 900/2000; ollama counted as a call, not measured.
    expect(by.none).toMatchObject({ calls: 3, measuredCalls: 2, cachedTokens: 900, tokensIn: 2000, share: 0.45 });
    expect(by["discover-tools"]).toMatchObject({ calls: 1, cachedTokens: 100, tokensIn: 1000, share: 0.1 });
    expect(by.unknown).toMatchObject({ calls: 1, cachedTokens: 0, share: 0 });
    expect(by["mcp-load"]).toBeUndefined();
  }, 15000);

  it("a bucket with only unreported calls has share undefined and renders n/a", () => {
    const out = renderSurfaceCache([{ bucket: "none", calls: 2, measuredCalls: 0, cachedTokens: 0, tokensIn: 0, share: undefined }]);
    expect(out.join("\n")).toContain("n/a");
    expect(renderSurfaceCache([])[0]).toContain("no llm-exchange");
  }, 15000);

  it("--all prints the section and --json carries surfaceCache", async () => {
    const capture = async (json: boolean): Promise<string> => {
      const spy = spyOn(console, "log").mockImplementation(() => {});
      try {
        await attributeCommand(tmp, { all: true, json });
        return spy.mock.calls.map((c) => String(c[0])).join("\n");
      } finally {
        spy.mockRestore();
      }
    };
    expect(await capture(false)).toContain("cached share by tool-surface change");
    const parsed = JSON.parse(await capture(true)) as { surfaceCache: { bucket: string }[] };
    expect(parsed.surfaceCache.map((b) => b.bucket)).toContain("discover-tools");
  }, 15000);
});
