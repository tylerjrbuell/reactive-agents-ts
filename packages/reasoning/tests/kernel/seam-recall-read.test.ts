// Run: bun test packages/reasoning/tests/kernel/seam-recall-read.test.ts --timeout 20000
//
// Cortex trace 01M7TERZAVP2RS489WEBJ3HY7H (gemini, 2048-token fallback window):
// `recall({ key: "_tool_result_1", full: true })` came back as a 324-char
// "[recall result — compressed preview]": the recall JSON was compressed like
// any tool result (R1's window-share budget was 2048 chars) and re-stored as a
// new `_tool_result_N`. The duplicate guard then replayed that preview, and the
// model issued 36 recall calls without ever seeing the content.
//
// Pinned here (attend/recall-read.ts, wired in act/tool-execution.ts):
//   - a full read that fits the remaining context returns the content in full;
//   - one that does not says so (total size, how much fits), shows the first
//     section and names the next-section call (`full: true, start: N`);
//   - `start` from the model's call reads that section; since b670bf0ca the
//     tool advertises `start`, so it also reaches the handler, and the
//     kernel's window-bounded section still replaces the handler's 200 chars;
//   - with no scratchpad entry, a handler `mode` section record is never
//     re-sliced (it would misreport "past the end"); it stands as is;
//   - a repeated identical read is replayed with the duplicate note, never
//     re-compressed or re-stored.
//
// RED-ON-CUT (measured 2026-11-19): drop the `recallRead` branch in
// `executeNativeToolCall` (tool-execution.ts): the 2048-window run cases go red
// (the read comes back as a compressed preview with a stored key), and so does
// the `start`-reaches-the-handler case (3 red). Drop the `mode` check in
// `readSource` (recall-read.ts): the sectioned-record pure case goes red.
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { EventBusLive, rootContext } from "@reactive-agents/core";
import { withRunScope } from "@reactive-agents/core/internal/run-scope";
import { makeRecallHandler, recallTool } from "@reactive-agents/tools";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import {
  conversationChars,
  isAlreadySizedRecallResponse,
  MAX_RECALL_CHUNK_CHARS,
  MIN_RECALL_SECTION_CHARS,
  RECALL_HEADROOM_SHARE,
  recallReadRequest,
  remainingContextChars,
  resolveRecallUsedChars,
  shapeRecallRead,
} from "../../src/kernel/capabilities/attend/recall-read.js";
import { EventLog } from "../../src/assembly/event-log.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { project } from "../../src/assembly/project.js";
import { resolveCapability } from "../../src/assembly/capability.js";
import { compressToolResult } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { executeNativeToolCall } from "../../src/kernel/capabilities/act/tool-execution.js";
import { allocateToolSchemas } from "../../src/kernel/capabilities/reason/tool-schema-allocator.js";
import { schemaCostFor } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";
import { currentScratchpadStore } from "@reactive-agents/tools";
import { Ref } from "effect";
import type { KernelInput, KernelRunOptions, ToolServiceInstance } from "../../src/kernel/state/kernel-state.js";

/** 1,000 numbered 30-char lines (30,000 chars): any offset names its line. */
const DOC = Array.from({ length: 1000 }, (_, i) => `L${String(i).padStart(5, "0")}: agents-report-filler-x`).join("\n");

describe("shapeRecallRead (pure)", () => {
  const store = new Map([["k", DOC]]);

  it("recallReadRequest: only a full or sectioned read of a key", () => {
    expect(recallReadRequest({ key: "k", full: true })).toEqual({ key: "k", start: 0 });
    expect(recallReadRequest({ key: "k", full: true, start: 120.7 })).toEqual({ key: "k", start: 120 });
    expect(recallReadRequest({ key: "k", start: 50 })).toEqual({ key: "k", start: 50 });
    expect(recallReadRequest({ key: "k" })).toBeUndefined(); // preview read
    expect(recallReadRequest({ key: "k", content: "x" })).toBeUndefined(); // write
    expect(recallReadRequest({ key: "k", full: true, query: "agents" })).toBeUndefined(); // in-entry search
    expect(recallReadRequest({})).toBeUndefined(); // list
  });

  it("remainingContextChars: window minus the reserved quarter minus the conversation, never negative", () => {
    expect(remainingContextChars(2048, 0)).toBe(6144);
    expect(remainingContextChars(2048, 5000)).toBe(1144);
    expect(remainingContextChars(2048, 90_000)).toBe(0);
    expect(remainingContextChars(undefined, 0)).toBe(98_304);
    expect(conversationChars([{ content: "abcd" }, { content: [{ type: "text", text: "x" }] }, null])).toBeGreaterThan(4);
    expect(conversationChars(undefined)).toBe(0);
  });

  it("fits: content <= 16KB returns full content under a one-line header; 30KB is capped at 16KB with JSON hints", () => {
    const smallStore = new Map([["small", DOC.slice(0, 4000)]]);
    const full = shapeRecallRead({ toolArgs: { key: "small", full: true }, toolResult: "{}", scratchpad: smallStore, windowTokens: 128_000 })!;
    expect(full.startsWith(`[recall "small": full content, 4000 chars]\n`)).toBe(true);
    expect(full.endsWith(DOC.slice(0, 4000))).toBe(true);

    const paged = shapeRecallRead({ toolArgs: { key: "k", full: true }, toolResult: "{}", scratchpad: store, windowTokens: 128_000 })!;
    expect(paged).toContain(`showing chars 0-${MAX_RECALL_CHUNK_CHARS} of ${DOC.length}`);
    expect(paged).toContain(`capped at ${MAX_RECALL_CHUNK_CHARS} to preserve headroom`);
    expect(paged).toContain(`recall({"key": "k", "start": ${MAX_RECALL_CHUNK_CHARS}, "maxChars": ${MAX_RECALL_CHUNK_CHARS}})`);
    expect(paged).toContain(`recall({"key": "k", "query": "<keywords>"})`);
    expect(paged.endsWith(DOC.slice(0, MAX_RECALL_CHUNK_CHARS))).toBe(true);
  });

  it("2048-token window: caps at 50% headroom share with strict JSON pagination + query hints", () => {
    const out = shapeRecallRead({ toolArgs: { key: "k", full: true }, toolResult: "{}", scratchpad: store, windowTokens: 2048, usedChars: 2144 })!;
    const expectedCap = Math.floor(4000 * RECALL_HEADROOM_SHARE);
    expect(out).toContain(`${DOC.length} chars; showing chars 0-${expectedCap} of ${DOC.length}`);
    expect(out).toContain(`(4000 chars fit in remaining context; capped at ${expectedCap} to preserve headroom)`);
    expect(out).toContain(`recall({"key": "k", "start": ${expectedCap}, "maxChars": ${expectedCap}})`);
    expect(out.endsWith(DOC.slice(0, expectedCap))).toBe(true);
    expect(out).not.toContain("compressed preview");
  });

  it("nothing fits: still a minimum section, with the true fit stated", () => {
    const out = shapeRecallRead({ toolArgs: { key: "k", full: true }, toolResult: "{}", scratchpad: store, windowTokens: 2048, usedChars: 50_000 })!;
    expect(out).toContain("0 chars fit in remaining context");
    expect(out.endsWith(DOC.slice(0, MIN_RECALL_SECTION_CHARS))).toBe(true);
  });

  it("start: reads that section; the tail that fits is labelled the rest; past the end says so", () => {
    const mid = shapeRecallRead({ toolArgs: { key: "k", full: true, start: 20_010 }, toolResult: "{}", scratchpad: store, windowTokens: 2048, usedChars: 2144 })!;
    expect(mid.endsWith(DOC.slice(20_010, 22_010))).toBe(true);
    expect(mid).toContain('"start": 22010');
    const tail = shapeRecallRead({ toolArgs: { key: "k", full: true, start: 29_500 }, toolResult: "{}", scratchpad: store, windowTokens: 2048 })!;
    expect(tail).toContain("(the rest of it)");
    expect(tail.endsWith(DOC.slice(29_500))).toBe(true);
    expect(shapeRecallRead({ toolArgs: { key: "k", start: 40_000 }, toolResult: "{}", scratchpad: store })).toContain("past the end");
  });

  it("no scratchpad entry: reads the tool result's content field; a miss leaves the tool result as is", () => {
    const toolResult = JSON.stringify({ key: "other", content: "stored note", bytes: 11, truncated: false });
    expect(shapeRecallRead({ toolArgs: { key: "other", full: true }, toolResult })).toBe(`[recall "other": full content, 11 chars]\nstored note`);
    expect(shapeRecallRead({ toolArgs: { key: "gone", full: true }, toolResult: JSON.stringify({ found: false, key: "gone" }) })).toBeUndefined();
  });

  it("no scratchpad entry, sectioned call: the handler's section record is not the whole value; the tool result stands", () => {
    // Since b670bf0ca `start` reaches the handler, which answers with a
    // previewLength (200-char) `mode: "chars"` section. Slicing that section
    // again at `start` would report "past the end" for content that exists.
    const section = JSON.stringify({ found: true, key: "other", mode: "chars", content: "x".repeat(200), totalChars: 30_000, start: 5000 });
    expect(shapeRecallRead({ toolArgs: { key: "other", full: true, start: 5000 }, toolResult: section })).toBeUndefined();
    const lines = JSON.stringify({ found: true, key: "other", mode: "lines", content: "a\nb", totalLines: 900, lineStart: 4 });
    expect(shapeRecallRead({ toolArgs: { key: "other", full: true }, toolResult: lines })).toBeUndefined();
  });
});

const SCHEMAS = [
  { name: "get_doc", description: "fetch a long report", parameters: [{ name: "id", type: "string", required: true }] },
  // The real advertised schema: carries `start`/`maxChars`/line/array params since b670bf0ca.
  { name: "recall", description: recallTool.description, parameters: recallTool.parameters },
];

/** Arguments each recall call reached the handler with, and the handler's raw result. */
const recallCalls: { args: Record<string, unknown>; result: unknown }[] = [];

const toolLayer = mockToolServiceLayer({
  execute: (req) => {
    const r = req as { toolName: string; arguments?: Record<string, unknown> };
    if (r.toolName === "recall") {
      const args = r.arguments ?? {};
      return makeRecallHandler()(args).pipe(
        Effect.tap((result) => Effect.sync(() => recallCalls.push({ args, result }))),
        Effect.map((result) => ({ success: true, result })),
        Effect.orDie,
      );
    }
    return Effect.succeed({ success: true, result: DOC });
  },
  getTool: (name: string) => Effect.succeed({ name, description: "test", parameters: [{ name: "id", type: "string", required: true }] }),
});

const input: KernelInput = {
  task: "Read the long report and summarize the last line.",
  availableToolSchemas: SCHEMAS,
  metaTools: { recall: true },
  // The trace's 2048-token fallback window.
  contextProfile: { tier: "frontier", maxTokens: 2048 },
  calibration: { observationHandling: "uses-recall" },
} as KernelInput;

const opts: KernelRunOptions = {
  maxIterations: 6,
  strategy: "reactive",
  kernelType: "react",
  taskId: "recall-read-2048",
  modelId: "gemini-flash-latest",
};

type Turn = Parameters<typeof TestLLMServiceLayer>[0][number];
const runScript = (reads: readonly Turn[]) =>
  Effect.runPromise(
    withRunScope(rootContext("recall-read-2048", "agent-recall"))(
      runPass(reactKernel, input, opts),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestLLMServiceLayer([
            { toolCall: { name: "get_doc", args: { id: "r1" } } },
            ...reads,
            { text: "The last line is L00999." },
          ]),
          toolLayer,
          EventBusLive,
        ),
      ),
    ),
  );

const recallObservations = (pass: Awaited<ReturnType<typeof runScript>>) =>
  pass.steps.filter((s) => s.type === "observation" && s.metadata?.observationResult?.toolName === "recall");

const FULL_READ: Turn = { toolCall: { name: "recall", args: { key: "_tool_result_1", full: true } } };

describe("a 2048-token window run: recall(full: true) never comes back as a compressed preview", () => {
  it("over budget: the size, the fit and a next-section call, with that section's content; not re-stored", async () => {
    const recalls = recallObservations(await runScript([FULL_READ, FULL_READ]));
    expect(recalls.length).toBe(2);
    const first = recalls[0]!.content ?? "";
    expect(first).not.toContain("compressed preview");
    expect(first).toContain(`[recall "_tool_result_1": ${DOC.length} chars; showing chars 0-`);
    expect(first).toContain(`recall({"key": "_tool_result_1", "start": `);
    expect(first).toContain("L00000: agents-report-filler-x");
    expect(recalls[0]!.metadata?.storedKey).toBeUndefined();

    // The identical repeat: replayed with the duplicate note, not re-compressed or re-stored.
    const repeat = recalls[1]!.content ?? "";
    expect(repeat).not.toContain("compressed preview");
    expect(repeat).toContain("Already fetched");
    expect(repeat).toContain(`[recall "_tool_result_1": ${DOC.length} chars; showing chars 0-`);
    expect(recalls[1]!.metadata?.storedKey).toBeUndefined();
  }, 20000);

  it("a section read: `start` from the model's call reads from there (here: the rest, through the end)", async () => {
    const recalls = recallObservations(
      await runScript([{ toolCall: { name: "recall", args: { key: "_tool_result_1", full: true, start: 30_100 } } }]),
    );
    expect(recalls.length).toBe(1);
    const section = recalls[0]!.content ?? "";
    expect(section).toContain("(the rest of it)");
    expect(section).toContain("L00999: agents-report-filler-x");
    expect(section.endsWith(DOC.slice(30_100))).toBe(true);
  }, 20000);

  it("`start` reaches the handler (advertised since b670bf0ca), and the kernel's sectioned read still wins over its 200-char section", async () => {
    recallCalls.length = 0;
    const recalls = recallObservations(
      await runScript([{ toolCall: { name: "recall", args: { key: "_tool_result_1", full: true, start: 20_010 } } }]),
    );
    // The handler saw `start` and answered with its own previewLength section.
    expect(recallCalls.length).toBe(1);
    expect(recallCalls[0]!.args.start).toBe(20_010);
    const raw = recallCalls[0]!.result as { mode?: string; content?: string };
    expect(raw.mode).toBe("chars");
    expect(raw.content?.length).toBe(200);
    // The model sees the kernel's window-bounded section from that offset, not the handler's 200 chars.
    expect(recalls.length).toBe(1);
    const section = recalls[0]!.content ?? "";
    expect(section).not.toContain("compressed preview");
    expect(section).toContain(`showing chars 20010-`);
    expect(section).toContain(DOC.slice(20_010, 20_010 + MIN_RECALL_SECTION_CHARS));
    expect(section).toContain(`recall({"key": "_tool_result_1", "start": `);
    expect(recalls[0]!.metadata?.storedKey).toBeUndefined();
  }, 20000);
});

describe("recall-spillover unification (Phase 2 trace pins)", () => {
  it("1. project() exposes spilled res_<hex> entries and synced store resolves direct read + tokenized query", async () => {
    const store = new ResultStore();
    const bigPayload = "Alpha sentinel token: quantum-flux-42.\n" + "filler line\n".repeat(400) + "Omega sentinel: nebula-99.";
    const resRef = store.put("web-search", bigPayload);
    expect(resRef.startsWith("res_")).toBe(true);

    const log = new EventLog()
      .append({ kind: "goal", text: "Find the sentinel tokens." })
      .append({ kind: "tool_called", callId: "c1", tool: "web-search", args: { q: "sentinels" } })
      .append({ kind: "tool_result", callId: "c1", ref: resRef });

    const projection = project({
      log,
      store,
      capability: resolveCapability("local", 4096, { toolResultBudgetChars: 600 }),
      persona: { system: "You are helpful." },
      tools: { schemas: [{ name: "web-search" }, { name: "recall" }] },
    });

    expect(projection.spilledRefs?.has(resRef)).toBe(true);
    expect(projection.spilledRefs?.get(resRef)).toBe(bigPayload);

    // Sync spilledRefs into currentScratchpadStore (as think.ts does) and verify recall resolves both direct read and query.
    const { direct, queryRes } = await Effect.runPromise(
      withRunScope(rootContext("res-hex-sync", "agent-res"))(
        Effect.gen(function* () {
          const spRef = yield* currentScratchpadStore;
          yield* Ref.update(spRef, (m) => {
            const next = new Map(m);
            for (const [k, v] of projection.spilledRefs ?? []) next.set(k, v);
            return next;
          });
          const handler = makeRecallHandler();
          const direct = yield* handler({ result_ref: resRef, full: true });
          const queryRes = yield* handler({ key: resRef, query: "nebula-99" });
          return { direct, queryRes };
        }),
      ),
    );
    expect((direct as { key?: string; content?: string }).key).toBe(resRef);
    expect((direct as { content?: string }).content).toContain("quantum-flux-42");
    expect((queryRes as { key?: string; totalMatches?: number }).key).toBe(resRef);
    expect((queryRes as { totalMatches?: number }).totalMatches).toBeGreaterThan(0);
  });

  it("2. projectResultsStage never re-spills bounded recall output into preview+ref res_<hex>", () => {
    const store = new ResultStore();
    const recallChunk = `[recall "_tool_result_1": 30000 chars; showing chars 0-16000]\n` + "r".repeat(16_000);
    const ref = store.put("recall", recallChunk);
    const log = new EventLog()
      .append({ kind: "goal", text: "Read the stored document." })
      .append({ kind: "tool_called", callId: "c1", tool: "recall", args: { key: "_tool_result_1", full: true } })
      .append({ kind: "tool_result", callId: "c1", ref });

    const projection = project({
      log,
      store,
      capability: resolveCapability("local", 8192, { toolResultBudgetChars: 1200 }),
      persona: { system: "You are helpful." },
      tools: { schemas: [{ name: "recall" }] },
    });

    const trTrace = projection.trace.messages.find((m) => m.role === "tool_result");
    expect(trTrace?.projection).toBe("full");
    expect(projection.spilledRefs).toBeUndefined();
    const trMsg = projection.request.messages.find((m) => m.role === "tool_result");
    expect(typeof trMsg?.content === "string" && trMsg.content).toContain("r".repeat(100));
    expect(typeof trMsg?.content === "string" && trMsg.content).not.toContain("content truncated");
  });

  it("3. heals content-as-key and key+stray-content+read-flags in recallReadRequest and shapeRecallRead", () => {
    const scratchpad = new Map([
      ["_tool_result_1", "alpha-data-12345"],
      ["_tool_result_3", "x".repeat(1500) + "TAIL_MARKER"],
    ]);

    // Trace 01MAYJJGKN93J6SSVJCXB3ZDGH: content-as-key
    expect(recallReadRequest({ content: "_tool_result_1", full: true }, scratchpad)).toEqual({
      key: "_tool_result_1",
      start: 0,
    });
    const contentAsKeyOut = shapeRecallRead({
      toolArgs: { content: "_tool_result_1", full: true },
      toolResult: "{}",
      scratchpad,
    });
    expect(contentAsKeyOut).toBe(`[recall "_tool_result_1": full content, 16 chars]\nalpha-data-12345`);

    // Trace 01MAYP8G2HXMCAJQFG87RHWMQT: key + stray content + read flags
    expect(
      recallReadRequest({ key: "_tool_result_3", content: "stray note", full: true, start: 1000 }, scratchpad),
    ).toEqual({
      key: "_tool_result_3",
      start: 1000,
    });
    const strayContentOut = shapeRecallRead({
      toolArgs: { key: "_tool_result_3", content: "stray note", full: true, start: 1000 },
      toolResult: "{}",
      scratchpad,
    });
    expect(strayContentOut).toContain("TAIL_MARKER");
  });

  it("4. heals key aliases (result_ref, ref, id, name, entry, entry_key) in recallReadRequest and shapeRecallRead", () => {
    const scratchpad = new Map([["_tool_result_1", "aliased-value-ok"]]);
    for (const alias of ["result_ref", "ref", "id", "name", "entry", "entry_key"] as const) {
      expect(recallReadRequest({ [alias]: "_tool_result_1", full: true }, scratchpad)).toEqual({
        key: "_tool_result_1",
        start: 0,
      });
      const out = shapeRecallRead({
        toolArgs: { [alias]: "_tool_result_1", full: true },
        toolResult: "{}",
        scratchpad,
      });
      expect(out).toBe(`[recall "_tool_result_1": full content, 16 chars]\naliased-value-ok`);
    }
  });

  it("5. emits strict JSON pagination + query hints and bounds 92KB reads to <=16KB preserving headroom", () => {
    const huge = "H".repeat(92_000);
    const scratchpad = new Map([["_tool_result_1", huge]]);
    const out = shapeRecallRead({
      toolArgs: { key: "_tool_result_1", full: true },
      toolResult: "{}",
      scratchpad,
      windowTokens: 64_000,
      usedChars: 20_000,
    })!;
    expect(out.length).toBeLessThanOrEqual(MAX_RECALL_CHUNK_CHARS + 400);
    const hints = [...out.matchAll(/recall\((\{[^)]+\})\)/g)];
    expect(hints.length).toBe(2);
    const nextChunk = JSON.parse(hints[0]![1]!) as { key: string; start: number; maxChars: number };
    expect(nextChunk).toEqual({ key: "_tool_result_1", start: MAX_RECALL_CHUNK_CHARS, maxChars: MAX_RECALL_CHUNK_CHARS });
    const searchHint = JSON.parse(hints[1]![1]!) as { key: string; query: string };
    expect(searchHint).toEqual({ key: "_tool_result_1", query: "<keywords>" });
  });

  it("6. preserves complete-preview trailer without redundant recall bait, keeps Turn-0 schemaBudget overrun===0", async () => {
    const items = Array.from({ length: 4 }, (_, i) => ({
      id: i + 1,
      title: `Item ${i + 1}`,
      score: 100 - i,
      extra_noise: "n".repeat(250),
    }));
    const raw = JSON.stringify(items);
    const compressed = compressToolResult(raw, "list_items", 800, 3);
    expect(compressed.continuation).toBeUndefined();
    expect(compressed.content).toContain("✓ Preview is complete (all 4 items shown — only call recall if extra raw fields are needed).");
    expect(compressed.content).not.toContain("full data is stored");

    const mockService: ToolServiceInstance = {
      execute: () => Effect.succeed({ success: true, result: raw }),
      getTool: () => Effect.succeed({ parameters: [] }),
      listTools: () => Effect.succeed([]),
    };
    const scratchpad = new Map<string, string>();
    const native = await Effect.runPromise(
      executeNativeToolCall(
        mockService,
        { id: "c1", name: "list_items", arguments: {} },
        "agent",
        "session",
        { compression: { budget: 800, previewItems: 3 }, scratchpad, exposedToolNames: new Set(["list_items", "recall"]) },
      ),
    );
    expect(native.content).toContain("[list_items result — complete preview]");
    expect(native.content).toContain("✓ Preview is complete (all 4 items shown).");
    expect(native.content).not.toContain("only call recall");
    expect(native.content).not.toContain("TRUNCATED PREVIEW");
    expect(native.content).not.toContain("preview only;");

    // Turn-0 schemaBudget overrun === 0 with real recallTool schema
    const allocation = allocateToolSchemas({
      mode: "auto",
      tools: SCHEMAS,
      pinned: new Set(["get_doc"]),
      promoted: new Set(["recall"]),
      ranked: SCHEMAS,
      budget: 2000,
      tier: "local",
      cost: schemaCostFor({ nativeFC: true }),
    });
    expect(allocation.overrun).toBe(0);
  });

  it("Fix 3: resolveRecallUsedChars uses actual projected context chars (not cumulative unmasked messages) so a 4.7KB recall entry fits in 1 read, and already-sized recall responses are never double-truncated", async () => {
    // Simulate a 30-turn run where cumulative unmasked state.messages holds 180KB,
    // while the actual projected (masked) prompt is only 12KB in a 32K-token window.
    const hugeRawMessages = Array.from({ length: 18 }, (_, i) => ({
      role: "tool_result",
      content: `raw-${i}-${"x".repeat(10_000)}`,
    }));
    const stateWithProjected = {
      messages: hugeRawMessages,
      meta: { lastProjectedContextChars: 12_000 },
    };
    expect(conversationChars(hugeRawMessages)).toBeGreaterThan(180_000);
    expect(resolveRecallUsedChars(stateWithProjected)).toBe(12_000);
    // Fallback when no projection has run yet
    expect(resolveRecallUsedChars({ messages: [{ content: "hello" }], meta: {} })).toBe(5);

    const entry4700 = "E".repeat(4700);
    const scratch = new Map([["res_abc123", entry4700]]);
    // With actual projected chars (12KB on 32K window -> ~86KB remaining), 4.7KB returns in 1 single turn
    const shaped = shapeRecallRead({
      toolArgs: { key: "res_abc123", full: true },
      toolResult: "{}",
      scratchpad: scratch,
      windowTokens: 32_768,
      usedChars: resolveRecallUsedChars(stateWithProjected),
    })!;
    expect(shaped).toContain(`[recall "res_abc123": full content, 4700 chars]`);
    expect(shaped.endsWith(entry4700)).toBe(true);

    // Already-sized recall responses (mode: "chars" with Showing chars a-b) must NOT be clipped below their reported range
    const modeCharsPayload = JSON.stringify({
      found: true,
      key: "res_abc123",
      mode: "chars",
      content: entry4700,
      totalChars: 4700,
      start: 0,
      maxChars: 4700,
      hasMore: false,
      hint: "Showing chars 0-4700 of 4700.",
    });
    expect(isAlreadySizedRecallResponse(modeCharsPayload)).toBe(true);
    expect(isAlreadySizedRecallResponse(shaped)).toBe(true);

    const recallToolMock: ToolServiceInstance = {
      execute: () => Effect.succeed({ success: true, result: JSON.parse(modeCharsPayload) }),
      getTool: () => Effect.succeed({ parameters: [] }),
      listTools: () => Effect.succeed([]),
    };
    const nativeRecall = await Effect.runPromise(
      executeNativeToolCall(
        recallToolMock,
        { id: "rc-1", name: "recall", arguments: { key: "res_abc123", start: 0, maxChars: 4700 } },
        "agent",
        "session",
        {
          compression: { budget: 1500, previewItems: 5 },
          profile: { tier: "local", toolResultMaxChars: 1500, toolResultPreviewItems: 5, toolSchemaDetail: "names-and-types", maxTokens: 32_768 },
          exposedToolNames: new Set(["recall"]),
        },
      ),
    );
    expect(nativeRecall.content).toContain(entry4700);
    expect(nativeRecall.content).not.toContain("compressed preview");
  });
});
