// Run: bun run repo test packages/reasoning/tests/kernel/hil-r2-kv-cache-stability.test.ts
//
// Tier A red-on-cut pin for HIL Round 2: triple KV-cache prefix stability.
// Drives a 6-turn (iter 0..5) native-FC reactKernel run with `recall` registered
// and 2 large (>10KB) `file-read` results plus subsequent tool calls:
//   1. Constant toolSurfaceHash across iter 0..5 (nothing spills, so recall is never offered)
//   2. Byte-identical messages[0..k-1] across turns (no retroactive tool-result rewriting)
//   3. Zero msg[0] mutation between Turn 0 and Turn 1..5
//   4. Zero no-op `[answer]` volatileTail on turns 0..5
//   5. `guard:kv_prefix_stability:pass` emitted on projected tool-result turns
//   6. Premature blind recall read on Turn 0 refused at call time with `not-ready`
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Layer, Ref, Stream } from "effect";
import {
  LLMService,
  messageContentToString,
  type CompletionRequest,
  type CompletionResponse,
  type StreamEvent,
  type StructuredCompletionRequest,
} from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { type ToolCallSpec } from "@reactive-agents/tools";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { resolveHarnessConfig } from "../../src/harness-config.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { gateTurnToolCalls } from "../../src/kernel/capabilities/decide/tool-call-refusals.js";
import { initialKernelState, type KernelInput, type KernelRunOptions } from "../../src/kernel/state/kernel-state.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { HARNESS_STATUS_LABEL } from "../../src/kernel/state/guidance-channel.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

const LARGE_FILE_A = Array.from({ length: 300 }, (_, i) => `export const alpha_${i} = ${i} * 2; // alpha-payload-line`).join("\n");
const LARGE_FILE_B = Array.from({ length: 300 }, (_, i) => `export const beta_${i} = ${i} * 3; // beta-payload-line`).join("\n");
const REPORT_29KB = `${Array.from({ length: 510 }, (_, i) => `Section ${i}: verified report metric row ${i} with context.`).join("\n")}\nFINAL-REPORT-SENTINEL-29KB`;
const HUGE_FILE_36KB = `${Array.from({ length: 720 }, (_, i) => `export const huge_${i} = "${"z".repeat(30)}";`).join("\n")}\nHUGE-TAIL-SENTINEL`;
const SMALL_FILE_C = "export const gamma = 42;\n";

const TOOLS: readonly ToolSchema[] = [
  {
    name: "file-read",
    description: "Read a file from disk.",
    parameters: [{ name: "path", type: "string", description: "File path", required: true }],
  },
  {
    name: "file-write",
    description: "Write a file to disk.",
    parameters: [
      { name: "path", type: "string", description: "File path", required: true },
      { name: "content", type: "string", description: "Content", required: true },
    ],
  },
  {
    name: "recall",
    description: "Recall stored tool results or scratchpad notes.",
    parameters: [
      { name: "key", type: "string", description: "Stored key", required: true },
      { name: "content", type: "string", description: "Note content", required: false },
    ],
    scope: "domain",
  },
];

type Turn =
  | { readonly calls: readonly { readonly name: string; readonly args: Record<string, unknown> }[] }
  | { readonly text: string };

const usage = { inputTokens: 900, outputTokens: 200, totalTokens: 1100, estimatedCost: 0 };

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

function scriptedLLM(turns: readonly Turn[], captured: CompletionRequest[]) {
  return Layer.succeed(
    LLMService,
    LLMService.of({
      complete: (_r: CompletionRequest) =>
        Effect.succeed<CompletionResponse>({ content: "Done.", stopReason: "end_turn", usage, model: "test-local" }),
      stream: (request: CompletionRequest) => {
        captured.push(request);
        const n = captured.length - 1;
        const turn = turns[n] ?? { text: "Done." };
        return Effect.succeed(Stream.fromIterable(eventsFor(turn, n)));
      },
      completeStructured: <A>(_r: StructuredCompletionRequest<A>) => Effect.die("unused"),
      embed: (t: readonly string[]) => Effect.succeed(t.map(() => [0])),
      countTokens: (m: readonly unknown[]) => Effect.succeed(m.length),
      getModelConfig: () => Effect.succeed({ provider: "ollama", model: "cogito:8b" }),
      getStructuredOutputCapabilities: () =>
        Effect.succeed({ nativeJsonMode: false, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
      capabilities: () =>
        Effect.succeed({
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsSystemPrompt: true,
          supportsLogprobs: false,
          supportsNativeStreaming: true,
          supportsPromptCaching: false,
        }),
    }),
  );
}

const toolLayer = mockToolServiceLayer({
  execute: (req) =>
    Effect.sync(() => {
      const args = (req.arguments ?? {}) as Record<string, unknown>;
      if (req.toolName === "file-read") {
        const p = String(args.path ?? "");
        if (p.includes("alpha")) return { success: true, result: LARGE_FILE_A };
        if (p.includes("beta")) return { success: true, result: LARGE_FILE_B };
        if (p.includes("report.md")) return { success: true, result: REPORT_29KB };
        if (p.includes("huge.ts")) return { success: true, result: HUGE_FILE_36KB };
        return { success: true, result: SMALL_FILE_C };
      }
      if (req.toolName === "file-write") {
        return { success: true, result: `Wrote ${String(args.path ?? "file")}` };
      }
      return { success: true, result: "ok" };
    }),
  getTool: (name) =>
    Effect.succeed({
      name,
      description: `${name} tool`,
      parameters: TOOLS.find((t) => t.name === name)?.parameters ?? [],
    }),
});

const toolSurfaceHash = (req: CompletionRequest): string =>
  createHash("sha256").update(JSON.stringify(req.tools ?? [])).digest("hex");

const toolNames = (req: CompletionRequest): readonly string[] => (req.tools ?? []).map((t) => t.name);

const serializeMsg = (msg: CompletionRequest["messages"][number]): string => JSON.stringify(msg);

describe("HIL R2 — 6-turn KV-cache prefix stability", () => {
  it("keeps constant toolSurfaceHash, byte-identical messages[0..k-1] across 2 >10KB reads, zero msg[0] mutation, zero no-op [answer] tail, and emits guard:kv_prefix_stability:pass", async () => {
    expect(LARGE_FILE_A.length).toBeGreaterThan(10_000);
    expect(LARGE_FILE_B.length).toBeGreaterThan(10_000);

    const turns: readonly Turn[] = [
      { calls: [{ name: "file-read", args: { path: "src/alpha.ts" } }] },
      { calls: [{ name: "file-read", args: { path: "src/beta.ts" } }] },
      { calls: [{ name: "file-read", args: { path: "src/gamma.ts" } }] },
      { calls: [{ name: "file-read", args: { path: "src/delta.ts" } }] },
      { calls: [{ name: "file-read", args: { path: "src/epsilon.ts" } }] },
      { text: "All five files inspected cleanly." },
    ];

    const captured: CompletionRequest[] = [];
    const events: AgentEvent[] = [];

    const kernelInput: KernelInput = {
      task: "Inspect the source files in this workspace and summarize what they export.",
      availableToolSchemas: TOOLS,
      allToolSchemas: TOOLS,
      providerName: "ollama",
      modelId: "cogito:8b",
      contextProfile: { tier: "local", maxTokens: 32_768, explicitNumCtx: 32_768 },
      resultCompression: { budget: 20_000, previewItems: 5, autoStore: true, codeTransform: false },
      harness: resolveHarnessConfig({ observationMasking: { enabled: false } }),
    };

    const opts: KernelRunOptions = {
      maxIterations: 8,
      strategy: "reactive",
      kernelType: "react",
      taskId: "kv-cache-6-turn",
      modelId: "cogito:8b",
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Effect.sync(() => void events.push(ev)));
        return yield* runPass(reactKernel, kernelInput, opts);
      }).pipe(
        Effect.provide(Layer.mergeAll(scriptedLLM(turns, captured), toolLayer, EventBusLive)),
        provideTestEnvelope,
      ),
    );

    // Must observe all 6 think turns (iter 0..5).
    expect(captured.length).toBe(6);

    // 1. Constant toolSurfaceHash across iter 0..5; nothing is stored, so recall is never offered.
    const hashes = captured.map(toolSurfaceHash);
    expect(toolNames(captured[0]!)).not.toContain("recall");
    for (let i = 1; i < captured.length; i++) {
      expect(hashes[i]).toBe(hashes[0]);
    }

    // 2. System prompt byte-identical across iter 0..5.
    for (let i = 1; i < captured.length; i++) {
      expect(captured[i]!.systemPrompt).toBe(captured[0]!.systemPrompt);
    }

    // 3. Zero msg[0] mutation across iter 0..5.
    const msg0Turn0 = serializeMsg(captured[0]!.messages[0]!);
    expect(messageContentToString(captured[0]!.messages[0]!.content)).not.toContain(HARNESS_STATUS_LABEL);
    expect(messageContentToString(captured[0]!.messages[0]!.content)).not.toContain("Outstanding requirements:");
    for (let i = 1; i < captured.length; i++) {
      expect(serializeMsg(captured[i]!.messages[0]!)).toBe(msg0Turn0);
    }

    // 4. Zero no-op `[answer]` volatileTail on turns 0..5.
    for (let i = 0; i < captured.length; i++) {
      for (const m of captured[i]!.messages) {
        const text = messageContentToString(m.content);
        expect(text).not.toContain("- [answer]");
      }
    }

    // 5. Byte-identical stable prefix messages[0..k-1] across turns 0..5
    //    (k = stableMessageCount, i.e. the entire persisted thread before any
    //    request-only guidance tail), and both >10KB file-read results remain
    //    byte-identical across all subsequent turns.
    for (let i = 1; i < captured.length; i++) {
      const prevReq = captured[i - 1]!;
      const currReq = captured[i]!;
      const k = prevReq.stableMessageCount ?? prevReq.messages.length;
      expect(k).toBeGreaterThanOrEqual(1);
      expect(currReq.messages.length).toBeGreaterThan(k);
      for (let j = 0; j < k; j++) {
        expect(serializeMsg(currReq.messages[j]!)).toBe(serializeMsg(prevReq.messages[j]!));
      }
    }
    const alphaOnTurn1 = serializeMsg(captured[1]!.messages[2]!);
    const betaOnTurn2 = serializeMsg(captured[2]!.messages[4]!);
    for (let i = 2; i < captured.length; i++) {
      expect(serializeMsg(captured[i]!.messages[2]!)).toBe(alphaOnTurn1);
    }
    for (let i = 3; i < captured.length; i++) {
      expect(serializeMsg(captured[i]!.messages[4]!)).toBe(betaOnTurn2);
    }

    // 6. Observable activity `guard:kv_prefix_stability:pass@append-once-tool-result-budget` emitted on projected tool-result turns.
    const kvEvents = events.filter(
      (e): e is Extract<AgentEvent, { _tag: "GuardFiredEmitted" }> =>
        e._tag === "GuardFiredEmitted" && e.guard === "kv_prefix_stability" && e.outcome === "pass",
    );
    expect(kvEvents.length).toBeGreaterThanOrEqual(5);
    for (const ev of kvEvents) {
      expect(ev.metadata?.cause).toBe("append-once-tool-result-budget");
    }
  }, 20000);

  it("never mutates msg[0] on Turn 0 even when concrete contract requirements exist", async () => {
    const turns: readonly Turn[] = [
      { calls: [{ name: "file-read", args: { path: "src/gamma.ts" } }] },
      { calls: [{ name: "file-write", args: { path: "out.txt", content: "42" } }] },
      { text: "Wrote out.txt." },
    ];
    const captured: CompletionRequest[] = [];

    await Effect.runPromise(
      runPass(
        reactKernel,
        {
          task: "Read src/gamma.ts and write the result to out.txt.",
          requiredTools: ["file-read", "file-write"],
          availableToolSchemas: TOOLS,
          allToolSchemas: TOOLS,
          providerName: "ollama",
          modelId: "cogito:8b",
          contextProfile: { tier: "local", maxTokens: 32_768, explicitNumCtx: 32_768 },
        },
        { maxIterations: 5, strategy: "reactive", kernelType: "react", taskId: "kv-msg0-concrete", modelId: "cogito:8b" },
      ).pipe(
        Effect.provide(Layer.mergeAll(scriptedLLM(turns, captured), toolLayer, EventBusLive)),
        provideTestEnvelope,
      ),
    );

    expect(captured.length).toBeGreaterThanOrEqual(2);
    // msg[0] is the task alone; Turn 0 omits redundant Goal: tail when msg[0] already has exact task.
    expect(captured[0]!.messages).toHaveLength(1);
    expect(messageContentToString(captured[0]!.messages[0]!.content)).not.toContain("Outstanding requirements:");
    expect(serializeMsg(captured[1]!.messages[0]!)).toBe(serializeMsg(captured[0]!.messages[0]!));
  }, 20000);

  it("preserves bounded 29.4KB report.md full on 32K local window AND keeps oversized >32KB preview+ref byte-identical across turns", async () => {
    expect(REPORT_29KB.length).toBeGreaterThan(29_000);
    expect(REPORT_29KB.length).toBeLessThan(30_500);
    expect(HUGE_FILE_36KB.length).toBeGreaterThan(32_000);

    const turns: readonly Turn[] = [
      { calls: [{ name: "file-read", args: { path: "report.md" } }] },
      { calls: [{ name: "file-read", args: { path: "src/huge.ts" } }] },
      { calls: [{ name: "file-read", args: { path: "src/gamma.ts" } }] },
      { text: "Read report.md and inspected huge.ts and gamma.ts." },
    ];
    const captured: CompletionRequest[] = [];

    await Effect.runPromise(
      runPass(
        reactKernel,
        {
          task: "Read report.md, src/huge.ts, and src/gamma.ts and report the findings.",
          availableToolSchemas: TOOLS,
          allToolSchemas: TOOLS,
          providerName: "ollama",
          modelId: "cogito:8b",
          contextProfile: { tier: "local", maxTokens: 32_768, explicitNumCtx: 32_768 },
          resultCompression: { budget: 35_000, previewItems: 5, autoStore: true, codeTransform: false },
        },
        { maxIterations: 6, strategy: "reactive", kernelType: "react", taskId: "kv-29kb-and-36kb", modelId: "cogito:8b" },
      ).pipe(
        Effect.provide(Layer.mergeAll(scriptedLLM(turns, captured), toolLayer, EventBusLive)),
        provideTestEnvelope,
      ),
    );

    expect(captured.length).toBe(4);

    // 29.4KB report.md must render FULL (not blindfolded to 3,000 chars) on turn 1 and stay byte-identical on turns 2..3.
    const reportOnTurn1 = captured[1]!.messages[2]!;
    const reportText = messageContentToString(reportOnTurn1.content);
    expect(reportText).toContain("FINAL-REPORT-SENTINEL-29KB");
    expect(reportText).not.toContain("result_ref=");
    expect(serializeMsg(captured[2]!.messages[2]!)).toBe(serializeMsg(reportOnTurn1));
    expect(serializeMsg(captured[3]!.messages[2]!)).toBe(serializeMsg(reportOnTurn1));

    // Oversized >32KB huge.ts is a notice on turn 2 and stays byte-identical on turn 3.
    const hugeOnTurn2 = captured[2]!.messages[4]!;
    const hugeText = messageContentToString(hugeOnTurn2.content);
    expect(hugeText).toContain("too large to show here (preview only)");
    expect(hugeText).not.toContain("HUGE-TAIL-SENTINEL");
    expect(serializeMsg(captured[3]!.messages[4]!)).toBe(serializeMsg(hugeOnTurn2));

    // recall joins on the turn that shows the spilled preview, never earlier, and stays.
    expect(captured.map((r) => toolNames(r).includes("recall"))).toEqual([false, false, true, true]);
  }, 20000);

  it("an agent holding only MCP tools gains recall once a result has really spilled, not after a small one", async () => {
    const DOCS: ToolSchema = {
      name: "docs/fetch",
      description: "Fetch a page.",
      parameters: [{ name: "path", type: "string", description: "Page path", required: true }],
    };
    const tools = [DOCS, ...TOOLS.filter((t) => t.name === "recall")];
    const captured: CompletionRequest[] = [];
    const turns: readonly Turn[] = [
      { calls: [{ name: "docs_fetch", args: { path: "small" } }] },
      { calls: [{ name: "docs_fetch", args: { path: "huge" } }] },
      { text: "Read both pages." },
    ];
    await Effect.runPromise(
      runPass(
        reactKernel,
        {
          task: "Fetch the small page and the huge page, then summarize both.",
          availableToolSchemas: tools,
          allToolSchemas: tools,
          allowedTools: ["docs/*"],
          providerName: "ollama",
          modelId: "cogito:8b",
          contextProfile: { tier: "local", maxTokens: 32_768, explicitNumCtx: 32_768 },
        },
        { maxIterations: 5, strategy: "reactive", kernelType: "react", taskId: "kv-mcp-only-recall", modelId: "cogito:8b" },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            scriptedLLM(turns, captured),
            mockToolServiceLayer({
              execute: (req) =>
                Effect.succeed({ success: true, result: (req.arguments as { path?: string } | undefined)?.path === "huge" ? HUGE_FILE_36KB : SMALL_FILE_C }),
            }),
            EventBusLive,
          ),
        ),
        provideTestEnvelope,
      ),
    );
    expect(captured.map(toolNames)).toEqual([["docs_fetch"], ["docs_fetch"], ["recall", "docs_fetch"]]);
  }, 20000);

  it("refuses premature blind recall reads on Turn 0 at call time with not-ready even without recallFromStart flag", async () => {
    const state = {
      ...initialKernelState({ strategy: "reactive", kernelType: "react", maxIterations: 6 }),
      messages: [{ role: "user" as const, content: "Inspect alpha.ts" }],
    };
    const input: KernelInput = {
      task: "Inspect alpha.ts",
      availableToolSchemas: TOOLS,
      allToolSchemas: TOOLS,
    };
    const blindRead: ToolCallSpec = { id: "c-recall", name: "recall", arguments: { key: "invented_key" } };
    const gated = await Effect.runPromise(gateTurnToolCalls(state, input, [blindRead]));
    expect(gated.effective).toHaveLength(0);
    expect(gated.refused.map((r) => r.kind)).toEqual(["not-ready"]);
  }, 15000);
});
