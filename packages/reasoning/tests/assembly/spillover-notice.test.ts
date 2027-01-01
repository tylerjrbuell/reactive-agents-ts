// TDD test for P-2: Spilled tool-result previews prominently show the readable
// spilled file path and an explicit anti-fabrication truncation notice pointing
// to recall(key, query=...) or the spilled file path.
import { describe, expect, it, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  renderRecallHint,
  SURFACED_RECALL_REF,
  surfacedRecallRefs,
} from "../../src/assembly/ref-grammar.js";
import { spillObservation } from "../../src/assembly/observation-spill.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { project, type AssemblyInput } from "../../src/assembly/project.js";
import { EventLog } from "../../src/assembly/event-log.js";
import { resolveCapability } from "../../src/assembly/capability.js";
import { resolveHarnessConfig } from "../../src/harness-config.js";
import { executeNativeToolCall } from "../../src/kernel/capabilities/act/tool-execution.js";
import { formatCompressedPreviewFooter } from "../../src/kernel/capabilities/act/compressed-preview-footer.js";
import type { ToolServiceInstance } from "../../src/kernel/state/kernel-state.js";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "p2-spill-notice-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("P-2: spillover path + anti-fabrication notice", () => {
  it("ref-grammar supports query mode and satisfies SURFACED_RECALL_REF round-trip", () => {
    const hint = renderRecallHint("_tool_result_1", "query");
    expect(hint).toContain('"key": "_tool_result_1"');
    expect(hint).toContain('"query":');
    expect(SURFACED_RECALL_REF.test(hint)).toBe(true);
    expect(surfacedRecallRefs(hint)).toContain("_tool_result_1");
  });

  it("spillObservation shows the exact spilled file path, anti-fabrication warning, and recall(key, query)", () => {
    const base = tmp();
    const raw = Array.from({ length: 400 }, (_, i) => `row-${i}: sku=SKU-${String(i).padStart(4, "0")} qty=${i}`).join("\n");
    const out = spillObservation({
      raw,
      toolName: "file-read",
      obsSeq: 2,
      header: "[observation masked: file-read returned 12000 chars; ref _tool_result_2]",
      previewChars: 200,
      target: { runId: "run-p2", baseDir: base },
      recallKey: "_tool_result_2",
      recallCallable: true,
    });

    expect(out.spill?.path).toBe(".rax/runs/run-p2/obs/2.txt");
    expect(out.content).toContain(".rax/runs/run-p2/obs/2.txt");
    expect(out.content).toMatch(/do not guess|fabricate/i);
    expect(out.content).toContain('recall({"key": "_tool_result_2", "query":');
  });

  it("observationMaskingStage threads recall key into spillObservation when recall is offered", () => {
    const base = tmp();
    const store = new ResultStore();
    const cap = resolveCapability({ window: 200000, outputBudget: 4000, dialect: "native-fc", tier: "mid" });
    const events = [
      { kind: "goal" as const, text: "Find SKU-0731" },
      ...Array.from({ length: 4 }, (_, i) => {
        const ref = `_tool_result_${i}`;
        store.putWithRef(ref, "file-read", `row-${i} ${"x".repeat(4500)}`);
        return [
          { kind: "tool_called" as const, tool: "file-read", callId: `c${i}`, args: { path: `f${i}.json` } },
          { kind: "tool_result" as const, callId: `c${i}`, ref, shape: "string" as const },
        ];
      }).flat(),
    ];
    const input: AssemblyInput = {
      log: new EventLog(events),
      capability: cap,
      store,
      persona: { system: "P" },
      tools: { schemas: [{ name: "recall", description: "recall", parameters: [] }] },
      harness: resolveHarnessConfig({
        observationMasking: { enabled: true, cadence: "immediate", spillover: { enabled: true } },
      }),
      spillover: { runId: "run-mask", baseDir: base },
    };

    const projected = project(input);
    const firstResult = projected.request.messages.find(
      (m) => m.role === "tool_result" && typeof m.content === "string",
    );
    expect(firstResult).toBeDefined();
    const text = firstResult!.content as string;
    expect(text).toContain(".rax/runs/run-mask/obs/0.txt");
    expect(text).toMatch(/do not guess|fabricate/i);
    expect(text).toContain('recall({"key": "_tool_result_0", "query":');
  });

  it("ResultStore.preview warns against guessing/fabricating and points to recall(key, query)", () => {
    const store = new ResultStore();
    const big = Array.from({ length: 500 }, (_, i) => `{"sku":"SKU-${i}","qty":${i}}`).join("\n");
    store.putWithRef("_tool_result_1", "file-read", big, true);

    const preview = store.preview("_tool_result_1", 600, { recallCallable: true });
    expect(preview).toMatch(/do not guess|fabricate/i);
    expect(preview).not.toContain("Summarize from the sections shown above");
    expect(preview).toContain('recall({"key": "_tool_result_1", "query":');
  });

  it("executeNativeToolCall compressed preview warns against fabrication and advertises recall(key, query)", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      sku: `SKU-${String(i + 1).padStart(4, "0")}`,
      region: i % 2 === 0 ? "emea" : "amer",
      qty: i * 3,
    }));
    const rawJson = JSON.stringify(rows);
    const scratchpad = new Map<string, string>();
    const toolService: ToolServiceInstance = {
      execute: () => Effect.succeed({ success: true, result: rawJson }),
      getTool: () => Effect.fail({ _tag: "ToolNotFoundError" }),
      listTools: () => Effect.succeed([]),
    };

    const res = await Effect.runPromise(
      executeNativeToolCall(
        toolService,
        { id: "c1", name: "file-read", arguments: { path: "catalog.json" } },
        "agent-1",
        "run-p2-exec",
        {
          compression: { budget: 800, previewItems: 3, autoStore: true },
          scratchpad,
          exposedToolNames: new Set(["file-read", "file-write", "recall"]),
        },
      ),
    );

    expect(res.storedKey).toBe("_tool_result_1");
    expect(res.content).toMatch(/do not guess|fabricate/i);
    expect(res.content).toContain('recall({"key": "_tool_result_1", "query":');
    expect(res.content).toContain('TRUNCATED PREVIEW — do NOT guess missing values; full output stored under key "_tool_result_1"');
    expect(res.content).toContain("JSON dataset (200 records; keys: id, sku, region, qty).");
    expect(res.content).toContain('recall({"key": "_tool_result_1", "filter": "field=value", "aggregate": "sum:field"})');
  });

  it("spillObservation emits TRUNCATED PREVIEW banner and 1-line JSON dataset hint for >=3 record objects", () => {
    const base = tmp();
    const payload = JSON.stringify({
      records: Array.from({ length: 12 }, (_, i) => ({
        sku: `SKU-${i}`,
        region: "emea",
        qty: i + 1,
        price: 9.99,
      })),
    });
    const out = spillObservation({
      raw: payload,
      toolName: "file-read",
      obsSeq: 3,
      header: "[observation masked: file-read returned 1200 chars; ref _tool_result_3]",
      previewChars: 120,
      target: { runId: "run-json-spill", baseDir: base },
      recallKey: "_tool_result_3",
      recallCallable: true,
    });

    expect(out.content).toContain(
      'TRUNCATED PREVIEW — do NOT guess missing values; full output stored under key "_tool_result_3"',
    );
    expect(out.content).toContain("JSON dataset (12 records; keys: sku, region, qty, price).");
    expect(out.content).toContain(
      'recall({"key": "_tool_result_3", "filter": "field=value", "aggregate": "sum:field"})',
    );
  });

  it("formatCompressedPreviewFooter omits JSON dataset hint for non-JSON or <3 object arrays", () => {
    const smallJson = JSON.stringify([{ a: 1 }, { a: 2 }]);
    const footerSmall = formatCompressedPreviewFooter({
      storedKey: "_tool_result_4",
      continuation: 'recall({"key": "_tool_result_4", "start": 800})',
      recallExposed: true,
      rawContent: smallJson,
    });
    expect(footerSmall).toContain(
      'TRUNCATED PREVIEW — do NOT guess missing values; full output stored under key "_tool_result_4"',
    );
    expect(footerSmall).not.toContain("JSON dataset");

    const footerPlain = formatCompressedPreviewFooter({
      storedKey: "_tool_result_5",
      continuation: 'recall({"key": "_tool_result_5", "start": 800})',
      recallExposed: true,
      rawContent: "plain text line 1\nplain text line 2\n",
    });
    expect(footerPlain).not.toContain("JSON dataset");
  });

  it("formatCompressedPreviewFooter emits neutral spill path (no coercive recall bait) when allItemsShown is true", () => {
    const withPath = formatCompressedPreviewFooter({
      storedKey: "_tool_result_6",
      continuation: 'recall({"key": "_tool_result_6", "start": 800})',
      recallExposed: true,
      spilledPath: ".rax/runs/r1/obs/6.txt",
      allItemsShown: true,
    });
    expect(withPath).toBe("\n[Full raw output saved to .rax/runs/r1/obs/6.txt.]");
    expect(withPath).not.toContain("TRUNCATED PREVIEW");
    expect(withPath).not.toContain("recall");

    const noPath = formatCompressedPreviewFooter({
      storedKey: "_tool_result_6",
      continuation: 'recall({"key": "_tool_result_6", "start": 800})',
      recallExposed: true,
      allItemsShown: true,
    });
    expect(noPath).toBe("");
  });
});
