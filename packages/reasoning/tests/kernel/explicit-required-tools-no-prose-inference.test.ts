// Run: bun test packages/reasoning/tests/kernel/explicit-required-tools-no-prose-inference.test.ts --timeout 20000
//
// Catalyst 2.0 Wave B1 Slice 1:
//   - Explicit `requiredTools` enforcement works end-to-end (surface visibility,
//     missingRequired tracking, final-answer gating).
//   - Free-form prose containing tool-like verbs ("calculate", "search",
//     "fetch", "save to a file", "create a database", "update that page")
//     NEVER infers phantom requiredTools, NEVER seeds state.meta.nominatedTools,
//     and NEVER emits `owed-tool-pinned` guard events.
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { LLMService, TestLLMService } from "@reactive-agents/llm-provider";
import { resolveThinkToolSurface } from "../../src/kernel/capabilities/reason/resolve-think-surface.js";
import { missingRequired } from "../../src/kernel/capabilities/verify/requirement-state.js";
import { openWork } from "../../src/kernel/loop/open-work.js";
import { runKernel } from "../../src/kernel/loop/runner.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { makeKernelContext, makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { classifyToolRelevance } from "../../src/index.js";

const CALCULATOR: ToolSchema = {
  name: "calculator",
  description: "Evaluate arithmetic expressions",
  parameters: [{ name: "expr", type: "string", description: "expression", required: true }],
};
const WEB_SEARCH: ToolSchema = {
  name: "web-search",
  description: "Search the web for information",
  parameters: [{ name: "query", type: "string", description: "query", required: true }],
  effect: "read",
  mutatesExternalState: false,
};
const FILE_WRITE: ToolSchema = {
  name: "file-write",
  description: "Write content to a file",
  parameters: [
    { name: "path", type: "string", description: "path", required: true },
    { name: "content", type: "string", description: "content", required: true },
  ],
  effect: "write",
  mutatesExternalState: true,
};
const NOTION_CREATE_DB: ToolSchema = {
  name: "notion/notion-create-database",
  description: "Create a Notion database",
  parameters: [{ name: "title", type: "string", description: "title", required: true }],
};
const NOTION_UPDATE_PAGE: ToolSchema = {
  name: "notion/notion-update-page",
  description: "Update a Notion page",
  parameters: [{ name: "page_id", type: "string", description: "page id", required: true }],
};

const ALL_TOOLS: readonly ToolSchema[] = [
  CALCULATOR,
  WEB_SEARCH,
  FILE_WRITE,
  NOTION_CREATE_DB,
  NOTION_UPDATE_PAGE,
];

describe("explicit requiredTools vs prose-free inference removal", () => {
  it("enforces explicit requiredTools on tool surface and final-answer visibility", async () => {
    const input = makeKernelInput({
      task: "Handle the request.",
      requiredTools: ["web-search"],
      availableToolSchemas: [...ALL_TOOLS],
      allToolSchemas: [...ALL_TOOLS],
    });
    const state = makeKernelState({ iteration: 1 });

    // Before web-search runs: missingRequired reports it, surface keeps it visible, final-answer hidden.
    expect(missingRequired(state.evidence, input.requiredTools ?? [])).toEqual(["web-search"]);

    const resolvedBefore = await Effect.runPromise(
      provideTestEnvelope(
        resolveThinkToolSurface({ state, context: makeKernelContext({ input }) }).pipe(
          Effect.provide(EventBusLive),
        ),
      ),
    );
    expect(resolvedBefore.promptSchemas.some((t) => t.name === "web-search")).toBe(true);
    expect(resolvedBefore.promptSchemas.some((t) => t.name === "final-answer")).toBe(false);

    // After web-search runs: missingRequired is empty and final-answer becomes visible.
    const afterState = makeKernelState({
      iteration: 2,
      toolsUsed: new Set(["web-search"]),
      evidence: {
        ...state.evidence,
        successfulCounts: { "web-search": 1 },
      },
    });
    expect(missingRequired(afterState.evidence, input.requiredTools ?? [])).toEqual([]);
    const resolvedAfter = await Effect.runPromise(
      provideTestEnvelope(
        resolveThinkToolSurface({ state: afterState, context: makeKernelContext({ input }) }).pipe(
          Effect.provide(EventBusLive),
        ),
      ),
    );
    expect(resolvedAfter.promptSchemas.some((t) => t.name === "final-answer")).toBe(true);
  });

  it("free-form prose with tool-like verbs never seeds nominatedTools or emits owed-tool-pinned", async () => {
    const events: AgentEvent[] = [];
    const proseTask =
      "Calculate 17 * 29, search the web for quantum news, fetch the url, " +
      "save the summary to a file, create a Notion database, and update that page.";

    const input = makeKernelInput({
      task: proseTask,
      requiredTools: [],
      availableToolSchemas: [...ALL_TOOLS],
      allToolSchemas: [...ALL_TOOLS],
    });

    // 1. resolveThinkToolSurface never emits owed-tool-pinned
    await Effect.runPromise(
      Effect.gen(function* () {
        const eb = yield* EventBus;
        yield* eb.subscribe((ev) => Effect.sync(() => { events.push(ev); }));
        yield* resolveThinkToolSurface({
          state: makeKernelState({ iteration: 0 }),
          context: makeKernelContext({ input }),
        });
      }).pipe(
        provideTestEnvelope,
        Effect.provide(EventBusLive),
      ),
    );

    const owedPinEvents = events.filter(
      (e) => e._tag === "GuardFired" && (e as { guard?: string }).guard === "owed-tool-pinned",
    );
    expect(owedPinEvents).toEqual([]);

    // 2. openWork produces no evidence-blocking prose-inferred write tool items
    const evidenceItems = openWork(makeKernelState({ iteration: 1 }), input, "Done.").filter(
      (w) => w.basis === "evidence",
    );
    expect(evidenceItems).toEqual([]);

    // 3. runKernel completes without seeding state.meta.nominatedTools
    const llm = Layer.succeed(
      LLMService,
      TestLLMService([{ text: "493. Done without invoking any tools." }]),
    );
    const finalState = await Effect.runPromise(
      runKernel(reactKernel, input, { maxIterations: 3, strategy: "react", kernelType: "react" }).pipe(
        Effect.provide(Layer.mergeAll(llm, EventBusLive)),
      ),
    );
    expect(finalState.meta.nominatedTools).toBeUndefined();
    expect(finalState.status).toBe("done");
  }, 20000);

  it("deprecated classifyToolRelevance returns empty no-op result", async () => {
    const res = await Effect.runPromise(
      classifyToolRelevance({
        taskDescription: "Calculate 2+2 and search the web",
        availableTools: ALL_TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters.map((p) => ({
            name: p.name,
            type: p.type,
            description: p.description,
            required: p.required,
          })),
        })),
      }),
    );
    expect(res).toEqual({ required: [], relevant: [], requiredToolQuantities: {} });
  });
});
