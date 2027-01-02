/**
 * Public runtime type definitions for createRuntime + createLightRuntime.
 *
 * Hoisted from runtime.ts (W26-C redo) so the host file stays below the
 * 1500-LOC threshold from #76 and so the type surface can be imported
 * without pulling in the createRuntime factory's transitive dependencies.
 *
 * runtime.ts re-exports `MCPServerConfig`, `RuntimeOptions`, and
 * `LightRuntimeOptions` for backward compatibility with all existing
 * import sites (builder.ts and external consumers).
 */
import type { Layer } from "effect";
import type { MCPTrustMode } from "@reactive-agents/core";
import type { TestTurn } from "@reactive-agents/llm-provider";
import type { ReasoningOptions } from "./types.js";
import type { ObservabilityOptions, ToolsOptions } from "./builder.js";
import type { ContextProfile } from "@reactive-agents/reasoning";
import type {
  ResultCompressionConfig,
  MCPAuthConfig,
  MCPTokenStore,
} from "@reactive-agents/tools";
import type { TelemetryConfig } from "@reactive-agents/observability";
import type { ProviderConfig } from "./provider-config.js";
import type { KernelMetaToolsConfig } from "@reactive-agents/reasoning";

/**
 * Configuration for connecting to a Model Context Protocol (MCP) server.
 *
 * MCP servers expose tools via a standardized protocol. The transport type determines
 * how the agent communicates with the server (process stdio, HTTP SSE, or WebSocket).
 */
export interface MCPServerConfig {
  /**
   * Friendly name for the MCP server (for logging and identification).
   */
  name: string;
  /**
   * Communication protocol:
   * - `"stdio"` — Child process with stdin/stdout communication
   * - `"sse"` — HTTP Server-Sent Events streaming
   * - `"websocket"` — WebSocket bidirectional communication
   * - `"streamable-http"` — MCP 2025-03-26 Streamable HTTP (single POST endpoint, JSON or SSE response)
   * Inferred automatically when omitted:
   * - `command` present → `"stdio"` (auto-upgrades to HTTP if the subprocess starts an HTTP server)
   * - `endpoint` with `/mcp` path → `"streamable-http"`
   * - `endpoint` with `/sse` or plain HTTP → `"sse"`
   */
  transport?: "stdio" | "sse" | "websocket" | "streamable-http";
  /**
   * Command to execute (for `stdio` transport).
   *
   * Any executable on PATH or absolute path. Works with Docker, Python, Node, Bun, etc.
   * @example `"bunx"`, `"docker"`, `"python"`, `"node"`, `"/usr/local/bin/my-server"`
   */
  command?: string;
  /**
   * Command-line arguments (for `stdio` transport).
   */
  args?: string[];
  /**
   * Working directory for the subprocess (for `stdio` transport).
   *
   * Defaults to the current working directory of the parent process.
   * @example `"/home/user/project"`, `process.cwd()`
   */
  cwd?: string;
  /**
   * Additional environment variables to pass to the subprocess (for `stdio` transport).
   *
   * These are **merged** on top of the parent process environment — you only need
   * to specify the variables that differ. Useful for per-server secrets.
   *
   */
  env?: Record<string, string>;
  /**
   * HTTP endpoint URL (for `sse` or `websocket` transport).
   * @example `"http://localhost:8000/mcp"`, `"ws://localhost:8000/mcp"`
   */
  endpoint?: string;
  /**
   * HTTP headers to send with every request (for `sse` and `websocket` transports).
   *
   * Use this to pass authentication credentials. For OAuth, obtain a Bearer token
   * via your own token exchange flow and pass it here.
   *
   * > **Note:** The native WebSocket API does not support custom headers.
   * > For WebSocket auth, prefer embedding credentials in the URL
   * > (`ws://host/mcp?token=…`) or use SSE transport instead.
   *
   */
  headers?: Record<string, string>;
  /**
   * OAuth config for a protected MCP server (`@reactive-agents/tools`'s
   * `MCPAuthConfig`: `client_credentials`, `private_key_jwt`,
   * `authorization_code`, or a raw SDK `provider`). Omitted on a URL-only
   * HTTPS/loopback `streamable-http`/`sse` server, a stored `rax mcp login` /
   * `mcpLogin` for that exact URL is used automatically; `false` opts out.
   * `clientSecret` / `privateKey` are caller-resolved strings (no env-var
   * interpolation). Only `false` survives AgentConfig JSON; secrets never do.
   * Reuse rules: `resolveConnectAuthProvider` in `@reactive-agents/tools`.
   */
  auth?: MCPAuthConfig | false;
  /**
   * Where OAuth credentials for this server are persisted across
   * connections. Defaults to a persistent file store under
   * `~/.reactive-agents/mcp-auth` (permissions 0700/0600) when `auth` is set
   * without one — matching `rax mcp login`'s own default store, so a login
   * run beforehand is actually found. Pass `createMemoryTokenStore()` from
   * `@reactive-agents/tools` for tests/CI that must not touch disk.
   */
  tokenStore?: MCPTokenStore;
  /**
   * Risk tier this server's discovered tools are tagged with (default
   * `"medium"`). `MCPRegistry` implementations set `"high"` for
   * toolkit-resolved servers; hand-written configs can opt in too.
   */
  defaultRiskLevel?: "low" | "medium" | "high";
  /**
   * Operator promise these tools are read-only: `true` = all, `string[]` = those
   * tool names (no `server/` prefix). Survives channel read-only narrowing.
   * Destructive/open-world annotated tools are never marked.
   */
  readOnly?: boolean | readonly string[];
  /** Honor this server's `readOnlyHint` annotations (ignored unless `true`). */
  trustAnnotations?: boolean;
  /** MCP trust posture: `"ask"` (default), `"trust-hints"`, `"read-only-server"`, or `"trust-all"`. */
  trustMode?: MCPTrustMode;
}

/**
 * Options for creating a Reactive Agents runtime layer.
 *
 * All fields except `agentId` are optional. The runtime composes multiple optional layers
 * based on the enabled flags. Use `createRuntime()` to instantiate; do not create a layer manually.
 *
 * @see createRuntime
 */
export interface RuntimeOptions extends Pick<ToolsOptions, "riskLevels" | "maxCallsPerTool">, Pick<LightRuntimeOptions, "agentDisplayName" | "personaName"> {
  /**
   * Unique identifier for the agent instance.
   * Used in logging, event publishing, and lifecycle management.
   */
  agentId: string;

  /**
   * LLM provider to use.
   * One of: `"anthropic"`, `"openai"`, `"ollama"`, `"gemini"`, `"litellm"`,
   * `"groq"`, `"xai"`, `"ai-sdk"`, or `"test"`
   *
   * Default: `"test"` (mock provider)
   */
  provider?: "anthropic" | "openai" | "ollama" | "gemini" | "litellm" | "groq" | "xai" | "ai-sdk" | "bedrock" | "test";

  /**
   * OpenAI-compatible endpoint override — applies to `"openai"`, `"groq"`,
   * `"xai"`, and `"litellm"` (all four speak the same Chat Completions wire
   * protocol). Points the active provider at a LiteLLM proxy, a llama.cpp
   * server's `/v1` API, Deepseek, or any other OpenAI-compatible endpoint at
   * runtime. Set via `.withProvider(provider, { baseUrl, apiKey, headers })`. Endpoint fields are ignored for `"anthropic"`, `"gemini"`, `"ollama"`; `keepAlive` is Ollama-only, `openaiPromptCacheKey` OpenAI-only, `anthropicCacheTtl` Anthropic-only (see `ProviderConfig`).
   *
   * NOT propagated to `fallbackConfig` providers (`runtime.ts`'s fallback-
   * layer construction) — a fallback is a different provider/endpoint by
   * definition, so inheriting the primary's override would be wrong.
   *
   * Default: undefined (falls back to each provider's own named field/env
   * var — e.g. `LITELLM_BASE_URL`/`LITELLM_API_KEY`, `GROQ_BASE_URL`, etc.)
   */
  providerConfig?: ProviderConfig;

  /**
   * LLM model identifier (provider-specific).
   * Examples: `"claude-opus-4-20250514"`, `"gpt-4-turbo"`, `"mistral-large"`
   *
   * Default: undefined (uses provider default if available)
   */
  model?: string;

  /**
   * Enable/disable thinking mode for thinking-capable models.
   * - `true` — Always enable thinking
   * - `false` — Always disable thinking
   * - `undefined` — Auto-detect based on model capabilities
   *
   * Default: undefined (auto-detect)
   */
  thinking?: boolean;

  /**
   * Rich thinking configuration (effort level, explicit budget).
   * The `thinking` boolean stays authoritative for on/off; adapters resolve
   * enablement from `thinking` then stamp `thinkingOptions.enabled`.
   * `thinkingOptions` carries the secondary knobs (effort, budgetTokens).
   * Set via `.withThinking()`. See `@reactive-agents/llm-provider` thinking module.
   *
   * Default: undefined (uses `thinking` boolean or auto-detect)
   */
  thinkingOptions?: import("@reactive-agents/llm-provider").ThinkingOptions;

  /**
   * Ed25519 private key (JWK) for trust-receipt signing (Arc 1 Task 9), from
   * `.withReceiptSigning()`. Threaded into the engine config so the STREAMING
   * finalization path (execute-stream.ts) can sign the receipt it attaches to
   * `StreamCompleted` — the non-streaming path resolves the same builder key
   * via `ReactiveAgent.config`. Absent → receipts unsigned (unless the
   * `RA_RECEIPT_KEY` env fallback applies; see `resolveReceiptSigningKey`).
   *
   * Default: undefined (unsigned)
   */
  receiptSigningKey?: JsonWebKey;

  /**
   * Override default LLM temperature (0.0-1.0).
   *
   * Default: undefined (uses provider default)
   */
  temperature?: number;

  /**
   * Override default max output tokens.
   *
   * Default: undefined (uses provider default)
   */
  maxTokens?: number;

  /**
   * Context window size (in tokens) for local providers (Ollama `options.num_ctx`).
   *
   * Provider-agnostic: only Ollama/local maps this to its request; hosted
   * providers (Anthropic/OpenAI/Gemini) have a fixed model context and ignore
   * it. Ranks above the capability-resolved default (32K for known local
   * models), so set this to widen the window when you have GPU headroom, or
   * narrow it on a constrained machine.
   *
   * Default: undefined (capability-driven resolution wins)
   */
  numCtx?: number;

  /**
   * Per-LLM-call timeout in milliseconds for local (Ollama) providers.
   * Set via `.withLlmTimeout(ms)`. Distinct from `executionTimeoutMs`
   * (whole-run). Threads to `LLMConfig.ollamaTimeoutMs`; hosted providers
   * ignore it.
   *
   * Default: undefined (falls back to `OLLAMA_TIMEOUT_MS` env → provider default)
   */
  ollamaTimeoutMs?: number;

  /**
   * Memory system tier:
   * - `"1"` — Lightweight (working memory only)
   * - `"2"` — Full system (working, episodic, procedural, semantic with embeddings)
   *
   * Default: `"1"`
   */
  memoryTier?: "1" | "2";

  /**
   * Whether the memory layer was explicitly enabled via `.withMemory()`.
   * Controls debrief synthesis — debriefs are only synthesized when memory is enabled.
   *
   * Default: `false`
   */
  enableMemory?: boolean;

  /**
   * Maximum reasoning iterations before the agent stops (regardless of success).
   * Prevents infinite reasoning loops.
   *
   * Default: `10`
   */
  maxIterations?: number;

  /**
   * Declarative budget caps consulted by the Arbitrator's pre-intent guard
   * (Issue #128 / North Star v5.0 Pillar 6). Populated by the builder's
   * `.withBudget()` method; threaded into `ReactiveAgentsConfig.budgetLimits`
   * and ultimately `KernelInput.budgetLimits`. When `tokenLimit` or
   * `costLimit` is reached, the Arbitrator returns exit-failure with
   * `terminatedBy="budget_exceeded"`.
   *
   * Default: undefined (no budget guard).
   */
  budgetLimits?: import("./builder.js").BudgetLimits;

  /**
   * Opt-in numeric evidence-grounding. Absent ⇒ grounding off (default).
   * Populated by `.withGrounding()`; threaded into `KernelInput.grounding`.
   * When on, figures in the final answer are checked against the FULL tool
   * data with rounding tolerance.
   *
   * Default: undefined (grounding off).
   */
  grounding?: import("./builder/types.js").GroundingOptions;

  /**
   * Fabrication-guard mode. Absent ⇒ `"block"` (always-on). Populated by
   * `.withFabricationGuard()`; threaded into `KernelInput.fabricationGuard`.
   * The verifier rejects (or warns on) empirical performance measurements
   * (benchmark timings / % speed-ups) absent from the tool-observation corpus.
   */
  fabricationGuard?: import("@reactive-agents/reasoning").FabricationGuardMode;

  /**
   * Stall / no-progress policy — bounds wasted iterations when the model
   * ignores required-tool nudges. Absent ⇒ sensible defaults
   * (tolerate 2 ignored nudges, escalate nudge wording). Set via
   * `.withStallPolicy()`; threaded into `KernelInput.stallPolicy`.
   */
  stallPolicy?: import("@reactive-agents/reasoning").StallPolicy;

  /**
   * Opt-in long-horizon guard profile. Absent ⇒ today's absolute-count guards
   * (byte-identical default). Set via `.withLongHorizon()`; threaded into
   * `ReactiveAgentsConfig.horizonProfile` → `KernelRunOptions.horizonProfile`,
   * where the kernel scales its audit-02-#12 guards proportionally to
   * `maxIterations` instead of using absolute counts.
   */
  horizonProfile?: "long";

  /** Opt-in todo guidance (default off); from `.withMetaTools({ todoGuidance })`. */
  checklistGuidance?: import("@reactive-agents/reasoning").ChecklistGuidanceOptions;

  /**
   * Opt-in adaptive harness / policy compiler (Phase 6 / G1). Absent ⇒ off, no
   * plan compiled (byte-identical default). Set via `.withAdaptiveHarness()`;
   * threaded into `ReactiveAgentsConfig.adaptiveHarness` →
   * `KernelRunOptions.adaptiveHarness`, where runner.ts compiles the per-run
   * `HarnessPlan` at run-start and recompiles it mid-run on RunAssessment.
   */
  adaptiveHarness?: boolean;

  /**
   * Opt-in durable run persistence. Absent ⇒ off (zero overhead, default).
   * Populated by `.withDurableRuns()`; threaded into
   * `ReactiveAgentsConfig.durableRuns`. When set, the runtime persists a
   * serialized kernel-state snapshot to a SQLite RunStore every
   * `checkpointEvery` iterations (the write half of crash-resume).
   *
   * Default: undefined (no persistence).
   */
  durableRuns?: import("./builder/types.js").DurableRunsOptions;

  /**
   * Opt-in durable HITL approval policy (Phase D). Resolved from
   * `.withApprovalPolicy()`: `tools` is the explicit gated-name list, `requireFor`
   * an optional predicate, `mode` "detach" (live wait or durable pause) or "block" (in-process).
   * Threaded into `KernelInput.approvalPolicy` by `reasoning-think.ts`. Absent ⇒
   * no durable approval gate.
   */
  approvalPolicy?: import("@reactive-agents/reasoning").ConfiguredApprovalPolicy;

  /**
   * Mock LLM responses for testing (provider: "test" only).
   * Maps input patterns to predefined outputs.
   *
   * Default: undefined (no mocking)
   */
  testScenario?: TestTurn[];

  /**
   * Additional Effect-TS layers to compose into the runtime.
   * Advanced feature for custom services or dependencies.
   *
   * Default: undefined (no extra layers)
   */
  extraLayers?: Layer.Layer<any, any, any>;

  /**
   * Replace the base LLMService the ENTIRE runtime is built on — reasoning,
   * engine, memory bridge, everything. Unlike `extraLayers` (which merges at
   * the terminal composition and so can only override late-bound tags like
   * ToolService), this is swapped in at `effectiveLlmLayer`, upstream of every
   * consumer that captures LLMService via `Layer.provide`.
   *
   * The keystone for deterministic replay: pass a replay LLM layer here and the
   * whole harness runs against recorded model responses with no live provider.
   * `.withLayers()` cannot do this — LLMService is baked into the reasoning deps
   * at construction, so a terminal merge never reaches it.
   *
   * Default: undefined (use the configured provider).
   */
  llmOverrideLayer?: Layer.Layer<import("@reactive-agents/llm-provider").LLMService>;

  // ─── Optional Features ───

  /**
   * Enable guardrails (injection attacks, PII masking).
   *
   * Default: `false`
   */
  enableGuardrails?: boolean;

  /**
   * Enable semantic verification (confidence assessment, fact-checking).
   *
   * Default: `false`
   */
  enableVerification?: boolean;

  /**
   * What to do when verification still rejects after retries (F10). Default
   * "proceed" (ship the answer — telemetry only); "block" withholds it and
   * fails the run; "annotate" ships it unchanged + `metadata.verificationNote`.
   */
  verificationOnReject?: "block" | "annotate" | "proceed";

  /**
   * Enable the optional `JudgmentService` (calibrated Choice/Score/Noul via
   * `@reactive-agents/judgment`). Set via `.withJudgment()`.
   *
   * Default: `false` — when absent, `JudgmentService` is genuinely not in
   * the runtime's Layer graph (no dummy/no-op stand-in).
   */
  enableJudgment?: boolean;

  /**
   * Wave 7.1 auto-shadow sink path. Present iff the builder auto-enabled a
   * local judgment backend (never for explicit `.withJudgment()`); the
   * judgment layer subscribes `JudgmentShadow` events into this SQLite file.
   */
  judgmentShadowDbPath?: string;

  /**
   * Enable cost tracking (token counting, USD estimation).
   *
   * Default: `false`
   */
  enableCostTracking?: boolean;

  /**
   * Opt-in cost-aware model routing config. Absent = off (default).
   * Set via `.withModelRouting()`; the cost-route phase reads this to pick
   * the cheapest capable model per run.
   */
  modelRouting?: { tierModels?: Partial<Record<'haiku' | 'sonnet' | 'opus', string>>; minTier?: 'haiku' | 'sonnet' | 'opus' };

  /**
   * Enable the reasoning layer (multi-step strategies: ReAct, tree-of-thought, etc.).
   * Without this, agent uses single-step LLM calls.
   *
   * Default: `false`
   */
  enableReasoning?: boolean;

  /**
   * Enable the tools layer (built-in + custom + MCP tools).
   *
   * Default: `false`
   */
  enableTools?: boolean;

  /**
   * Enable observability (metrics, tracing, structured logging).
   *
   * Default: `false`
   */
  enableObservability?: boolean;

  /**
   * Enable prompt template service (template library, A/B experiments).
   *
   * Default: `false`
   */
  enablePrompts?: boolean;

  /**
   * Enable audit logging (compliance, phase transitions, decision points).
   *
   * Default: `false`
   */
  enableAudit?: boolean;

  /**
   * Enable the kill switch service (pause/resume/stop/terminate).
   *
   * Default: `false`
   */
  enableKillSwitch?: boolean;

  /**
   * Enable behavioral contracts (tool/output/iteration constraints).
   *
   * Default: `false`
   */
  enableBehavioralContracts?: boolean;

  /**
   * Behavioral contract specification (required if `enableBehavioralContracts: true`).
   *
   * Default: undefined
   */
  behavioralContract?: import("@reactive-agents/guardrails").BehavioralContract;

  /**
   * Enable cross-task self-improvement (requires memory tier 2).
   *
   * Default: `false`
   */
  enableSelfImprovement?: boolean;

  // ─── Agent Behavior ───

  /**
   * Custom system prompt to guide LLM behavior.
   * If both system prompt and persona are provided, persona is prepended.
   *
   * Default: undefined (no custom system prompt)
   */
  systemPrompt?: string;

  /**
   * Custom environment context key-value pairs injected into the system prompt.
   * Date, time, timezone, and platform are always injected automatically.
   * Use this for additional context like user location, locale, or project name.
   */
  environmentContext?: Record<string, string>;

  // ─── Tool Configuration ───

  /**
   * MCP servers to connect and discover tools from.
   * Implicitly enables the tools layer.
   *
   * Default: undefined (no MCP servers)
   */
  mcpServers?: MCPServerConfig[];

  // ─── Reasoning Configuration ───

  /**
   * Reasoning layer options (strategy selection, per-strategy overrides).
   *
   * Default: undefined (uses framework defaults)
   */
  reasoningOptions?: ReasoningOptions;

  // ─── Observability Configuration ───

  /**
   * Observability configuration (verbosity, live streaming, file export).
   *
   * Default: undefined (minimal observability)
   */
  observabilityOptions?: ObservabilityOptions;

  // ─── Gateway Configuration ───

  /**
   * Enable the persistent gateway for autonomous agent behavior.
   *
   * Default: `false`
   */
  enableGateway?: boolean;

  /** Gateway configuration options (heartbeat, crons, webhooks, policies). */
  gatewayOptions?: {
    timezone?: string;
    heartbeat?: {
      intervalMs?: number;
      /** @deprecated No effect: use `policies.heartbeatPolicy`. */
      policy?: string;
      instruction?: string;
      maxConsecutiveSkips?: number;
    };
    crons?: readonly {
      schedule: string;
      instruction: string;
      agentId?: string;
      priority?: string;
      timezone?: string;
      enabled?: boolean;
    }[];
    webhooks?: readonly {
      path: string;
      adapter: string;
      secret?: string;
      events?: readonly string[];
    }[];
    policies?: {
      dailyTokenBudget?: number;
      maxActionsPerHour?: number;
      heartbeatPolicy?: string;
      mergeWindowMs?: number;
    };
    accessControl?: {
      accessPolicy?: string;
      allowedSenders?: readonly string[];
      blockedSenders?: readonly string[];
      unknownSenderAction?: string;
      replyToUnknown?: string;
      mode?: string;
      sessionTtlDays?: number;
    };
    port?: number;
  };

  // ─── Context Engineering ───

  /**
   * Model-adaptive context profile overrides (budget, compaction, tool result sizes).
   * Partially overrides the default profile for the resolved model tier.
   *
   * Default: undefined (uses model-tier defaults)
   */
  contextProfile?: Partial<ContextProfile>;

  /**
   * Tool result compression configuration.
   * Controls how large tool outputs are truncated, previewed, and stored.
   *
   * Default: undefined (uses framework defaults)
   */
  resultCompression?: ResultCompressionConfig;

  /**
   * Telemetry configuration for opt-in anonymous run data collection.
   * When provided, telemetry is enabled and EventBus events are captured.
   *
   * Default: undefined (no telemetry)
   */
  telemetryConfig?: TelemetryConfig;

  // ─── Config Passthrough (Sprint 3 DX) ───

  /**
   * Memory system configuration (tier, dbPath, capacity, etc.).
   * Passed through to `createMemoryLayer()`.
   *
   * Default: undefined (uses framework defaults)
   */
  memoryOptions?: import("./builder.js").MemoryOptions;

  /**
   * Guardrail detector toggles.
   * Passed through to `createGuardrailsLayer()`.
   *
   * Default: undefined (all detectors enabled)
   */
  guardrailsOptions?: import("./builder.js").GuardrailsOptions;

  /**
   * Verification strategy toggles and thresholds.
   * Passed through to `createVerificationLayer()`.
   *
   * Default: undefined (uses framework defaults)
   */
  verificationOptions?: import("./builder.js").VerificationOptions;

  /**
   * Judgment backend/config/site toggles. Passed through to the
   * `.withJudgment()`-constructed `JudgmentService` layer.
   *
   * Default: undefined (backend resolves from `TYPESAFE_API_KEY` presence; all sites off)
   */
  judgmentOptions?: import("./builder/types.js").JudgmentBuilderOptions;

  /**
   * Cost tracking budget limits (USD).
   * Passed through to `createCostLayer()`.
   *
   * Default: undefined (uses framework defaults)
   */
  costTrackingOptions?: import("./builder.js").CostTrackingOptions;

  /**
   * Circuit breaker configuration for LLM provider calls.
   * When provided, wraps LLM complete/stream with circuit breaker protection.
   *
   * Default: enabled with `defaultCircuitBreakerConfig` (5 failures → 30s
   * cooldown). Pass `false` to disable entirely; pass a partial config to
   * override specific thresholds while keeping the breaker active.
   */
  circuitBreakerConfig?: Partial<import("@reactive-agents/llm-provider").CircuitBreakerConfig> | false;

  /**
   * Required tools configuration — tools that MUST be called before the agent
   * can declare success. Supports explicit tool lists, adaptive LLM inference,
   * or both.
   *
   */
  requiredTools?: {
    /** Tool names that must be called during execution */
    readonly tools?: readonly string[];
    /** @deprecated No-op: pre-loop LLM tool classifier was removed; specify explicit `tools` instead. */
    readonly adaptive?: boolean;
    /** Max redirects when required tools are missing (default: 2) */
    readonly maxRetries?: number;
  };

  /**
   * The declared TaskContract (from `.withContract()`), threaded to the kernel
   * so `compileRunContract` (meta-loop 4a / C2) folds its required/forbidden
   * tools + outputShape into the run's RunContract requirements + constraints.
   * Absent → the contract compiles from task prose + requiredTools alone.
   */
  taskContract?: import("@reactive-agents/core").TaskContract;

  /**
   * Whitelist of tool names to expose. When set, only these tools are available —
   * all others (built-in, MCP, custom) are filtered out at the ToolService level.
   * All consumers (reasoning strategies, execution engine) see the filtered set.
   *
   *
   * Default: undefined (all tools available)
   */
  allowedTools?: readonly string[];

  /**
   * Soft-focus list of tool names. When set, only these tools are shown in the
   * LLM-facing prompt schema — but execution of other tools is NOT blocked
   * (unlike `allowedTools`, which is a hard restriction). Priority:
   * focusedTools (soft guidance) → allowedTools (hard restriction) → all tools.
   * Default: undefined (no soft focus)
   */
  focusedTools?: readonly string[]; availableLazyServers?: () => ReadonlyArray<import("@reactive-agents/tools").AvailableLazyServer>;

  /**
   * Tool names a `.withContract({ tools: [{ kind: "forbidden", name }] })`
   * declares MUST NOT be visible to the LLM (TaskContract definition,
   * task-contract.ts:33-34). EXCLUDED from the execute-time exposed tool
   * schema in `prepareReasoningToolSchemas`, applied AFTER MCP/discover-tools
   * discovery so discovered forbidden tools are also removed. Derived at
   * construction via `contractForbiddenTools` (realization-plan P2b).
   * Default: undefined (no contract-forbidden tools)
   */
  forbiddenTools?: readonly string[];

  /**
   * Enable adaptive tool filtering. When true, only task-relevant tools are shown
   * to the agent at reasoning time — reducing context noise for small models.
   * A tool that is not shown is not callable on native function calling. See
   * `ToolsOptions.adaptive`: classifier-relevant built-ins are also permitted.
   *
   * Default: false (all tools shown)
   */
  adaptiveToolFiltering?: boolean;

  /**
   * Opt-in for built-in tools (`ToolsOptions.builtins`; `.withTools()` stores a
   * single name as `[name]`). A built-in that is not opted in is not listed,
   * not discoverable and not callable. `true` permits every built-in.
   * Default: undefined (no built-ins)
   */
  builtins?: boolean | readonly string[];

  /**
   * How permitted tools are shown to the model (`.withTools({ disclosure })`;
   * see `ToolsOptions.disclosure`). Wins over the deprecated harness switches,
   * the `RA_*` env flags and `contextProfile.toolDisclosureMode`. Never changes
   * which tools are permitted. Default: undefined (the tier default: "auto" on local and mid, "discover" on large and frontier)
   */
  toolDisclosure?: import("./engine/tool-disclosure.js").ToolDisclosure;
  /** Tools-array budget in tokens per turn (`ToolsOptions.schemaBudget`). Default: undefined (4,000) */
  toolSchemaBudget?: number;

  /** Synthesize and store a post-run debrief. Default: follows `enableMemory`; `true` with memory off writes only the debrief store. */
  debrief?: boolean;

  /** Enable ExperienceStore cross-agent learning (records tool-use patterns, surfaces tips from prior runs at bootstrap). Default: false */
  enableExperienceLearning?: boolean;

  /**
   * Enable MemoryConsolidatorService background memory intelligence.
   * Periodically consolidates episodic entries, decays semantic importance, and prunes stale entries.
   *
   * Default: false
   */
  enableMemoryConsolidation?: boolean;

  /**
   * Configuration for MemoryConsolidatorService.
   *
   * Default: undefined (uses framework defaults)
   */
  consolidationConfig?: {
    threshold?: number;
    decayFactor?: number;
    pruneThreshold?: number;
  };

  /** Per-execution timeout in milliseconds. If set, execution is aborted after this duration. */
  executionTimeoutMs?: number;

  /** LLM call retry policy for transient errors (rate limits, network failures). */
  retryPolicy?: {
    maxRetries: number;
    backoffMs: number;
  };

  /** Continue until the run reaches N iterations (the unit `metadata.iterations` reports). */
  minIterations?: number;

  /** Background data injected into reasoning memory context (not system prompt). */
  taskContext?: Record<string, string>;

  /** Verification pass after the initial reasoning result. "reflect" = one extra LLM review call (the only supported mode). */
  verificationStep?: { mode: "reflect"; prompt?: string };

  /** Validate output before accepting — retry with feedback on failure. */
  outputValidator?: (output: string) => { valid: boolean; feedback?: string };

  /** Controls retry behavior for outputValidator. maxRetries defaults to 2 when omitted. */
  outputValidatorOptions?: { maxRetries?: number };

  /** Custom termination predicate. Agent re-runs until it returns true, up to 3 times maximum. */
  customTermination?: (state: { output: string }) => boolean;

  /**
   * Make chat sessions persist by default: sessions created via
   * `agent.session()` behave as if `persist: true` was passed (per-call
   * `persist: false` still opts out).
   *
   * The SQLite session store itself (`SessionStoreLive`) is wired whenever
   * the memory layer is active (`enableMemory: true` or `memoryTier` set) —
   * with memory on, a per-call `agent.session({ persist: true })` works
   * regardless of this flag. Without the memory layer, persistence requests
   * silently no-op (the store service is absent).
   *
   * Default: `false`
   */
  sessionPersist?: boolean;

  /**
   * Max age of sessions to retain in days when session persistence is enabled.
   * Sessions older than this will be eligible for cleanup.
   *
   * Default: undefined (no automatic cleanup)
   */
  sessionMaxAgeDays?: number;

  /**
   * Persist learned skills across sessions via the memory package's
   * `SkillStoreServiceLive` layer. When wired, `agent.skills()` returns
   * stored `SkillRecord[]` and the reactive-intelligence learning engine's
   * skill-persistence write path (`learning-engine.ts:170`) activates.
   *
   * Policy: wire-when-memory-enabled. The service requires `MemoryDatabase`
   * from the memory layer, so this flag is honored only when
   * `enableMemory: true` (or `.withMemory(...)`). When memory is enabled
   * and `skillPersistence` is unset, the layer is wired by default
   * (graduates M6 "learning transfers within session but doesn't persist"
   * to KEEP). Pass `false` to disable explicitly.
   *
   * Without memory, this flag is ignored and `agent.skills()` returns `[]`
   * via the existing `Effect.serviceOption` fallback at
   * `reactive-agent.ts:370`.
   *
   * Default: `true` when memory is enabled, otherwise off.
   *
   */
  skillPersistence?: boolean;

  /**
   * Structured logging configuration. When provided, a logger tap is wired into the
   * EventBus and emits structured log entries for all agent lifecycle events in real time.
   *
   * Supports `"console"`, `"file"` (with rotation), or a custom `WritableStream`.
   *
   * Default: undefined (no structured logging)
   */
  loggingConfig?: import("@reactive-agents/observability").LoggingConfig;

  /**
   * Enable the health check service. Exposes `agent.health()` to return subsystem
   * readiness status across LLM, memory, tools, and guardrails layers.
   *
   * Default: `false`
   */
  enableHealthCheck?: boolean;

  /** Enable the Reactive Intelligence layer (entropy sensing). */
  enableReactiveIntelligence?: boolean;

  /** Configuration for reactive intelligence. */
  reactiveIntelligenceOptions?: Record<string, unknown>;

  /**
   * Living skills (`.withSkills()`). When set (even `{}`), registers `SkillResolverService`
   * and the `AgentSkills` settings; skills resolve per run at the run's file root.
   */
  skills?: import("./runtime-skills-layer.js").SkillsOptions;

  /**
   * Skill discovery root used only when a run has no bound file root
   * (default: `process.cwd()` at runtime creation).
   */
  skillDiscoveryRoot?: string;

  /**
   * Graceful degradation configuration backed by `@reactive-agents/llm-provider`'s
   * `withProviderFallback` across `complete()`, `stream()`, `completeStructured()`,
   * and `embed()`.
   *
   * Default: undefined (no fallback, single provider)
   */
  fallbackConfig?: import("./builder/withers/model-reliability.js").FallbackBuilderConfig;
  /** True when the caller explicitly chose a primary provider (`.withProvider` / `.withTestScenario`). */
  providerExplicit?: boolean;

  /**
   * Rate limiter configuration. When provided, wraps LLM complete/stream/completeStructured
   * with a sliding-window rate limiter to prevent 429 errors before they occur.
   *
   * Default: undefined (no rate limiting)
   */
  rateLimiterConfig?: import("@reactive-agents/llm-provider").RateLimiterConfig;

  /**
   * Custom pricing registry for calculating token costs.
   * Maps model identifiers to input/output token costs per 1 million tokens.
   */
  readonly pricingRegistry?: Record<string, { readonly input: number; readonly output: number }>;

  /**
   * Meta-tools configuration for the Conductor's Suite (brief, find, pulse, recall).
   * When provided, these tools are injected into the agent's tool registry for the execution.
   */
  metaTools?: KernelMetaToolsConfig;
  /**
   * Per-model calibration mode. "auto" loads pre-baked or cached calibration for the
   * resolved modelId. "skip" (default) uses pure tier-based adapters. A `ModelCalibration`
   * object bypasses lookup entirely.
   */
  calibration?: import("./types.js").CalibrationMode;

  /**
   * Enable lean harness mode (Pruning Principle, NLAH arXiv:2603.25723 §9).
   *
   * Bypasses the terminal verifier gate (substitutes a no-op verifier) and
   * disables strategy switching. On frontier models these two mechanisms cost
   * ~13.6× tokens while producing outcomes 0.8 pp worse than lean config.
   *
   * Default: `false`
   */
  leanHarness?: boolean;

  /**
   * Compiled harness pipeline for Wave B chokepoints.
   * Produced by `new HarnessPipeline(registrationHarness._collected)` in
   * `runtime-construction.ts` when `.withHarness()` registrations are present.
   */
  harnessPipeline?: import("@reactive-agents/core").HarnessPipeline;

  /**
   * Absolute directory the TraceRecorder writes per-run JSONL files to, or
   * null when tracing is disabled. Sourced from the builder's resolved
   * `_tracingConfig.dir` (W0.5 result→trace linkage); reaches
   * `ReactiveAgentsConfig.traceDir` so the finalize seam can mint honest
   * `metadata.runId`/`metadata.tracePath`.
   */
  traceDir?: string | null;
  /** Opt-in per-tool policy, budget, identity, and approval configuration. */
  readonly toolPolicy?: import("./runtime-policy-layer.js").RuntimeToolPolicyOptions;
}

/**
 * Configuration for a lightweight sub-agent runtime.
 *
 * By default, only Core, EventBus, LLM, ExecutionEngine (minimal), and optionally
 * Tools + Reasoning are included. The parent agent can toggle heavier layers
 * (memory, guardrails, observability, cost tracking) for sub-agents that need them.
 */
export interface LightRuntimeOptions extends Pick<ToolsOptions, "maxCallsPerTool" | "focusedTools" | "availableLazyServers"> {
  agentId: string;
  /** Human-facing name surfaced on `AgentStarted.agentDisplayName` (a sub-agent's `agentId` is unique per spawn, so set the given name). */
  agentDisplayName?: string;
  /** Stable id naming this runtime's memory store; defaults to `agentId`. Sub-agents set it so repeat spawns share one store. */
  memoryAgentId?: string;
  /** `persona.name`. With `agentDisplayName` it names the agent itself to memory (`MemoryConfig.selfNames`). */
  personaName?: string;
  provider?: "anthropic" | "openai" | "ollama" | "gemini" | "litellm" | "groq" | "xai" | "ai-sdk" | "bedrock" | "test";
  /** OpenAI-compatible endpoint override (openai/groq/xai/litellm) plus Ollama `keepAlive`. See `RuntimeOptions.providerConfig`. */
  providerConfig?: ProviderConfig;
  model?: string;
  thinking?: boolean;
  /** Rich thinking configuration (effort level, explicit budget). Authoritative over `thinking` when present. */
  thinkingOptions?: import("@reactive-agents/llm-provider").ThinkingOptions;
  temperature?: number;
  maxTokens?: number;
  /** Context window size for local providers (Ollama `options.num_ctx`). */
  numCtx?: number;
  maxIterations?: number;
  systemPrompt?: string;
  environmentContext?: Record<string, string>;
  testScenario?: TestTurn[];
  budgetLimits?: RuntimeOptions["budgetLimits"]; // a strict parent hands a child its remaining allowance
  pricingRegistry?: RuntimeOptions["pricingRegistry"]; // the parent's user prices, so a strict child prices alike

  /**
   * Shared parent EventBus instance (audit G1). When present, the child's ExecutionEngine joins the
   * parent's singleton EventBus, so a delegated sub-agent's lifecycle events (AgentStarted/AgentCompleted/…)
   * reach the parent's subscribers and trace bridge. The child's MetricsCollector stays on its own isolated
   * bus so parent traffic does not inflate the child's metrics. Absent = fresh, isolated bus.
   */
  sharedEventBus?: import("effect").Context.Tag.Service<
    typeof import("@reactive-agents/core").EventBus
  >;

  /**
   * Shared parent `ChildDashboardRegistry` instance — the sub-agent-dashboard-
   * rollup analog of `sharedEventBus` above. When present, the light runtime's
   * services can resolve the SAME registry instance the root created, so a
   * child that itself spawns a grandchild (nested delegation) records the
   * grandchild's dashboard into the one registry the root drains at
   * `execution-engine.ts` before its single end-of-run `flush()`. Absent =
   * no registry is provided to this light runtime (its own recording of ITS
   * children — done by the SPAWNING agent's outer scope in
   * `sub-agent-executor.ts`, not inside this light runtime — degrades to a
   * no-op via `Effect.serviceOption`).
   */
  sharedChildDashboardRegistry?: import("effect").Context.Tag.Service<
    typeof import("@reactive-agents/observability").ChildDashboardRegistry
  >;

  // Always-on for sub-agents
  enableReasoning?: boolean;
  enableTools?: boolean;
  allowedTools?: readonly string[];
  requiredTools?: { readonly tools?: readonly string[]; readonly adaptive?: boolean; readonly maxRetries?: number };
  reasoningOptions?: ReasoningOptions;
  contextProfile?: Partial<ContextProfile>;
  resultCompression?: ResultCompressionConfig;

  // Optional heavy layers — parent can toggle
  enableMemory?: boolean;
  enableGuardrails?: boolean;
  enableObservability?: boolean;
  enableCostTracking?: boolean;
  /** Opt-in cost-aware model routing config. Absent = off (default). */
  modelRouting?: { tierModels?: Partial<Record<'haiku' | 'sonnet' | 'opus', string>>; minTier?: 'haiku' | 'sonnet' | 'opus' };
  observabilityOptions?: ObservabilityOptions;
  guardrailsOptions?: import("./builder.js").GuardrailsOptions;
  /**
   * Opt-in `JudgmentService` (Choice/Score/Noul via `@reactive-agents/judgment`).
   * Required for `guardrailsOptions.enableJudgmentBattery` to do anything in a
   * light/sub-agent runtime — `GuardrailService`'s battery resolves
   * `JudgmentService` via `Effect.serviceOption` and silently no-ops when it
   * isn't in this runtime's Layer graph, exactly like the root runtime.
   */
  enableJudgment?: boolean;
  judgmentOptions?: import("./builder/types.js").JudgmentBuilderOptions;
  /** Wave 7.1 auto-shadow sink path (light runtimes mirror the root rule). */
  judgmentShadowDbPath?: string;

  // ── Cross-cutting inheritance (2026-07-23) — a sub-agent operates under the
  //    parent's judgment + safety constraints, not rubber-stamped. These four
  //    flow into the child's `ReactiveAgentsConfig`, which builds the child's
  //    own `RunEnvelope` the same way the parent's does. See sub-agent-executor.
  /** Parent's declared TaskContract — the child's answer is judged against it. */
  taskContract?: import("@reactive-agents/core").TaskContract;
  /** Parent's fabrication guard — the child's ungrounded answer is enforced, not shipped. */
  fabricationGuard?: import("@reactive-agents/reasoning").FabricationGuardMode;
  /** Parent's evidence-grounding config — the child's claims are grounded too. */
  grounding?: import("./builder/types.js").GroundingOptions;
  /**
   * Parent's approval policy. `createLightRuntime` coerces this to `mode:"block"`
   * (no durable store), deciding in-process and denying by default.
   */
  approvalPolicy?: import("./builder/types.js").ApprovalPolicyConfig;
  /** Opt-in per-tool policy, budget, identity, and approval configuration. */
  readonly toolPolicy?: import("./runtime-policy-layer.js").RuntimeToolPolicyOptions;
}
