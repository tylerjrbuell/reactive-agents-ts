/**
 * Export parity: "Export as code" and the Open Agent Spec file are built from ONE
 * normalized config, whichever screen opens them (Saved agents card or Lab edit screen),
 * and no AgentConfig field the builder form holds is silently dropped on the way out.
 */
import { describe, it, expect } from "bun:test";
import { agentSourceBody, exportNameOf } from "./agent-export.js";
import { builderConfigFromAgent, builderDefaults, type BuilderAgentConfig } from "./lab-builder.js";
import { defaultConfig, type AgentConfig } from "./types/agent-config.js";

const DEFAULTS: BuilderAgentConfig = builderDefaults({ defaultProvider: "anthropic", defaultModel: "" });

/** A config as the server stores it: sparse, nested blocks partial, the approval gate in the legacy shape. */
const STORED = {
  provider: "ollama",
  model: "qwen3:4b",
  tools: ["web-search", "file-read"],
  strategy: "plan-execute-reflect",
  fallbacks: { enabled: true, providers: ["openai"] },
  retryPolicy: { enabled: true, maxRetries: 2 },
  metaTools: { enabled: true, todo: true },
  dynamicSubAgents: { enabled: true, maxIterations: 4 },
  memory: { episodic: true },
  persona: { enabled: true, role: "analyst" },
  guardrails: { enabled: true, pii: false },
  taskContext: { project: "acme" },
  skills: { paths: [], activate: ["pinned"] },
  durableRuns: { enabled: true, approvalPolicy: { tools: ["file-write"], mode: "block" } },
  outputSchema: { type: "object", properties: { a: { type: "string" } } },
  rawConfig: { profile: "lean" },
} as unknown as AgentConfig;

describe("one normalization for every export entry point", () => {
  it("the Saved agents card and the Lab edit screen emit the same body", () => {
    const card = agentSourceBody(STORED, "Bot", DEFAULTS);
    const edit = agentSourceBody(builderConfigFromAgent(DEFAULTS, STORED), "Bot", DEFAULTS);
    expect(card).toEqual(edit);
  });

  it("a tool schema budget in rawConfig reaches the export body identically from card and edit screen", () => {
    const withBudget = { ...STORED, rawConfig: { tools: { disclosure: "auto", schemaBudget: 2000 } } } as unknown as AgentConfig;
    const card = agentSourceBody(withBudget, "Bot", DEFAULTS);
    const edit = agentSourceBody(builderConfigFromAgent(DEFAULTS, withBudget), "Bot", DEFAULTS);
    expect(card).toEqual(edit);
    expect(card.rawConfig).toEqual({ tools: { disclosure: "auto", schemaBudget: 2000 } });
  });

  it("normalizing twice changes nothing", () => {
    const once = builderConfigFromAgent(DEFAULTS, STORED);
    expect(builderConfigFromAgent(DEFAULTS, once)).toEqual(once);
  });

  it("a sparse saved config gets the Builder's defaults (provider from Settings, nested blocks filled)", () => {
    const body = agentSourceBody({ model: "m" } as unknown as AgentConfig, "x", { ...DEFAULTS, provider: "openai" });
    expect(body.provider).toBe("openai");
    expect(body.fallbacks).toBeUndefined();
  });

  it("fills a partial fallbacks / metaTools block from the defaults, as the edit screen does", () => {
    const body = agentSourceBody(STORED, "Bot", DEFAULTS);
    expect(body.fallbacks).toEqual({ enabled: true, providers: ["openai"], errorThreshold: 3 });
    expect((body.metaTools as Record<string, unknown>).brief).toBe(false);
    // A legacy gate kept under durableRuns.approvalPolicy is read from either shape.
    expect(body.approvalPolicy).toMatchObject({ mode: "block", tools: ["file-write"] });
  });

  it("an empty name falls back to the config's agentName, never a placeholder", () => {
    expect(agentSourceBody({ ...STORED, agentName: "own" } as AgentConfig, "", DEFAULTS).agentName).toBe("own");
  });
});

/** Every AgentConfig key with a non-default value. `satisfies` makes a new key a type error until added. */
const FULL = {
  provider: "openai",
  model: "gpt-x",
  temperature: 0.2,
  maxTokens: 900,
  numCtx: 8192,
  thinking: true,
  strategy: "blueprint",
  maxIterations: 7,
  minIterations: 2,
  strategySwitching: true,
  verificationStep: "reflect",
  runtimeVerification: true,
  auditRationale: true,
  tools: ["file-read"],
  terminalTools: true,
  terminalShellAdditionalCommands: "bun",
  terminalShellAllowedCommands: "ls",
  terminalShellOptions: { ...defaultConfig().terminalShellOptions, timeoutMs: 5000 },
  workspace: "/tmp/ws",
  additionalToolNames: "my-tool",
  mcpServerIds: ["srv-1"],
  agentTools: [{ kind: "local", toolName: "r", agent: { name: "R", tools: [], maxIterations: 3, access: "read-only" } }],
  dynamicSubAgents: { enabled: true, maxIterations: 4, maxRecursionDepth: 2, charter: false, model: "haiku-sub", allowedModels: ["haiku-sub"], tools: { deny: ["file-write"], access: "read-only" } },
  memory: { working: false, episodic: true, semantic: true },
  contextSynthesis: "llm",
  guardrails: { enabled: true, injection: false, pii: true, toxicity: true, customBlocklist: ["x"], injectionThreshold: 0.8, piiThreshold: 0.9, toxicityThreshold: 0.7 },
  prompt: "task prompt",
  systemPrompt: "be brief",
  agentName: "named",
  persona: { enabled: true, name: "n", role: "r", background: "b", instructions: "i", tone: "formal", traits: ["t"], responseStyle: "prose" },
  timeout: 5000,
  retryPolicy: { enabled: true, maxRetries: 5, backoffMs: 10 },
  metaTools: { enabled: true, brief: true, find: true, pulse: true, recall: true, harnessSkill: true, todo: true },
  observability: { checklist: false },
  fallbacks: { enabled: true, providers: ["openai"], errorThreshold: 5 },
  observabilityVerbosity: "verbose",
  taskContext: { k: "v" },
  healthCheck: true,
  durableRuns: { enabled: false },
  approvalPolicy: { mode: "block", tools: ["file-write"], commands: ["git push"] },
  askBeforeRiskyTools: false,
  channels: [],
  gateway: {},
  outputSchema: '{"type":"object"}',
  outputSchemaOnParseFail: "throw",
  budget: { tokenLimit: 100, costLimit: 1 },
  grounding: { mode: "warn" },
  fabricationGuard: { mode: "warn" },
  judgment: { ...defaultConfig().judgment, enabled: true },
  harness: '{"planRecon":true}',
  documents: '[{"source":"a","content":"b"}]',
  modelRouting: { enabled: true, minTier: "haiku" },
  rawConfig: { profile: "lean" },
  skills: { paths: ["./skills"], activate: ["s"], global: true },
  lifecycleWebhooks: [{ url: "https://example.test/hook", events: ["all"] }],
  variables: [{ name: "topic", type: "string", required: true }],
} as unknown as Required<AgentConfig>;

/**
 * Keys an export deliberately leaves out, each with the reason. Anything else a builder
 * form holds must change the export body.
 */
const NOT_EXPORTED: Readonly<Record<string, string>> = {
  prompt: "the saved task text for gateway / cron triggers; not part of the agent definition",
  lifecycleWebhooks: "Cortex-side run notifications; the framework has no such builder call",
  channels: "gateway-path only: credentials are sealed in Cortex and adapters are built in code (the notes name Messaging channels)",
  gateway: "gateway-path only: the export body has no gateway block",
};

/** Fields that only show while another one is on (the body sends them conditionally on purpose). */
const NEEDS: Readonly<Record<string, Partial<AgentConfig>>> = {
  terminalShellAdditionalCommands: { terminalTools: true },
  terminalShellAllowedCommands: { terminalTools: true },
  terminalShellOptions: { terminalTools: true },
  outputSchemaOnParseFail: { outputSchema: '{"type":"object"}' },
  variables: {},
};

describe("no AgentConfig key is silently dropped by the export body", () => {
  const exportKeys = Object.keys(FULL).filter((k) => !(k in NOT_EXPORTED));

  it.each(exportKeys)("%s reaches the export body", (key) => {
    const base: AgentConfig = { ...defaultConfig(), ...(NEEDS[key] ?? {}) };
    // Blank export name: the config's own agentName is what shows (an explicit name would mask it).
    const without = agentSourceBody(base, "", DEFAULTS);
    const withKey = agentSourceBody({ ...base, [key]: (FULL as unknown as Record<string, unknown>)[key] } as AgentConfig, "", DEFAULTS);
    expect(withKey).not.toEqual(without);
  });

  it("every key on the not-exported list is a real AgentConfig key", () => {
    for (const key of Object.keys(NOT_EXPORTED)) expect(Object.keys(FULL)).toContain(key);
  });
});

describe("the panel Export opens the same export as the card and the Lab header", () => {
  it("one name rule and one body from any entry point", () => {
    const config = builderConfigFromAgent(DEFAULTS, STORED);
    const card = agentSourceBody(STORED, exportNameOf("Researcher", config), DEFAULTS);
    const header = agentSourceBody(config, exportNameOf("Researcher", config), DEFAULTS);
    const panel = agentSourceBody({ ...config }, exportNameOf("  Researcher ", config), DEFAULTS);
    expect(header).toEqual(card);
    expect(panel).toEqual(card);
    expect(card.agentName).toBe("Researcher");
  });
});
