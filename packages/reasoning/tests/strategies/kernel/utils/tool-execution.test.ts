import { describe, it, expect } from "bun:test";
import { Effect, Option, Ref } from "effect";
import {
  truncateForDisplay,
  executeToolCall,
  executeNativeToolCall,
  type ToolExecutionResult,
} from "../../../../src/kernel/capabilities/act/tool-execution.js";
import { makeObservationResult } from "../../../../src/kernel/utils/observation-helpers.js";
import type { ToolServiceInstance } from "../../../../src/kernel/state/kernel-state.js";
import { currentScratchpadStore, makeRecallHandler } from "@reactive-agents/tools";
import { rootContext } from "@reactive-agents/core";
import { withRunScope } from "@reactive-agents/core/internal/run-scope";

// ── makeObservationResult ────────────────────────────────────────────────────

describe("makeObservationResult", () => {
  it("produces correct category and resultKind for file-write success", () => {
    const result = makeObservationResult("file-write", true, "✓ Written to ./out.txt");
    expect(result.success).toBe(true);
    expect(result.toolName).toBe("file-write");
    expect(result.displayText).toBe("✓ Written to ./out.txt");
    expect(result.category).toBe("file-write");
    expect(result.resultKind).toBe("side-effect");
    expect(result.preserveOnCompaction).toBe(false);
  });

  it("produces error resultKind on failure", () => {
    const result = makeObservationResult("web-search", false, "[Tool error: timeout]");
    expect(result.success).toBe(false);
    expect(result.category).toBe("web-search");
    expect(result.resultKind).toBe("error");
    expect(result.preserveOnCompaction).toBe(true);
  });

  it("produces data resultKind for data-fetching tools", () => {
    const result = makeObservationResult("web-search", true, "1. Result A: http://a.com");
    expect(result.resultKind).toBe("data");
    expect(result.preserveOnCompaction).toBe(false);
  });

  it("preserves on compaction for error category", () => {
    // Custom tool that maps to "custom" category with success=false
    const result = makeObservationResult("unknown-tool", false, "error msg");
    expect(result.preserveOnCompaction).toBe(true);
  });
});

// ── truncateForDisplay ───────────────────────────────────────────────────────

describe("truncateForDisplay", () => {
  it("returns short strings unchanged", () => {
    const short = "Hello, world!";
    expect(truncateForDisplay(short, 100)).toBe(short);
  });

  it("truncates long strings with head+tail and omitted count", () => {
    const long = "A".repeat(200);
    const result = truncateForDisplay(long, 100);
    expect(result).toContain("[...100 chars omitted...]");
    expect(result.length).toBeLessThan(200);
    // Head portion (50 chars) + tail portion (50 chars) + marker
    expect(result.startsWith("A".repeat(50))).toBe(true);
    expect(result.endsWith("A".repeat(50))).toBe(true);
  });

  it("returns exact-length strings unchanged", () => {
    const exact = "B".repeat(50);
    expect(truncateForDisplay(exact, 50)).toBe(exact);
  });
});

// ── executeToolCall ──────────────────────────────────────────────────────────

describe("executeToolCall", () => {
  const noneToolService: Option.Option<ToolServiceInstance> = Option.none();

  it("returns 'not available' message when ToolService is None", async () => {
    const result = await Effect.runPromise(
      executeToolCall(
        noneToolService,
        { tool: "web-search", input: '{"query": "test"}' },
        {},
      ),
    );
    expect(result.content).toContain("ToolService is not available");
    expect(result.content).toContain("web-search");
    expect(result.observationResult.success).toBe(false);
  });

  it("returns 'not available' for recall when ToolService is None", async () => {
    const result = await Effect.runPromise(
      executeToolCall(
        noneToolService,
        { tool: "recall", input: '{"key": "_tool_result_1"}' },
        {},
      ),
    );
    // recall is now a real tool — without ToolService it shows the not-available message
    expect(result.content).toContain("ToolService is not available");
    expect(result.observationResult.success).toBe(false);
  });

  it("executes tool call successfully with mock ToolService", async () => {
    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
        execute: (_input) =>
          Effect.succeed({
            result: JSON.stringify({ data: "hello world" }),
            success: true,
          }),
        getTool: (_name) =>
          Effect.succeed({
            parameters: [{ name: "query", type: "string", required: true }],
          }),
    });

    const result = await Effect.runPromise(
      executeToolCall(
        mockToolService,
        { tool: "custom-tool", input: '{"query": "test"}' },
        {},
      ),
    );
    expect(result.observationResult.success).toBe(true);
    expect(result.content).toBeTruthy();
  });

  it("enriches error with schema hint on tool execution failure", async () => {
    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
        execute: (_input) => Effect.fail(new Error("Missing required field: path")),
        getTool: (_name) =>
          Effect.succeed({
            parameters: [
              { name: "path", type: "string", required: true },
              { name: "content", type: "string", required: true },
            ],
          }),
        // Required by ToolServiceInstance; the error path now consults it to
        // decide whether a recovery hint may name a tool (e.g. list-directory).
        listTools: () => Effect.succeed([]),
    });

    const result = await Effect.runPromise(
      executeToolCall(
        mockToolService,
        { tool: "file-write", input: '{}' },
        {},
      ),
    );
    expect(result.observationResult.success).toBe(false);
    expect(result.content).toContain("Tool error");
    expect(result.content).toContain("Missing required field: path");
    expect(result.content).toContain("Expected: file-write");
    expect(result.content).toContain('"path"');
    expect(result.content).toContain('"content"');
  });

  it("falls back to plain error when getTool also fails", async () => {
    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
        execute: (_input) => Effect.fail(new Error("connection refused")),
        getTool: (_name) => Effect.fail(new Error("tool registry unavailable")),
        // Required by ToolServiceInstance; the error path now consults it to
        // decide whether a recovery hint may name a tool (e.g. list-directory).
        listTools: () => Effect.succeed([]),
    });

    const result = await Effect.runPromise(
      executeToolCall(
        mockToolService,
        { tool: "unknown-tool", input: '{"x": 1}' },
        {},
      ),
    );
    expect(result.observationResult.success).toBe(false);
    expect(result.content).toContain("Tool error: connection refused");
    // No "Expected:" suffix since getTool also failed
    expect(result.content).not.toContain("Expected:");
  });

  it("normalizes file-write output to compact form", async () => {
    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
        execute: (_input) =>
          Effect.succeed({
            result: JSON.stringify({ written: true, path: "/tmp/output.txt" }),
            success: true,
          }),
        getTool: (_name) =>
          Effect.succeed({
            parameters: [{ name: "path", type: "string", required: true }],
          }),
    });

    const result = await Effect.runPromise(
      executeToolCall(
        mockToolService,
        { tool: "file-write", input: '{"path": "/tmp/output.txt", "content": "hello"}' },
        {},
      ),
    );
    expect(result.observationResult.success).toBe(true);
    expect(result.content).toContain("Written to");
  });

  // 2026-09-03: http-get's own handler returns `{status, statusText, body}`
  // (packages/tools/src/skills/http-client.ts), but normalizeObservation's
  // HTML-strip branch checked `parsed.content` — a field http-get never
  // emits — so the strip never fired and raw HTML tags rode into context.
  // The tool's own description falsely claims "HTML pages are automatically
  // stripped to plain text."
  it("strips HTML from an http-get result's `body` field (not the nonexistent `content` field)", async () => {
    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
      execute: (_input) =>
        Effect.succeed({
          result: JSON.stringify({
            status: 200,
            statusText: "OK",
            body: "<html><head><script>evil()</script><style>.x{}</style></head><body><p>Hello world</p></body></html>",
          }),
          success: true,
        }),
      getTool: (_name) => Effect.succeed({ parameters: [{ name: "url", type: "string", required: true }] }),
    });

    const result = await Effect.runPromise(
      executeToolCall(mockToolService, { tool: "http-get", input: '{"url": "https://example.com"}' }, {}),
    );
    expect(result.content).toContain("Hello world");
    expect(result.content).not.toContain("<script>");
    expect(result.content).not.toContain("<style>");
    expect(result.content).not.toContain("<html>");
  });

  it("resolves plain string input to first required parameter", async () => {
    let capturedArgs: Record<string, unknown> = {};
    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
        execute: (input) => {
          capturedArgs = input.arguments;
          return Effect.succeed({ result: "ok", success: true });
        },
        getTool: (_name) =>
          Effect.succeed({
            parameters: [{ name: "query", type: "string", required: true }],
          }),
    });

    await Effect.runPromise(
      executeToolCall(
        mockToolService,
        { tool: "web-search", input: "effect typescript" },
        {},
      ),
    );
    expect(capturedArgs).toEqual({ query: "effect typescript" });
  });

  it("uses agentId and sessionId from config", async () => {
    let capturedAgentId = "";
    let capturedSessionId = "";
    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
        execute: (input) => {
          capturedAgentId = input.agentId;
          capturedSessionId = input.sessionId;
          return Effect.succeed({ result: "ok", success: true });
        },
        getTool: (_name) =>
          Effect.succeed({
            parameters: [{ name: "query", type: "string", required: true }],
          }),
    });

    await Effect.runPromise(
      executeToolCall(
        mockToolService,
        { tool: "web-search", input: '{"query": "test"}' },
        { agentId: "my-agent", sessionId: "sess-123" },
      ),
    );
    expect(capturedAgentId).toBe("my-agent");
    expect(capturedSessionId).toBe("sess-123");
  });

  it("defaults agentId and sessionId when not provided", async () => {
    let capturedAgentId = "";
    let capturedSessionId = "";
    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
        execute: (input) => {
          capturedAgentId = input.agentId;
          capturedSessionId = input.sessionId;
          return Effect.succeed({ result: "ok", success: true });
        },
        getTool: (_name) =>
          Effect.succeed({
            parameters: [{ name: "query", type: "string", required: true }],
          }),
    });

    await Effect.runPromise(
      executeToolCall(
        mockToolService,
        { tool: "web-search", input: '{"query": "test"}' },
        {},
      ),
    );
    expect(capturedAgentId).toBe("reasoning-agent");
    expect(capturedSessionId).toBe("reasoning-session");
  });

  it("uses shell-execute fullOutput for compression and stored recall key", async () => {
    const commits = Array.from({ length: 5 }, (_, i) => ({
      sha: `sha-${i}`,
      commit: { author: { name: `author-${i}`, date: `2026-03-${10 + i}` }, message: `msg-${i}` },
    }));
    const fullJson = JSON.stringify(commits);
    const scratchpad = new Map<string, string>();

    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
        execute: (_input) =>
          Effect.succeed({
            success: true,
            result: {
              executed: true,
              output: fullJson.slice(0, 120),
              fullOutput: fullJson,
              truncated: true,
              exitCode: 0,
            },
          }),
        getTool: (_name) =>
          Effect.succeed({
            parameters: [{ name: "command", type: "string", required: true }],
          }),
    });

    const result = await Effect.runPromise(
      executeToolCall(
        mockToolService,
        { tool: "shell-execute", input: '{"command":"gh api repos/x/y/commits?per_page=5"}' },
        {
          compression: { budget: 120, previewItems: 5, autoStore: true },
          scratchpad,
        },
      ),
    );

    expect(result.storedKey).toBeDefined();
    expect(result.content).toContain("Array(5)");
    expect(result.content).toContain("[4]");
    expect(scratchpad.has(result.storedKey!)).toBe(true);
    expect(scratchpad.get(result.storedKey!)!).toContain('"sha":"sha-4"');
  });

  it("surfaces delegated child tools from spawn-agent results", async () => {
    const execResult = await Effect.runPromise(
      executeNativeToolCall(
        {
          execute: () =>
            Effect.succeed({
              success: true,
              result: {
                subAgentName: "price-researcher",
                success: true,
                summary: "XRP price is $1.33",
                tokensUsed: 42,
                delegatedToolsUsed: ["web-search"],
              },
            }),
          getTool: () => Effect.fail(new Error("not used")),
        } as ToolServiceInstance,
        {
          id: "call-1",
          name: "spawn-agent",
          arguments: { task: "Find the XRP price" },
        },
        "reasoning-agent",
        "reasoning-session",
      ),
    );

    expect((execResult as ToolExecutionResult & { delegatedToolsUsed?: readonly string[] }).delegatedToolsUsed).toEqual(["web-search"]);
    expect(execResult.success).toBe(true);
    expect(execResult.content).toContain('Sub-agent "price-researcher"');
  });
});

// ── executeNativeToolCall + the run's scratchpad (same Map as recall tool) ───

/** A fresh run scope: its tool stores (scratchpad included) start empty. */
const inFreshRun = withRunScope(rootContext("tool-execution-test", "agent"));

describe("executeNativeToolCall recall store alignment", () => {
  it("stores overflow in the run's scratchpad so recall retrieves _tool_result keys", async () => {
    // recall with no explicit store reads the current run's scratchpad.
    const recall = makeRecallHandler();

    const commits = Array.from({ length: 5 }, (_, i) => ({
      sha: `sha-${i}`,
      commit: { author: { name: `author-${i}`, date: `2026-03-${10 + i}` }, message: `msg-${i}` },
    }));
    const fullJson = JSON.stringify(commits);

    const mockToolService: ToolServiceInstance = {
      execute: (_input) =>
        Effect.succeed({
          success: true,
          result: {
            executed: true,
            output: fullJson.slice(0, 120),
            fullOutput: fullJson,
            truncated: true,
            exitCode: 0,
          },
        }),
      getTool: (_name) =>
        Effect.succeed({
          parameters: [{ name: "command", type: "string", required: true }],
        }),
    };

    const toolCall = {
      id: "call-1",
      name: "shell-execute",
      arguments: { command: "gh api repos/x/y/commits?per_page=5" },
    };

    const { execResult, readBack } = await Effect.runPromise(
      Effect.gen(function* () {
        const shared = yield* Ref.get(yield* currentScratchpadStore);
        const execResult = yield* executeNativeToolCall(
          mockToolService,
          toolCall,
          "reasoning-agent",
          "reasoning-session",
          { compression: { budget: 120, previewItems: 5, autoStore: true }, scratchpad: shared },
        );
        const readBack =
          execResult.storedKey === undefined
            ? undefined
            : yield* recall({ key: execResult.storedKey, full: true } as Record<string, unknown>);
        return { execResult, readBack };
      }).pipe(inFreshRun),
    );

    expect(execResult.storedKey).toBeDefined();
    expect(readBack).not.toEqual(expect.objectContaining({ found: false }));
    expect((readBack as { content?: string }).content).toContain('"sha":"sha-4"');
  });
});

// ── Bug 1 (2026-08-16 superseded): FC path stores the full result under
// `storedKey`/`fullContent` WITHOUT an inline recall-hint nudge — grounding is
// now enforced deterministically by the exit gate's unconsumed-evidence
// redirect (decide/termination-signals.ts), which resolves `storedKey` → full
// scratchpad content itself before an answer is accepted, rather than depending on the
// model choosing to call recall() off a text hint (measured unreliable:
// fired correctly 5/5 times in a live run, ignored 5/5 times). The FC
// message content stays a clean compressed preview with no hint text.

describe("executeNativeToolCall FC compression (no recall-hint dependency)", () => {
  it("stores the full result under storedKey and keeps the FC message content hint-free", async () => {
    const longResult = "Line " + Array.from({ length: 60 }, (_, i) => `Result line ${i}: data-${i}`).join("\n");
    const mockToolService: ToolServiceInstance = {
      execute: () => Effect.succeed({ result: longResult, success: true }),
      getTool: (_name: string) => Effect.succeed({ parameters: [{ name: "query", type: "string", required: true }] }),
      listTools: () => Effect.succeed([]),
    };

    const toolCall = { id: "call-fc-1", name: "web-search", arguments: { query: "test" } };
    const execResult = await Effect.runPromise(
      Effect.gen(function* () {
        const shared = yield* Ref.get(yield* currentScratchpadStore);
        return yield* executeNativeToolCall(
          mockToolService,
          toolCall,
          "agent",
          "session",
          { compression: { budget: 200, previewItems: 3, autoStore: true }, scratchpad: shared },
        );
      }).pipe(inFreshRun),
    );

    expect(execResult.storedKey).toBeDefined();
    // The full content is deterministically recoverable via storedKey/fullContent,
    // not via a text hint the model has to notice and act on.
    expect(execResult.fullContent).toBe(longResult);
    expect(execResult.content).not.toContain("full text is stored");
    expect(execResult.content).not.toContain("recall(");
  });
});

// ── extractObservationFacts ─────────────────────────────────────────────────

import { extractObservationFacts } from "../../../../src/kernel/capabilities/act/tool-execution.js";
import { LLMService } from "@reactive-agents/llm-provider";
import { Layer } from "effect";

describe("extractObservationFacts", () => {
  it("returns undefined for meta-tools (brief, pulse, recall, find)", async () => {
    const mockLLMLayer = Layer.succeed(LLMService, {
      complete: () => Effect.succeed({ content: "should not be called" }),
    } as any);

    for (const metaTool of ["brief", "pulse", "recall", "find", "final-answer"]) {
      const result = await Effect.runPromise(
        extractObservationFacts(metaTool, "x".repeat(2000), {}, 800).pipe(
          Effect.provide(mockLLMLayer),
        ),
      );
      expect(result).toBeUndefined();
    }
  });

  it("returns undefined for results within compression budget", async () => {
    const mockLLMLayer = Layer.succeed(LLMService, {
      complete: () => Effect.succeed({ content: "should not be called" }),
    } as any);

    const result = await Effect.runPromise(
      extractObservationFacts("web-search", "short result", { query: "test" }, 800).pipe(
        Effect.provide(mockLLMLayer),
      ),
    );
    expect(result).toBeUndefined();
  });

  it("calls LLM and returns extracted facts for large results", async () => {
    const largeResult = "XRP price is $1.34 according to CoinGecko. " + "x".repeat(1000);
    let capturedPrompt = "";
    const mockLLMLayer = Layer.succeed(LLMService, {
      complete: (params: any) => {
        capturedPrompt = params.messages[0]?.content ?? "";
        return Effect.succeed({
          content: "- XRP: $1.34 (CoinGecko)\n- 24h volume: $1.9B",
        });
      },
    } as any);

    const result = await Effect.runPromise(
      extractObservationFacts("web-search", largeResult, { query: "XRP price" }, 100).pipe(
        Effect.provide(mockLLMLayer),
      ),
    );

    expect(result).toBeDefined();
    expect(result).toContain("XRP");
    expect(result).toContain("$1.34");
    expect(capturedPrompt).toContain("web-search");
    expect(capturedPrompt).toContain("XRP price");
  });

  it("returns undefined when LLM extraction fails", async () => {
    const mockLLMLayer = Layer.succeed(LLMService, {
      complete: () => Effect.fail(new Error("LLM unavailable")),
    } as any);

    const result = await Effect.runPromise(
      extractObservationFacts("web-search", "x".repeat(1000), { query: "test" }, 100).pipe(
        Effect.provide(mockLLMLayer),
      ),
    );
    expect(result).toBeUndefined();
  });

  // Item 289 / B5: reject <think>-only monologue and reasoning preambles.
  it("returns undefined when visible content is empty and only provider thinking is present (B5)", async () => {
    const mockLLMLayer = Layer.succeed(LLMService, {
      complete: () =>
        Effect.succeed({
          content: "",
          thinking: "The user wants me to extract key data points from this tool result. Let me look at what's here.",
        }),
    } as any);
    const result = await Effect.runPromise(
      extractObservationFacts("cortex", "status: ok; " + "x".repeat(1200), { op: "runs.list" }, 200).pipe(
        Effect.provide(mockLLMLayer),
      ),
    );
    expect(result).toBeUndefined();
  });

  it("returns undefined when response.content contains only a <think> block (B5)", async () => {
    const mockLLMLayer = Layer.succeed(LLMService, {
      complete: () =>
        Effect.succeed({
          content: "<think>The user wants me to extract key data points. Let me read the JSON.</think>",
        }),
    } as any);
    const result = await Effect.runPromise(
      extractObservationFacts("cortex", "status: ok; " + "x".repeat(1200), { op: "runs.list" }, 200).pipe(
        Effect.provide(mockLLMLayer),
      ),
    );
    expect(result).toBeUndefined();
  });

  it("returns undefined when visible content is an un-tagged reasoning preamble (B5)", async () => {
    const mockLLMLayer = Layer.succeed(LLMService, {
      complete: () =>
        Effect.succeed({
          content: "The user wants me to extract key data points from this tool result. Let me look at what's here.",
        }),
    } as any);
    const result = await Effect.runPromise(
      extractObservationFacts("cortex", "status: ok; " + "x".repeat(1200), { op: "runs.list" }, 200).pipe(
        Effect.provide(mockLLMLayer),
      ),
    );
    expect(result).toBeUndefined();
  });

  it("returns clean visible bullet facts when <think> precedes real visible output (B5)", async () => {
    const mockLLMLayer = Layer.succeed(LLMService, {
      complete: () =>
        Effect.succeed({
          content: "<think>Let me pull the key fields.</think>\n- status: ok\n- items: 1, 2, 3",
        }),
    } as any);
    const result = await Effect.runPromise(
      extractObservationFacts("cortex", "status: ok; " + "x".repeat(1200), { op: "runs.list" }, 200).pipe(
        Effect.provide(mockLLMLayer),
      ),
    );
    expect(result).toBe("- status: ok\n- items: 1, 2, 3");
  });

  // W6b-B: systemPrompt and traceContext forwarding into gatewayComplete
  it("forwards explicit systemPrompt and traceContext (taskId + iteration) to LLMService.complete", async () => {
    let capturedReq: { systemPrompt?: string; traceContext?: { taskId?: string; iteration?: number } } | undefined;
    const mockLLMLayer = Layer.succeed(LLMService, {
      complete: (params: { systemPrompt?: string; traceContext?: { taskId?: string; iteration?: number } }) => {
        capturedReq = params;
        return Effect.succeed({ content: "- price: $1.34" });
      },
    } as any);

    const result = await Effect.runPromise(
      extractObservationFacts(
        "web-search",
        "XRP price is $1.34. " + "x".repeat(1000),
        { query: "XRP" },
        100,
        { taskId: "task-w6b", iteration: 3 },
        "Pinned system prompt prefix",
      ).pipe(Effect.provide(mockLLMLayer)),
    );

    expect(result).toBe("- price: $1.34");
    expect(capturedReq?.systemPrompt).toBe("Pinned system prompt prefix");
    expect(capturedReq?.traceContext).toEqual({ taskId: "task-w6b", iteration: 3 });
  });

  it("falls back to withEnvContext(undefined) when systemPrompt is omitted", async () => {
    let capturedSystemPrompt: string | undefined;
    const mockLLMLayer = Layer.succeed(LLMService, {
      complete: (params: { systemPrompt?: string }) => {
        capturedSystemPrompt = params.systemPrompt;
        return Effect.succeed({ content: "- ok: true" });
      },
    } as any);

    const result = await Effect.runPromise(
      extractObservationFacts(
        "web-search",
        "status ok " + "x".repeat(1000),
        { query: "status" },
        100,
        { taskId: "task-fallback", iteration: 1 },
      ).pipe(Effect.provide(mockLLMLayer)),
    );

    expect(result).toBe("- ok: true");
    expect(typeof capturedSystemPrompt).toBe("string");
    expect((capturedSystemPrompt ?? "").length).toBeGreaterThan(0);
  });
});

// ── #58: a tool result that fails JSON.stringify fails loudly, at the point
// of cause, naming the tool — not silently (undefined) or generically
// (uncaught circular-structure TypeError) downstream.

describe("non-JSON-serializable tool results (#58)", () => {
  it("executeToolCall: undefined result fails with a message naming the tool", async () => {
    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
        execute: (_input) => Effect.succeed({ result: undefined, success: true }),
        getTool: (_name) => Effect.succeed({ parameters: [] }),
    });

    const result = await Effect.runPromise(
      executeToolCall(mockToolService, { tool: "bad-tool", input: "{}" }, {}),
    );
    expect(result.observationResult.success).toBe(false);
    expect(result.content).toContain("bad-tool");
    expect(result.content).toContain("undefined");
  });

  it("executeToolCall: circular-reference result fails with a message naming the tool, not an uncaught throw", async () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    const mockToolService: Option.Option<ToolServiceInstance> = Option.some({
        execute: (_input) => Effect.succeed({ result: circular, success: true }),
        getTool: (_name) => Effect.succeed({ parameters: [] }),
    });

    const result = await Effect.runPromise(
      executeToolCall(mockToolService, { tool: "circular-tool", input: "{}" }, {}),
    );
    expect(result.observationResult.success).toBe(false);
    expect(result.content).toContain("circular-tool");
  });

  it("executeNativeToolCall: undefined result fails with a message naming the tool", async () => {
    const mockToolService: ToolServiceInstance = {
      execute: (_input) => Effect.succeed({ result: undefined, success: true }),
      getTool: (_name) => Effect.succeed({ parameters: [] }),
    };

    const result = await Effect.runPromise(
      executeNativeToolCall(
        mockToolService,
        { id: "call-1", name: "bad-tool", arguments: {} },
        "reasoning-agent",
        "reasoning-session",
      ),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain("bad-tool");
    expect(result.content).toContain("undefined");
  });

  it("executeNativeToolCall: circular-reference result fails with a message naming the tool, not an uncaught throw", async () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    const mockToolService: ToolServiceInstance = {
      execute: (_input) => Effect.succeed({ result: circular, success: true }),
      getTool: (_name) => Effect.succeed({ parameters: [] }),
    };

    const result = await Effect.runPromise(
      executeNativeToolCall(
        mockToolService,
        { id: "call-1", name: "circular-tool", arguments: {} },
        "reasoning-agent",
        "reasoning-session",
      ),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain("circular-tool");
  });
});

// ── code-execute that did not execute is a FAILED tool call. The tool
// handler resolves normally with `{ executed: false, error }`, so the tool
// service reports success:true; before the fix the kernel trusted that and
// emitted tool-call-end ok:true, hiding the failure from failure counting and
// from the isError tool_result path.

describe("code-execute executed:false is a failed observation", () => {
  const notExecuted = { executed: false, error: "SyntaxError: Unexpected token" };
  const service = (result: unknown): ToolServiceInstance => ({
    execute: (_input) => Effect.succeed({ result, success: true }),
    getTool: (_name) => Effect.succeed({ parameters: [] }),
  });

  it("executeNativeToolCall: success false, error detail kept", async () => {
    const result = await Effect.runPromise(
      executeNativeToolCall(
        service(notExecuted),
        { id: "call-1", name: "code-execute", arguments: { code: "1 +" } },
        "reasoning-agent",
        "reasoning-session",
      ),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain("SyntaxError");
  });

  it("executeToolCall: observation success false (string payload too)", async () => {
    const result = await Effect.runPromise(
      executeToolCall(
        Option.some(service(JSON.stringify(notExecuted))),
        { tool: "code-execute", input: JSON.stringify({ code: "1 +" }) },
        {},
      ),
    );
    expect(result.observationResult.success).toBe(false);
    expect(result.content).toContain("SyntaxError");
  });

  it("executed:true stays a success; other tools are not affected", async () => {
    const ok = await Effect.runPromise(
      executeNativeToolCall(
        service({ executed: true, result: 2, output: "", exitCode: 0 }),
        { id: "call-2", name: "code-execute", arguments: { code: "1+1" } },
        "reasoning-agent",
        "reasoning-session",
      ),
    );
    expect(ok.success).toBe(true);
    const other = await Effect.runPromise(
      executeNativeToolCall(
        service(notExecuted),
        { id: "call-3", name: "custom-tool", arguments: {} },
        "reasoning-agent",
        "reasoning-session",
      ),
    );
    expect(other.success).toBe(true);
  });
});
