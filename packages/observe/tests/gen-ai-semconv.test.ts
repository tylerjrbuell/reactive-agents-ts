// Run: bun run repo test packages/observe/tests/gen-ai-semconv.test.ts
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import * as otelApi from "@opentelemetry/api";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import {
  GEN_AI_SEMCONV_VERSION,
  GEN_AI_SEMCONV_SCHEMA_URL,
  GEN_AI_ATTRS,
  GEN_AI_OPERATIONS,
  normalizeGenAiProviderName,
  TracerConventionOptionsSchema,
  OpenInferenceTracerLayer,
  createOpenInferenceTracerLayer,
  createSpanMap,
  handleTracerEvent,
  type TracerConventionOptions,
} from "../src/index.js";

// ─── Test OTel setup ───

let exporter: InMemorySpanExporter;
let provider: NodeTracerProvider;

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  provider.register();
  otelApi.trace.setGlobalTracerProvider(provider);
});

afterEach(async () => {
  await provider.shutdown();
  otelApi.trace.disable();
});

// ─── Helpers ───

const NOW = 1_700_000_000_000;

const runWithLayer = <A, E>(
  tracerLayer: Layer.Layer<never, never, EventBus>,
  effect: Effect.Effect<A, E, EventBus>,
): Promise<A> => {
  const wired = tracerLayer.pipe(Layer.provide(EventBusLive));
  return Effect.runPromise(
    effect.pipe(Effect.provide(Layer.merge(EventBusLive, wired))),
  );
};

function getSpans() {
  return exporter.getFinishedSpans();
}

function spanByName(name: string) {
  return getSpans().find((s) => s.name === name);
}

// ─── Tests ───

describe("OpenTelemetry GenAI semantic conventions", () => {
  describe("version pinning and constants", () => {
    it("exports an explicit pinned semconv version and matching schema URL", () => {
      expect(GEN_AI_SEMCONV_VERSION).toBe("1.40.0");
      expect(GEN_AI_SEMCONV_SCHEMA_URL).toBe(
        `https://opentelemetry.io/schemas/${GEN_AI_SEMCONV_VERSION}`,
      );
      expect(GEN_AI_OPERATIONS).toEqual({
        CHAT: "chat",
        EXECUTE_TOOL: "execute_tool",
        INVOKE_AGENT: "invoke_agent",
      });
      expect(GEN_AI_ATTRS.OPERATION_NAME).toBe("gen_ai.operation.name");
      expect(GEN_AI_ATTRS.PROVIDER_NAME).toBe("gen_ai.provider.name");
      expect(GEN_AI_ATTRS.REQUEST_MODEL).toBe("gen_ai.request.model");
      expect(GEN_AI_ATTRS.RESPONSE_MODEL).toBe("gen_ai.response.model");
      expect(GEN_AI_ATTRS.REQUEST_MAX_TOKENS).toBe("gen_ai.request.max_tokens");
      expect(GEN_AI_ATTRS.RESPONSE_FINISH_REASONS).toBe(
        "gen_ai.response.finish_reasons",
      );
      expect(GEN_AI_ATTRS.USAGE_INPUT_TOKENS).toBe("gen_ai.usage.input_tokens");
      expect(GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS).toBe(
        "gen_ai.usage.output_tokens",
      );
      expect(GEN_AI_ATTRS.USAGE_CACHE_READ_INPUT_TOKENS).toBe(
        "gen_ai.usage.cache_read.input_tokens",
      );
      expect(GEN_AI_ATTRS.USAGE_CACHE_CREATION_INPUT_TOKENS).toBe(
        "gen_ai.usage.cache_creation.input_tokens",
      );
      expect(GEN_AI_ATTRS.TOOL_NAME).toBe("gen_ai.tool.name");
      expect(GEN_AI_ATTRS.TOOL_CALL_ID).toBe("gen_ai.tool.call.id");
      expect(GEN_AI_ATTRS.AGENT_NAME).toBe("gen_ai.agent.name");
      expect(GEN_AI_ATTRS.AGENT_ID).toBe("gen_ai.agent.id");
    }, 15000);

    it("normalizes known RA provider labels to OTel well-known provider names", () => {
      expect(normalizeGenAiProviderName("anthropic")).toBe("anthropic");
      expect(normalizeGenAiProviderName("openai")).toBe("openai");
      expect(normalizeGenAiProviderName("ollama")).toBe("ollama");
      expect(normalizeGenAiProviderName("bedrock")).toBe("aws.bedrock");
      expect(normalizeGenAiProviderName("gemini")).toBe("gcp.gemini");
      expect(normalizeGenAiProviderName("groq")).toBe("groq");
      expect(normalizeGenAiProviderName("custom-gateway")).toBe(
        "custom-gateway",
      );
    }, 15000);

    it("validates TracerConventionOptionsSchema with Effect Schema", () => {
      const decoded = Schema.decodeUnknownSync(TracerConventionOptionsSchema)({
        openInference: true,
        genAi: false,
      });
      expect(decoded).toEqual({ openInference: true, genAi: false });
    }, 15000);

    it("stamps instrumentationScope.schemaUrl when genAi is enabled and omits it when disabled", async () => {
      await runWithLayer(
        OpenInferenceTracerLayer,
        Effect.gen(function* () {
          const bus = yield* EventBus;
          yield* bus.publish({
            _tag: "AgentStarted",
            taskId: "schema-on",
            agentId: "agent-schema-on",
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            timestamp: NOW,
          });
          yield* bus.publish({
            _tag: "AgentCompleted",
            taskId: "schema-on",
            agentId: "agent-schema-on",
            success: true,
            totalIterations: 1,
            totalTokens: 10,
            durationMs: 20,
          });
        }),
      );

      const onSpan = spanByName("agent:agent-schema-on");
      expect(onSpan).toBeDefined();
      expect(onSpan!.instrumentationScope.schemaUrl).toBe(
        GEN_AI_SEMCONV_SCHEMA_URL,
      );

      await runWithLayer(
        createOpenInferenceTracerLayer({ genAi: false }),
        Effect.gen(function* () {
          const bus = yield* EventBus;
          yield* bus.publish({
            _tag: "AgentStarted",
            taskId: "schema-off",
            agentId: "agent-schema-off",
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            timestamp: NOW,
          });
          yield* bus.publish({
            _tag: "AgentCompleted",
            taskId: "schema-off",
            agentId: "agent-schema-off",
            success: true,
            totalIterations: 1,
            totalTokens: 10,
            durationMs: 20,
          });
        }),
      );

      const offSpan = spanByName("agent:agent-schema-off");
      expect(offSpan).toBeDefined();
      expect(offSpan!.instrumentationScope.schemaUrl).toBeUndefined();
    }, 15000);
  });

  describe("agent spans (invoke_agent)", () => {
    it("emits both OpenInference and gen_ai.* attributes on agent spans with display name", async () => {
      await runWithLayer(
        OpenInferenceTracerLayer,
        Effect.gen(function* () {
          const bus = yield* EventBus;
          yield* bus.publish({
            _tag: "AgentStarted",
            taskId: "t-agent-1",
            agentId: "agent-uuid-1",
            agentDisplayName: "Research Assistant",
            provider: "bedrock",
            model: "anthropic.claude-3-5-sonnet",
            timestamp: NOW,
          });
          yield* bus.publish({
            _tag: "AgentCompleted",
            taskId: "t-agent-1",
            agentId: "agent-uuid-1",
            success: true,
            totalIterations: 2,
            totalTokens: 450,
            durationMs: 900,
          });
        }),
      );

      const span = spanByName("agent:agent-uuid-1");
      expect(span).toBeDefined();
      // OpenInference attributes preserved
      expect(span!.attributes["openinference.span.kind"]).toBe("AGENT");
      expect(span!.attributes["llm.model_name"]).toBe(
        "anthropic.claude-3-5-sonnet",
      );
      expect(span!.attributes["llm.provider"]).toBe("bedrock");
      // GenAI attributes emitted alongside
      expect(span!.attributes["gen_ai.operation.name"]).toBe("invoke_agent");
      expect(span!.attributes["gen_ai.provider.name"]).toBe("aws.bedrock");
      expect(span!.attributes["gen_ai.request.model"]).toBe(
        "anthropic.claude-3-5-sonnet",
      );
      expect(span!.attributes["gen_ai.agent.id"]).toBe("agent-uuid-1");
      expect(span!.attributes["gen_ai.agent.name"]).toBe("Research Assistant");
    }, 15000);

    it("falls back to agentId for gen_ai.agent.name when agentDisplayName is absent or empty", async () => {
      await runWithLayer(
        OpenInferenceTracerLayer,
        Effect.gen(function* () {
          const bus = yield* EventBus;
          yield* bus.publish({
            _tag: "AgentStarted",
            taskId: "t-agent-2",
            agentId: "code-reviewer",
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            timestamp: NOW,
          });
          yield* bus.publish({
            _tag: "AgentCompleted",
            taskId: "t-agent-2",
            agentId: "code-reviewer",
            success: true,
            totalIterations: 1,
            totalTokens: 100,
            durationMs: 120,
          });
          yield* bus.publish({
            _tag: "AgentStarted",
            taskId: "t-agent-empty",
            agentId: "empty-display-agent",
            agentDisplayName: "",
            provider: "openai",
            model: "gpt-4o",
            timestamp: NOW,
          });
          yield* bus.publish({
            _tag: "AgentCompleted",
            taskId: "t-agent-empty",
            agentId: "empty-display-agent",
            success: true,
            totalIterations: 1,
            totalTokens: 50,
            durationMs: 60,
          });
        }),
      );

      const span = spanByName("agent:code-reviewer");
      expect(span).toBeDefined();
      expect(span!.attributes["gen_ai.agent.id"]).toBe("code-reviewer");
      expect(span!.attributes["gen_ai.agent.name"]).toBe("code-reviewer");

      const emptySpan = spanByName("agent:empty-display-agent");
      expect(emptySpan).toBeDefined();
      expect(emptySpan!.attributes["gen_ai.agent.id"]).toBe(
        "empty-display-agent",
      );
      expect(emptySpan!.attributes["gen_ai.agent.name"]).toBe(
        "empty-display-agent",
      );
    }, 15000);
  });

  describe("LLM spans (chat) — request, response, usage, and cache tokens", () => {
    it("emits full OpenInference and gen_ai.* attributes including max_tokens, finish_reasons, and cache tokens", async () => {
      await runWithLayer(
        OpenInferenceTracerLayer,
        Effect.gen(function* () {
          const bus = yield* EventBus;

          yield* bus.publish({
            _tag: "AgentStarted",
            taskId: "t-llm-1",
            agentId: "a-llm-1",
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            timestamp: NOW,
          });

          yield* bus.publish({
            _tag: "LLMRequestStarted",
            taskId: "t-llm-1",
            requestId: "t-llm-1:0:complete",
            model: "claude-sonnet-4-6",
            provider: "anthropic",
          });

          yield* bus.publish({
            _tag: "LLMExchangeEmitted",
            taskId: "t-llm-1",
            iteration: 0,
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            requestKind: "complete",
            systemPrompt: "You are helpful.",
            messages: [{ role: "user", content: "Hello" }],
            toolSchemaNames: [],
            maxTokens: 4096,
            response: {
              content: "Hi there!",
              stopReason: "end_turn",
              tokensIn: 1200,
              tokensOut: 250,
              cacheReadTokensIn: 900,
              cacheCreationTokensIn: 200,
              durationMs: 310,
            },
            timestamp: NOW + 310,
          });

          yield* bus.publish({
            _tag: "LLMRequestCompleted",
            taskId: "t-llm-1",
            requestId: "t-llm-1:0:complete",
            model: "claude-sonnet-4-6-20260101",
            provider: "anthropic",
            durationMs: 310,
            tokensUsed: 1450,
            tokensIn: 1200,
            tokensOut: 250,
            cached: true,
            cacheReadTokensIn: 900,
            cacheCreationTokensIn: 200,
            estimatedCost: 0.0024,
            priceSource: "price-book",
          });

          yield* bus.publish({
            _tag: "AgentCompleted",
            taskId: "t-llm-1",
            agentId: "a-llm-1",
            success: true,
            totalIterations: 1,
            totalTokens: 1450,
            durationMs: 350,
          });
        }),
      );

      const llmSpan = spanByName("llm:anthropic/claude-sonnet-4-6");
      expect(llmSpan).toBeDefined();

      // OpenInference attributes preserved
      expect(llmSpan!.attributes["openinference.span.kind"]).toBe("LLM");
      expect(llmSpan!.attributes["llm.model_name"]).toBe("claude-sonnet-4-6");
      expect(llmSpan!.attributes["llm.provider"]).toBe("anthropic");
      expect(llmSpan!.attributes["llm.token_count.prompt"]).toBe(1200);
      expect(llmSpan!.attributes["llm.token_count.completion"]).toBe(250);
      expect(llmSpan!.attributes["llm.token_count.total"]).toBe(1450);

      // GenAI attributes emitted alongside
      expect(llmSpan!.attributes["gen_ai.operation.name"]).toBe("chat");
      expect(llmSpan!.attributes["gen_ai.provider.name"]).toBe("anthropic");
      expect(llmSpan!.attributes["gen_ai.request.model"]).toBe(
        "claude-sonnet-4-6",
      );
      expect(llmSpan!.attributes["gen_ai.response.model"]).toBe(
        "claude-sonnet-4-6-20260101",
      );
      expect(llmSpan!.attributes["gen_ai.request.max_tokens"]).toBe(4096);
      expect(llmSpan!.attributes["gen_ai.response.finish_reasons"]).toEqual([
        "end_turn",
      ]);
      expect(llmSpan!.attributes["gen_ai.usage.input_tokens"]).toBe(1200);
      expect(llmSpan!.attributes["gen_ai.usage.output_tokens"]).toBe(250);
      expect(
        llmSpan!.attributes["gen_ai.usage.cache_read.input_tokens"],
      ).toBe(900);
      expect(
        llmSpan!.attributes["gen_ai.usage.cache_creation.input_tokens"],
      ).toBe(200);
    }, 15000);

    it("preserves explicit zero cache token counts and omits cache attributes when unreported", async () => {
      const tracer = provider.getTracer("cache-test");
      const spans = createSpanMap();

      // Case 1: provider explicitly reported 0 cache read, omitted cache creation
      handleTracerEvent(tracer, spans, {
        _tag: "LLMRequestStarted",
        taskId: "t-cache",
        requestId: "req-zero",
        model: "gpt-4o",
        provider: "openai",
      });
      handleTracerEvent(tracer, spans, {
        _tag: "LLMRequestCompleted",
        taskId: "t-cache",
        requestId: "req-zero",
        model: "gpt-4o",
        provider: "openai",
        durationMs: 100,
        tokensUsed: 500,
        tokensIn: 400,
        tokensOut: 100,
        cacheReadTokensIn: 0,
      });

      // Case 2: neither cache field reported
      handleTracerEvent(tracer, spans, {
        _tag: "LLMRequestStarted",
        taskId: "t-cache",
        requestId: "req-none",
        model: "qwen3:14b",
        provider: "ollama",
      });
      handleTracerEvent(tracer, spans, {
        _tag: "LLMRequestCompleted",
        taskId: "t-cache",
        requestId: "req-none",
        model: "qwen3:14b",
        provider: "ollama",
        durationMs: 200,
        tokensUsed: 1000,
      });

      const zeroSpan = spanByName("llm:openai/gpt-4o");
      expect(zeroSpan).toBeDefined();
      expect(
        zeroSpan!.attributes["gen_ai.usage.cache_read.input_tokens"],
      ).toBe(0);
      expect(
        "gen_ai.usage.cache_creation.input_tokens" in zeroSpan!.attributes,
      ).toBe(false);

      const noneSpan = spanByName("llm:ollama/qwen3:14b");
      expect(noneSpan).toBeDefined();
      expect(
        "gen_ai.usage.cache_read.input_tokens" in noneSpan!.attributes,
      ).toBe(false);
      expect(
        "gen_ai.usage.cache_creation.input_tokens" in noneSpan!.attributes,
      ).toBe(false);
      // Fallback split stays consistent with OpenInference
      expect(noneSpan!.attributes["gen_ai.usage.input_tokens"]).toBe(700);
      expect(noneSpan!.attributes["gen_ai.usage.output_tokens"]).toBe(300);
      // Absent max_tokens / finish_reasons are omitted, never fabricated
      expect("gen_ai.request.max_tokens" in noneSpan!.attributes).toBe(false);
      expect("gen_ai.response.finish_reasons" in noneSpan!.attributes).toBe(
        false,
      );
    }, 15000);

    it("ignores LLMExchangeEmitted when no matching open LLM span exists", () => {
      const tracer = provider.getTracer("exchange-orphan-test");
      const spans = createSpanMap();

      handleTracerEvent(tracer, spans, {
        _tag: "LLMExchangeEmitted",
        taskId: "untracked",
        iteration: 0,
        provider: "openai",
        model: "gpt-4o",
        requestKind: "complete",
        systemPrompt: undefined,
        messages: [],
        toolSchemaNames: [],
        maxTokens: 512,
        response: { content: "hi", stopReason: "stop" },
        timestamp: NOW,
      });

      expect(spans.llmCalls.size).toBe(0);
      expect(getSpans()).toHaveLength(0);
    }, 15000);

    it("correlates streamed LLMExchangeEmitted and omits empty stopReason", () => {
      const tracer = provider.getTracer("exchange-stream-test");
      const spans = createSpanMap();

      handleTracerEvent(tracer, spans, {
        _tag: "LLMRequestStarted",
        taskId: "t-stream",
        requestId: "t-stream:2:stream",
        model: "gpt-4o",
        provider: "openai",
      });
      handleTracerEvent(tracer, spans, {
        _tag: "LLMExchangeEmitted",
        taskId: "t-stream",
        iteration: 2,
        provider: "openai",
        model: "gpt-4o",
        requestKind: "stream",
        systemPrompt: undefined,
        messages: [],
        toolSchemaNames: [],
        maxTokens: 1024,
        response: { content: "chunk", stopReason: "" },
        timestamp: NOW,
      });
      handleTracerEvent(tracer, spans, {
        _tag: "LLMRequestCompleted",
        taskId: "t-stream",
        requestId: "t-stream:2:stream",
        model: "gpt-4o",
        provider: "openai",
        durationMs: 80,
        tokensUsed: 150,
        tokensIn: 100,
        tokensOut: 50,
      });

      const llmSpan = spanByName("llm:openai/gpt-4o")!;
      expect(llmSpan.attributes["gen_ai.request.max_tokens"]).toBe(1024);
      expect("gen_ai.response.finish_reasons" in llmSpan.attributes).toBe(
        false,
      );
    }, 15000);
  });

  describe("tool spans (execute_tool)", () => {
    it("emits both OpenInference and gen_ai.* attributes on tool spans", async () => {
      await runWithLayer(
        OpenInferenceTracerLayer,
        Effect.gen(function* () {
          const bus = yield* EventBus;

          yield* bus.publish({
            _tag: "AgentStarted",
            taskId: "t-tool-1",
            agentId: "a-tool-1",
            provider: "gemini",
            model: "gemini-2.5-pro",
            timestamp: NOW,
          });

          yield* bus.publish({
            _tag: "ToolCallStarted",
            taskId: "t-tool-1",
            toolName: "web-search",
            callId: "call_abc123",
            iteration: 1,
            timestamp: NOW + 10,
          });

          yield* bus.publish({
            _tag: "ToolCallCompleted",
            taskId: "t-tool-1",
            toolName: "web-search",
            callId: "call_abc123",
            durationMs: 42,
            success: true,
            args: { query: "otel genai semconv" },
            result: { hits: 3 },
          });

          yield* bus.publish({
            _tag: "AgentCompleted",
            taskId: "t-tool-1",
            agentId: "a-tool-1",
            success: true,
            totalIterations: 1,
            totalTokens: 200,
            durationMs: 150,
          });
        }),
      );

      const agentSpan = spanByName("agent:a-tool-1");
      expect(agentSpan!.attributes["gen_ai.provider.name"]).toBe("gcp.gemini");

      const toolSpan = spanByName("tool:web-search");
      expect(toolSpan).toBeDefined();
      // OpenInference preserved
      expect(toolSpan!.attributes["openinference.span.kind"]).toBe("TOOL");
      expect(toolSpan!.attributes["tool.name"]).toBe("web-search");
      // GenAI emitted alongside
      expect(toolSpan!.attributes["gen_ai.operation.name"]).toBe(
        "execute_tool",
      );
      expect(toolSpan!.attributes["gen_ai.tool.name"]).toBe("web-search");
      expect(toolSpan!.attributes["gen_ai.tool.call.id"]).toBe("call_abc123");
    }, 15000);
  });

  describe("convention toggles (openInference / genAi)", () => {
    const lifecycleEvents: readonly AgentEvent[] = [
      {
        _tag: "AgentStarted",
        taskId: "t-toggle",
        agentId: "a-toggle",
        agentDisplayName: "Toggle Agent",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        timestamp: NOW,
      },
      {
        _tag: "LLMRequestStarted",
        taskId: "t-toggle",
        requestId: "t-toggle:0:complete",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
      },
      {
        _tag: "LLMExchangeEmitted",
        taskId: "t-toggle",
        iteration: 0,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        requestKind: "complete",
        systemPrompt: "sys",
        messages: [],
        toolSchemaNames: [],
        maxTokens: 2048,
        response: { content: "ok", stopReason: "end_turn" },
        timestamp: NOW + 10,
      },
      {
        _tag: "LLMRequestCompleted",
        taskId: "t-toggle",
        requestId: "t-toggle:0:complete",
        model: "claude-sonnet-4-6",
        provider: "anthropic",
        durationMs: 50,
        tokensUsed: 300,
        tokensIn: 200,
        tokensOut: 100,
        cacheReadTokensIn: 50,
        cacheCreationTokensIn: 25,
      },
      {
        _tag: "ToolCallStarted",
        taskId: "t-toggle",
        toolName: "file-read",
        callId: "call-toggle-1",
        iteration: 0,
      },
      {
        _tag: "ToolCallCompleted",
        taskId: "t-toggle",
        toolName: "file-read",
        callId: "call-toggle-1",
        durationMs: 5,
        success: true,
        args: { path: "README.md" },
        result: "contents",
      },
      {
        _tag: "AgentCompleted",
        taskId: "t-toggle",
        agentId: "a-toggle",
        success: true,
        totalIterations: 1,
        totalTokens: 300,
        durationMs: 80,
      },
    ];

    async function runLifecycle(options?: TracerConventionOptions) {
      await runWithLayer(
        createOpenInferenceTracerLayer(options),
        Effect.gen(function* () {
          const bus = yield* EventBus;
          for (const event of lifecycleEvents) {
            yield* bus.publish(event);
          }
        }),
      );
    }

    it("emits only OpenInference attributes when genAi is disabled", async () => {
      await runLifecycle({ genAi: false });

      const spans = getSpans();
      expect(spans).toHaveLength(3);

      for (const span of spans) {
        const genAiKeys = Object.keys(span.attributes).filter((k) =>
          k.startsWith("gen_ai."),
        );
        expect(genAiKeys).toEqual([]);
      }

      const agentSpan = spanByName("agent:a-toggle")!;
      const llmSpan = spanByName("llm:anthropic/claude-sonnet-4-6")!;
      const toolSpan = spanByName("tool:file-read")!;

      expect(agentSpan.attributes["openinference.span.kind"]).toBe("AGENT");
      expect(llmSpan.attributes["openinference.span.kind"]).toBe("LLM");
      expect(llmSpan.attributes["llm.token_count.prompt"]).toBe(200);
      expect(toolSpan.attributes["openinference.span.kind"]).toBe("TOOL");
      expect(toolSpan.attributes["tool.name"]).toBe("file-read");
    }, 15000);

    it("emits only gen_ai.* attributes when openInference is disabled", async () => {
      await runLifecycle({ openInference: false });

      const spans = getSpans();
      expect(spans).toHaveLength(3);

      const forbiddenOiKeys = [
        "openinference.span.kind",
        "llm.model_name",
        "llm.provider",
        "llm.token_count.prompt",
        "llm.token_count.completion",
        "llm.token_count.total",
        "tool.name",
        "tool.parameters",
        "tool.output",
      ];

      for (const span of spans) {
        for (const key of forbiddenOiKeys) {
          expect(key in span.attributes).toBe(false);
        }
      }

      const agentSpan = spanByName("agent:a-toggle")!;
      const llmSpan = spanByName("llm:anthropic/claude-sonnet-4-6")!;
      const toolSpan = spanByName("tool:file-read")!;

      expect(agentSpan.attributes["gen_ai.operation.name"]).toBe(
        "invoke_agent",
      );
      expect(agentSpan.attributes["gen_ai.agent.name"]).toBe("Toggle Agent");
      expect(llmSpan.attributes["gen_ai.operation.name"]).toBe("chat");
      expect(llmSpan.attributes["gen_ai.usage.input_tokens"]).toBe(200);
      expect(llmSpan.attributes["gen_ai.request.max_tokens"]).toBe(2048);
      expect(llmSpan.attributes["gen_ai.response.finish_reasons"]).toEqual([
        "end_turn",
      ]);
      expect(toolSpan.attributes["gen_ai.operation.name"]).toBe("execute_tool");
      expect(toolSpan.attributes["gen_ai.tool.name"]).toBe("file-read");
      expect(toolSpan.attributes["gen_ai.tool.call.id"]).toBe("call-toggle-1");
    }, 15000);

    it("supports direct handleTracerEvent toggle options", () => {
      const tracer = provider.getTracer("direct-toggle");
      const spans = createSpanMap();

      handleTracerEvent(
        tracer,
        spans,
        {
          _tag: "ToolCallStarted",
          taskId: "t-direct",
          toolName: "calc",
          callId: "c-1",
        },
        { openInference: false, genAi: true },
      );
      handleTracerEvent(
        tracer,
        spans,
        {
          _tag: "ToolCallCompleted",
          taskId: "t-direct",
          toolName: "calc",
          callId: "c-1",
          durationMs: 2,
          success: true,
        },
        { openInference: false, genAi: true },
      );

      const toolSpan = spanByName("tool:calc")!;
      expect("openinference.span.kind" in toolSpan.attributes).toBe(false);
      expect(toolSpan.attributes["gen_ai.operation.name"]).toBe("execute_tool");
      expect(toolSpan.attributes["gen_ai.tool.name"]).toBe("calc");
      expect(toolSpan.attributes["gen_ai.tool.call.id"]).toBe("c-1");
    }, 15000);

    it("omits both conventions when both openInference and genAi are disabled", async () => {
      await runLifecycle({ openInference: false, genAi: false });

      const spans = getSpans();
      expect(spans).toHaveLength(3);
      for (const span of spans) {
        expect(span.instrumentationScope.schemaUrl).toBeUndefined();
        expect(
          Object.keys(span.attributes).some(
            (k) => k.startsWith("gen_ai.") || k.startsWith("openinference."),
          ),
        ).toBe(false);
      }
    }, 15000);

    it("re-exports GenAI semconv symbols through reactive-agents/observe", async () => {
      const mod = (await import("reactive-agents/observe")) as Record<
        string,
        unknown
      >;
      expect(mod["GEN_AI_SEMCONV_VERSION"]).toBe(GEN_AI_SEMCONV_VERSION);
      expect(mod["GEN_AI_SEMCONV_SCHEMA_URL"]).toBe(GEN_AI_SEMCONV_SCHEMA_URL);
      expect(typeof mod["createOpenInferenceTracerLayer"]).toBe("function");
      expect(typeof mod["normalizeGenAiProviderName"]).toBe("function");
    }, 15000);
  });
});
