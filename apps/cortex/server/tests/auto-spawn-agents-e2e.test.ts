import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applySchema } from "../db/schema.js";
import { createChatSession } from "../db/chat-queries.js";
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
}): Promise<Turn0SurfaceReport> {
  const db = makeDb();
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-auto-spawn-e2e-"));
  const opFixture = opts.attachCortexOps ? makeTestCortexOpDeps({ db }) : undefined;
  try {
    const sessionId = createChatSession(db, {
      name: "auto-spawn-e2e",
      agentConfig: opts.agentConfig,
    });
    const params = buildChatAgentParams({
      db,
      sessionId,
      agentConfig: {
        provider: "test",
        model: "test-model",
        testScenario: [{ text: "I can inspect tools and delegate work." }],
        ...opts.agentConfig,
      },
      stableAgentId: undefined,
      cortexTurnPins: new CortexTurnPinState(),
      mcpLazy: new McpLazyTurnState(),
      sessionControl: undefined,
      cortexOps: opFixture?.deps,
      onLazyMcpLoaded: () => {},
    });

    const agent = await buildCortexAgent({
      ...params,
      tracing: { dir: traceDir },
      durableRuns: { enabled: false },
    });

    await agent.run("What tools do you have available?");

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
  }
}

describe("Cortex auto mode Turn-0 tool surface (short-horizon slimming & explicit opt-ins)", () => {
  it("default short-horizon auto Turn 0 ships <= 11 tools and defers todo, manage-processes, spawn-agent, spawn-agents, manage-agents, request_user_input", async () => {
    const report = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: true,
    });

    // Core Turn-0 tools stay active
    for (const core of [
      "file-read",
      "list-directory",
      "file-write",
      "file-edit",
      "grep",
      "shell-execute",
      "web-search",
      "recall",
      "discover-tools",
      "cortex",
    ]) {
      expect(report.visible).toContain(core);
      expect(report.toolsShipped).toContain(core);
    }

    // Non-essential heavy/orchestration tools are deferred off Turn 0
    for (const deferred of [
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

    expect(report.visible.length).toBeLessThanOrEqual(11);
    expect(report.toolsShipped.length).toBeLessThanOrEqual(11);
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

  it("omits spawn-agent and spawn-agents under read-only posture while keeping cortex for read-only/offer ops", async () => {
    const report = await runTurn0Surface({
      agentConfig: { toolPosture: "read-only", enableTools: true },
      attachCortexOps: true,
    });

    expect(report.visible).not.toContain("spawn-agent");
    expect(report.visible).not.toContain("spawn-agents");
    expect(report.toolsShipped).not.toContain("spawn-agent");
    expect(report.toolsShipped).not.toContain("spawn-agents");

    expect(report.visible).toContain("cortex");
    expect(report.toolsShipped).toContain("cortex");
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

    expect(report.visible).toContain("cortex");
    expect(report.toolsShipped).toContain("cortex");
  }, 15000);

  it("omits cortex when cortexOps is not attached and keeps Turn 0 <= 11 tools", async () => {
    const report = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: false,
    });

    expect(report.visible).not.toContain("cortex");
    expect(report.toolsShipped).not.toContain("cortex");
    expect(report.visible).not.toContain("spawn-agent");
    expect(report.visible.length).toBeLessThanOrEqual(11);
  }, 15000);
});
