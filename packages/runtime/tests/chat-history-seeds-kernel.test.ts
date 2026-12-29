import { describe, it, expect } from "bun:test";
import { Effect, Layer, Context, Stream } from "effect";
import {
  ExecutionEngine,
  ExecutionEngineLive,
  LifecycleHookRegistryLive,
} from "../src/index.js";
import { defaultReactiveAgentsConfig } from "../src/types.js";
import { resolveTaskInputForRun, withSessionMessagesMetadata } from "../src/agent/session-run-options.js";
import type { ChatMessage } from "../src/chat.js";

// ── Prior chat turns seed the kernel as structured, sessionTurn-marked messages ──
//
// Legacy `history` is converted to `sessionMessages` (agent/history-seed.ts); the
// engine appends the current turn from the task input. No flattened
// `--- Conversation history ---` text reaches the task or the seed.

const hist = (turns: Array<["user" | "assistant", string]>): ChatMessage[] =>
  turns.map(([role, content]) => ({ role, content, timestamp: 0 }));

const ReasoningServiceTag = Context.GenericTag<{
  execute: (params: {
    initialMessages?: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
    [k: string]: unknown;
  }) => Effect.Effect<{
    output: unknown;
    status: string;
    steps?: readonly { id: string; type: string; content: string }[];
    metadata: { cost: number; tokensUsed: number; stepsCount: number };
  }>;
}>("ReasoningService");

describe("kernel seed carries prior turns structurally", () => {
  it("seeds [sessionTurn prior turns..., current user turn]; the task text stays raw", async () => {
    const captured: Array<{
      initialMessages?: readonly { readonly role: string; readonly content: string; readonly sessionTurn?: boolean }[];
    }> = [];
    const stubReasoning = {
      execute: (params: any) => {
        captured.push(params);
        return Effect.succeed({
          output: "ok",
          status: "completed",
          steps: [],
          metadata: { cost: 0, tokensUsed: 5, stepsCount: 0 },
        });
      },
    };
    const config = defaultReactiveAgentsConfig("agent-fc", {});
    const hookLayer = LifecycleHookRegistryLive;
    const engineLayer = ExecutionEngineLive(config).pipe(Layer.provide(hookLayer));
    const testLayer = Layer.mergeAll(
      hookLayer,
      engineLayer,
      Layer.succeed(ReasoningServiceTag, stubReasoning),
    );

    const resolved = resolveTaskInputForRun(
      "Should I hold or sell?",
      hist([
        ["user", "Research XRP."],
        ["assistant", "XRP is $1.14, trend down."],
      ]),
    );
    expect(resolved.taskInput).toBe("Should I hold or sell?");

    await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* ExecutionEngine;
        const stream = yield* engine.executeStream({
          id: "task-fc-001" as any,
          agentId: "agent-fc" as any,
          type: "query" as const,
          input: { question: resolved.taskInput as string },
          priority: "medium" as const,
          status: "pending" as const,
          metadata: { tags: [], ...withSessionMessagesMetadata({}, resolved.sessionMessages) },
          createdAt: new Date(),
        });
        yield* Stream.runDrain(stream);
      }).pipe(Effect.provide(testLayer)),
    );

    const seeded = captured[0]!.initialMessages ?? [];
    expect(seeded.map((m) => [m.role, m.content, m.sessionTurn === true])).toEqual([
      ["user", "Research XRP.", true],
      ["assistant", "XRP is $1.14, trend down.", true],
      ["user", "Should I hold or sell?", false],
    ]);
    expect(JSON.stringify(seeded)).not.toContain("--- Conversation history ---");
  });
});
