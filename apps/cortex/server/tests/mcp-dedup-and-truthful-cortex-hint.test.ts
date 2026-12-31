// Run: bun run repo test apps/cortex/server/tests/mcp-dedup-and-truthful-cortex-hint.test.ts
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PolicyOptions } from "@reactive-agents/runtime";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import {
  CORTEX_READ_ONLY_SYSTEM_LINE,
  CORTEX_SYSTEM_LINE,
  makeCortexChatTool,
} from "../ops/cortex-chat-tool.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";
import {
  buildCortexAgent,
  cortexAgentBuilder,
  isCortexToolCallableOnTurn0,
} from "../services/build-cortex-agent.js";
import { buildChatAgentParams } from "../services/chat-agent-params.js";
import {
  composeChatControlExtensions,
  CortexTurnPinState,
} from "../services/cortex-chat-extensions.js";
import {
  formatMcpCatalogSystemLine,
  LOAD_MCP_SERVER_TOOL_NAME,
  McpLazyTurnState,
} from "../services/mcp-lazy-loader.js";
import { buildToolPosturePolicy } from "../services/tool-posture.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

function extractMessageText(message: unknown): string {
  if (typeof message === "string") return message;
  if (!message || typeof message !== "object") return "";
  const content = (message as Record<string, unknown>).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const text = (part as Record<string, unknown>).text;
          return typeof text === "string" ? text : "";
        }
        return "";
      })
      .filter((chunk) => chunk.length > 0)
      .join("\n");
  }
  return "";
}

function readTurn0ExchangeFromTraceDir(dir: string): {
  systemPrompt: string;
  messagesText: string;
} {
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  if (files.length === 0) {
    throw new Error(`No JSONL trace file written in ${dir}`);
  }
  const lines = readFileSync(join(dir, files[0]!), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const firstCall = lines.find((ev) => ev.kind === "llm-exchange");
  if (!firstCall) {
    throw new Error(`No llm-exchange record found in trace (${lines.map((l) => String(l.kind)).join(", ")})`);
  }
  const prompt = firstCall.systemPrompt;
  const rawMessages = Array.isArray(firstCall.messages) ? firstCall.messages : [];
  const messagesText = rawMessages
    .map(extractMessageText)
    .filter((chunk) => chunk.length > 0)
    .join("\n");
  return {
    systemPrompt: typeof prompt === "string" ? prompt : "",
    messagesText,
  };
}

function readTurn0SystemPromptFromTraceDir(dir: string): string {
  return readTurn0ExchangeFromTraceDir(dir).systemPrompt;
}

let traceRoot: string;

beforeAll(() => {
  traceRoot = mkdtempSync(join(tmpdir(), "cortex-turn0-prompt-pin-"));
});

afterAll(() => {
  rmSync(traceRoot, { recursive: true, force: true });
});

describe("Tier A pin — MCP server deduplication on Cortex Turn-0 systemPrompt", () => {
  it("composeChatControlExtensions omits duplicate plain-name MCP paragraph when availableLazyServers is provided", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notion-mcp"],
    });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search Notion pages" },
    ]);
    insertMcpServer(db, "srv-context7", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    replaceMcpCachedTools(db, "srv-context7", [
      { toolName: "context7/query-docs", description: "Query library docs" },
    ]);

    const ext = composeChatControlExtensions({
      sessionId: "sess-mcp-dedup",
      agentControl: false,
      sessionControl: undefined,
      cortexOps: undefined,
      lazyMcp: {
        db,
        state: new McpLazyTurnState(),
        agentConfig: { toolPosture: "auto" },
      },
    });

    expect(ext.extraTools.some((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME)).toBe(true);
    expect(ext.availableLazyServers?.().map((s) => s.name)).toEqual(["context7", "notion"]);
    expect(ext.systemLines.join("\n")).not.toContain("MCP servers:");

    // Direct callers of formatMcpCatalogSystemLine continue to work unchanged.
    const directLine = formatMcpCatalogSystemLine(db);
    expect(directLine).toContain("MCP servers: context7, notion.");
    const capLine = formatMcpCatalogSystemLine(db, { liveHydration: true, includeCapabilities: true });
    expect(capLine).toContain("context7 (1 tool: query-docs)");
    db.close();
  });

  it("Turn-0 keeps 'MCP servers' out of cacheable systemPrompt and delivers it once in trailing request messages", async () => {
    const db = makeDb();
    const runTraceDir = mkdtempSync(join(traceRoot, "mcp-dedup-"));
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notion-mcp"],
    });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search Notion pages" },
    ]);
    insertMcpServer(db, "srv-context7", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    replaceMcpCachedTools(db, "srv-context7", [
      { toolName: "context7/query-docs", description: "Query library docs" },
    ]);

    const params = buildChatAgentParams({
      db,
      sessionId: "sess-turn0-mcp",
      agentConfig: {
        provider: "test",
        toolPosture: "auto",
        traceRuns: false,
        durableRuns: { enabled: false },
        testScenario: [{ text: "Done." }],
      },
      stableAgentId: undefined,
      cortexTurnPins: new CortexTurnPinState(),
      mcpLazy: new McpLazyTurnState(),
      sessionControl: undefined,
      cortexOps: undefined,
      onLazyMcpLoaded: () => {},
    });

    const agent = await buildCortexAgent({
      ...params,
      tracing: { dir: runTraceDir },
    });
    try {
      await agent.run("List available tools.");
    } finally {
      await agent.dispose();
    }

    const { systemPrompt: turn0Prompt, messagesText: turn0Messages } =
      readTurn0ExchangeFromTraceDir(runTraceDir);
    expect(params.systemPrompt ?? "").not.toContain("MCP servers");
    expect(turn0Prompt.match(/MCP servers/g) ?? []).toHaveLength(0);
    expect(turn0Messages).toContain("MCP servers (call load_mcp_server to connect):");
    expect(turn0Messages).toContain("context7");
    expect(turn0Messages).toContain("notion");
    expect(turn0Messages).not.toContain("MCP servers:");
    const mcpDirectoryHeadings = turn0Messages.match(/^MCP servers\b/gm) ?? [];
    expect(mcpDirectoryHeadings).toHaveLength(1);
    const mcpDirectoryMatches =
      turn0Messages.match(/MCP servers \(call load_mcp_server to connect\):/g) ?? [];
    expect(mcpDirectoryMatches).toHaveLength(1);
    db.close();
  }, 15000);
});

describe("Tier A pin — truthful CORTEX_SYSTEM_LINE / CORTEX_READ_ONLY_SYSTEM_LINE gating in build-cortex-agent", () => {
  it("strips CORTEX_SYSTEM_LINE and CORTEX_READ_ONLY_SYSTEM_LINE when cortex tool is absent from extraTools", async () => {
    const cfgWrite = (
      await cortexAgentBuilder({
        provider: "test",
        tools: ["file-read"],
        systemPrompt: `Custom header.\n\n${CORTEX_SYSTEM_LINE}\n\nCustom footer.`,
      })
    ).toConfig();
    expect(cfgWrite.systemPrompt).not.toContain(CORTEX_SYSTEM_LINE);
    expect(cfgWrite.systemPrompt).toContain("Custom header.");
    expect(cfgWrite.systemPrompt).toContain("Custom footer.");

    const cfgReadOnly = (
      await cortexAgentBuilder({
        provider: "test",
        tools: ["file-read"],
        systemPrompt: CORTEX_READ_ONLY_SYSTEM_LINE,
      })
    ).toConfig();
    expect(cfgReadOnly.systemPrompt).toBeUndefined();
  });

  it("strips CORTEX_SYSTEM_LINE when cortex tool is blocked by toolPolicy", async () => {
    const fixture = makeTestCortexOpDeps();
    try {
      const cortexAuto = makeCortexChatTool(fixture.deps, { posture: "auto" });

      const denyByRule: PolicyOptions = {
        tools: {
          defaultAction: "allow",
          rules: { cortex: { action: "deny", reason: "disabled by operator" } },
        },
      };
      const cfgDenyRule = (
        await cortexAgentBuilder({
          provider: "test",
          extraTools: [cortexAuto],
          toolPolicy: denyByRule,
          systemPrompt: `Intro.\n\n${CORTEX_SYSTEM_LINE}`,
        })
      ).toConfig();
      expect(cfgDenyRule.systemPrompt).not.toContain(CORTEX_SYSTEM_LINE);
      expect(cfgDenyRule.systemPrompt).toBe("Intro.");

      const denyAll: PolicyOptions = {
        tools: { defaultAction: "deny", rules: {} },
      };
      const cfgDenyAll = (
        await cortexAgentBuilder({
          provider: "test",
          extraTools: [cortexAuto],
          toolPolicy: denyAll,
          systemPrompt: CORTEX_SYSTEM_LINE,
        })
      ).toConfig();
      expect(cfgDenyAll.systemPrompt).toBeUndefined();

      // Write-capable cortex tool paired with read-only policy is denied by effect.
      const cfgReadOnlyMismatch = (
        await cortexAgentBuilder({
          provider: "test",
          extraTools: [cortexAuto],
          toolPolicy: buildToolPosturePolicy("read-only"),
          systemPrompt: CORTEX_SYSTEM_LINE,
        })
      ).toConfig();
      expect(cfgReadOnlyMismatch.systemPrompt).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  it("strips CORTEX_SYSTEM_LINE when tools are explicitly disabled via rawConfig.features.tools = false", async () => {
    const fixture = makeTestCortexOpDeps();
    try {
      const cortexAuto = makeCortexChatTool(fixture.deps, { posture: "auto" });

      const cfgDisabled = (
        await cortexAgentBuilder({
          provider: "test",
          extraTools: [cortexAuto],
          rawConfig: { features: { tools: false } },
          systemPrompt: `Keep me.\n\n${CORTEX_SYSTEM_LINE}`,
        })
      ).toConfig();
      expect(cfgDisabled.systemPrompt).not.toContain(CORTEX_SYSTEM_LINE);
      expect(cfgDisabled.systemPrompt).toBe("Keep me.");
    } finally {
      fixture.close();
    }
  });

  it("retains CORTEX_SYSTEM_LINE (auto) and CORTEX_READ_ONLY_SYSTEM_LINE (read-only) when cortex tool is callable on Turn 0", async () => {
    const fixture = makeTestCortexOpDeps();
    try {
      const cortexAuto = makeCortexChatTool(fixture.deps, { posture: "auto" });
      const cortexReadOnly = makeCortexChatTool(fixture.deps, { posture: "read-only" });

      const cfgAuto = (
        await cortexAgentBuilder({
          provider: "test",
          extraTools: [cortexAuto],
          toolPolicy: buildToolPosturePolicy("auto"),
          systemPrompt: `Intro.\n\n${CORTEX_SYSTEM_LINE}`,
        })
      ).toConfig();
      expect(cfgAuto.systemPrompt).toContain(CORTEX_SYSTEM_LINE);
      expect(cfgAuto.systemPrompt).toContain("Intro.");

      const cfgReadOnly = (
        await cortexAgentBuilder({
          provider: "test",
          extraTools: [cortexReadOnly],
          toolPolicy: buildToolPosturePolicy("read-only"),
          systemPrompt: CORTEX_READ_ONLY_SYSTEM_LINE,
        })
      ).toConfig();
      expect(cfgReadOnly.systemPrompt).toContain(CORTEX_READ_ONLY_SYSTEM_LINE);
    } finally {
      fixture.close();
    }
  });

  it("isCortexToolCallableOnTurn0 returns false when excluded by non-empty allowedTools and true when permitted", () => {
    const fixture = makeTestCortexOpDeps();
    try {
      const cortexAuto = makeCortexChatTool(fixture.deps, { posture: "auto" });

      expect(
        isCortexToolCallableOnTurn0({
          extraTools: [cortexAuto],
          allowedTools: ["file-read", "list-directory"],
          toolsEnabled: true,
        }),
      ).toBe(false);

      expect(
        isCortexToolCallableOnTurn0({
          extraTools: [cortexAuto],
          allowedTools: ["file-read", "cortex"],
          toolsEnabled: true,
        }),
      ).toBe(true);

      expect(
        isCortexToolCallableOnTurn0({
          extraTools: [cortexAuto],
          allowedTools: undefined,
          toolsEnabled: true,
        }),
      ).toBe(true);

      expect(
        isCortexToolCallableOnTurn0({
          extraTools: [],
          allowedTools: ["cortex"],
          toolsEnabled: true,
        }),
      ).toBe(false);

      expect(
        isCortexToolCallableOnTurn0({
          extraTools: [cortexAuto],
          allowedTools: ["cortex"],
          toolsEnabled: false,
        }),
      ).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it("end-to-end Turn-0 systemPrompt omits CORTEX_SYSTEM_LINE when denied by toolPolicy and retains it when callable", async () => {
    const fixture = makeTestCortexOpDeps();
    try {
      const cortexAuto = makeCortexChatTool(fixture.deps, { posture: "auto" });

      const deniedTraceDir = mkdtempSync(join(traceRoot, "cortex-denied-"));
      const deniedAgent = await buildCortexAgent({
        provider: "test",
        extraTools: [cortexAuto],
        toolPolicy: {
          tools: {
            defaultAction: "allow",
            rules: { cortex: { action: "deny", reason: "operator disabled" } },
          },
        },
        systemPrompt: `You are helpful.\n\n${CORTEX_SYSTEM_LINE}`,
        testScenario: [{ text: "Done." }],
        tracing: { dir: deniedTraceDir },
      });
      try {
        await deniedAgent.run("Hello");
      } finally {
        await deniedAgent.dispose();
      }
      const deniedPrompt = readTurn0SystemPromptFromTraceDir(deniedTraceDir);
      expect(deniedPrompt).not.toContain(CORTEX_SYSTEM_LINE);
      expect(deniedPrompt).toContain("You are helpful.");

      const allowedTraceDir = mkdtempSync(join(traceRoot, "cortex-allowed-"));
      const allowedAgent = await buildCortexAgent({
        provider: "test",
        extraTools: [cortexAuto],
        toolPolicy: buildToolPosturePolicy("auto"),
        systemPrompt: `You are helpful.\n\n${CORTEX_SYSTEM_LINE}`,
        testScenario: [{ text: "Done." }],
        tracing: { dir: allowedTraceDir },
      });
      try {
        await allowedAgent.run("Hello");
      } finally {
        await allowedAgent.dispose();
      }
      const allowedPrompt = readTurn0SystemPromptFromTraceDir(allowedTraceDir);
      expect(allowedPrompt).toContain(CORTEX_SYSTEM_LINE);
    } finally {
      fixture.close();
    }
  }, 15000);
});
