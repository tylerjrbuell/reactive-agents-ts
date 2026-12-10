// Run: bun test packages/reasoning/tests/strategies/code-action-tool-call-events.test.ts --timeout 20000
//
// Every tool call the code-action sandbox makes publishes ToolCallStarted and
// ToolCallCompleted (one call id), through the shared builder the kernel uses
// (kernel/utils/tool-call-events.ts). Before this a code-action run had no
// tool-call-end in its trace at all, so a diagnosis of a failed run could not
// see its tool failures (P7 2026-12-10, case #34).
//
// Pinned: a successful call; a call whose tool output failed (no `replaced`);
// a call the tool policy refused (never ran, `replaced: "tool-policy"`).
// RED-ON-CUT: drop the `call.completed(...)` lines in code-action.ts's tool handler.
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { ToolExecutionError, type ToolService } from "@reactive-agents/tools";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { executeCodeAction } from "../../src/strategies/code-action.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";

interface ToolEvent {
  readonly _tag: string;
  readonly toolName?: string;
  readonly callId?: string;
  readonly success?: boolean;
  readonly error?: string;
  readonly notExecuted?: boolean;
  readonly failureKind?: string;
  readonly replaced?: string;
}

const SEARCH = {
  name: "search",
  description: "Search the web",
  parameters: [{ name: "query", type: "string", description: "query", required: true }],
};

const CODE = "```typescript\n(async () => { try { return await search({ query: 'x' }); } catch (e) { return 'caught: ' + String(e); } })()\n```";

type Reply =
  | { readonly success: boolean; readonly result: unknown; readonly error?: string; readonly failureKind?: "failed" }
  | { readonly fail: string };

async function toolEvents(reply: Reply, policy: { readonly forbiddenTools?: readonly string[] } = {}): Promise<ToolEvent[]> {
  const events: ToolEvent[] = [];
  const tools = mockToolServiceLayer({
    execute: () => ("fail" in reply ? Effect.fail(new ToolExecutionError({ message: reply.fail, toolName: SEARCH.name })) : Effect.succeed(reply)),
    getTool: (name: string) => Effect.succeed({ name, description: "t", parameters: [{ name: "query", type: "string", required: true }] }),
  }) as Layer.Layer<ToolService>;
  await Effect.runPromise(provideTestEnvelope(
    Effect.gen(function* () {
      const bus = yield* EventBus;
      const unsubscribe = yield* bus.subscribe((event) => {
        if (event._tag === "ToolCallStarted" || event._tag === "ToolCallCompleted") events.push(event as ToolEvent);
        return Effect.void;
      });
      yield* executeCodeAction({
        taskDescription: "search and finish",
        taskType: "simple",
        memoryContext: "",
        availableTools: [SEARCH.name],
        availableToolSchemas: [SEARCH],
        config: defaultReasoningConfig,
        ...policy,
      }).pipe(Effect.provide(Layer.merge(TestLLMServiceLayer([{ text: CODE }]), tools)));
      unsubscribe();
    }).pipe(Effect.provide(EventBusLive)),
  ));
  return events;
}

/** The first sandbox call's start and completion, checked to share one call id. */
function pair(events: readonly ToolEvent[]): ToolEvent {
  const started = events.find((e) => e._tag === "ToolCallStarted");
  const completed = events.find((e) => e._tag === "ToolCallCompleted");
  expect(started?.toolName).toBe("search");
  expect(completed?.toolName).toBe("search");
  expect(completed?.callId).toBe(started?.callId);
  return completed ?? { _tag: "missing" };
}

describe("code-action sandbox calls publish tool-call events", () => {
  it("a successful call: Started + Completed ok, no failure or replaced fields", async () => {
    const completed = pair(await toolEvents({ success: true, result: { hits: 1 } }));
    expect(completed.success).toBe(true);
    expect("notExecuted" in completed).toBe(false);
    expect("replaced" in completed).toBe(false);
  }, 20000);

  it("a tool output that failed: Completed ok:false with the tool's failureKind, no replaced", async () => {
    const completed = pair(await toolEvents({ success: false, result: null, error: "rate limited", failureKind: "failed" }));
    expect(completed.success).toBe(false);
    expect(completed.error).toContain("rate limited");
    expect(completed.failureKind).toBe("failed");
    expect("replaced" in completed).toBe(false);
  }, 20000);

  it("a tool service failure (execute fails): Completed ok:false with the error, no replaced", async () => {
    const completed = pair(await toolEvents({ fail: "backend down" }));
    expect(completed.success).toBe(false);
    expect(completed.error).toContain("backend down");
    expect("replaced" in completed).toBe(false);
  }, 20000);

  it("a call the tool policy refused: never ran, replaced tool-policy", async () => {
    const completed = pair(await toolEvents({ success: true, result: "should not run" }, { forbiddenTools: ["search"] }));
    expect(completed.success).toBe(false);
    expect(completed.notExecuted).toBe(true);
    expect(completed.replaced).toBe("tool-policy");
  }, 20000);
});
