/**
 * Shared agent builder for Cortex.
 *
 * Both `runner-service` (ad-hoc POST /api/runs) and `gateway-process-manager`
 * (scheduled/gateway runs) go through this single function so the builder chain
 * is never duplicated.
 *
 * Architecture: cortexParamsToAgentConfig() maps every Cortex setting with an
 * AgentConfig path, then agentConfigToBuilder() applies it. A thin overlay applies
 * only what has no AgentConfig form (see cortexAgentBuilder).
 */
import * as path from "node:path";
import { Layer } from "effect";
import { TrustGrantStore } from "@reactive-agents/core";
import type { TestTurn } from "@reactive-agents/llm-provider";
import {
  BackgroundProcessService,
  MANAGE_PROCESSES_TOOL_NAME,
  toolEffect,
  type AvailableLazyServer,
  type DefinedTool,
} from "@reactive-agents/tools";
import {
  agentConfigToBuilder,
  type MCPServerConfig,
  type NetworkEgressPolicyOptions,
  type PolicyOptions,
  type ReactiveAgentBuilder,
} from "@reactive-agents/runtime";
import type { ModelTier } from "@reactive-agents/reasoning";
import { discoverSkills } from "@reactive-agents/reactive-intelligence";

export type { MCPServerConfig } from "@reactive-agents/runtime";
import type { DocumentSpec } from "@reactive-agents/runtime";
import { ensureParentDirForFile } from "./ensure-log-path.js";
import {
  cortexBuiltinSkillsDir,
  cortexFilteredBuiltinSkillsDir,
  isCortexBuiltinSkillsViewDir,
} from "./skill-directories.js";
import {
  isToolPermittedByPolicy,
  permittedBuiltinCortexSkillNames,
} from "./cortex-builtin-skill-gating.js";
import {
  CORTEX_READ_ONLY_SYSTEM_LINE,
  CORTEX_SYSTEM_LINE,
} from "../ops/cortex-chat-tool.js";
import { CORTEX_SKILL_NAME, CORTEX_TOOL_NAME } from "../ops/types.js";
import { LOAD_MCP_SERVER_TOOL_NAME } from "./mcp-lazy-loader.js";
import { withBuiltinCortexSkills } from "./workspace-skills.js";
import type { CortexPersonaParams } from "./cortex-persona.js";
import type { CortexAdditionalRoot } from "./cortex-additional-roots.js";
import {
  type CortexAgentToolEntry,
  type CortexShellOptions,
  type CortexDynamicSubAgentsConfig,
  type CortexMetaToolsConfig,
  type CortexObservabilityConfig,
  type CortexSkillsConfig,
} from "./cortex-agent-config.js";
import {
  cortexParamsToAgentConfig,
  shellExecuteRequested,
  shellTerminalOption,
} from "./cortex-to-agent-config.js";
import { shellOverlayOption } from "./cortex-shell-overlay.js";
import { getBackgroundProcessRegistry } from "./background-process-registry.js";
import { getTrustGrantStore } from "./sqlite-trust-grant-store.js";
import { allowProcessControl, type ProcessOwner } from "./background-process-view.js";
import type { CortexApprovalPolicy } from "./approval-policy.js";
import { providerKeyForAgent } from "./provider-key-store.js";
import { withRunCap } from "./budget-gate.js";
import { webSearchOptionOf } from "./web-search-keys.js";
import { revealMcpSecrets } from "./global-variables.js";
import type { ChannelAdapter } from "@reactive-agents/channels";
import type { CortexGatewayConfig } from "./channel-config.js";
import {
  judgmentBuilderOptionsOf,
  parseCortexJudgmentConfig,
  TYPESAFE_KEY_ID,
  type CortexJudgmentConfig,
} from "./cortex-judgment.js";
import { judgmentFallbackInputs, resolveJudgmentFallback } from "./cortex-judgment-layer.js";

export interface BuildCortexAgentParams {
  readonly agentName?: string;
  /**
   * Stable agent identity to use for this build.
   * When set, the framework uses this instead of generating a name-timestamp ID.
   * All memory keyed on agentId accumulates across server restarts.
   */
  readonly agentId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  /** Provider context window size. Honored by local providers (Ollama `num_ctx`); cloud providers without a context knob ignore it. */
  readonly numCtx?: number;
  /** Extended thinking: `true`/`false` forces it, absent leaves the framework's per-model default (auto). */
  readonly thinking?: boolean;
  readonly strategy?: string;
  /** Optional model capability tier profile (`local` | `mid` | `large` | `frontier`) resolved via `resolveTierProfile`. */
  readonly tierProfile?: ModelTier;
  /** Optional declarative fail-closed network egress policy forwarded to `.withPolicy({ egress })`. */
  readonly egress?: NetworkEgressPolicyOptions;
  readonly maxIterations?: number;
  readonly minIterations?: number;
  readonly systemPrompt?: string;
  readonly taskContext?: Record<string, string>;
  readonly healthCheck?: boolean;
  readonly skills?: CortexSkillsConfig;
  /** Resolved MCP server configs (caller resolves IDs → configs before calling). */
  readonly mcpConfigs?: MCPServerConfig[];
  readonly tools?: string[];
  /**
   * Optional provider of unloaded lazy MCP servers for `discover-tools` hints
   * (overlay — function callback, not serializable in `AgentConfig`).
   */
  readonly availableLazyServers?: () => ReadonlyArray<AvailableLazyServer>;
  /**
   * Host-supplied function tools registered on the agent (e.g. the chat `session-control` tool,
   * present only when a session opts into `agentControl`). Their names are added to `allowedTools`.
   */
  readonly extraTools?: readonly DefinedTool[];
  /** Comma or newline separated tool IDs merged into {@link tools} for `allowedTools` (e.g. Lab custom tools). */
  readonly additionalToolNames?: string;
  readonly agentTools?: CortexAgentToolEntry[];
  readonly dynamicSubAgents?: CortexDynamicSubAgentsConfig;
  readonly metaTools?: CortexMetaToolsConfig;
  /** Display-only observability toggles (`checklist`). */
  readonly observability?: CortexObservabilityConfig;
  readonly timeout?: number;
  readonly retryPolicy?: { enabled?: boolean; maxRetries: number; backoffMs?: number };
  readonly fallbacks?: { enabled?: boolean; providers?: string[]; errorThreshold?: number };
  readonly verificationStep?: string;
  /** Enables `@reactive-agents/verification` (semantic checks, etc.). Separate from `verificationStep: "reflect"`. */
  readonly runtimeVerification?: boolean;
  /**
   * Registers host `shell-execute` with framework defaults (allowlist/blocklist). Caller assumes risk.
   * When true, `shell-execute` is merged into allowed tools if not already listed.
   */
  readonly terminalTools?: boolean;
  /**
   * First executable token names added to shell-execute via `ShellExecuteConfig.additionalCommands`
   * (e.g. `node`, `bun`, `gh`). Only applied when host shell is active.
   */
  readonly terminalShellAdditionalCommands?: string;
  /**
   * When non-empty, sets `ShellExecuteConfig.allowedCommands` to this list only (replaces framework defaults).
   * Use with care — omit helpers like `echo` if you replace the whole list.
   */
  readonly terminalShellAllowedCommands?: string;
  /** Host-shell cwd / timeout / output cap / command groups / sandbox — see {@link CortexShellOptions}. */
  readonly terminalShellOptions?: CortexShellOptions;
  /**
   * The Read-only posture's shell (`readOnlyShellConfig`): only commands proven to read run. An
   * overlay (see `cortex-shell-overlay.ts`): the AgentConfig has no field for it.
   */
  readonly terminalShellReadOnly?: boolean;
  /**
   * Environment for the shell (`ShellExecuteConfig.env`): the run's `CORTEX_RUN_TOKEN` and
   * `CORTEX_URL`. An overlay, never in an AgentConfig, so a token cannot reach an export or a trace.
   */
  readonly terminalShellEnv?: Record<string, string>;
  /**
   * Who owns the background processes this agent's shell starts (`background-process-view.ts`). Set
   * where the agent is built, beside {@link terminalShellEnv}. Absent, or with a Read-only shell, a
   * `background: true` command fails and says why.
   */
  readonly processOwner?: ProcessOwner;
  /**
   * Agent working directory (`.withTools({ workspace })`): file tools resolve and confine to it,
   * `shell-execute` runs in it. Must be an existing directory or the build throws `ToolsOptionError`.
   */
  readonly workspace?: string;
  /**
   * Extra directories beside the workspace (`.withTools({ additionalRoots })`), each `read` (default)
   * or `read-write`. Paths stay as typed; the framework expands `~` and rejects a bad entry at build.
   */
  readonly additionalRoots?: readonly CortexAdditionalRoot[];
  /** JSONL run-trace persistence: `{ dir }` writes `<runId>.jsonl` there; `false` turns it off; absent keeps the framework default. */
  readonly tracing?: { readonly dir: string } | false;
  readonly observabilityVerbosity?: "off" | "minimal" | "normal" | "verbose";
  /** When true, enables automatic strategy switching on loop detection. */
  readonly strategySwitching?: boolean;
  /**
   * Opt-in: emit per-tool-call decision rationale into the debrief (framework
   * `ReasoningOptions.auditRationale`). Audit feature — can degrade speed/quality
   * on smaller local models (cross-tier ablation: pure token tax, zero quality lift).
   */
  readonly harness?: Record<string, unknown>;
  readonly auditRationale?: boolean;
  readonly memory?: {
    readonly working?: boolean;
    readonly episodic?: boolean;
    readonly semantic?: boolean;
  };
  /**
   * Context synthesis mode.
   * Maps to ReasoningOptions.synthesis:
   *   "auto"     → "auto"
   *   "template" → "fast"
   *   "llm"      → "deep"
   *   "none"     → off (omitted)
   */
  readonly contextSynthesis?: "auto" | "template" | "llm" | "none";
  readonly guardrails?: {
    readonly enabled?: boolean;
    /** Detector switches; absent = on. Win over the legacy thresholds below. */
    readonly injection?: boolean;
    readonly pii?: boolean;
    readonly toxicity?: boolean;
    readonly customBlocklist?: readonly string[];
    /** Legacy: the framework has no thresholds; only `> 0` (on) vs `0` (off) is read. */
    readonly injectionThreshold?: number;
    readonly piiThreshold?: number;
    readonly toxicityThreshold?: number;
  };
  /** The Lab persona, one-to-one with the framework `AgentPersona` (traits are a list). */
  readonly persona?: CortexPersonaParams;
  /** When set (e.g. desk chat with `provider: "test"`), wires `withTestScenario` on the builder. */
  readonly testScenario?: readonly TestTurn[];
  /** When true, enables streaming mode for TextDelta event emission. */
  readonly streaming?: boolean;
  readonly outputSchema?: Record<string, unknown>;
  /** Parse-fail behaviour for {@link outputSchema}: "degrade" (default, lenient) or "throw". */
  readonly outputSchemaOnParseFail?: "degrade" | "throw";
  /** RAG document ingestion — `.withDocuments()`. */
  readonly documents?: readonly DocumentSpec[];
  /** Cost/token budget caps (v0.12) — `.withBudget()`. Arbitrator terminates the run when crossed. */
  readonly budget?: { readonly tokenLimit?: number; readonly costLimit?: number; readonly warningRatio?: number };
  /** Numeric evidence-grounding (v0.12) — `.withGrounding()`. Checks figures in the answer against tool data. */
  readonly grounding?: { readonly mode: "warn" | "block"; readonly tolerance?: number };
  /**
   * Fabrication guard — `.withFabricationGuard()`. Flags invented named
   * entities/measurements not backed by tool evidence; distinct from numeric
   * grounding. Always-on at `block` by default even if this is never set —
   * only pass this to override to `warn` or `off`.
   */
  readonly fabricationGuard?: "off" | "warn" | "block";
  /** Cost-aware model routing (v0.13) — `.withModelRouting()`. Routes cheap/expensive turns by tier. */
  readonly modelRouting?: {
    readonly enabled?: boolean;
    readonly minTier?: "haiku" | "sonnet" | "opus";
    readonly tierModels?: Partial<Record<"haiku" | "sonnet" | "opus", string>>;
  };
  /**
   * Generic framework-config overrides — a partial, nested AgentConfig produced
   * by the type-introspected generic renderer (keyed by the same schema paths
   * `getCapabilityManifest().configFields` reports). Deep-merged UNDER the
   * curated cortex config (curated controls win) and validated at decode, so
   * NEW framework config fields are settable from the UI without per-field
   * plumbing. See cortex-to-agent-config.ts.
   */
  readonly rawConfig?: Record<string, unknown>;
  /**
   * Durable execution (v0.12) — opt-in crash-resume via SQLite RunStore.
   * When `enabled`, wires `.withDurableRuns(...)` so the run checkpoints and can
   * be resumed by id (`agent.resumeRun`) after a process death.
   */
  readonly durableRuns?: {
    readonly enabled?: boolean;
    readonly checkpointEvery?: number;
    readonly dir?: string;
  };
  /**
   * The framework approval policy's data half (`AgentConfig.approvalPolicy`):
   * which tools and which shell commands need approval, and the mode. Sent
   * through the AgentConfig (`cortexParamsToAgentConfig`). `detach` hands the
   * call to a person: without durable runs the run waits live in process, with
   * them it pauses durably. Read from any stored shape by `approvalPolicyOf`.
   */
  readonly approvalPolicy?: CortexApprovalPolicy;
  /**
   * Optional fail-closed `ToolPolicyGate` policy (`.withPolicy()`), applied by
   * the shared 3-mode Tool Posture (`auto` | `read-only` | `explicit`).
   */
  readonly toolPolicy?: PolicyOptions;
  /** Explicit per-turn built-in `cortex-*` skill pins (`/skill cortex-*`), discovery-only. */
  readonly builtinSkillPins?: readonly string[];
  /**
   * Judgment backend (`.withJudgment()`): present only when a desk user turned it on. An
   * overlay, not an AgentConfig field (the framework has no config form for it).
   */
  readonly judgment?: CortexJudgmentConfig;
  /** Settings' fast/decision Ollama model for Answer-for-me judgment fallback (`cortex-judgment-layer.ts`). */
  readonly fastOllamaModel?: string;
  /**
   * Gateway options (`AgentConfig.gateway`): access control, inbound queue, crons. Set only for a
   * gateway agent's long-lived host (`gateway-channel-host.ts`); a desk run or chat turn never starts
   * the gateway loop, so those paths leave it unset (`build-path-parity.test.ts` PATH_SPECIFIC).
   */
  readonly gateway?: CortexGatewayConfig;
  /**
   * Live channel adapters (`.withChannels({ adapters })`), built by `channel-adapters.ts` from the
   * agent's saved channels and credentials. Code, not data (adapters hold open connections and a
   * secret), so an overlay with no AgentConfig form. Needs `gateway` to be set.
   */
  readonly channelAdapters?: readonly ChannelAdapter[];
}

export {
  shellExecuteRequested,
  shellTerminalOption,
  todoGuidanceOption,
} from "./cortex-to-agent-config.js";

/**
 * Determine whether the host `cortex` tool is actually callable on the Turn-0
 * tool surface: tools enabled, present in `extraTools`, permitted by non-empty
 * `allowedTools`, and permitted by `toolPolicy`.
 */
export function isCortexToolCallableOnTurn0(opts: {
  readonly extraTools?: readonly DefinedTool[] | undefined;
  readonly allowedTools?: readonly string[] | undefined;
  readonly toolPolicy?: PolicyOptions | undefined;
  readonly toolsEnabled?: boolean | undefined;
}): boolean {
  if (opts.toolsEnabled === false) return false;
  const cortexTool = opts.extraTools?.find((t) => t.definition.name === CORTEX_TOOL_NAME);
  if (!cortexTool) return false;
  if (
    opts.allowedTools !== undefined &&
    opts.allowedTools.length > 0 &&
    !opts.allowedTools.includes(CORTEX_TOOL_NAME)
  ) {
    return false;
  }
  const def = cortexTool.definition;
  const eff =
    def.mutatesExternalState !== undefined ||
    def.destructive !== undefined ||
    def.requiresApproval !== undefined
      ? toolEffect({
          mutatesExternalState: def.mutatesExternalState,
          requiresApproval: def.requiresApproval ?? false,
          destructive: def.destructive,
        })
      : undefined;
  return isToolPermittedByPolicy(CORTEX_TOOL_NAME, opts.toolPolicy, eff);
}

/**
 * Strip `CORTEX_SYSTEM_LINE` and `CORTEX_READ_ONLY_SYSTEM_LINE` from a system
 * prompt when the `cortex` tool is not callable on Turn 0, preserving any
 * surrounding prompt paragraphs cleanly.
 */
export function stripCortexSystemLines(systemPrompt: string): string {
  let out = systemPrompt;
  for (const line of [CORTEX_SYSTEM_LINE, CORTEX_READ_ONLY_SYSTEM_LINE]) {
    if (out.includes(line)) {
      out = out.split(line).join("");
    }
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Build a configured ReactiveAgent from Cortex params.
 *
 * Step 1: cortexParamsToAgentConfig() → AgentConfig (every data-like setting)
 * Step 2: agentConfigToBuilder() → ReactiveAgentBuilder
 * Step 3: the true overlays (see {@link cortexAgentBuilder})
 */
export async function buildCortexAgent(
  params: BuildCortexAgentParams,
  agentNameFallback?: string,
): ReturnType<ReactiveAgentBuilder["build"]> {
  return (await cortexAgentBuilder(params, agentNameFallback)).build();
}

/**
 * The configured builder `buildCortexAgent` builds: `agentConfigToBuilder` over
 * `cortexParamsToAgentConfig(params)`, then the overlay calls. Exported so tests
 * can read `toConfig()` of exactly what Cortex runs.
 *
 * Only true overlays remain here, each with no AgentConfig form: a saved provider
 * key (a secret, never in config), the scripted test scenario, host tool code
 * (`extraTools`), the background process service and Cortex's trace dir. `CORTEX_OVERLAY_CALLS` (cortex-agent-source.ts) lists them.
 */
export async function cortexAgentBuilder(
  rawParams: BuildCortexAgentParams,
  agentNameFallback?: string,
): Promise<ReactiveAgentBuilder> {
  // A per-run budget becomes the framework's own `.withBudget({ costLimit })` here, the one funnel
  // chat, desk runs and gateway agents share, so the harness stops the run (`budget-gate.ts`).
  const params = withRunCap(rawParams);
  const baseConfig = cortexParamsToAgentConfig(params, agentNameFallback);
  // `{{secret.NAME}}` in an MCP server's command/args/env/headers/url is substituted here, in memory,
  // at the one funnel every build path shares. Exports read `cortexParamsToAgentConfig` directly, so a
  // secret never reaches exported code or a file; stored configs keep the placeholder.
  const mcpServers = revealMcpSecrets(baseConfig.mcpServers);
  // Offer-Truthfulness Invariant: gate ALL built-in `cortex-*` skills against the
  // posture-filtered permitted tool set so plain chats and Explicit-posture runs without
  // Cortex tools never offer or auto-activate `cortex-orchestration` or desk skills.
  // Also guard against the server's cwd being `apps/cortex`, where default workspace
  // discovery (`<cwd>/.agents/skills`) would otherwise scan the unfiltered built-in dir.
  const isLongHorizonRun = baseConfig.horizonProfile === "long";
  const explicitSkillPins = [...(baseConfig.skills?.activate ?? []), ...(params.builtinSkillPins ?? [])];
  const cortexDeferredOnShortHorizon =
    !isLongHorizonRun &&
    baseConfig.tools?.disclosure === "discover" &&
    !(baseConfig.tools?.focusedTools ?? []).includes(CORTEX_TOOL_NAME) &&
    !explicitSkillPins.some((p) => p.toLowerCase() === CORTEX_SKILL_NAME);
  const permittedBuiltinSkills = cortexDeferredOnShortHorizon
    ? []
    : permittedBuiltinCortexSkillNames({
        extraTools: params.extraTools,
        allowedTools: baseConfig.tools?.allowedTools,
        toolPolicy: params.toolPolicy,
        explicitPins: explicitSkillPins,
      });
  const builtinDir = cortexFilteredBuiltinSkillsDir(permittedBuiltinSkills);
  const effectiveSkillRoot = path.resolve(baseConfig.tools?.workspace ?? process.cwd());
  const rootDefaultIsCortexBuiltins =
    path.normalize(path.join(effectiveSkillRoot, ".agents", "skills")) === cortexBuiltinSkillsDir();
  const baseSkillPaths = (baseConfig.skills?.paths ?? []).filter(
    (p) => !isCortexBuiltinSkillsViewDir(path.resolve(effectiveSkillRoot, p)),
  );
  const filteredSkillsBase = baseConfig.skills
    ? {
        paths: baseSkillPaths,
        ...(baseConfig.skills.activate?.length ? { activate: [...baseConfig.skills.activate] } : {}),
        ...(baseConfig.skills.global === true ? { global: true } : {}),
        ...(baseConfig.skills.workspace === false || rootDefaultIsCortexBuiltins
          ? { workspace: false as const }
          : {}),
      }
    : undefined;
  const skills = filteredSkillsBase
    ? builtinDir
      ? withBuiltinCortexSkills(filteredSkillsBase, {
          ...(baseConfig.tools?.workspace ? { root: baseConfig.tools.workspace } : {}),
          builtinDir,
        })
      : filteredSkillsBase
    : undefined;
  const extraTools = params.extraTools ?? [];
  const toolsEnabled =
    baseConfig.features?.tools !== false &&
    (Boolean(baseConfig.features?.tools || baseConfig.tools) || extraTools.length > 0);
  const cortexCallable = isCortexToolCallableOnTurn0({
    extraTools,
    allowedTools: baseConfig.tools?.allowedTools,
    toolPolicy: params.toolPolicy,
    toolsEnabled,
  });
  const sanitizedSystemPrompt =
    !cortexCallable && baseConfig.systemPrompt !== undefined
      ? stripCortexSystemLines(baseConfig.systemPrompt)
      : baseConfig.systemPrompt;
  const { systemPrompt: _baseSystemPrompt, ...baseConfigWithoutSystemPrompt } = baseConfig;
  const agentConfig = {
    ...baseConfigWithoutSystemPrompt,
    ...(sanitizedSystemPrompt ? { systemPrompt: sanitizedSystemPrompt } : {}),
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(skills !== undefined
      ? {
          skills: {
            ...(skills.activate?.length ? { activate: [...skills.activate] } : {}),
            ...(skills.global === true ? { global: true } : {}),
            ...(skills.workspace === false ? { workspace: false as const } : {}),
            ...(skills.paths.length > 0 ? { paths: [...skills.paths] } : {}),
          },
        }
      : {}),
  };

  let b = await agentConfigToBuilder(agentConfig);

  // A key saved in Settings · Providers, when it wins over the env key (none in env, or
  // "use stored key"). Passed as the provider config; process.env is never written. One
  // funnel, so chat, desk runs and gateway agents all get it.
  const storedKey = providerKeyForAgent(agentConfig.provider);
  if (storedKey) b = b.withProvider(agentConfig.provider, { apiKey: storedKey });

  if (params.testScenario && params.testScenario.length > 0) {
    b = b.withTestScenario([...params.testScenario]);
  }

  if (params.observabilityVerbosity && params.observabilityVerbosity !== "off") {
    const agentLogFile = process.env.CORTEX_AGENT_LOG_FILE ?? ".cortex/logs/agent-debug.log";
    ensureParentDirForFile(agentLogFile);
  }

  // Host tool code (e.g. the chat `session-control` tool). Their names are already in
  // the AgentConfig allow-list (cortexParamsToAgentConfig); the functions are code-only.
  if (extraTools.length > 0) b = b.withTools({ tools: extraTools });
  if (params.availableLazyServers) {
    b = b.withTools({ availableLazyServers: params.availableLazyServers });
  }

  // Web-search keys saved in Settings · Web search. Runtime-only in the framework (never in an
  // AgentConfig), so an overlay; one funnel, so chat, desk runs and gateway agents all get them.
  // `withTools` replaces `webSearch` whole, so the config's provider order is passed again. Only
  // when the config already enables tools: this call must not switch the tools layer on.
  if (agentConfig.features?.tools || agentConfig.tools) {
    const webSearch = webSearchOptionOf(agentConfig.tools?.webSearch?.providers, providerKeyForAgent);
    if (webSearch) b = b.withTools({ webSearch });
  }

  // The Read-only shell preset and the run's token env: code, not data (cortex-shell-overlay.ts).
  // `withTools` replaces `terminal` whole, so the data path's value is the base. Only when the
  // build registers the shell, so this call never switches the tools layer on.
  if (shellExecuteRequested(params)) {
    const terminal = shellOverlayOption(params, shellTerminalOption(params));
    if (terminal) b = b.withTools({ terminal });
  }

  // Cortex's trace dir. Kept out of the AgentConfig: its only config form,
  // `observability.tracing: { dir }`, also turns the observability layer on, which a
  // bare `.withTracing()` does not (framework gap, reported).
  if (params.tracing) b = b.withTracing({ dir: params.tracing.dir });

  // Judgment (Lab · Judgment): `AgentConfig` has no `judgment` field (framework gap), so
  // `.withJudgment()` is an overlay. The saved TypeSafe key (Settings · Providers) is a secret,
  // so it rides here and not in a config; without one the framework reads TYPESAFE_API_KEY.
  const judgment = parseCortexJudgmentConfig(params.judgment);
  if (judgment) {
    b = b.withJudgment(judgmentBuilderOptionsOf(judgment, providerKeyForAgent(TYPESAFE_KEY_ID)));
  } else {
    // No Lab · Judgment setup: an Answer-for-me agent still gets a backend with no paid key
    // (Jev, then local Ollama, then the session LLM; none falls through to the human card).
    const fallback = resolveJudgmentFallback(
      judgmentFallbackInputs(
        params.toolPolicy?.tools?.posture,
        { provider: agentConfig.provider, model: agentConfig.model },
        params.fastOllamaModel,
      ),
    );
    if (fallback.options) b = b.withJudgment(fallback.options);
  }

  // Messaging channels: live adapters, so an overlay. `.withChannels` needs the gateway, which
  // the AgentConfig carries (`gateway`, set by the host with `ingress` off: cortexParamsToAgentConfig).
  const channelAdapters = params.channelAdapters ?? [];
  if (channelAdapters.length > 0) b = b.withChannels({ adapters: [...channelAdapters] });

  // The output schema (JSON Schema, `outputSchemaOptions`) and the agentic-UI
  // interaction rail (`userInteraction`) ride the AgentConfig
  // (cortexParamsToAgentConfig); they are not overlays.

  // The approval judge's options (deadline, model, ...): `AgentConfig.approvalPolicy` has no field for
  // them (framework gap), so they ride an overlay. `withApprovalPolicy` replaces the whole policy, so
  // the data path's mode / tools / commands are spread back in. One funnel: chat, desk runs and gateway.
  if (params.approvalPolicy?.answerForMe) {
    const data = agentConfig.approvalPolicy;
    b = b.withApprovalPolicy({
      ...(data?.mode !== undefined ? { mode: data.mode } : {}),
      ...(data?.tools !== undefined ? { tools: [...data.tools] } : {}),
      ...(data?.commands !== undefined ? { commands: [...data.commands] } : {}),
      ...(data?.timeoutMs !== undefined ? { timeoutMs: data.timeoutMs } : {}),
      answerForMe: params.approvalPolicy.answerForMe,
    });
  }

  // Background commands: the owner's view of the server's one process service (live code, so an
  // overlay). With it the framework runs `background: true` and registers `manage-processes`, which
  // the allow-list and the posture's gate must then admit, here and nowhere else. A Read-only shell
  // gets none: its contract (`readOnlyShellConfig`) is that nothing outlives the call. `withLayers`
  // replaces earlier layers; Cortex adds no others.
  const processes =
    params.processOwner && params.terminalShellReadOnly !== true && shellExecuteRequested(params)
      ? getBackgroundProcessRegistry()?.viewFor(params.processOwner)
      : undefined;
  const trustGrantStore = getTrustGrantStore();
  if (processes && trustGrantStore) {
    b = b.withLayers(
      Layer.merge(
        Layer.succeed(BackgroundProcessService, processes),
        Layer.succeed(TrustGrantStore, trustGrantStore),
      ),
    );
  } else if (processes) {
    b = b.withLayers(Layer.succeed(BackgroundProcessService, processes));
  } else if (trustGrantStore) {
    b = b.withLayers(Layer.succeed(TrustGrantStore, trustGrantStore));
  }
  const toolPolicy = processes && params.toolPolicy ? allowProcessControl(params.toolPolicy) : params.toolPolicy;

  const { allowedTools, focusedTools } = agentConfig.tools ?? {};
  const hasSkillsConfigured = (() => {
    const skills = agentConfig.skills;
    if (!skills) return false;
    if ((skills.activate?.length ?? 0) > 0) return true;
    const scansAnything =
      skills.workspace !== false ||
      skills.global === true ||
      (skills.paths?.length ?? 0) > 0;
    if (!scansAnything) return false;
    const root = params.workspace ?? agentConfig.tools?.workspace ?? process.cwd();
    return (
      discoverSkills(root, skills.paths ?? [], {
        ...(params.agentId ? { agentId: params.agentId } : {}),
        global: skills.global === true,
        ...(skills.workspace === false ? { workspace: false } : {}),
      }).skills.length > 0
    );
  })();
  let nextAllowedTools: string[] | undefined;
  if (allowedTools) {
    const allowedList = [...allowedTools];
    let allowedChanged = false;
    if (processes && !allowedList.includes(MANAGE_PROCESSES_TOOL_NAME)) {
      allowedList.push(MANAGE_PROCESSES_TOOL_NAME);
      allowedChanged = true;
    }
    if (!hasSkillsConfigured && allowedList.includes("activate-skill")) {
      const filtered = allowedList.filter((t) => t !== "activate-skill");
      allowedList.length = 0;
      allowedList.push(...filtered);
      allowedChanged = true;
    }
    if (allowedChanged) nextAllowedTools = allowedList;
  }
  let nextFocusedTools: string[] | undefined;
  if (focusedTools && focusedTools.length > 0) {
    const focusedSet = new Set<string>(focusedTools);
    const isLongHorizon = agentConfig.horizonProfile === "long";
    // Heavy/orchestration tools (`manage-processes`, `spawn-agent`, `spawn-agents`) stay
    // permitted in `allowedTools` and discoverable via `discover-tools`, and are only pinned
    // on Turn 0 when `horizonProfile === "long"` (or when the caller/posture explicitly
    // included them in `focusedTools`, e.g. bot delegation config or explicit selection).
    if (processes && focusedSet.has("shell-execute") && isLongHorizon) {
      focusedSet.add(MANAGE_PROCESSES_TOOL_NAME);
    }
    if (
      isLongHorizon &&
      (agentConfig.dynamicSubAgents !== undefined || params.dynamicSubAgents?.enabled === true)
    ) {
      focusedSet.add("spawn-agent");
      focusedSet.add("spawn-agents");
    }
    // Pin the host `cortex` tool on Turn 0 only for long-horizon runs or explicit `/skill cortex`
    // pins; on short-horizon `auto` / `read-only` runs it stays permitted in `allowedTools` and
    // discoverable via `discover-tools` so Turn 0 stays within the <= 10 (standard) / <= 11 (sub-agent) budget.
    const cortexTool = extraTools.find((t) => t.definition.name === CORTEX_TOOL_NAME);
    const cortexExplicitlyPinned =
      isLongHorizon ||
      (params.builtinSkillPins ?? []).some((p) => p.toLowerCase() === CORTEX_SKILL_NAME);
    if (cortexTool && cortexExplicitlyPinned) {
      const def = cortexTool.definition;
      const eff =
        def.mutatesExternalState !== undefined ||
        def.destructive !== undefined ||
        def.requiresApproval !== undefined
          ? toolEffect({
              mutatesExternalState: def.mutatesExternalState,
              requiresApproval: def.requiresApproval ?? false,
              destructive: def.destructive,
            })
          : undefined;
      if (isToolPermittedByPolicy(CORTEX_TOOL_NAME, toolPolicy, eff)) {
        focusedSet.add(CORTEX_TOOL_NAME);
      }
    }
    // Never pin `load_mcp_server` when 0 lazy MCP servers are configured/unloaded or attached.
    const hasLazyMcpServers =
      extraTools.some((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME) &&
      (params.availableLazyServers === undefined || params.availableLazyServers().length > 0);
    if (!hasLazyMcpServers) {
      focusedSet.delete(LOAD_MCP_SERVER_TOOL_NAME);
    }
    if (!hasSkillsConfigured) {
      focusedSet.delete("activate-skill");
    }
    if (
      focusedSet.size !== focusedTools.length ||
      focusedTools.some((t) => !focusedSet.has(t))
    ) {
      nextFocusedTools = [...focusedSet];
    }
  }
  if (nextAllowedTools || nextFocusedTools) {
    b = b.withTools({
      ...(nextAllowedTools ? { allowedTools: nextAllowedTools } : {}),
      ...(nextFocusedTools ? { focusedTools: nextFocusedTools } : {}),
    });
  }

  if (toolPolicy || params.egress) {
    b = b.withPolicy({
      ...(toolPolicy ?? {}),
      ...(params.egress ? { egress: params.egress } : {}),
    });
  }

  return b;
}
