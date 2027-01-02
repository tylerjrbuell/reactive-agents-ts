// Run: bun test packages/reasoning/tests/assembly/tool-result-headroom.test.ts --timeout 15000
//
// A tool result is cut only when it is over the window's per-result budget.
//
// Trace 01M94N20KBZXPEPF9SWPAXRF0A (qwen, tier local, window 32768): every
// older file-read result was cut to a 1200-char preview ("overflow: 2352 chars
// > budget 1200 (window 32768, local)") while the largest prompt of the run was
// 18451 tokens, 56% of the window. The model re-read files line by line through
// code-execute and file-edit failed on text it never saw whole. The budget now
// follows the window alone, and older results stay as they were first shown.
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
const OLD_B = sourceFile(3600, "b"); // > local tier floor (3000 chars) so pressure cuts it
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

describe("tool result budget is append-once window-scaled (no retroactive headroom rewriting)", () => {
  it("bounded file-reads within 25% of inputBudget stay full stably regardless of system prompt size", () => {
    const a = render({ window: 32768, systemChars: 40_000 });
    const b = render({ window: 32768, systemChars: 72_000 });
    const c = render({ window: 32768, systemChars: 113_600 });
    expect(a.projections).toEqual(["full", "full", "full"]);
    expect(b.projections).toEqual(["full", "full", "full"]);
    expect(c.projections).toEqual(["full", "full", "full"]);
    // Prefix stability: historical tool_result content never changes as system/thread grows.
    expect(a.results[0]!.content).toBe(OLD_A);
    expect(b.results[0]!.content).toBe(OLD_A);
    expect(c.results[0]!.content).toBe(OLD_A);
    expect(a.results[1]!.content).toBe(OLD_B);
    expect(a.results[2]!.content).toBe(LATEST);
  });

  it("an explicit toolResultBudgetChars override pins the append-once budget for every result", () => {
    const harness = resolveHarnessConfig({ toolResultBudgetChars: 1200 });
    const { projections, ctx } = render({ window: 32768, systemChars: 40_000, harness });
    expect(projections).toEqual(["preview+ref", "preview+ref", "full"]);
    expect(ctx.trace.messages.filter((m) => m.role === "tool_result").map((m) => m.budget)).toEqual([
      1200, 1200, 1200,
    ]);
  });
});

describe("a cut string result names the call that returns the rest", () => {
  it("file-read preview: recall pointer starts where the shown text ends, and the gate keeps recall on the wire", () => {
    // Explicit toolResultBudgetChars override exercises the cut-string preview path deterministically.
    const harness = resolveHarnessConfig({ toolResultBudgetChars: 1200 });
    const { results, ctx } = render({ window: 8000, systemChars: 20_000, harness });
    const cut = results[0]!.content;
    expect(typeof cut).toBe("string");
    const text = cut as string;
    const m = /recall\(\{"key": "_tool_result_1", "start": (\d+), "maxChars": \d+\}\)/.exec(text);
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

// The native function-calling path: what act writes into the conversation. It
// once stripped every recall hint and the stored key, so a cut file showed as a
// short head with no way to the rest (harness spike over 4534 traces: recall in
// 4 of 130 cut windows; 7 of 9 tool-substitution runs began at such a cut).
describe("the native-FC notice names the call that returns the rest", () => {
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

  it("recall in the toolbox: the notice carries a recall call for the stored key, which holds the exact file", async () => {
    const { r, scratchpad } = await run(["file-read", "recall"]);
    expect(r.storedKey).toBe("_tool_result_1");
    expect(scratchpad.get("_tool_result_1")).toBe(FILE);
    expect(r.content).toContain('recall({"key": "_tool_result_1", "full": true})');
    expect(r.content).toContain("It starts: export const line0 = compute(0);");
  });

  it("recall not in the toolbox: the saved file is named, no recall instruction", async () => {
    const { r } = await run(["file-read"]);
    expect(r.content).toContain('file-read({"path":".rax/runs/session/obs/_tool_result_1.txt"})');
    expect(r.content).not.toContain("recall(");
  });
});
