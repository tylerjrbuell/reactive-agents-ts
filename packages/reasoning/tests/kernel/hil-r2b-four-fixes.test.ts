// Run: bun run repo test packages/reasoning/tests/kernel/hil-r2b-four-fixes.test.ts
//
// Tier A red-on-cut pins for HIL R2b four surgical fixes (item 366 / ledger #96):
//   1. guard:kv_prefix_stability emits metadata.cause === "append-once-tool-result-budget"
//   2. a tool result is sized once, when it arrives: a fitting one is exact, a
//      larger one is a notice, and no later request rewrites either
//   3. normalize-think-response disables provedNative bypass when toolsWithheld === true
//      so <tool_call> text on a withheld answer turn is parsed and refused/re-asked
//      (reproducing 01MAX84BHSB2005H77N21CRWHK.jsonl)
//   4. broken-tool-exit returns null whenever state.status !== "thinking" so queued
//      native tool calls in state.status === "acting" are never dropped
//      (reproducing 01MAX9NMHZ6D5C7H2E7VKT37M9.jsonl)
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Effect, Layer, Stream } from "effect";
import {
  LLMService,
  type CompletionRequest,
  type CompletionResponse,
  type StreamEvent,
  type StructuredCompletionRequest,
} from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { NativeFCDriver, NativeFCStrategy, withFileRoot } from "@reactive-agents/tools";
import { executeReActKernel, reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { proposeBrokenToolExit } from "../../src/kernel/loop/broken-tool-exit.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { makeKernelInput, makeKernelRunOptions, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { normalizeThinkResponse } from "../../src/kernel/capabilities/reason/normalize-think-response.js";
import type { ResolvedToolSurface } from "../../src/kernel/capabilities/reason/tool-surface.js";
import {
  WITHHELD_CALL_REFUSAL,
  answerTurnReaskDue,
  withheldTurnCalledTool,
} from "../../src/kernel/capabilities/reason/unresolved-tool-call.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import type { KernelContext, KernelInput, KernelRunOptions } from "../../src/kernel/state/kernel-state.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "exact-history-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TOOLS: readonly ToolSchema[] = [
  {
    name: "file-read",
    description: "Read a file from disk.",
    parameters: [{ name: "path", type: "string", description: "File path", required: true }],
  },
  {
    name: "web-search",
    description: "Search the web.",
    parameters: [{ name: "query", type: "string", description: "Query", required: true }],
  },
];

type Turn =
  | { readonly calls: readonly { readonly name: string; readonly args: Record<string, unknown> }[] }
  | { readonly text: string };

const usage = { inputTokens: 600, outputTokens: 150, totalTokens: 750, estimatedCost: 0 };

const eventsFor = (turn: Turn, n: number): readonly StreamEvent[] => {
  if ("text" in turn) {
    return [
      { type: "text_delta", text: turn.text },
      { type: "content_complete", content: turn.text, stopReason: "end_turn" },
      { type: "usage", usage },
    ];
  }
  return [
    ...turn.calls.flatMap((c, j): StreamEvent[] => [
      { type: "tool_use_start", id: `call-${n}-${j}`, name: c.name },
      { type: "tool_use_delta", input: JSON.stringify(c.args) },
    ]),
    { type: "content_complete", content: "", stopReason: "tool_use" },
    { type: "usage", usage },
  ];
};

function scriptedLLM(
  turns: readonly Turn[],
  captured: CompletionRequest[],
  opts: { readonly provider?: string; readonly model?: string; readonly supportsPromptCaching?: boolean } = {},
) {
  const provider = opts.provider ?? "ollama";
  const model = opts.model ?? "cogito:8b";
  return Layer.succeed(
    LLMService,
    LLMService.of({
      complete: (_r: CompletionRequest) =>
        Effect.succeed<CompletionResponse>({ content: "Done.", stopReason: "end_turn", usage, model }),
      stream: (request: CompletionRequest) => {
        captured.push(request);
        const n = captured.length - 1;
        const turn = turns[n] ?? { text: "Done." };
        return Effect.succeed(Stream.fromIterable(eventsFor(turn, n)));
      },
      completeStructured: <A>(_r: StructuredCompletionRequest<A>) => Effect.die("unused"),
      embed: (t: readonly string[]) => Effect.succeed(t.map(() => [0])),
      countTokens: (m: readonly unknown[]) => Effect.succeed(m.length),
      getModelConfig: () => Effect.succeed({ provider, model }),
      getStructuredOutputCapabilities: () =>
        Effect.succeed({ nativeJsonMode: false, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
      capabilities: () =>
        Effect.succeed({
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsSystemPrompt: true,
          supportsLogprobs: false,
          supportsNativeStreaming: true,
          supportsPromptCaching: opts.supportsPromptCaching ?? false,
        }),
    }),
  );
}

const toolLayer = mockToolServiceLayer({
  execute: (req) =>
    Effect.sync(() => {
      const args = (req.arguments ?? {}) as Record<string, unknown>;
      const label = String(args.path ?? args.query ?? "item");
      return { success: true, result: `${req.toolName}:${label} ${"a".repeat(1000)}` };
    }),
  getTool: (name) =>
    Effect.succeed({
      name,
      description: `${name} tool`,
      parameters: TOOLS.find((t) => t.name === name)?.parameters ?? [],
    }),
});

describe("Fix 1: guard:kv_prefix_stability emits metadata.cause", () => {
  it("emits metadata.cause === 'append-once-tool-result-budget' on projected tool-result turns", async () => {
    const turns: readonly Turn[] = [
      { calls: [{ name: "file-read", args: { path: "src/alpha.ts" } }] },
      { text: "Alpha exports a thousand a's." },
    ];
    const captured: CompletionRequest[] = [];
    const events: AgentEvent[] = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Effect.sync(() => void events.push(ev)));
        return yield* runPass(
          reactKernel,
          {
            task: "Read src/alpha.ts and summarize it.",
            availableToolSchemas: TOOLS,
            allToolSchemas: TOOLS,
            providerName: "ollama",
            modelId: "cogito:8b",
            contextProfile: { tier: "local", maxTokens: 2048, explicitNumCtx: 2048 },
          },
          { maxIterations: 5, strategy: "reactive", kernelType: "react", taskId: "fix1-kv-cause", modelId: "cogito:8b" },
        );
      }).pipe(
        Effect.provide(Layer.mergeAll(scriptedLLM(turns, captured), toolLayer, EventBusLive)),
        provideTestEnvelope,
      ),
    );

    const kvEvents = events.filter(
      (e): e is Extract<AgentEvent, { _tag: "GuardFiredEmitted" }> =>
        e._tag === "GuardFiredEmitted" && e.guard === "kv_prefix_stability" && e.outcome === "pass",
    );
    expect(kvEvents.length).toBeGreaterThanOrEqual(1);
    for (const ev of kvEvents) {
      expect(ev.metadata?.cause).toBe("append-once-tool-result-budget");
    }
  }, 20000);
});

describe("Fix 2: a tool result is sized once and history is never rewritten", () => {
  /** Run scripted reads (one path per turn), then an answer; each path's content comes from `files`. */
  async function readFiles(
    files: Readonly<Record<string, string>>,
    opts: {
      readonly window?: number;
      readonly budget?: number;
      readonly cloud?: boolean;
      readonly root?: string;
      /** An earlier thread's file-read result, which this run never sized. */
      readonly carried?: string;
    } = {},
  ): Promise<readonly CompletionRequest[]> {
    const window = opts.window ?? 32_768;
    const model = opts.cloud ? "claude-sonnet-4-6" : "cogito:8b";
    const captured: CompletionRequest[] = [];
    const turns: readonly Turn[] = [
      ...Object.keys(files).map((path) => ({ calls: [{ name: "file-read", args: { path } }] })),
      { text: "I read every file and the summary is complete." },
    ];
    const filesLayer = mockToolServiceLayer({
      execute: (req) => Effect.succeed({ success: true, result: files[basename(String(req.arguments?.path))] ?? "" }),
      getTool: (name) =>
        Effect.succeed({ name, description: name, parameters: TOOLS.find((t) => t.name === name)?.parameters ?? [] }),
    });
    await withFileRoot(opts.root ?? tmpdir(), () =>
      Effect.runPromise(
        executeReActKernel({
          task: "Read the files and summarize them.",
          availableToolSchemas: TOOLS,
          allToolSchemas: TOOLS,
          metaTools: { recall: true },
          providerName: opts.cloud ? "anthropic" : "ollama",
          modelId: model,
          contextProfile: { tier: opts.cloud ? "frontier" : "local", maxTokens: window, explicitNumCtx: window },
          maxIterations: 10,
          taskId: "exact-history",
          ...(opts.budget !== undefined ? { resultCompression: { budget: opts.budget } } : {}),
          ...(opts.carried !== undefined
            ? {
                initialMessages: [
                  { role: "user" as const, content: "Read old.ts." },
                  { role: "assistant" as const, content: "", toolCalls: [{ id: "old", name: "file-read", arguments: { path: "old.ts" } }] },
                  { role: "tool_result" as const, toolCallId: "old", toolName: "file-read", content: opts.carried },
                ],
              }
            : {}),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              scriptedLLM(turns, captured, { provider: opts.cloud ? "anthropic" : "ollama", model, supportsPromptCaching: opts.cloud === true }),
              filesLayer,
              EventBusLive,
            ),
          ),
          provideTestEnvelope,
        ),
      ),
    );
    expect(captured).toHaveLength(turns.length);
    return captured;
  }

  /** The thread without the harness's request-only trailing message. */
  const history = (req: CompletionRequest): readonly string[] => {
    const lastTurn = req.messages.findLastIndex((m) => m.role !== "user");
    return req.messages.slice(0, lastTurn + 1).map((m) => JSON.stringify(m));
  };
  const results = (req: CompletionRequest): readonly unknown[] =>
    req.messages.filter((m) => m.role === "tool").map((m) => m.content);
  const rows = (name: string, chars: number): string =>
    Array.from({ length: Math.ceil(chars / 40) }, (_, i) => `${name} row ${i} `.padEnd(39, "x")).join("\n").slice(0, chars);

  for (const cloud of [false, true]) {
    it(`${cloud ? "cloud" : "local"}: a 20,000-char result arrives exact and every request extends the one before it byte for byte`, async () => {
      const files = { "f0.ts": rows("f0", 20_000), "f1.ts": rows("f1", 9000), "f2.ts": rows("f2", 9000), "f3.ts": rows("f3", 9000) };
      const requests = await readFiles(files, { cloud });
      expect(results(requests.at(-1)!)).toEqual(Object.values(files));
      for (let i = 1; i < requests.length; i++) {
        const before = history(requests[i - 1]!);
        expect(history(requests[i]!).slice(0, before.length)).toEqual(before);
      }
    }, 25000);
  }

  it("the user's own budget wins over the window, in both directions", async () => {
    const small = await readFiles({ "a.ts": rows("a", 3000) }, { budget: 1000, root: tmp() });
    expect(String(results(small[1]!)[0])).toContain("too large to show here");
    const text = rows("a", 12_000);
    const large = await readFiles({ "a.ts": text }, { window: 8192, budget: 12_000, root: tmp() });
    expect(results(large[1]!)[0]).toBe(text);
    const carried = await readFiles({ "a.ts": "short" }, { window: 8192, budget: 12_000, carried: text });
    expect(results(carried[0]!)[0]).toBe(text);
  }, 25000);

  it("an oversize result becomes the notice, on the turn that first offers recall, and its file is exact", async () => {
    const root = tmp();
    const text = rows("listing", 26_875);
    const requests = await readFiles({ "a.ts": text, "b.ts": "short" }, { window: 16_384, root });
    const toolNames = (req: CompletionRequest) => (req.tools ?? []).map((t) => t.name);
    expect(toolNames(requests[0]!)).not.toContain("recall");
    const notice = String(results(requests[1]!)[0]);
    expect(notice.split("\n")).toHaveLength(3);
    expect(notice).toMatch(/recall\(\{"key": "_tool_result_\d+"/);
    expect(toolNames(requests[1]!)).toContain("recall");
    const path = /file-read\((\{"path":"[^"]+"\})\)/.exec(notice)?.[1];
    expect(readFileSync(join(root, String(JSON.parse(path ?? "{}").path)), "utf8")).toBe(text);
    // The notice is history like any other result: the next request repeats it.
    expect(results(requests[2]!)).toEqual([notice, "short"]);
  }, 25000);
});

describe("Fix 3: toolsWithheld disables provedNative bypass so <tool_call> text is refused/re-asked", () => {
  it("normalizeThinkResponse parses <tool_call> text when toolsWithheld === true even after prior native calls", async () => {
    const priorNativeThought = makeStep("thought", "", {
      assistantTurn: {
        disposition: "calls",
        consumedSpans: [],
        callIds: ["call-0-0"],
        deliverableText: "",
        source: "native",
        dialect: "native-fc",
      },
    });
    const state = makeKernelState({
      status: "thinking",
      iteration: 2,
      steps: [priorNativeThought],
    });
    const input = makeKernelInput({
      task: "Inspect src/alpha.ts and summarize it.",
      availableToolSchemas: TOOLS,
      allToolSchemas: TOOLS,
      toolCallResolver: new NativeFCStrategy(),
    });
    const context: KernelContext = {
      input,
      profile: CONTEXT_PROFILES.mid,
      toolCallingDriver: new NativeFCDriver(),
      hooks: {
        onThought: () => Effect.void,
        onAction: () => Effect.void,
        onObservation: () => Effect.void,
        onDone: () => Effect.void,
        onError: () => Effect.void,
      },
    };
    const toolSurface: ResolvedToolSurface = {
      universe: TOOLS,
      visible: TOOLS,
      callable: TOOLS,
      reasons: new Map(),
    };
    const toolCallText = '<tool_call>{"name": "file-read", "arguments": {"path": "src/alpha.ts"}}</tool_call>';

    const res = await Effect.runPromise(
      normalizeThinkResponse({
        state,
        context,
        toolSurface,
        gatedToolSchemas: TOOLS,
        llmTools: [],
        systemPromptWithDriver: "sys",
        conversationMessages: [{ role: "user", content: "task" }],
        missingRequiredForPressure: [],
        surfaceDeniedTool: false,
        surfaceGateNarrowed: false,
        deniedToolNames: [],
        accumulatedContent: toolCallText,
        accumulatedThinking: "",
        accumulatedUsage: usage,
        accumulatedLogprobs: [],
        accumulatedToolCalls: [],
        accumulatedStopReason: "end_turn",
        toolsWithheld: true,
      }).pipe(Effect.provide(EventBusLive)),
    );

    expect(res._tag).toBe("continue");
    if (res._tag === "continue") {
      expect(res.assistantTurn.meta.callIds.length).toBeGreaterThan(0);
      expect(res.assistantTurn.meta.source).toBe("text");
      expect(withheldTurnCalledTool(true, res.assistantTurn.meta, [])).toBe(true);
    }
  }, 15000);
});

describe("Fix 4: broken-tool-exit returns null whenever state.status !== 'thinking'", () => {
  const tenFailures = Array.from({ length: 10 }, (_, i) =>
    makeStep("observation", `web-search error #${i}`, {
      toolCallId: `c${i}`,
      observationResult: makeObservationResult("web-search", false, `web-search error #${i}`),
    }),
  );

  it("reproduces 01MAX9NMHZ6D5C7H2E7VKT37M9: returns null when failureStreak >= 10 and state.status === 'acting', fires when state.status === 'thinking'", async () => {
    const input = makeKernelInput({
      task: "Search the web for latest benchmarks.",
      requiredTools: ["web-search"],
      availableToolSchemas: TOOLS,
      allToolSchemas: TOOLS,
    });
    const options: KernelRunOptions = makeKernelRunOptions({ maxIterations: 20, taskId: "fix4-broken-acting" });

    // When think just queued valid native tool calls -> state.status === "acting": MUST return null!
    const actingState = makeKernelState({
      status: "acting",
      iteration: 11,
      steps: tenFailures,
      meta: {
        pendingToolCalls: [{ id: "call-11-0", name: "file-read", arguments: { path: "src/alpha.ts" } }],
      },
    } as never);
    const actingExit = await Effect.runPromise(
      proposeBrokenToolExit({ state: actingState, input, options }).pipe(Effect.provide(EventBusLive)),
    );
    expect(actingExit).toBeNull();

    // Non-thinking statuses all return null
    for (const status of ["observing", "evaluating", "done", "failed"] as const) {
      const s = makeKernelState({ status, iteration: 11, steps: tenFailures } as never);
      const res = await Effect.runPromise(
        proposeBrokenToolExit({ state: s, input, options }).pipe(Effect.provide(EventBusLive)),
      );
      expect(res).toBeNull();
    }

    // When status === "thinking" -> MUST still propose the required_tool_quota exit!
    const thinkingState = makeKernelState({
      status: "thinking",
      iteration: 11,
      steps: tenFailures,
    } as never);
    const thinkingExit = await Effect.runPromise(
      proposeBrokenToolExit({ state: thinkingState, input, options }).pipe(Effect.provide(EventBusLive)),
    );
    expect(thinkingExit).not.toBeNull();
    expect(thinkingExit!.decision).toBe("accept");
    expect(thinkingExit!.state.status).toBe("failed");
    expect(thinkingExit!.state.meta.terminalSite).toBe("broken-tool-exit");
    expect(thinkingExit!.state.error).toContain("Required tool unavailable: web-search (failed 10 consecutive attempts)");
  }, 15000);
});
