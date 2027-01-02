// Run: bun test packages/reasoning/tests/kernel/delegation-result-no-preview.test.ts --timeout 15000
//
// A delegated result is the product of the delegation. Charter ablation
// (wiki/Experiments/2026-12-08-subagent-charter-ablation.md): a `spawn-agents`
// observation was cut to a ~150-char-per-child "compressed preview", so the
// parent wrote from truncated facts. A delegation payload (keyed on its shape,
// never a tool name) now reaches the model whole while it fits the budget;
// past it, each child's answer is shortened with an explicit marker. Every
// other tool's result compresses exactly as before.
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import { executeNativeToolCall, executeToolCall } from "../../src/kernel/capabilities/act/tool-execution.js";
import { delegationResultForDisplay } from "../../src/kernel/capabilities/act/delegation-result.js";
import type { ToolServiceInstance } from "../../src/kernel/state/kernel-state.js";

const answer = (tag: string, n: number): string =>
  `${tag}: ` + "fact about the topic with a number 42 and a url https://x.test/a. ".repeat(Math.ceil(n / 60)).slice(0, n);

const child = (name: string, n: number) => ({
  subAgentName: name,
  success: true,
  summary: answer(name, n),
  tokensUsed: 10,
  childRunLedger: [{ big: "ledger" }],
});

const serviceReturning = (result: unknown): ToolServiceInstance =>
  ({
    execute: () => Effect.succeed({ success: true, result }),
    getTool: () => Effect.succeed({ parameters: [] }),
    listTools: () => Effect.succeed([]),
  });

const batch = { results: [child("a", 1200), child("b", 1200), child("c", 1200)], summary: "3 ok" };

/** The mark `truncateForDisplay` leaves in an over-budget result without a reader. */
const CUT = "chars omitted";

const runNative = (name: string, result: unknown) =>
  Effect.runPromise(
    executeNativeToolCall(
      serviceReturning(result),
      { id: "c1", name, arguments: {} },
      "agent",
      "session",
      { compression: { budget: 800, previewItems: 3 }, scratchpad: new Map<string, string>() },
    ),
  );

describe("delegation results are not previewed", () => {
  it("native path: 3 x 1.2KB children reach the parent whole, ledger stripped", async () => {
    const r = await runNative("spawn-agents", batch);
    for (const c of batch.results) expect(r.content).toContain(c.summary);
    expect(r.content).not.toContain(CUT);
    expect(r.content).not.toContain("childRunLedger");
    expect(r.storedKey).toBeUndefined();
  });

  it("text path: same", async () => {
    const out = await Effect.runPromise(
      executeToolCall(
        Option.some(serviceReturning(batch)),
        { tool: "spawn-agents", input: "{}" },
        { compression: { budget: 800, previewItems: 3 }, scratchpad: new Map<string, string>() },
      ),
    );
    for (const c of batch.results) expect(out.content).toContain(c.summary);
    expect(out.content).not.toContain(CUT);
  });

  it("single spawn-agent result is whole too", async () => {
    const one = child("solo", 2000);
    const r = await runNative("spawn-agent", one);
    expect(r.content).toContain(one.summary);
  });

  it("over the cap: per-child shortening with an explicit marker, total bounded", () => {
    const huge = { results: [child("a", 30000), child("b", 100), child("c", 30000)], summary: "s" };
    const text = delegationResultForDisplay(huge, 6000)!;
    expect(text.length).toBeLessThan(7000);
    expect(text).toContain("truncated");
    expect(text).toContain(huge.results[1]!.summary); // short child untouched
    expect(text).not.toContain("childRunLedger");
  });

  it("non-delegation payloads are not touched", () => {
    expect(delegationResultForDisplay({ rows: [1, 2, 3] }, 6000)).toBeUndefined();
    expect(delegationResultForDisplay("plain", 6000)).toBeUndefined();
    expect(delegationResultForDisplay([child("a", 10)], 6000)).toBeUndefined();
  });

  it("no-change pin: an ordinary large result is still cut to the budget", async () => {
    const big = Array.from({ length: 80 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
    const r = await runNative("web-search", big);
    expect(r.content).toContain(CUT);
    expect(r.storedKey).toBe("_tool_result_1");
  });
});
