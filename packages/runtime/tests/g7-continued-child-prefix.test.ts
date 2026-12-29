// Run: bun run repo test packages/runtime/tests/g7-continued-child-prefix.test.ts
/**
 * G7: a continued sub-agent appends the follow-up directly after the child's
 * exact prior message history, so the static system prompt and the history
 * prefix stay byte-identical (KV prefix-cache hit on local models). Nothing is
 * flattened to text and the child's root task is not rewritten.
 */
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { rootContext } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import * as toolsMod from "@reactive-agents/tools";
import type { SubAgentResult } from "@reactive-agents/tools";
import type { KernelMessage } from "@reactive-agents/reasoning";
import { buildContinuationSeed, childAgentsSlot, makeChildAgents } from "../src/child-agents.js";
import {
  buildSubAgentTask,
  type SubAgentExecutorDeps,
} from "../src/builder/build-effect/sub-agent-executor.js";
import { startBackgroundSubAgent } from "../src/builder/build-effect/background-spawn.js";
import { makeSpawnHandlers } from "../src/builder/build-effect/spawn-handlers.js";
import { readSessionMessages } from "../src/agent/session-run-options.js";

/** Local copy of the byte-prefix checker: request N+1 must start with request N's exact bytes. */
const assertByteStablePrefix = (
  prior: { readonly tools: unknown; readonly system: string; readonly messages: readonly unknown[] },
  next: { readonly tools: unknown; readonly system: string; readonly messages: readonly unknown[] },
): void => {
  expect(JSON.stringify(next.tools)).toBe(JSON.stringify(prior.tools));
  expect(next.system).toBe(prior.system);
  expect(next.messages.length).toBeGreaterThan(prior.messages.length);
  prior.messages.forEach((m, i) => {
    expect(JSON.stringify(next.messages[i])).toBe(JSON.stringify(m));
  });
};

const TOOLS = [{ name: "web-search", parameters: { query: "string" } }];
const SYSTEM = "You are sub-agent travel. Charter: find stays.";

/** A recorded child thread incl. an assistant tool call and its tool_result (large, unmodified). */
const priorThread: readonly KernelMessage[] = [
  { role: "user", content: "Find Austin stays" },
  {
    role: "assistant",
    content: "",
    toolCalls: [{ id: "call_1", name: "web-search", arguments: { query: "Austin" } }],
  },
  {
    role: "tool_result",
    toolCallId: "call_1",
    toolName: "web-search",
    content: `<html><style>.a{b:c}</style>${"Listing $199/night ".repeat(500)}</html>`,
  },
  { role: "assistant", content: "FINAL ANSWER: three stays found" },
];

/** Prior turns ride the seed marked as carried session turns (follow-up stays the unmarked goal). */
const carriedOf = (ms: readonly unknown[]): readonly unknown[] =>
  ms.map((m) => ({ ...(m as Record<string, unknown>), sessionTurn: true }));

const snapshotOf =(messages: readonly KernelMessage[]) => ({
  messages: messages as unknown as readonly Readonly<Record<string, unknown>>[],
  systemPrompt: SYSTEM,
  resultSummary: "three stays found",
});

describe("G7 continued-child byte prefix", () => {
  it("seeds the exact prior thread and appends the follow-up last", () => {
    const seed = buildContinuationSeed("Find Austin stays", snapshotOf(priorThread), "Now only under $150");
    expect(seed.replayed).toBe(true);
    expect(seed.messages).toHaveLength(priorThread.length + 1);
    expect(seed.messages.at(-1)).toEqual({ role: "user", content: "Now only under $150" });

    assertByteStablePrefix(
      { tools: TOOLS, system: SYSTEM, messages: carriedOf(priorThread) },
      { tools: TOOLS, system: SYSTEM, messages: seed.messages },
    );
    // No text flattening: tool_result keeps its role and its HTML, untruncated.
    expect(JSON.stringify(seed.messages[2])).toBe(JSON.stringify(carriedOf(priorThread)[2]));
  });

  it("round-trips through the session-messages task-metadata channel unchanged", () => {
    const seed = buildContinuationSeed("Find Austin stays", snapshotOf(priorThread), "Now only under $150");
    const read = readSessionMessages({
      metadata: { tags: [], context: { sessionMessages: seed.messages } },
    });
    expect(JSON.stringify(read)).toBe(JSON.stringify(seed.messages));
  });

  it("closes a checkpoint that ended before the final answer, after the exact prefix", () => {
    const cut = priorThread.slice(0, 3);
    const seed = buildContinuationSeed("Find Austin stays", snapshotOf(cut), "Go on");
    assertByteStablePrefix(
      { tools: TOOLS, system: SYSTEM, messages: carriedOf(cut) },
      { tools: TOOLS, system: SYSTEM, messages: seed.messages },
    );
    expect(seed.messages.at(-2)).toEqual({ role: "assistant", content: "three stays found", sessionTurn: true });
  });

  it("NEGATIVE CONTROL: one mutated byte in history or system prompt fails the prefix check", () => {
    const seed = buildContinuationSeed("Find Austin stays", snapshotOf(priorThread), "Now only under $150");
    const prior = { tools: TOOLS, system: SYSTEM, messages: carriedOf(priorThread) };

    const mutatedMessages = seed.messages.map((m, i) =>
      i === 0 ? { ...m, content: "Find Austin stay" } : m,
    );
    expect(() =>
      assertByteStablePrefix(prior, { tools: TOOLS, system: SYSTEM, messages: mutatedMessages }),
    ).toThrow();
    expect(() =>
      assertByteStablePrefix(prior, { tools: TOOLS, system: `${SYSTEM}.`, messages: seed.messages }),
    ).toThrow();
  });

  it("falls back to a minimal summary seed when no message thread was captured", () => {
    const seed = buildContinuationSeed("Find Austin stays", { resultSummary: "three stays found" }, "Go on");
    expect(seed.replayed).toBe(false);
    expect(seed.messages).toEqual([
      { role: "user", content: "Find Austin stays", sessionTurn: true },
      { role: "assistant", content: "three stays found", sessionTurn: true },
      { role: "user", content: "Go on" },
    ]);
  });

  it("continue keeps the original task and system prompt and seeds the recorded thread", async () => {
    const registry = makeChildAgents();
    const ctx = rootContext("parent-g7", "parent");
    const deps: SubAgentExecutorDeps = {
      parentProvider: "test",
      parentModel: "test-model",
      defaultMaxIter: 8,
      getParentToolService: () => null,
      mcpServers: [],
      parentReasoningOptions: undefined,
      parentEnableGuardrails: undefined,
      parentEnableObservability: undefined,
      parentObservabilityOptions: undefined,
      parentContextProfile: undefined,
      parentEnableCostTracking: undefined,
      parentTestScenario: [
        { match: "G7_FOLLOWUP", text: "FINAL ANSWER: second" },
        { match: "G7_INITIAL", text: "FINAL ANSWER: first" },
      ],
      parentAgentId: "parent-agent",
      getParentContext: () => undefined,
      toolsMod,
    };
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (t, s) => buildSubAgentTask(t, deps, s),
      startBackgroundSubAgent: (t, s) => startBackgroundSubAgent(t, deps, s),
    });
    const run = <A>(effect: Effect.Effect<A, Error>): Promise<A> =>
      Effect.runPromise(effect.pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry))));

    const first = (await run(
      handlers.spawnHandler({ task: "G7_INITIAL find stays", name: "travel" }),
    )) as SubAgentResult;
    const id = first.childId ?? "";
    const before = registry.getSnapshot(id);
    expect(before?.messages?.length ?? 0).toBeGreaterThan(0);

    await run(
      handlers.manageAgentsHandler({ action: "continue", id, message: "G7_FOLLOWUP narrow it" }),
    );

    // The continuation starts via startSubAgentTask (not the spawn handler), so
    // read what the child actually ran with from its re-recorded snapshot.
    const after = registry.getSnapshot(id);
    expect(registry.getFinished(id)?.task).toBe("G7_INITIAL find stays");
    const afterMessages = after?.messages ?? [];
    assertByteStablePrefix(
      { tools: TOOLS, system: before?.systemPrompt ?? "", messages: carriedOf(before?.messages ?? []) },
      { tools: TOOLS, system: after?.systemPrompt ?? "", messages: afterMessages },
    );
    expect(afterMessages.some((m) => m["content"] === "G7_FOLLOWUP narrow it")).toBe(true);
    // The goal turn is never rewritten into a flattened continuation prompt.
    expect(JSON.stringify(afterMessages)).not.toContain("Prior conversation history:");
    expect(JSON.stringify(afterMessages)).not.toContain("Continuing prior sub-agent task:");
  }, 30_000);
});
