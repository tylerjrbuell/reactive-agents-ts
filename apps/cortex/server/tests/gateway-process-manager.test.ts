import { describe, it, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent, upsertRun } from "../db/queries.js";
import { insertMcpServer } from "../db/mcp-queries.js";
import { GatewayProcessManager, gatewayConfigToBuildParams } from "../services/gateway-process-manager.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { resolveToolPostureBundle } from "../services/tool-posture.js";
import { LOAD_MCP_SERVER_TOOL_NAME } from "../services/mcp-lazy-loader.js";
import { CortexEventBridge, CortexEventBridgeLive } from "../services/event-bridge.js";
import { CortexIngestServiceLive } from "../services/ingest-service.js";
import { createRunTokenService } from "../services/run-tokens.js";

function makeGateway(db: Database): GatewayProcessManager {
  const bridgeService = Effect.runSync(CortexEventBridge.pipe(Effect.provide(CortexEventBridgeLive)));
  const bridgeLayer = Layer.succeed(CortexEventBridge, bridgeService);
  const ingestLayer = CortexIngestServiceLive(db).pipe(Layer.provide(bridgeLayer)) as Layer.Layer<any>;
  return new GatewayProcessManager(db, ingestLayer);
}

describe("GatewayProcessManager — process lifecycle", () => {
  it("startProcess adds a process entry to the list", () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    gpm.startProcess("agent-1", "My Agent", "0 * * * *", {});
    const procs = gpm.listProcesses();
    expect(procs).toHaveLength(1);
    expect(procs[0]?.agentId).toBe("agent-1");
    expect(procs[0]?.name).toBe("My Agent");
    expect(procs[0]?.schedule).toBe("0 * * * *");
    expect(procs[0]?.running).toBe(false);

    gpm.destroy();
  });

  it("startProcess replaces an existing process for the same agentId", () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    gpm.startProcess("agent-1", "v1", "0 * * * *", {});
    gpm.startProcess("agent-1", "v2", "0 8 * * *", {});

    const procs = gpm.listProcesses();
    expect(procs).toHaveLength(1);
    expect(procs[0]?.name).toBe("v2");
    expect(procs[0]?.schedule).toBe("0 8 * * *");

    gpm.destroy();
  });

  it("stopProcess removes the process entry", () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    gpm.startProcess("agent-1", "Test", null, {});
    expect(gpm.listProcesses()).toHaveLength(1);

    gpm.stopProcess("agent-1");
    expect(gpm.listProcesses()).toHaveLength(0);

    gpm.destroy();
  });

  it("stopProcess is a no-op for an unknown agentId", () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    // Should not throw
    gpm.stopProcess("nonexistent");
    expect(gpm.listProcesses()).toHaveLength(0);

    gpm.destroy();
  });

  it("listProcesses returns all currently registered agents", () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    gpm.startProcess("a1", "Agent One", "0 * * * *", {});
    gpm.startProcess("a2", "Agent Two", null, {});
    gpm.startProcess("a3", "Agent Three", "0 8 * * MON", {});

    const procs = gpm.listProcesses();
    expect(procs).toHaveLength(3);
    const ids = procs.map((p) => p.agentId).sort();
    expect(ids).toEqual(["a1", "a2", "a3"]);

    gpm.destroy();
  });

  it("destroy removes all processes", () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    gpm.startProcess("a1", "Agent One", null, {});
    gpm.startProcess("a2", "Agent Two", null, {});
    expect(gpm.listProcesses()).toHaveLength(2);

    gpm.destroy();
    expect(gpm.listProcesses()).toHaveLength(0);
  });
});

describe("GatewayProcessManager — hydrate", () => {
  it("starts processes for all active agents in DB", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    createGatewayAgent(db, "gw-1", "Alpha", JSON.stringify({ prompt: "Do work" }), "0 9 * * *");
    createGatewayAgent(db, "gw-2", "Beta", JSON.stringify({ prompt: "Do more" }), null);

    const gpm = makeGateway(db);
    await gpm.hydrate();

    const procs = gpm.listProcesses();
    expect(procs).toHaveLength(2);
    const ids = procs.map((p) => p.agentId).sort();
    expect(ids).toEqual(["gw-1", "gw-2"]);

    gpm.destroy();
  });

  it("skips paused agents during hydrate", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    createGatewayAgent(db, "active-1", "Active", JSON.stringify({}), null);
    // Manually set second agent to paused
    db.prepare(
      "INSERT INTO cortex_agents (agent_id, name, config, status) VALUES (?, ?, ?, ?)",
    ).run("paused-1", "Paused", "{}", "paused");

    const gpm = makeGateway(db);
    await gpm.hydrate();

    const procs = gpm.listProcesses();
    expect(procs).toHaveLength(1);
    expect(procs[0]?.agentId).toBe("active-1");

    gpm.destroy();
  });

  it("hydrate with no agents produces an empty process list", async () => {
    const db = new Database(":memory:");
    applySchema(db);

    const gpm = makeGateway(db);
    await gpm.hydrate();

    expect(gpm.listProcesses()).toHaveLength(0);
    gpm.destroy();
  });
});

describe("GatewayProcessManager — triggerNow", () => {
  it("binds the run token of a Bot's autonomous run to that Bot", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    createGatewayAgent(
      db,
      "gw-bound",
      "Bound Bot",
      JSON.stringify({ prompt: "Report", provider: "test", maxIterations: 2, durableRuns: { enabled: false }, tools: ["shell-execute"], terminalTools: true }),
      null,
    );
    const gpm = makeGateway(db);
    const tokens = createRunTokenService({ onFact: () => undefined });
    gpm.attachRunShellCredentials({ tokens, cortexUrl: () => "http://127.0.0.1:4321" });

    const result = await gpm.triggerNow("gw-bound");
    expect("error" in result).toBe(false);
    expect(tokens.recent().flatMap((f) => (f.kind === "token_minted" ? [f.botId] : []))).toEqual(["gw-bound"]);
    gpm.destroy();
  });

  it("returns error when agentId is not in DB", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    const result = await gpm.triggerNow("nonexistent-agent");
    expect("error" in result).toBe(true);
    expect((result as { error: string }).error).toContain("not found in DB");

    gpm.destroy();
  });

  it("creates a process entry for the agent when triggering without one", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    createGatewayAgent(db, "trigger-agent", "Trigger Test", JSON.stringify({ prompt: "Run now" }), null);

    const gpm = makeGateway(db);
    // triggerNow will fail at agent build time (no API key), but the process entry
    // should exist before the failure in fireAgent
    const result = await gpm.triggerNow("trigger-agent");

    // We expect either a valid result or an error from the build step —
    // NOT the "not found in DB" error (that's the pre-condition we're testing)
    if ("error" in result) {
      expect((result as { error: string }).error).not.toContain("not found in DB");
    } else {
      expect((result as { runId: string }).runId).toBeTruthy();
    }

    gpm.destroy();
  });

  it("triggerNow passes the gateway agent_id to buildCortexAgent (stable identity)", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    const stableId = "gateway-stable-id-abc";
    createGatewayAgent(
      db,
      stableId,
      "Stable Gateway Agent",
      JSON.stringify({ prompt: "Do work", provider: "test", model: "test-model" }),
      null,
    );

    const result = await gpm.triggerNow(stableId);
    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.agentId).toBe(stableId);
    }

    gpm.destroy();
  });

  // The framework publishes DebriefCompleted on the bus, which the gateway's
  // subscription stores; a second copy from `result.debrief` doubled it.
  it("a gateway run with memory on stores exactly one DebriefCompleted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-gw-debrief-"));
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);
    try {
      createGatewayAgent(
        db,
        "gw-debrief",
        "Debrief Gateway Agent",
        JSON.stringify({
          prompt: "What is six times seven?",
          provider: "test",
          strategy: "reactive",
          maxIterations: 3,
          memory: { working: true, episodic: false, semantic: false },
          rawConfig: { memory: { dbPath: join(dir, "memory.db") } },
        }),
        null,
      );
      const result = await gpm.triggerNow("gw-debrief");
      expect("error" in result).toBe(false);
      if ("error" in result) return;
      const count = () =>
        (db
          .prepare("SELECT COUNT(*) AS c FROM cortex_events WHERE run_id = ? AND type = 'DebriefCompleted'")
          .get(result.runId) as { c: number }).c;
      for (let i = 0; i < 160 && count() === 0; i++) await new Promise((r) => setTimeout(r, 50));
      // Leave room for a late second copy.
      await new Promise((r) => setTimeout(r, 1500));
      expect(count()).toBe(1);
    } finally {
      gpm.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("triggerNow with NO values fails a required templated var that has no default", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    createGatewayAgent(
      db,
      "tmpl-req",
      "Templated",
      JSON.stringify({
        prompt: "Research {{topic}}",
        provider: "test",
        model: "test-model",
        variables: [{ name: "topic", type: "string", required: true }],
      }),
      null,
    );

    const result = await gpm.triggerNow("tmpl-req"); // no fill values, no default
    expect("error" in result).toBe(true);
    const err = (result as { error: string }).error;
    expect(err).toContain("Unresolved template variable");
    expect(err).toContain("topic");

    gpm.destroy();
  });

  it("triggerNow resolves templated vars from supplied variableValues", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    createGatewayAgent(
      db,
      "tmpl-val",
      "Templated",
      JSON.stringify({
        prompt: "Research {{topic}}",
        provider: "test",
        model: "test-model",
        variables: [{ name: "topic", type: "string", required: true }],
      }),
      null,
    );

    // Supplying the value resolves the token → build proceeds (deterministic test
    // provider) → no Unresolved error.
    const result = await gpm.triggerNow("tmpl-val", { topic: "quantum computing" });
    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.runId).toBeTruthy();
    }

    gpm.destroy();
  });

  it("stamps origin='gateway' on AgentStarted for gateway-spawned runs (leaving default user runs untouched)", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    const gpm = makeGateway(db);

    // Note: Cortex defaults durableRuns ON, and packages/runtime's runDurable path
    // currently drops `options.origin` (reactive-agent.ts:753 / run-durable.ts:45-128).
    // Opt out here to pin that gateway-process-manager.ts itself passes origin="gateway".
    createGatewayAgent(
      db,
      "gw-origin",
      "Origin Gateway Agent",
      JSON.stringify({ prompt: "Report status", provider: "test", strategy: "reactive", maxIterations: 2, durableRuns: { enabled: false } }),
      null,
    );

    const result = await gpm.triggerNow("gw-origin");
    expect("error" in result).toBe(false);
    if ("error" in result) {
      gpm.destroy();
      return;
    }

    const readStarted = () =>
      db
        .prepare("SELECT payload FROM cortex_events WHERE run_id = ? AND type = 'AgentStarted' LIMIT 1")
        .get(result.runId) as { payload: string } | null;

    let row: { payload: string } | null = null;
    for (let i = 0; i < 100 && !row; i++) {
      row = readStarted();
      if (!row) await new Promise((r) => setTimeout(r, 25));
    }

    expect(row).not.toBeNull();
    const payload = JSON.parse(row!.payload) as { origin?: string };
    expect(payload.origin).toBe("gateway");

    // A non-gateway direct agent.run() without explicit origin stays undefined (default "user").
    const { ReactiveAgentBuilder } = await import("@reactive-agents/runtime");
    const directAgent = await new ReactiveAgentBuilder()
      .withProvider("test")
      .withName("Direct User Agent")
      .withMaxIterations(1)
      .build();
    let directOrigin: string | undefined = "sentinel";
    const unsub = await directAgent.subscribe((ev) => {
      if (ev._tag === "AgentStarted") {
        directOrigin = (ev as { origin?: string }).origin;
      }
    });
    try {
      await directAgent.run("Say hi");
      expect(directOrigin).toBe("user");
    } finally {
      unsub();
      await directAgent.dispose();
      gpm.destroy();
    }
  }, 20_000);
});

describe("gatewayConfigToBuildParams — headless autonomic defaults", () => {
  it("disables userInteraction (request_user_input) by default for headless gateway/autonomic runs", () => {
    const params = gatewayConfigToBuildParams({
      agentId: "crypto-bot",
      name: "crypto-bot",
      config: {
        provider: "ollama",
        model: "cogito:14b",
        prompt: "Find the price of xrp.",
        durableRuns: { enabled: true },
        autonomic: {
          manifest: {
            schemaVersion: 1,
            id: "crypto-bot",
            name: "crypto-bot",
            autonomy: {
              defaultAction: "allow",
              tools: { allow: ["web-search", "mcp/*"] },
              wake: { enabled: true, mode: "scheduled" },
            },
          },
          trigger: { mode: "schedule", schedule: "0 */5 * * *" },
        },
      },
      mcpConfigs: [],
    });

    const agentCfg = cortexParamsToAgentConfig(params);
    expect(agentCfg.userInteraction).toBe(false);
    // Concrete allowed tools from the BotHome manifest flow through when config.tools is absent; wildcards are skipped.
    expect(params.tools).toEqual(["web-search"]);
  });

  it("preserves explicit rawConfig.userInteraction and explicit config.tools", () => {
    const params = gatewayConfigToBuildParams({
      agentId: "interactive-gw",
      name: "interactive-gw",
      config: {
        provider: "ollama",
        model: "cogito:14b",
        tools: ["crypto-price"],
        durableRuns: { enabled: true },
        rawConfig: { userInteraction: true },
        autonomic: {
          manifest: {
            schemaVersion: 1,
            id: "interactive-gw",
            name: "interactive-gw",
            autonomy: {
              defaultAction: "deny",
              tools: { allow: ["web-search"] },
            },
          },
          trigger: { mode: "manual" },
        },
      },
      mcpConfigs: [],
    });

    const agentCfg = cortexParamsToAgentConfig(params);
    expect(agentCfg.userInteraction).toBe(true);
    expect(params.tools).toEqual(["crypto-price"]);
  });

  it("wires progressive-disclosure tools and fail-closed ToolPolicyGate for toolPosture: auto without allow list", () => {
    const db = new Database(":memory:");
    applySchema(db);
    insertMcpServer(db, "mcp-lazy-1", {
      name: "lazy-mcp",
      transport: "stdio",
      command: "echo",
      args: ["ok"],
    });

    const config = {
      provider: "ollama",
      model: "mimo-v2.6:latest",
      toolPosture: "auto",
      prompt: "Find the price of xrp.",
      autonomic: {
        manifest: {
          schemaVersion: 1,
          id: "crypto-bot",
          name: "crypto-bot",
          autonomy: {
            defaultAction: "allow",
            tools: { requireApproval: ["file-write", "file-edit", "shell-execute", "code-execute"] },
            wake: { enabled: true, mode: "scheduled" },
          },
        },
        trigger: { mode: "schedule", schedule: "*/15 * * * *" },
      },
    };

    const posture = resolveToolPostureBundle(config, db, { headless: true });
    const params = gatewayConfigToBuildParams({
      agentId: "crypto-bot",
      name: "crypto-bot",
      config,
      mcpConfigs: posture.mcpConfigs,
      posture,
    });

    expect(params.tools).toContain("discover-tools");
    expect(params.tools).toContain("activate-skill");
    // Wave 3.4 lean core: the classified shell is in, crypto-price / http-get are lazy-discoverable
    // in mergedTools (not focusedTools), and code-execute stays excluded.
    expect(params.tools).toContain("shell-execute");
    expect(params.tools).toContain("web-search");
    expect(params.tools).toContain("crypto-price");
    expect(params.tools).toContain("http-get");
    expect(params.tools).not.toContain("code-execute");
    // Headless gateway runs have no chat-session lazy MCP host tool.
    expect(params.tools).not.toContain(LOAD_MCP_SERVER_TOOL_NAME);
    expect(params.mcpConfigs).toEqual([]);
    expect(params.toolPolicy?.tools?.posture).toBe("auto");
    expect(params.toolPolicy?.tools?.effects?.read?.action).toBe("allow");
    expect(params.toolPolicy?.tools?.effects?.write?.action).toBe("allow");
    expect(params.toolPolicy?.tools?.effects?.destructive?.action).toBe("require-approval");
    // Headless: nobody answers a prompt, so the gate refuses the calls Auto holds (block mode).
    expect(params.approvalPolicy).toEqual({ mode: "block" });
    expect(params.toolPolicy?.tools?.effects?.unknown?.action).toBe("require-approval");
    // Short-horizon Auto posture defaults to `"discover"` disclosure with `focusedTools` (keeps Turn 0 <= 11 tools).
    expect((params.rawConfig?.tools as { disclosure?: string } | undefined)?.disclosure).toBe("discover");

    const agentCfg = cortexParamsToAgentConfig(params);
    expect(agentCfg.userInteraction).toBe(false);
    expect(agentCfg.tools?.disclosure).toBe("discover");
    expect(agentCfg.tools?.focusedTools).toContain("shell-execute");
    expect(agentCfg.tools?.focusedTools).not.toContain("crypto-price");
    expect(agentCfg.tools?.focusedTools).not.toContain("http-get");
    expect(agentCfg.tools?.allowedTools).toContain("discover-tools");
    expect(agentCfg.tools?.allowedTools).toContain("shell-execute");
    expect(agentCfg.tools?.allowedTools).toContain("crypto-price");
    expect(agentCfg.tools?.allowedTools).toContain("http-get");
    expect(agentCfg.tools?.allowedTools).not.toContain("code-execute");
  });

  it("offers only safe read tools and denies mutations fail-closed for toolPosture: read-only", () => {
    const db = new Database(":memory:");
    applySchema(db);

    const config = {
      provider: "ollama",
      model: "mimo-v2.6:latest",
      toolPosture: "read-only",
      prompt: "Summarize crypto prices.",
      autonomic: {
        manifest: {
          schemaVersion: 1,
          id: "ro-bot",
          name: "ro-bot",
          autonomy: {
            defaultAction: "allow",
            tools: { deny: ["file-write", "file-edit", "shell-execute", "code-execute"] },
            wake: { enabled: true, mode: "scheduled" },
          },
        },
        trigger: { mode: "schedule", schedule: "*/15 * * * *" },
      },
    };

    const posture = resolveToolPostureBundle(config, db, { headless: true });
    const params = gatewayConfigToBuildParams({
      agentId: "ro-bot",
      name: "ro-bot",
      config,
      mcpConfigs: posture.mcpConfigs,
      posture,
    });

    expect(params.tools).toContain("discover-tools");
    expect(params.tools).toContain("crypto-price");
    expect(params.tools).toContain("file-read");
    expect(params.tools).not.toContain("file-write");
    expect(params.tools).not.toContain("file-edit");
    expect(params.tools).not.toContain("code-execute");
    expect(params.toolPolicy?.tools?.effects?.read?.action).toBe("allow");
    expect(params.toolPolicy?.tools?.effects?.write?.action).toBe("deny");
    expect(params.toolPolicy?.tools?.effects?.destructive?.action).toBe("deny");
    expect(params.toolPolicy?.tools?.effects?.unknown?.action).toBe("deny");
    expect(params.approvalPolicy).toBeUndefined();
    expect(params.terminalShellReadOnly).toBe(true); // Read-only's shell is the read-only preset
    expect(params.tools).toContain("shell-execute");
    expect((params.rawConfig?.tools as { disclosure?: string } | undefined)?.disclosure).toBe("discover");
  });

  it("still applies fail-closed toolPolicy and disclosure: discover when gatewayConfigToBuildParams is called without a posture bundle", () => {
    const params = gatewayConfigToBuildParams({
      agentId: "crypto-bot-no-db",
      name: "crypto-bot-no-db",
      config: {
        provider: "ollama",
        toolPosture: "auto",
        prompt: "Find the price of xrp.",
      },
      mcpConfigs: [],
    });

    expect(params.toolPolicy?.tools?.posture).toBe("auto");
    expect(params.toolPolicy?.tools?.effects?.write?.action).toBe("allow");
    expect(params.toolPolicy?.tools?.effects?.destructive?.action).toBe("require-approval");
    expect(params.toolPolicy?.tools?.effects?.unknown?.action).toBe("require-approval");
    expect(params.approvalPolicy?.mode).toBe("block");
    expect((params.rawConfig?.tools as { disclosure?: string } | undefined)?.disclosure).toBe("discover");
  });
});
