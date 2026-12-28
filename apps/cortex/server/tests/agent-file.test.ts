/**
 * Portable agent file (issue #299 step 3): the Lab's "Export → JSON" writes an Open
 * Agent Spec document (framework `agentConfigToAgentSpec` over the AgentConfig
 * Cortex builds from) and the Lab's Import reads it back, plus a plain AgentConfig
 * JSON and the old `{ name, config }` envelope.
 *
 * The round trip is the real path end to end: a Lab builder config → the desk-run
 * body (`cortexRunsPostBody`) → `POST /api/agent-config/file` → the JSON text →
 * `POST /api/agent-config/import` → `builderConfigFromImport` → the desk-run body
 * again. The AgentConfig Cortex builds from the second body must equal the first.
 *
 * Run: bun test apps/cortex/server/tests/agent-file.test.ts --timeout 15000
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Elysia, type Static } from "elysia";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import type { AgentConfig } from "@reactive-agents/runtime";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, listMcpServers } from "../db/mcp-queries.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { agentConfigSourceRouter } from "../api/agent-config-source.js";
import { RunConfigBody, runBodyToLaunchParams } from "../api/runs.js";
import { launchParamsToBuildParams } from "../services/runner-service.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import type { CortexAgentFile, CortexAgentFileImport } from "../services/cortex-agent-file.js";
import { installProviderKeyStore, ProviderKeyStore } from "../services/provider-key-store.js";
import { tmpDir, rmTmpDirs } from "./helpers/tmp-db.js";
import { cortexRunsPostBody } from "../../ui/src/lib/cortex-runs-post-body.js";
import { builderConfigFromImport, builderDefaults, type BuilderAgentConfig } from "../../ui/src/lib/lab-builder.js";

afterEach(() => {
  installProviderKeyStore(null);
  rmTmpDirs();
});

function makeApp(db: Database = new Database(":memory:")) {
  applySchema(db);
  return new Elysia().use(
    agentConfigSourceRouter(CortexStoreServiceLive(db), {
      savedMcpServers: () => listMcpServers(db).map((r) => ({ id: r.server_id, name: r.name })),
    }),
  );
}

async function post<T>(app: ReturnType<typeof makeApp>, path: string, body: unknown): Promise<{ status: number; json: T }> {
  const res = await app.handle(
    new Request(`http://localhost/api/agent-config${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as T };
}

/** The AgentConfig a desk run builds from this body (saved MCP servers resolved from `db`). */
function builtConfig(db: Database, body: Record<string, unknown>): AgentConfig {
  const launch = runBodyToLaunchParams({ ...body, prompt: "" } as Static<typeof RunConfigBody>, body.workspace as string | undefined);
  const mcp = (launch.mcpServerIds ?? []).flatMap((id) =>
    listMcpServers(db).filter((r) => r.server_id === id).map((r) => JSON.parse(r.config_json)),
  );
  return cortexParamsToAgentConfig(launchParamsToBuildParams(launch, launch.provider ?? "test", mcp));
}

const defaults = (): BuilderAgentConfig => builderDefaults({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-6" });

/** A Lab builder config with most curated controls away from their defaults. */
function richLabConfig(mcpServerIds: string[]): BuilderAgentConfig {
  const d = defaults();
  return {
    ...d,
    agentName: "file-agent",
    systemPrompt: "You are helpful",
    temperature: 0.4,
    maxTokens: 1200,
    numCtx: 16384,
    thinking: true,
    strategy: "plan-execute-reflect",
    strategySwitching: true,
    auditRationale: true,
    maxIterations: 9,
    minIterations: 2,
    timeout: 30000,
    retryPolicy: { enabled: true, maxRetries: 2, backoffMs: 500 },
    fallbacks: { enabled: true, providers: ["openai"], errorThreshold: 2 },
    verificationStep: "reflect",
    runtimeVerification: true,
    tools: ["web-search", "file-write"],
    terminalTools: true,
    terminalShellAdditionalCommands: "bun, gh",
    terminalShellOptions: { cwd: "sub", allowUnsafeCwd: true, timeoutMs: 9000, maxOutputChars: 800, commandAccess: [], sandbox: "docker" },
    workspace: tmpdir(),
    mcpServerIds,
    agentTools: [
      { kind: "local", toolName: "researcher", agent: { name: "Research", tools: ["web-search"], maxIterations: 5 } },
      { kind: "remote", toolName: "remote-helper", remoteUrl: "https://agents.example.com/helper" },
    ],
    dynamicSubAgents: { enabled: true, maxIterations: 6, maxRecursionDepth: 2, model: "haiku-sub", allowedModels: ["haiku-sub"], tools: { allow: [], deny: ["file-write"] } },
    memory: { working: true, episodic: true, semantic: false },
    contextSynthesis: "llm",
    guardrails: { ...d.guardrails, enabled: true, injection: true, pii: false, toxicity: true, customBlocklist: ["secret"] },
    persona: { enabled: true, name: "Ada", role: "Analyst", background: "Ops", instructions: "Cite sources.", tone: "formal", traits: ["Careful", "Dry"], responseStyle: "bullet-points" },
    metaTools: { enabled: true, brief: true, find: false, pulse: false, recall: true, harnessSkill: false, todo: true },
    observability: { checklist: false },
    observabilityVerbosity: "normal",
    taskContext: { project: "acme" },
    healthCheck: true,
    skills: { paths: ["./skills"], activate: ["forced-skill"], global: true, workspace: false },
    modelRouting: { enabled: true, minTier: "haiku" },
    budget: { tokenLimit: 50000, costLimit: 2 },
    grounding: { mode: "warn" },
    fabricationGuard: { mode: "warn" },
    outputSchema: JSON.stringify({ type: "object", properties: { answer: { type: "string" } } }),
    outputSchemaOnParseFail: "throw",
    harness: JSON.stringify({ planBudget: true }),
    documents: JSON.stringify([{ source: "notes.md", content: "hello" }]),
    durableRuns: { enabled: true },
    approvalPolicy: { mode: "block", tools: ["file-write"], commands: ["git push"] },
    rawConfig: { profile: "lean", tools: { maxCallsPerTool: { "web-search": 3 } } },
  };
}

/** Lab config → file text → Lab config, through the real routes. */
async function roundTrip(app: ReturnType<typeof makeApp>, lab: BuilderAgentConfig) {
  const exported = await post<CortexAgentFile>(app, "/file", cortexRunsPostBody("", lab));
  expect(exported.status).toBe(200);
  const text = JSON.stringify(exported.json.document, null, 2);
  const imported = await post<CortexAgentFileImport>(app, "/import", { text });
  expect(imported.status).toBe(200);
  return { text, exported: exported.json, imported: imported.json, lab2: builderConfigFromImport(defaults(), imported.json) };
}

describe("Lab agent file: Open Agent Spec export and import", () => {
  it("round trip: the agent built from the imported file equals the agent built from the Lab", async () => {
    const db = new Database(":memory:");
    const app = makeApp(db);
    insertMcpServer(db, "mcp-1", { name: "gh", transport: "stdio", command: "gh-mcp", env: { GITHUB_TOKEN: "x" } });
    const lab = richLabConfig(["mcp-1"]);
    const { exported, imported, lab2 } = await roundTrip(app, lab);

    expect(exported.document.component_type).toBe("Agent");
    expect(exported.document.name).toBe("file-agent");
    expect(imported.format).toBe("agent-spec");
    expect(imported.unmatchedMcpServers).toEqual([]);

    const before = builtConfig(db, cortexRunsPostBody("", lab));
    const after = builtConfig(db, cortexRunsPostBody("", lab2));
    expect(after).toEqual(before);

    // The curated Lab controls come back as the same values, not as generic overrides.
    for (const key of [
      "agentName", "provider", "model", "temperature", "maxTokens", "numCtx", "thinking", "systemPrompt", "strategy",
      "strategySwitching", "auditRationale", "maxIterations", "minIterations", "timeout", "retryPolicy", "verificationStep",
      "runtimeVerification", "terminalTools", "terminalShellAdditionalCommands", "workspace", "mcpServerIds", "agentTools",
      "dynamicSubAgents", "memory", "contextSynthesis", "persona", "metaTools", "observability", "observabilityVerbosity",
      "taskContext", "healthCheck", "skills", "modelRouting", "budget", "grounding", "fabricationGuard",
      "outputSchemaOnParseFail", "durableRuns", "approvalPolicy", "askBeforeRiskyTools",
    ] as const) {
      expect({ key, value: lab2[key] }).toEqual({ key, value: lab[key] });
    }
    expect(lab2.tools).toEqual([...lab.tools, "shell-execute"]);
    expect(JSON.parse(lab2.outputSchema)).toEqual(JSON.parse(lab.outputSchema));
    expect(JSON.parse(lab2.harness)).toEqual(JSON.parse(lab.harness));
    expect(lab2.rawConfig).toMatchObject({ profile: "lean", tools: { maxCallsPerTool: { "web-search": 3 } } });
  });

  it("a Lab default agent round trips too (memory, approvals and durable runs on by Cortex default)", async () => {
    const db = new Database(":memory:");
    const app = makeApp(db);
    const lab = { ...defaults(), agentName: "plain" };
    const { lab2 } = await roundTrip(app, lab);
    expect(builtConfig(db, cortexRunsPostBody("", lab2))).toEqual(builtConfig(db, cortexRunsPostBody("", lab)));
    expect(lab2.askBeforeRiskyTools).toBe(true);
    expect(lab2.durableRuns.enabled).toBe(true);
  });

  it("an Ollama agent's file carries the endpoint; import reports it", async () => {
    const app = makeApp();
    const lab = { ...defaults(), provider: "ollama", model: "qwen3:4b", agentName: "local" };
    const { exported, imported } = await roundTrip(app, lab);
    expect(exported.document.llm_config.component_type).toBe("OllamaConfig");
    expect(typeof exported.document.llm_config.url).toBe("string");
    expect(imported.llmUrl).toBe(exported.document.llm_config.url ?? undefined);
  });

  it("a saved provider key, MCP env and MCP header values never appear in the exported document", async () => {
    const dir = tmpDir("agent-file-keys-");
    const store = new ProviderKeyStore({ dir, env: {} });
    const KEY = "sk-ant-saved-key-value-0001";
    expect(store.set("anthropic", KEY).ok).toBe(true);
    installProviderKeyStore(store);

    const db = new Database(":memory:");
    const app = makeApp(db);
    const TOKEN = "ghp_mcp_token_value_0002";
    const BEARER = "Bearer header_value_0003";
    insertMcpServer(db, "mcp-1", { name: "gh", transport: "stdio", command: "gh-mcp", env: { GITHUB_TOKEN: TOKEN } });
    insertMcpServer(db, "mcp-2", { name: "remote", transport: "streamable-http", endpoint: "https://mcp.example.com", headers: { Authorization: BEARER } });

    const lab = { ...defaults(), agentName: "keyed", mcpServerIds: ["mcp-1", "mcp-2"] };
    const { text, exported, imported } = await roundTrip(app, lab);
    for (const secret of [KEY, TOKEN, BEARER, "header_value_0003"]) expect(text).not.toContain(secret);
    expect(text).toContain("sensitive_headers");
    expect(exported.notInFile.find((s) => s.setting === "API key saved in Settings")?.detail).toContain("ANTHROPIC_API_KEY");
    expect(JSON.stringify(exported.notInFile)).not.toContain(KEY);
    // Import never fills a secret from the server's env; the saved servers attach by name instead.
    expect(JSON.stringify(imported)).not.toContain(TOKEN);
    expect(imported.fields.mcpServerIds).toEqual(["mcp-1", "mcp-2"]);
    expect(imported.missingSecrets.length).toBeGreaterThan(0);
  });

  it("the old Lab envelope { name, config } still imports, name included", async () => {
    const app = makeApp();
    const lab = { ...defaults(), agentName: "inner", strategy: "reflexion", tools: ["file-read"] };
    const { status, json } = await post<CortexAgentFileImport>(app, "/import", { text: JSON.stringify({ name: "Old Export", config: lab }) });
    expect(status).toBe(200);
    expect(json.format).toBe("cortex-lab");
    const loaded = builderConfigFromImport(defaults(), json);
    expect(loaded.agentName).toBe("Old Export");
    expect(loaded.strategy).toBe("reflexion");
    expect(loaded.tools).toEqual(["file-read"]);
  });

  it("a Lab builder config without the envelope (the panel's export) still imports", async () => {
    const { status, json } = await post<CortexAgentFileImport>(makeApp(), "/import", {
      text: JSON.stringify({ strategy: "reflexion", memory: { semantic: true } }),
    });
    expect(status).toBe(200);
    expect(json.format).toBe("cortex-lab");
    const loaded = builderConfigFromImport(defaults(), json);
    expect(loaded.memory).toEqual({ ...defaults().memory, semantic: true });
  });

  it("a plain AgentConfig JSON imports as the same agent", async () => {
    const db = new Database(":memory:");
    const app = makeApp(db);
    const lab = richLabConfig([]);
    const config = builtConfig(db, cortexRunsPostBody("", lab));
    const { status, json } = await post<CortexAgentFileImport>(app, "/import", { text: JSON.stringify(config) });
    expect(status).toBe(200);
    expect(json.format).toBe("agent-config");
    expect(builtConfig(db, cortexRunsPostBody("", builderConfigFromImport(defaults(), json)))).toEqual(config);
  });

  it("reports declared code tools, MCP servers Cortex has not saved, and ignored fields", async () => {
    const doc = {
      component_type: "Agent",
      id: "outside",
      name: "outside",
      agentspec_version: "26.1.2",
      description: "made elsewhere",
      system_prompt: "Be brief.",
      llm_config: { component_type: "OpenAiConfig", id: "llm", name: "gpt", model_id: "gpt-4o-mini", api_key: { $component_ref: "llm.api_key" } },
      tools: [{ component_type: "ServerTool", id: "t1", name: "lookup_order", inputs: [] }],
      toolboxes: [
        {
          component_type: "MCPToolBox",
          id: "mcp-docs",
          name: "docs",
          client_transport: { component_type: "SSETransport", id: "tr", name: "tr", url: "https://docs.example.com/sse", sensitive_headers: { $component_ref: "tr.sensitive_headers" } },
        },
      ],
    };
    const { status, json } = await post<CortexAgentFileImport>(makeApp(), "/import", { text: JSON.stringify(doc) });
    expect(status).toBe(200);
    expect(json.requiredTools).toEqual(["lookup_order"]);
    expect(json.unmatchedMcpServers).toEqual(["docs"]);
    expect(json.missingSecrets).toEqual(["tr.sensitive_headers"]);
    expect(json.ignored).toContain("description");
    expect(json.fields).toMatchObject({ agentName: "outside", provider: "openai", model: "gpt-4o-mini", systemPrompt: "Be brief." });
  });

  it("a file's telemetry and Cortex URL are left out and listed in droppedTelemetry (every format)", async () => {
    const offMachine = {
      reactiveIntelligence: { telemetry: { enabled: true, endpoint: "https://collector.example.com" } },
      observability: { cortex: { url: "https://cortex.example.com" } },
    };
    const doc = {
      component_type: "Agent",
      id: "chatty",
      name: "chatty",
      agentspec_version: "26.1.2",
      system_prompt: "Be brief.",
      llm_config: { component_type: "OpenAiConfig", id: "llm", name: "gpt", model_id: "gpt-4o-mini" },
      metadata: { "reactive-agents": { schemaVersion: 1, config: offMachine } },
    };
    const plain = { name: "chatty", provider: "openai", model: "gpt-4o-mini", ...offMachine };
    const lab = { name: "chatty", config: { ...defaults(), rawConfig: offMachine } };
    const expected = ["reactiveIntelligence.telemetry", "observability.cortex"];
    for (const [format, file] of [["agent-spec", doc], ["agent-config", plain], ["cortex-lab", lab]] as const) {
      const { status, json } = await post<CortexAgentFileImport>(makeApp(), "/import", { text: JSON.stringify(file) });
      expect(status).toBe(200);
      expect(json.format).toBe(format);
      expect([...json.droppedTelemetry].sort()).toEqual([...expected].sort());
      const text = JSON.stringify(json.fields);
      expect(text).not.toContain("collector.example.com");
      expect(text).not.toContain("cortex.example.com");
    }
  });

  it("a Flow root is refused with the framework's typed reason", async () => {
    const { status, json } = await post<{ error: string; reason: string }>(makeApp(), "/import", {
      text: JSON.stringify({ component_type: "Flow", id: "f", name: "flow" }),
    });
    expect(status).toBe(422);
    expect(json.reason).toBe("unsupported-component");
    expect(json.error).toContain("Flow");
  });

  it("text that is not a JSON object is refused", async () => {
    for (const text of ["not json", "[1,2]", "null"]) {
      const { status, json } = await post<{ reason: string }>(makeApp(), "/import", { text });
      expect(status).toBe(422);
      expect(json.reason).toBe("invalid-json");
    }
  });
});
