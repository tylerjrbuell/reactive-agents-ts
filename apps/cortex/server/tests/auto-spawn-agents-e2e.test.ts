import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applySchema } from "../db/schema.js";
import { createChatSession } from "../db/chat-queries.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import { buildChatAgentParams } from "../services/chat-agent-params.js";
import { buildCortexAgent } from "../services/build-cortex-agent.js";
import { CortexTurnPinState } from "../services/cortex-chat-extensions.js";
import { McpLazyTurnState } from "../services/mcp-lazy-loader.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

interface Turn0SurfaceReport {
  readonly visible: readonly string[];
  readonly callable: readonly string[];
  readonly reasons: Readonly<Record<string, string>>;
  readonly allocation: { readonly spent: number; readonly budget: number; readonly overrun: number } | undefined;
  readonly toolsShipped: readonly string[];
}

async function runTurn0Surface(opts: {
  readonly agentConfig: Record<string, unknown>;
  readonly attachCortexOps: boolean;
  readonly prompt?: string;
  readonly lazyMcpServer?: { readonly id: string; readonly name: string; readonly toolName: string };
  readonly skillDirName?: string;
}): Promise<Turn0SurfaceReport> {
  const db = makeDb();
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-auto-spawn-e2e-"));
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-auto-spawn-ws-"));
  const opFixture = opts.attachCortexOps ? makeTestCortexOpDeps({ db }) : undefined;
  try {
    if (opts.lazyMcpServer) {
      insertMcpServer(db, opts.lazyMcpServer.id, {
        name: opts.lazyMcpServer.name,
        transport: "stdio",
        command: "echo",
        args: [],
      });
      replaceMcpCachedTools(db, opts.lazyMcpServer.id, [
        { toolName: opts.lazyMcpServer.toolName, description: "Lazy MCP tool" },
      ]);
    }
    if (opts.skillDirName) {
      const skillDir = path.join(workspaceDir, ".agents", "skills", opts.skillDirName);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        `---\nname: ${opts.skillDirName}\ndescription: Sample test skill.\n---\n# ${opts.skillDirName}\n`,
        "utf8",
      );
    }
    const mergedAgentConfig: Record<string, unknown> = {
      workspace: workspaceDir,
      ...opts.agentConfig,
    };
    const sessionId = createChatSession(db, {
      name: "auto-spawn-e2e",
      agentConfig: mergedAgentConfig,
    });
    const params = buildChatAgentParams({
      db,
      sessionId,
      agentConfig: {
        provider: "test",
        model: "test-model",
        testScenario: [{ text: "I can inspect tools and delegate work." }],
        ...mergedAgentConfig,
      },
      stableAgentId: undefined,
      cortexTurnPins: new CortexTurnPinState(),
      mcpLazy: new McpLazyTurnState(),
      sessionControl: undefined,
      cortexOps: opFixture?.deps,
      onLazyMcpLoaded: () => {},
      ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
    });

    const agent = await buildCortexAgent({
      ...params,
      tracing: { dir: traceDir },
      durableRuns: { enabled: false },
    });

    await agent.run(opts.prompt ?? "What tools do you have available?");

    const traceFiles = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    expect(traceFiles.length).toBeGreaterThanOrEqual(1);
    const lines = fs
      .readFileSync(path.join(traceDir, traceFiles[0]!), "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    const surface = lines.find(
      (e) => e.kind === "tool-surface-resolved" && e.iter === 0,
    ) as
      | {
          visible?: string[];
          callable?: string[];
          reasons?: Record<string, string>;
          allocation?: { spent: number; budget: number; overrun: number };
        }
      | undefined;
    expect(surface).toBeDefined();

    const wire = lines.find(
      (e) => e.kind === "guard-fired" && e.guard === "wire-request",
    ) as
      | {
          metadata?: {
            toolsShipped?: Array<{ name: string; provenance?: string }>;
          };
          meta?: {
            toolsShipped?: Array<{ name: string; provenance?: string }>;
          };
        }
      | undefined;
    expect(wire).toBeDefined();

    const rawShipped = wire?.metadata?.toolsShipped ?? wire?.meta?.toolsShipped ?? [];
    const toolsShipped = rawShipped.map((entry) =>
      typeof entry === "string" ? entry : entry.name,
    );

    return {
      visible: surface?.visible ?? [],
      callable: surface?.callable ?? [],
      reasons: surface?.reasons ?? {},
      allocation: surface?.allocation,
      toolsShipped,
    };
  } finally {
    db.close();
    fs.rmSync(traceDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
}

describe("Cortex auto mode Turn-0 tool surface (short-horizon slimming & explicit opt-ins)", () => {
  it("default short-horizon auto Turn 0 ships <= 10 tools (even with skills + lazy MCP) and defers secondary built-ins and heavy/orchestration tools", async () => {
    const report = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: true,
      lazyMcpServer: { id: "srv-lazy-docs", name: "gauntlet-lazy-docs", toolName: "gauntlet-lazy-docs/fetch-doc" },
      skillDirName: "gauntlet-sample",
    });

    // Minimal upfront Turn-0 core + meta + lazy MCP loader stay active
    for (const core of [
      "file-read",
      "list-directory",
      "file-write",
      "shell-execute",
      "recall",
      "discover-tools",
      "activate-skill",
      "load_mcp_server",
    ]) {
      expect(report.visible).toContain(core);
      expect(report.toolsShipped).toContain(core);
    }

    // Secondary built-ins and heavy/orchestration tools are deferred off Turn 0
    for (const deferred of [
      "file-edit",
      "grep",
      "web-search",
      "cortex",
      "todo",
      "manage-processes",
      "spawn-agent",
      "spawn-agents",
      "manage-agents",
      "request_user_input",
    ]) {
      expect(report.visible).not.toContain(deferred);
      expect(report.toolsShipped).not.toContain(deferred);
    }

    expect(report.visible.length).toBeLessThanOrEqual(10);
    expect(report.toolsShipped.length).toBeLessThanOrEqual(10);
  }, 15000);

  it("short-horizon auto Turn 0 omits activate-skill when 0 skills exist and omits load_mcp_server when 0 lazy MCP servers exist", async () => {
    const report = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: false,
    });

    expect(report.visible).not.toContain("activate-skill");
    expect(report.toolsShipped).not.toContain("activate-skill");
    expect(report.visible).not.toContain("load_mcp_server");
    expect(report.toolsShipped).not.toContain("load_mcp_server");
    expect(report.visible.length).toBeLessThanOrEqual(10);
    expect(report.toolsShipped.length).toBeLessThanOrEqual(10);
  }, 15000);

  it("short-horizon auto Turn 0 with sub-agents stays <= 11 tools even with skills, lazy MCP, and cortexOps", async () => {
    const explicitDsa = await runTurn0Surface({
      agentConfig: {
        toolPosture: "auto",
        enableTools: true,
        dynamicSubAgents: { enabled: true },
      },
      attachCortexOps: true,
      lazyMcpServer: { id: "srv-lazy-docs", name: "gauntlet-lazy-docs", toolName: "gauntlet-lazy-docs/fetch-doc" },
      skillDirName: "gauntlet-sample",
    });

    expect(explicitDsa.visible).toContain("spawn-agent");
    expect(explicitDsa.visible).toContain("spawn-agents");
    expect(explicitDsa.visible).toContain("manage-agents");
    expect(explicitDsa.visible.length).toBeLessThanOrEqual(11);
    expect(explicitDsa.toolsShipped.length).toBeLessThanOrEqual(11);

    const taskNamedSubagents = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: true,
      lazyMcpServer: { id: "srv-lazy-docs", name: "gauntlet-lazy-docs", toolName: "gauntlet-lazy-docs/fetch-doc" },
      skillDirName: "gauntlet-sample",
      prompt: "Use spawn-agents to run two workers and manage-agents to continue one if needed.",
    });

    expect(taskNamedSubagents.visible).toContain("spawn-agents");
    expect(taskNamedSubagents.visible).toContain("manage-agents");
    expect(taskNamedSubagents.visible.length).toBeLessThanOrEqual(11);
    expect(taskNamedSubagents.toolsShipped.length).toBeLessThanOrEqual(11);
  }, 15000);

  it("longHorizon auto includes delegation, checklist, and user-interaction tools on Turn 0 with calibrated schemaBudget", async () => {
    const cloudReport = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true, horizonProfile: "long" },
      attachCortexOps: true,
    });
    expect(cloudReport.visible).toContain("spawn-agent");
    expect(cloudReport.visible).toContain("spawn-agents");
    expect(cloudReport.visible).toContain("manage-agents");
    expect(cloudReport.visible).toContain("todo");
    expect(cloudReport.visible).toContain("request_user_input");
    expect(cloudReport.visible).toContain("cortex");
    expect(cloudReport.allocation).toBeDefined();
    expect(cloudReport.allocation!.budget).toBe(6000);
    expect(cloudReport.allocation!.overrun).toBe(0);

    const localReport = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true, horizonProfile: "long", tierProfile: "local" },
      attachCortexOps: true,
    });
    expect(localReport.allocation).toBeDefined();
    expect(localReport.allocation!.budget).toBe(5600);
    expect(localReport.allocation!.overrun).toBe(0);

    const explicitReport = await runTurn0Surface({
      agentConfig: {
        toolPosture: "auto",
        enableTools: true,
        horizonProfile: "long",
        rawConfig: { tools: { schemaBudget: 8192 } },
      },
      attachCortexOps: true,
    });
    expect(explicitReport.allocation).toBeDefined();
    expect(explicitReport.allocation!.budget).toBe(8192);
    expect(explicitReport.allocation!.overrun).toBe(0);
  }, 15000);

  it("explicit delegation config (dynamicSubAgents.enabled or botRole orchestrator) includes spawn-agent, spawn-agents, manage-agents on Turn 0", async () => {
    const explicitDsa = await runTurn0Surface({
      agentConfig: {
        toolPosture: "auto",
        enableTools: true,
        dynamicSubAgents: { enabled: true },
      },
      attachCortexOps: true,
    });
    expect(explicitDsa.visible).toContain("spawn-agent");
    expect(explicitDsa.visible).toContain("spawn-agents");
    expect(explicitDsa.visible).toContain("manage-agents");
    expect(explicitDsa.toolsShipped).toContain("spawn-agent");
    expect(explicitDsa.toolsShipped).toContain("spawn-agents");
    expect(explicitDsa.toolsShipped).toContain("manage-agents");

    const orchestrator = await runTurn0Surface({
      agentConfig: {
        toolPosture: "auto",
        enableTools: true,
        isBotHomeChat: true,
        botRole: "orchestrator",
      },
      attachCortexOps: true,
    });
    expect(orchestrator.visible).toContain("spawn-agent");
    expect(orchestrator.visible).toContain("spawn-agents");
    expect(orchestrator.visible).toContain("manage-agents");
  }, 15000);

  it("explicit rawConfig.tools.focusedTools surfaces requested tools on Turn 0", async () => {
    const report = await runTurn0Surface({
      agentConfig: {
        toolPosture: "auto",
        enableTools: true,
        rawConfig: { tools: { focusedTools: ["file-read", "spawn-agent", "request_user_input"] } },
      },
      attachCortexOps: false,
    });
    expect(report.visible).toContain("file-read");
    expect(report.visible).toContain("spawn-agent");
    expect(report.visible).toContain("manage-agents");
    expect(report.visible).toContain("request_user_input");
  }, 15000);

  it("deferred sub-agent tools remain discoverable via discover-tools in default short-horizon auto mode", async () => {
    const db = makeDb();
    try {
      const sessionId = createChatSession(db, {
        name: "auto-discover-deferred",
        agentConfig: { toolPosture: "auto", enableTools: true },
      });
      const params = buildChatAgentParams({
        db,
        sessionId,
        agentConfig: {
          provider: "test",
          model: "test-model",
          toolPosture: "auto",
          enableTools: true,
          testScenario: [
            { toolCall: { name: "discover-tools", args: { query: "spawn subagent delegate" } } },
            { text: "FINAL ANSWER: discovered." },
          ],
        },
        stableAgentId: undefined,
        cortexTurnPins: new CortexTurnPinState(),
        mcpLazy: new McpLazyTurnState(),
        sessionControl: undefined,
        cortexOps: undefined,
        onLazyMcpLoaded: () => {},
      });
      const agent = await buildCortexAgent({ ...params, durableRuns: { enabled: false } });
      try {
        const r = await agent.run("delegate work");
        const obs = (r.metadata.reasoningSteps ?? [])
          .filter((s: { type: string }) => s.type === "observation")
          .map((s: { content: string }) => s.content)
          .join("\n");
        expect(obs).toContain("spawn-agent");
      } finally {
        await agent.dispose();
      }
    } finally {
      db.close();
    }
  }, 15000);

  it("short-horizon read-only Turn 0 ships <= 10 tools, defers secondary read built-ins, cortex, and load_mcp_server, and omits unused meta tools", async () => {
    const withExtras = await runTurn0Surface({
      agentConfig: { toolPosture: "read-only", enableTools: true },
      attachCortexOps: true,
      lazyMcpServer: { id: "srv-lazy-ro", name: "gauntlet-lazy-ro", toolName: "gauntlet-lazy-ro/read-doc" },
      skillDirName: "gauntlet-ro-sample",
    });

    for (const core of [
      "file-read",
      "list-directory",
      "grep",
      "shell-execute",
      "recall",
      "discover-tools",
      "activate-skill",
    ]) {
      expect(withExtras.visible).toContain(core);
      expect(withExtras.toolsShipped).toContain(core);
    }

    for (const excludedOrDeferred of [
      "crypto-price",
      "http-get",
      "web-search",
      "cortex",
      "load_mcp_server",
      "file-write",
      "file-edit",
      "spawn-agent",
      "spawn-agents",
    ]) {
      expect(withExtras.visible).not.toContain(excludedOrDeferred);
      expect(withExtras.toolsShipped).not.toContain(excludedOrDeferred);
    }

    expect(withExtras.visible.length).toBeLessThanOrEqual(10);
    expect(withExtras.toolsShipped.length).toBeLessThanOrEqual(10);

    // Without skills or lazy MCP servers, activate-skill and load_mcp_server are omitted.
    const bare = await runTurn0Surface({
      agentConfig: { toolPosture: "read-only", enableTools: true },
      attachCortexOps: false,
    });
    expect(bare.visible).not.toContain("activate-skill");
    expect(bare.toolsShipped).not.toContain("activate-skill");
    expect(bare.visible).not.toContain("load_mcp_server");
    expect(bare.toolsShipped).not.toContain("load_mcp_server");
    expect(bare.visible).not.toContain("cortex");
    expect(bare.visible.length).toBeLessThanOrEqual(10);
    expect(bare.toolsShipped.length).toBeLessThanOrEqual(10);

    // Long-horizon read-only still pins cortex and secondary read built-ins while refusing writes/subagents.
    const longRo = await runTurn0Surface({
      agentConfig: { toolPosture: "read-only", enableTools: true, horizonProfile: "long" },
      attachCortexOps: true,
    });
    expect(longRo.visible).toContain("cortex");
    expect(longRo.toolsShipped).toContain("cortex");
    expect(longRo.visible).toContain("web-search");
    expect(longRo.visible).not.toContain("spawn-agent");
    expect(longRo.visible).not.toContain("spawn-agents");
    expect(longRo.visible).not.toContain("file-write");
  }, 15000);

  it("omits spawn-agent and spawn-agents when dynamicSubAgents is explicitly disabled in auto mode", async () => {
    const report = await runTurn0Surface({
      agentConfig: {
        toolPosture: "auto",
        enableTools: true,
        dynamicSubAgents: { enabled: false },
      },
      attachCortexOps: true,
    });

    expect(report.visible).not.toContain("spawn-agent");
    expect(report.visible).not.toContain("spawn-agents");
    expect(report.toolsShipped).not.toContain("spawn-agent");
    expect(report.toolsShipped).not.toContain("spawn-agents");

    // In short-horizon auto, cortex is deferred behind discover-tools (keeping Turn 0 <= 10)
    expect(report.visible).not.toContain("cortex");
    expect(report.toolsShipped).not.toContain("cortex");
    expect(report.visible.length).toBeLessThanOrEqual(10);
  }, 15000);

  it("omits cortex when cortexOps is not attached and keeps Turn 0 <= 10 tools", async () => {
    const report = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: false,
    });

    expect(report.visible).not.toContain("cortex");
    expect(report.toolsShipped).not.toContain("cortex");
    expect(report.visible).not.toContain("spawn-agent");
    expect(report.visible.length).toBeLessThanOrEqual(10);
  }, 15000);

  it("promotes http-get onto Turn 0 for URL and HTTP/API fetch prompts (keeping Turn 0 <= 9 tools) and keeps it deferred for non-HTTP prompts", async () => {
    const urlReport = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: true,
      prompt: "Fetch http://127.0.0.1:1234/api/v1/deployments?limit=40 and report the count.",
    });
    expect(urlReport.visible).toContain("http-get");
    expect(urlReport.toolsShipped).toContain("http-get");
    expect(urlReport.visible).not.toContain("activate-skill");
    expect(urlReport.toolsShipped).not.toContain("activate-skill");
    expect(urlReport.visible.length).toBeLessThanOrEqual(9);
    expect(urlReport.toolsShipped.length).toBeLessThanOrEqual(9);

    const apiIntentReport = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: true,
      prompt: "Call the REST API endpoint to retrieve recent deployments.",
    });
    expect(apiIntentReport.visible).toContain("http-get");
    expect(apiIntentReport.toolsShipped).toContain("http-get");
    expect(apiIntentReport.visible.length).toBeLessThanOrEqual(9);

    const nonHttpReport = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: true,
      prompt: "List the files in this workspace and summarize README.md.",
    });
    expect(nonHttpReport.visible).not.toContain("http-get");
    expect(nonHttpReport.toolsShipped).not.toContain("http-get");
    expect(nonHttpReport.visible).not.toContain("activate-skill");
    expect(nonHttpReport.toolsShipped).not.toContain("activate-skill");
    expect(nonHttpReport.visible.length).toBeLessThanOrEqual(9);
  }, 15000);

  it("omits activate-skill from Turn 0 in an empty workspace with 0 skills even when cortexOps is attached", async () => {
    const emptyWs = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: true,
      prompt: "Check the workspace files.",
    });
    expect(emptyWs.visible).not.toContain("activate-skill");
    expect(emptyWs.toolsShipped).not.toContain("activate-skill");
    expect(emptyWs.visible.length).toBeLessThanOrEqual(9);
  }, 15000);
});
