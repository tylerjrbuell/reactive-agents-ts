// Run: bun test packages/reasoning/tests/assembly/tool-result-headroom.test.ts --timeout 15000
//
// A tool result is cut to a preview only under context pressure.
//
// Trace 01M94N20KBZXPEPF9SWPAXRF0A (qwen, tier local, window 32768): every
// older file-read result was cut to a 1200-char preview ("overflow: 2352 chars
// > budget 1200 (window 32768, local)") while the largest prompt of the run was
// 18451 tokens, 56% of the window. The model re-read files line by line through
// code-execute and file-edit failed on text it never saw whole. The per-tier
// cap (`toolResultPreserveBudget`) is now a floor used only when the projected
// prompt would not fit the window minus the output reserve; while there is
// room, older results stay whole, newest first.
//
// The same trace showed the second half of the dead end: the preview told the
// model `recall("_tool_result_N", start: 0, …)` (a re-read of what it had
// already seen) while the recall-overflow gate hid `recall` because it matched
// the provider-role name `tool_result` against wire messages whose role is
// `tool`. A cut string result now names the call that returns the remainder,
// and the gate sees the pointer on the wire.
import { describe, it, expect } from "bun:test";
import { projectResultsStage } from "../../src/assembly/stages/project-results.js";
import { EventLog } from "../../src/assembly/event-log.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { resolveCapability } from "../../src/assembly/capability.js";
import { emptyTrace } from "../../src/assembly/trace.js";
import { resolveHarnessConfig, type ResolvedHarness } from "../../src/harness-config.js";
import { toLLMMessages } from "../../src/assembly/to-llm-messages.js";
import { filterRecallByOverflow } from "../../src/kernel/capabilities/reason/think-guards.js";
import { Effect } from "effect";
import { executeNativeToolCall } from "../../src/kernel/capabilities/act/tool-execution.js";
import type { ToolServiceInstance } from "../../src/kernel/state/kernel-state.js";

/** Code-shaped file text of exactly `n` chars (dense: ~3 chars per token). */
function sourceFile(n: number, tag: string): string {
  let s = "";
  for (let i = 0; s.length < n; i++) s += `export const ${tag}${i} = compute(${i}, "x");\n`;
  return s.slice(0, n);
}

/** Prose of exactly `n` chars (~4 chars per token). */
function prose(n: number): string {
  return "the agent reads the plan and writes the scene graph ".repeat(Math.ceil(n / 52)).slice(0, n);
}

const OLD_A = sourceFile(5947, "a"); // _tool_result_1 in the trace (5947 chars)
const OLD_B = sourceFile(2352, "b"); // _tool_result_6 in the trace (2352 chars)
const LATEST = sourceFile(497, "c");

const recallSchema = { name: "recall", description: "", parameters: [] };
const readSchema = { name: "file-read", description: "", parameters: [] };

function render(opts: {
  window: number;
  systemChars: number;
  harness?: ResolvedHarness;
  schemas?: readonly unknown[];
}) {
  const capability = resolveCapability({
    window: opts.window,
    outputBudget: 2000,
    dialect: "native-fc",
    tier: "local",
    ...(opts.harness ? { harness: opts.harness } : {}),
  });
  const store = new ResultStore();
  store.putWithRef("_tool_result_1", "file-read", OLD_A);
  store.putWithRef("_tool_result_2", "file-read", OLD_B);
  store.putWithRef("_tool_result_3", "file-read", LATEST);
  const log = new EventLog()
    .append({ kind: "goal", text: "Build a three.js scene" })
    .append({ kind: "tool_called", tool: "file-read", callId: "c1", args: { path: "src/a.ts" } })
    .append({ kind: "tool_result", callId: "c1", ref: "_tool_result_1", shape: "String" })
    .append({ kind: "tool_called", tool: "file-read", callId: "c2", args: { path: "src/b.ts" } })
    .append({ kind: "tool_result", callId: "c2", ref: "_tool_result_2", shape: "String" })
    .append({ kind: "tool_called", tool: "file-read", callId: "c3", args: { path: "src/c.ts" } })
    .append({ kind: "tool_result", callId: "c3", ref: "_tool_result_3", shape: "String" });
  const ctx = projectResultsStage({
    log,
    capability,
    store,
    ...(opts.harness ? { harness: opts.harness } : {}),
    persona: { system: "" },
    tools: { schemas: opts.schemas ?? [readSchema, recallSchema] },
    systemPrompt: prose(opts.systemChars),
    messages: [],
    toolSchemas: [],
    trace: emptyTrace(capability),
  });
  const results = ctx.messages.filter((m) => m.role === "tool_result");
  const projections = ctx.trace.messages.filter((m) => m.role === "tool_result").map((m) => m.projection);
  return { ctx, results, projections };
}

describe("tool result budget follows window headroom", () => {
  it("trace shape: window 32768, ~10k-token prompt → older 5947- and 2352-char file-reads stay whole", () => {
    const { results, projections } = render({ window: 32768, systemChars: 40_000 });
    expect(projections).toEqual(["full", "full", "full"]);
    expect(results[0]!.content).toBe(OLD_A);
    expect(results[1]!.content).toBe(OLD_B);
  });

  it("trace shape at the run's peak (~18k-token prompt) → still whole", () => {
    const { projections } = render({ window: 32768, systemChars: 72_000 });
    expect(projections).toEqual(["full", "full", "full"]);
  });

  it("prompt near the 75% headroom ceiling → the newest older result is kept whole over the oldest", () => {
    // inputBudget = 30768, 75% ceiling = 23076 tokens. ~20.8k tokens of system
    // prompt leaves ~1k tokens of headroom: enough for B's extra (~0.4k tokens
    // over its preview), not for A's (~1.6k).
    const { results, projections } = render({ window: 32768, systemChars: 83_200 });
    expect(projections).toEqual(["preview+ref", "full", "full"]);
    expect(results[0]!.content).toContain('result_ref="_tool_result_1"');
    expect(results[1]!.content).toBe(OLD_B);
  });

  it("prompt above the 75% headroom ceiling → older results stay compressed", () => {
    const { projections } = render({ window: 32768, systemChars: 113_600 });
    expect(projections).toEqual(["preview+ref", "preview+ref", "full"]);
  });

  it("small window (8000) under real pressure → older results are still cut", () => {
    const { projections } = render({ window: 8000, systemChars: 20_000 });
    expect(projections).toEqual(["preview+ref", "preview+ref", "full"]);
  });

  it("an explicit toolResultBudgetChars override wins: older results are cut even with room", () => {
    const harness = resolveHarnessConfig({ toolResultBudgetChars: 1200 });
    const { projections, ctx } = render({ window: 32768, systemChars: 40_000, harness });
    expect(projections).toEqual(["preview+ref", "preview+ref", "full"]);
    expect(ctx.trace.messages.filter((m) => m.role === "tool_result").map((m) => m.budget).slice(0, 2)).toEqual([
      1200, 1200,
    ]);
  });

  it("a result kept by headroom is marked so in the trace (the curator rationale reads it)", () => {
    const { ctx } = render({ window: 32768, systemChars: 40_000 });
    const older = ctx.trace.messages.filter((m) => m.role === "tool_result").slice(0, 2);
    expect(older.map((m) => m.headroom)).toEqual([true, true]);
  });
});

describe("a cut string result names the call that returns the rest", () => {
  it("file-read preview: recall pointer starts where the shown text ends, and the gate keeps recall on the wire", () => {
    const { results, ctx } = render({ window: 8000, systemChars: 20_000 });
    const cut = results[0]!.content;
    expect(typeof cut).toBe("string");
    const text = cut as string;
    const m = /recall\("_tool_result_1", start: (\d+), maxChars: \d+\)/.exec(text);
    expect(m).not.toBeNull();
    const start = Number(m![1]);
    // The shown head is exactly the file's first `start` chars: recall from
    // `start` returns the remainder with no gap and no re-read.
    expect(start).toBeGreaterThan(0);
    expect(text.startsWith(OLD_A.slice(0, start))).toBe(true);
    expect(text.startsWith(OLD_A)).toBe(false);
    // The pointer must survive onto the wire: think.ts gates on toLLMMessages
    // output, whose tool role is "tool".
    const wire = toLLMMessages(ctx.messages);
    const gated = filterRecallByOverflow([readSchema, recallSchema], wire);
    expect(gated.map((s) => s.name)).toContain("recall");
  });
});

// The native function-calling path: the call-time preview act writes into the
// conversation. It stripped every recall hint and the stored key, so a cut
// file showed as a short head with no way to the rest (harness spike over 4534
// traces: recall in 4 of 130 cut windows; 7 of 9 tool-substitution runs began
// at such a cut).
describe("native-FC call-time preview names the call that returns the rest", () => {
  const FILE = Array.from({ length: 200 }, (_, i) => `export const line${i} = compute(${i});`).join("\n");
  const fileReadService = {
    execute: () => Effect.succeed({ success: true, result: FILE }),
    getTool: () => Effect.succeed({ parameters: [{ name: "path", type: "string", required: true }] }),
  } as unknown as ToolServiceInstance;

  const run = (exposed: readonly string[]) => {
    const scratchpad = new Map<string, string>();
    return Effect.runPromise(
      executeNativeToolCall(
        fileReadService,
        { id: "c1", name: "file-read", arguments: { path: "src/scene.ts" } },
        "agent",
        "session",
        {
          compression: { budget: 1200, previewItems: 5 },
          scratchpad,
          exposedToolNames: new Set(exposed),
        },
      ),
    ).then((r) => ({ r, scratchpad }));
  };

  it("recall in the toolbox: the cut preview carries the stored key and the next-line recall call", async () => {
    const { r, scratchpad } = await run(["file-read", "recall"]);
    expect(r.storedKey).toBe("_tool_result_1");
    expect(scratchpad.get("_tool_result_1")).toBe(FILE);
    const m = /recall\("_tool_result_1", lineStart: (\d+), lineCount: 40\)/.exec(r.content);
    expect(m).not.toBeNull();
    // The next line is the first one the preview did not show.
    const next = Number(m![1]);
    const lines = FILE.split("\n");
    expect(r.content).toContain(lines[next - 1]!);
    expect(r.content).not.toContain(lines[next]!);
  });

  it("recall not in the toolbox: the stored key is named, no recall instruction", async () => {
    const { r } = await run(["file-read"]);
    expect(r.content).toContain('"_tool_result_1"');
    expect(r.content).not.toContain("recall(");
  });
});
