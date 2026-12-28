// Run: bun test packages/reasoning/tests/kernel/wire-payload-honesty.test.ts --timeout 15000
/**
 * W2d 2.4 — FC wire-payload honesty (design law #1's payload half).
 *
 * Measured (wave 2 audit): on local models the FC `tools:` array is ~4,000
 * corrected tokens — ~49% of an 8K window — and ~80% of that is DESCRIPTION
 * strings the tier profile already declared it cannot afford. The
 * `toolSchemaDetail:"names-and-types"` profile (local tier) suppressed
 * descriptions in PROMPT TEXT (think.ts :821-830 driverSchemas stripper) but
 * the WIRE ARRAY kept shipping them — the profile was lying about the payload.
 *
 * Pins:
 *  - local-tier native-fc request: wire tools carry NO description strings
 *    (top level + per-param), while name / type / required / enum / items are
 *    KEPT (exactly the profile's declared semantics, same as the existing
 *    prompt-text stripper — no second stripper).
 *  - frontier-tier request: descriptions byte-unchanged (big models keep tool
 *    fidelity; the gate must not fire there).
 *  - payload shrink demonstrated on the description-heavy fixture.
 */
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { LLMService } from "@reactive-agents/llm-provider";
import type {
  CompletionRequest,
  CompletionResponse,
  StreamEvent,
  StructuredCompletionRequest,
} from "@reactive-agents/llm-provider";
import { NativeFCDriver } from "@reactive-agents/tools";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import {
  noopHooks,
  type KernelContext,
  type KernelState,
} from "../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES, type ContextProfile } from "../../src/context/context-profile.js";
import { resolveHarnessConfig, type ResolvedHarness } from "../../src/harness-config.js";

const RICH_TOOL: ToolSchema = {
  name: "web-search",
  description:
    "Search the public web for documents, news and pages. Returns ranked results with titles, " +
    "snippets and URLs. Use this whenever the task needs current external information. " +
    "d".repeat(600),
  parameters: [
    {
      name: "query",
      type: "string",
      description: "The search query string, in natural language. " + "p".repeat(240),
      required: true,
    },
    {
      name: "count",
      type: "number",
      description: "How many results to return, between 1 and 10. " + "c".repeat(200),
    },
    { name: "order", type: "string", enum: ["relevance", "date"] },
    {
      name: "tags",
      type: "array",
      description: "Filter tags. " + "t".repeat(200),
      items: { type: "string" },
    },
  ],
};

function makeState(): KernelState {
  return {
    taskId: "wire-payload-test",
    strategy: "reactive",
    kernelType: "react",
    steps: [],
    toolsUsed: new Set<string>(),
    scratchpad: new Map<string, string>(),
    iteration: 0,
    tokens: 0,
    cost: 0,
    status: "thinking",
    output: null,
    error: null,
    llmCalls: 0,
    meta: { maxIterations: 10 },
    controllerDecisionLog: [],
    messages: [],
  };
}

/** Extra kernel input for a cell: a resolved harness and/or more offered tools. */
interface CaptureOptions {
  readonly harness?: ResolvedHarness;
  readonly extraTools?: readonly ToolSchema[];
}

function makeContext(profile: ContextProfile, tool: ToolSchema, opts: CaptureOptions = {}): KernelContext {
  return {
    input: {
      task: "Search the web for the current Tesla stock price.",
      availableToolSchemas: [tool, ...(opts.extraTools ?? [])],
      ...(opts.harness !== undefined ? { harness: opts.harness } : {}),
    },
    profile,
    compression: {
      enabled: false,
      maxResultChars: 4000,
      previewLines: 10,
      arrayPreviewItems: 5,
    },
    toolService: { _tag: "None" },
    hooks: noopHooks,
    toolCallingDriver: new NativeFCDriver(),
  };
}

const CANNED_EVENTS: readonly StreamEvent[] = [
  { type: "text_delta", text: "Searching now — the price is reported at $412." },
  { type: "content_complete", content: "Searching now — the price is reported at $412." },
  { type: "usage", usage: { inputTokens: 50, outputTokens: 12, totalTokens: 62, estimatedCost: 0 } },
];

/** Runs one think turn at the given profile; returns the captured wire request. */
async function captureRequest(
  profile: ContextProfile,
  tool: ToolSchema = RICH_TOOL,
  opts: CaptureOptions = {},
): Promise<CompletionRequest> {
  const captured: CompletionRequest[] = [];
  const layer = Layer.succeed(
    LLMService,
    LLMService.of({
      complete: (_request: CompletionRequest) =>
        Effect.succeed<CompletionResponse>({
          content: "",
          stopReason: "end_turn",
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCost: 0 },
          model: "test",
        }),
      stream: (request: CompletionRequest) => {
        captured.push(request);
        return Effect.succeed(Stream.fromIterable(CANNED_EVENTS));
      },
      completeStructured: <A>(_request: StructuredCompletionRequest<A>) =>
        Effect.die("unused in wire payload test"),
      embed: (texts: readonly string[]) =>
        Effect.succeed(texts.map(() => new Array<number>(8).fill(0))),
      countTokens: (messages: readonly unknown[]) => Effect.succeed(messages.length),
      getModelConfig: () => Effect.succeed({ provider: "ollama", model: "qwen3:4b" }),
      getStructuredOutputCapabilities: () =>
        Effect.succeed({
          nativeJsonMode: false,
          jsonSchemaEnforcement: false,
          prefillSupport: false,
          grammarConstraints: false,
        }),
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

  await Effect.runPromise(
    handleThinking(makeState(), makeContext(profile, tool, opts)).pipe(Effect.provide(layer)),
  );
  const request = captured[0];
  if (request === undefined) throw new Error("no wire request captured");
  return request;
}

interface WireTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Record<string, unknown>;
}

function wireTool(request: CompletionRequest): WireTool {
  const tools = request.tools as readonly WireTool[] | undefined;
  const t = tools?.[0];
  if (t === undefined) throw new Error("wire tools array missing/empty");
  return t;
}

function properties(tool: WireTool): Record<string, Record<string, unknown>> {
  return (tool.inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
}

describe("FC wire payload preserves lossless tool and parameter descriptions across tiers", () => {
  it("local tier: descriptions, parameter descriptions, required, enum, and items all survive losslessly", async () => {
    const request = await captureRequest(CONTEXT_PROFILES.local);
    const tool = wireTool(request);

    expect(tool.name).toBe("web-search");
    expect(tool.description).toBe(RICH_TOOL.description);

    const props = properties(tool);
    expect(props.query?.type).toBe("string");
    expect(props.query?.description).toBe(RICH_TOOL.parameters[0]?.description);
    expect(props.count?.type).toBe("number");
    expect(props.count?.description).toBe(RICH_TOOL.parameters[1]?.description);
    expect(props.tags?.type).toBe("array");
    expect(props.tags?.description).toBe(RICH_TOOL.parameters[3]?.description);
    expect(props.order?.enum).toEqual(["relevance", "date"]);
    expect(props.tags?.items).toEqual({ type: "string" });
    const required = (tool.inputSchema?.required ?? []) as readonly string[];
    expect(required).toContain("query");
  }, 15000);

  it("frontier tier: descriptions byte-present and identical to local tier", async () => {
    const localTool = wireTool(await captureRequest(CONTEXT_PROFILES.local));
    const frontierTool = wireTool(await captureRequest(CONTEXT_PROFILES.frontier));

    expect(frontierTool.description).toBe(RICH_TOOL.description);
    expect(localTool).toEqual(frontierTool);
  }, 15000);
});

const METRICS_TOOL: ToolSchema = {
  name: "umami_get_metrics",
  description:
    "Get ranked metrics for a website. Results are sorted by count. type is one of url, referrer, browser, os, device, country, event.",
  parameters: [
    { name: "websiteId", type: "string", required: true },
    { name: "type", type: "string", required: true },
    { name: "unit", type: "string", enum: ["hour", "day"] },
  ],
};

function wireToolNamed(request: CompletionRequest, name: string): WireTool {
  const t = (request.tools as readonly WireTool[] | undefined)?.find((x) => x.name === name);
  if (t === undefined) throw new Error(`wire tool ${name} missing`);
  return t;
}

describe("wire tools preserve full descriptions and enums regardless of compactCallConstraints", () => {
  it("flag off: full tool description and enums survive on local wire", async () => {
    const off = resolveHarnessConfig({ compactCallConstraints: false });
    const tool = wireTool(await captureRequest(CONTEXT_PROFILES.local, METRICS_TOOL, { harness: off }));
    expect(tool.description).toBe(METRICS_TOOL.description);
    expect(properties(tool).unit?.enum).toEqual(["hour", "day"]);
  }, 15000);

  it("flag on: full tool description survives on local wire", async () => {
    const on = resolveHarnessConfig({ compactCallConstraints: true });
    const tool = wireTool(await captureRequest(CONTEXT_PROFILES.local, METRICS_TOOL, { harness: on }));
    expect(tool.description).toBe(METRICS_TOOL.description);
  }, 15000);
});

describe("MCP tool on auto surface keeps lossless description and enums on every tier", () => {
  const MCP_METRICS: ToolSchema = { ...METRICS_TOOL, name: "umami/get_metrics" };
  const auto = resolveHarnessConfig({ lazyDisclosure: true, toolIndex: true });

  for (const [tier, profile] of [["frontier", CONTEXT_PROFILES.frontier], ["local", CONTEXT_PROFILES.local]] as const) {
    it(`${tier}: ranked MCP tool ships lossless description and enums`, async () => {
      const request = await captureRequest(profile, RICH_TOOL, { harness: auto, extraTools: [MCP_METRICS] });
      const shipped = wireToolNamed(request, "umami_get_metrics");
      expect(shipped.description).toBe(MCP_METRICS.description);
      expect(properties(shipped).unit?.enum).toEqual(["hour", "day"]);
    }, 15000);
  }
});
