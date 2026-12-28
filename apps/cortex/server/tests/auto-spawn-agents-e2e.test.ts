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

describe("Cortex auto mode Turn-0 tool surface (spawn-agent, spawn-agents, cortex)", () => {
  it("ships spawn-agent, spawn-agents, and cortex on Turn 0 in auto mode when cortexOps is attached", async () => {
    const report = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: true,
    });

    expect(report.visible).toContain("spawn-agent");
    expect(report.visible).toContain("spawn-agents");
    expect(report.visible).toContain("manage-agents");
    expect(report.visible).toContain("cortex");

    expect(report.toolsShipped).toContain("spawn-agent");
    expect(report.toolsShipped).toContain("spawn-agents");
    expect(report.toolsShipped).toContain("manage-agents");
    expect(report.toolsShipped).toContain("cortex");
    expect(report.allocation).toBeDefined();
    expect(report.visible.length).toBeGreaterThanOrEqual(16);
    expect(report.allocation!.overrun).toBe(0);
    expect(report.allocation!.budget).toBe(6000);
    expect(report.allocation!.spent).toBeLessThanOrEqual(report.allocation!.budget);
  }, 15000);

  it("calibrates local-tier Turn-0 schemaBudget to 5600 with zero overrun and respects explicit rawConfig.tools.schemaBudget", async () => {
    const localReport = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true, tierProfile: "local" },
      attachCortexOps: true,
    });
    expect(localReport.visible.length).toBeGreaterThanOrEqual(16);
    expect(localReport.allocation).toBeDefined();
    expect(localReport.allocation!.budget).toBe(5600);
    expect(localReport.allocation!.overrun).toBe(0);

    const explicitReport = await runTurn0Surface({
      agentConfig: {
        toolPosture: "auto",
        enableTools: true,
        rawConfig: { tools: { schemaBudget: 8192 } },
      },
      attachCortexOps: true,
    });
    expect(explicitReport.allocation).toBeDefined();
    expect(explicitReport.allocation!.budget).toBe(8192);
    expect(explicitReport.allocation!.overrun).toBe(0);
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

  it("ships spawn-agent and spawn-agents but omits cortex when cortexOps is not attached", async () => {
    const report = await runTurn0Surface({
      agentConfig: { toolPosture: "auto", enableTools: true },
      attachCortexOps: false,
    });

    expect(report.visible).toContain("spawn-agent");
    expect(report.visible).toContain("spawn-agents");
    expect(report.toolsShipped).toContain("spawn-agent");
    expect(report.toolsShipped).toContain("spawn-agents");

    expect(report.visible).not.toContain("cortex");
    expect(report.toolsShipped).not.toContain("cortex");
  }, 15000);
});
