import { Effect } from "effect";
import { describe, it, expect, beforeEach } from "bun:test";

import {
  createAgentTool,
  createRemoteAgentTool,
  createSpawnAgentTool,
  createSpawnAgentsTool,
  createSubAgentExecutor,
  executeAgentTool,
  executeRemoteAgentTool,
  finalizeSubAgentResult,
  MAX_RECURSION_DEPTH,
  DEFAULT_SPAWN_AGENT_TIMEOUT_MS,
  DEFAULT_SPAWN_AGENTS_TIMEOUT_MS,
  type RemoteAgentClient,
} from "../src/adapters/agent-tool-adapter.js";

describe("Agent Tool Adapter", () => {
  describe("createAgentTool", () => {
    it("should create a tool definition from a local agent config", () => {
      const agent = {
        name: "Research Agent",
        description: "Research agent for finding information",
        capabilities: [
          { type: "tool" as const, name: "webSearch" },
          { type: "memory" as const, name: "semantic" },
        ],
      };

      const tool = createAgentTool("research", agent);

      expect(tool.name).toBe("research");
      expect(tool.description).toBe("Research agent for finding information");
      expect(tool.source).toBe("function");
      expect(tool.riskLevel).toBe("medium");
      expect(tool.timeoutMs).toBe(60_000);
      expect(tool.requiresApproval).toBe(true);
    });

    it("should derive input schema from agent capabilities", () => {
      const agent = {
        name: "Test Agent",
        capabilities: [
          { type: "tool" as const, name: "search" },
          { type: "reasoning" as const, name: "tree-of-thought" },
        ],
      };

      const tool = createAgentTool("test-agent", agent);

      const paramNames = tool.parameters.map((p) => p.name);
      expect(paramNames).toContain("toolName");
      expect(paramNames).toContain("input");
      expect(paramNames).toContain("reasoning");
    });

    it("should use default description when not provided", () => {
      const agent = {
        name: "My Agent",
        capabilities: [],
      };

      const tool = createAgentTool("my-agent", agent);

      expect(tool.description).toBe("Agent: My Agent");
    });

    it("should handle agent with only memory capability", () => {
      const agent = {
        name: "Memory Agent",
        capabilities: [{ type: "memory" as const, name: "episodic" }],
      };

      const tool = createAgentTool("memory-agent", agent);

      const paramNames = tool.parameters.map((p) => p.name);
      expect(paramNames).toContain("input");
      expect(paramNames).toContain("remember");
    });
  });

  describe("createRemoteAgentTool", () => {
    it("should create a tool definition for a remote A2A agent", () => {
      const tool = createRemoteAgentTool(
        "remote-research",
        "http://localhost:3000/agent/card",
        "http://localhost:3000"
      );

      expect(tool.name).toBe("remote-research");
      expect(tool.description).toContain("http://localhost:3000");
      expect(tool.source).toBe("plugin");
      expect(tool.riskLevel).toBe("high");
      expect(tool.timeoutMs).toBe(120_000);
      expect(tool.requiresApproval).toBe(true);
    });

    it("should include message and stream parameters", () => {
      const tool = createRemoteAgentTool(
        "test-remote",
        "http://localhost:3000/agent/card",
        "http://localhost:3000"
      );

      const paramNames = tool.parameters.map((p) => p.name);
      expect(paramNames).toContain("message");
      expect(paramNames).toContain("stream");

      const messageParam = tool.parameters.find((p) => p.name === "message");
      expect(messageParam?.required).toBe(true);
      expect(messageParam?.type).toBe("string");

      const streamParam = tool.parameters.find((p) => p.name === "stream");
      expect(streamParam?.required).toBe(false);
      expect(streamParam?.default).toBe(false);
    });
  });

  describe("executeAgentTool", () => {
    it("should execute the agent function and return result", async () => {
      const tool = createAgentTool("test", {
        name: "Test",
        capabilities: [],
      });

      const executeFn = async (input: Record<string, unknown>) => {
        return { processed: input.value };
      };

      const result = await executeAgentTool(tool, { value: 42 }, executeFn);

      expect(result).toEqual({ processed: 42 });
    });

    it("should throw ToolExecutionError on agent failure", async () => {
      const tool = createAgentTool("failing", {
        name: "Failing",
        capabilities: [],
      });

      const executeFn = async () => {
        throw new Error("Agent failed");
      };

      await expect(
        executeAgentTool(tool, {}, executeFn)
      ).rejects.toThrow("Agent failed");
    });

    it("should enforce max recursion depth", async () => {
      const tool = createAgentTool("deep", {
        name: "Deep",
        capabilities: [],
      });

      const executeFn = async () => "result";

      await expect(
        executeAgentTool(tool, {}, executeFn, MAX_RECURSION_DEPTH)
      ).rejects.toThrow(`Maximum agent recursion depth (${MAX_RECURSION_DEPTH}) exceeded`);
    });

    it("should allow execution within depth limit", async () => {
      const tool = createAgentTool("depth-test", {
        name: "DepthTest",
        capabilities: [],
      });

      const executeFn = async () => "result";

      const result = await executeAgentTool(tool, {}, executeFn, 1);

      expect(result).toBe("result");
    });
  });

  describe("executeRemoteAgentTool", () => {
    let mockClient: RemoteAgentClient;

    beforeEach(() => {
      mockClient = {
        sendMessage: (params) =>
          Effect.succeed({ taskId: "task-123" }),
        getTask: (params) =>
          Effect.succeed({ status: "completed", result: { data: "test" } }),
      };
    });

    it("should send message to remote agent and return task result", async () => {
      const tool = createRemoteAgentTool(
        "remote",
        "http://localhost:3000/agent/card",
        "http://localhost:3000"
      );

      const result = await executeRemoteAgentTool(
        tool,
        { message: "Hello agent" },
        mockClient,
        "http://localhost:3000/agent/card"
      );

      expect(result.taskId).toBe("task-123");
      expect(result.status).toBe("completed");
      expect(result.result).toEqual({ data: "test" });
    });

    it("should throw error when message is missing", async () => {
      const tool = createRemoteAgentTool(
        "remote",
        "http://localhost:3000/agent/card",
        "http://localhost:3000"
      );

      await expect(
        executeRemoteAgentTool(tool, {}, mockClient, "http://localhost:3000/agent/card")
      ).rejects.toThrow("Missing required parameter: message");
    });
  });

  describe("MAX_RECURSION_DEPTH", () => {
    it("should be 3", () => {
      expect(MAX_RECURSION_DEPTH).toBe(3);
    });
  });

  describe("createSpawnAgentTool timeout", () => {
    it("default is above 120s (a child with maxIterations 8 on a local model takes 60-200s)", () => {
      expect(DEFAULT_SPAWN_AGENT_TIMEOUT_MS).toBeGreaterThan(120_000);
      expect(createSpawnAgentTool().timeoutMs).toBe(DEFAULT_SPAWN_AGENT_TIMEOUT_MS);
    });

    it("accepts a timeoutMs option alongside allowedModels", () => {
      const tool = createSpawnAgentTool(["m1"], { timeoutMs: 42_000 });
      expect(tool.timeoutMs).toBe(42_000);
      expect(tool.parameters.some((p) => p.name === "model")).toBe(true);
    });

    it("ignores a non-positive or non-finite timeoutMs option", () => {
      expect(createSpawnAgentTool(undefined, { timeoutMs: -1 }).timeoutMs).toBe(DEFAULT_SPAWN_AGENT_TIMEOUT_MS);
      expect(createSpawnAgentTool(undefined, { timeoutMs: Number.POSITIVE_INFINITY }).timeoutMs).toBe(
        DEFAULT_SPAWN_AGENT_TIMEOUT_MS,
      );
    });
  });

  describe("createSpawnAgentTool access", () => {
    it("has an optional enumerated access parameter, tighten-only", () => {
      const param = createSpawnAgentTool().parameters.find((p) => p.name === "access");
      expect(param).toBeDefined();
      expect(param!.required).toBe(false);
      expect(param!.enum).toEqual(["inherit", "read-only"]);
      expect(param!.description).toContain("only tighten");
    });
  });

  describe("createSpawnAgentsTool", () => {
    it("has name spawn-agents", () => {
      expect(createSpawnAgentsTool().name).toBe("spawn-agents");
    });

    it("has required tasks array parameter", () => {
      const tool = createSpawnAgentsTool();
      const param = tool.parameters.find((p) => p.name === "tasks");
      expect(param).toBeDefined();
      expect(param!.required).toBe(true);
      expect(param!.type).toBe("array");
    });

    it("has optional failFast boolean defaulting to false", () => {
      const tool = createSpawnAgentsTool();
      const param = tool.parameters.find((p) => p.name === "failFast");
      expect(param).toBeDefined();
      expect(param!.required).toBe(false);
      expect(param!.default).toBe(false);
    });

    it("has optional maxConcurrency number parameter", () => {
      const tool = createSpawnAgentsTool();
      const param = tool.parameters.find((p) => p.name === "maxConcurrency");
      expect(param).toBeDefined();
      expect(param!.required).toBe(false);
      expect(param!.type).toBe("number");
    });

    it("per-task items offer an enumerated access, described as tighten-only", () => {
      const tool = createSpawnAgentsTool();
      const param = tool.parameters.find((p) => p.name === "tasks");
      const items = param!.items as { properties?: Record<string, { enum?: string[] }> };
      expect(items.properties?.access?.enum).toEqual(["inherit", "read-only"]);
      expect(items.properties?.model).toBeUndefined();
      expect(param!.description).toContain("access?: 'inherit' | 'read-only'");
      expect(param!.description).toContain("only tighten");
    });

    it("keeps model and access side by side when models are allowed", () => {
      const param = createSpawnAgentsTool(["a", "b"]).parameters.find((p) => p.name === "tasks");
      const items = param!.items as { properties?: Record<string, { enum?: string[] }> };
      expect(items.properties?.model?.enum).toEqual(["a", "b"]);
      expect(items.properties?.access?.enum).toEqual(["inherit", "read-only"]);
    });

    it("description explains when to use vs spawn-agent", () => {
      const tool = createSpawnAgentsTool();
      expect(tool.description).toContain("independent");
      expect(tool.description).toContain("spawn-agent");
    });

    it("default timeout exceeds spawn-agent's so N parallel children fit", () => {
      expect(createSpawnAgentsTool().timeoutMs).toBe(DEFAULT_SPAWN_AGENTS_TIMEOUT_MS);
      expect(DEFAULT_SPAWN_AGENTS_TIMEOUT_MS).toBeGreaterThan(DEFAULT_SPAWN_AGENT_TIMEOUT_MS);
    });

    it("accepts a timeoutMs option", () => {
      expect(createSpawnAgentsTool(undefined, { timeoutMs: 42_000 }).timeoutMs).toBe(42_000);
    });

    it("ignores a non-positive or non-finite timeoutMs option", () => {
      expect(createSpawnAgentsTool(undefined, { timeoutMs: 0 }).timeoutMs).toBe(DEFAULT_SPAWN_AGENTS_TIMEOUT_MS);
      expect(createSpawnAgentsTool(undefined, { timeoutMs: Number.NaN }).timeoutMs).toBe(DEFAULT_SPAWN_AGENTS_TIMEOUT_MS);
    });

    it("has medium riskLevel and no approval required", () => {
      const tool = createSpawnAgentsTool();
      expect(tool.riskLevel).toBe("medium");
      expect(tool.requiresApproval).toBe(false);
    });
  });
});

describe("createSubAgentExecutor — maxIterations respected", () => {
  it("passes user-configured maxIterations to executeFn, not silently capping at 3", async () => {
    // Bug: Math.min(config.maxIterations ?? 3, 3) silently discards any value > 3.
    // The builder advertises maxIterations: 8 but the adapter was capping it to 3.
    let capturedMaxIter: number | undefined;

    const executor = createSubAgentExecutor(
      { name: "researcher", maxIterations: 8 },
      async (opts) => {
        capturedMaxIter = opts.maxIterations;
        return { output: "done", success: true, tokensUsed: 10 };
      },
    );

    await executor("research task");

    // RED: without fix, capturedMaxIter === 3 (silently capped)
    expect(capturedMaxIter).toBe(8);
  });

  it("defaults to 3 iterations when maxIterations not specified", async () => {
    let capturedMaxIter: number | undefined;

    const executor = createSubAgentExecutor(
      { name: "simple" },
      async (opts) => {
        capturedMaxIter = opts.maxIterations;
        return { output: "done", success: true, tokensUsed: 5 };
      },
    );

    await executor("simple task");

    expect(capturedMaxIter).toBe(3);
  });

  describe("finalizeSubAgentResult", () => {
    // SubAgentResult is JSON.stringify'd into the observation the MODEL reads
    // (tool-execution.ts) and cached/stored as observation memory, so its key
    // set is a context-budget contract — no telemetry blobs (e.g. the child's
    // DashboardData, which travels via ChildDashboardRegistry instead).
    it("emits only model-relevant keys — no telemetry payload rides along", () => {
      const result = finalizeSubAgentResult(
        { name: "x" },
        { output: "done", success: true, tokensUsed: 10, stepsCompleted: 2 },
      );

      expect(Object.keys(result).sort()).toEqual(
        [
          "delegatedToolsUsed",
          "forwardedScratchpadKeys",
          "stepsCompleted",
          "subAgentName",
          "success",
          "summary",
          "tokensUsed",
        ].sort(),
      );
      expect(JSON.stringify(result)).not.toContain("childDashboard");
    });

    it("preserves full sub-agent output beyond 1200 chars without omitting the middle", () => {
      const head = "HEAD_MARKER_" + "H".repeat(600);
      const middle = "_MIDDLE_DATA_" + "M".repeat(3700) + "_END_MIDDLE_";
      const tail = "T".repeat(600) + "_TAIL_MARKER";
      const rawOutput = `${head}${middle}${tail}`;
      expect(rawOutput.length).toBeGreaterThan(4900);

      const result = finalizeSubAgentResult(
        { name: "researcher" },
        { output: `FINAL ANSWER: ${rawOutput}`, success: true, tokensUsed: 250, stepsCompleted: 3 },
      );

      expect(result.summary).toBe(rawOutput);
      expect(result.summary).toContain("_MIDDLE_DATA_");
      expect(result.summary).toContain("_END_MIDDLE_");
      expect(result.summary).not.toContain("chars omitted");
    });

    it("keeps short sub-agent outputs (<= 1200 chars) unchanged after stripping ReAct prefixes", () => {
      const shortOutput = "S".repeat(1200);
      const result = finalizeSubAgentResult(
        { name: "researcher" },
        { output: `FINAL ANSWER: ${shortOutput}`, success: true, tokensUsed: 40, stepsCompleted: 1 },
      );

      expect(result.summary).toBe(shortOutput);
      expect(result.summary).not.toContain("chars omitted");
    });
  });
});
