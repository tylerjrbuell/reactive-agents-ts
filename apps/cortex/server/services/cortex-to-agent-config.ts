/**
 * Maps BuildCortexAgentParams → AgentConfig (framework schema).
 *
 * Every setting with an AgentConfig path goes through here, so the config a
 * saved agent, an export or the CLI sees is the agent Cortex runs. Only the
 * true overlays stay in build-cortex-agent.ts: values that are not data (host
 * tool code, a scripted test scenario, a saved provider key) and Cortex host
 * wiring (trace dir).
 */
import { Schema } from "effect";
import { resolveProfile, resolveTierProfile } from "@reactive-agents/reasoning";
import { AgentConfigSchema, type AgentConfig } from "@reactive-agents/runtime";
import type { ShellExecuteConfig } from "@reactive-agents/tools";
import type { BuildCortexAgentParams } from "./build-cortex-agent.js";
import { migrateLegacyCliToolNames } from "./legacy-cli-tools.js";
import {
  CORTEX_DEFAULT_MAX_ITERATIONS,
  mergeCortexAllowedTools,
  mergeCortexUiToolNames,
  splitCortexListInput,
} from "./cortex-agent-config.js";
import { personaToConfig } from "./cortex-persona.js";
import { cortexLog } from "../cortex-log.js";
import { customToolsetMcp } from "./custom-toolsets.js";
import { isDurableBuild } from "./crashed-runs.js";
import { defaultPostureSchemaBudget, shellUsesClassifier } from "./posture-tool-surface.js";
import { parseToolPosture } from "./tool-posture.js";
import { stripUntrustedBuildKeys } from "./raw-config-trust.js";

/**
 * `.withMetaTools` `todoGuidance` option: passed only when the to-do tool is on AND at least one
 * guidance flag is true (opt-in, default off; ablation ruling V5). Otherwise nothing is passed.
 */
export function todoGuidanceOption(
  metaTools: BuildCortexAgentParams["metaTools"],
): { todoGuidance?: { reminder?: boolean; systemLine?: boolean } } {
  const g = metaTools?.todoGuidance;
  if (!metaTools?.todo || !g || (g.reminder !== true && g.systemLine !== true)) return {};
  return { todoGuidance: { reminder: g.reminder === true, systemLine: g.systemLine === true } };
}

/** Command rules a classified (Auto, Answer-for-me) shell trusts as `write` so they run without approval. */
export const AUTO_TRUSTED_SHELL_COMMANDS: readonly string[] = ["bun test"];

/** The harness verify command, trimmed, or `undefined`. */
const verifyCommandOf = (harness: Record<string, unknown> | undefined): string | undefined => {
  const v = harness?.verifyCommand;
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
};

/**
 * The `.withTools({ terminal })` value for a shell-enabled build: `true` (framework defaults)
 * when nothing is customised, else one `ShellExecuteConfig` carrying the command lists,
 * {@link CortexShellOptions} and the data fields of the shell (`ShellConfigSchema`):
 *
 * - `allowlistMode: "classifier"` for Auto and Answer-for-me (their `toolPolicy` posture), so a
 *   program such as `bun` or `python3` reaches `classifyShellCommand` and the `ToolPolicyGate`
 *   instead of a "not in allowlist" refusal. A desk user's own `allowedCommands` ("only these")
 *   list keeps `strict`: skipping the allow-list would void it.
 * - the harness verify command (`harness.verifyCommand`): the exit gate runs it through this shell,
 *   where the classifier would refuse a test runner as `unknown`. It is added to `trustedCommands`
 *   (classified `write`) and its program joins `additionalCommands`; no other command of that
 *   program is trusted.
 *
 * `env` (the run token) and the Read-only preset are code, applied by `cortex-shell-overlay.ts`.
 * Pure — exported for the pin.
 */
export function shellTerminalOption(
  params: Pick<
    BuildCortexAgentParams,
    "terminalShellAdditionalCommands" | "terminalShellAllowedCommands" | "terminalShellOptions" | "toolPolicy" | "harness"
  >,
): true | ShellExecuteConfig {
  const allowOnly = splitCortexListInput(params.terminalShellAllowedCommands);
  const verify = verifyCommandOf(params.harness);
  const verifyProgram = verify?.split(/\s+/)[0];
  const addl = [...new Set([...splitCortexListInput(params.terminalShellAdditionalCommands), ...(verifyProgram ? [verifyProgram] : [])])];
  const o = params.terminalShellOptions;
  const classified = shellUsesClassifier(params.toolPolicy?.tools?.posture) && allowOnly.length === 0;
  // Under the classifier `bun test` (and `bun test <path>`) runs without a pause: the framework
  // classifies every code runner `unknown`, and a test run is the routine check an Auto agent
  // makes after an edit. The rule matches whole words per segment (`bun test`, never `bun run`,
  // `bun x` or `bun testfoo`), and a chained `rm` or other segment still gates the whole call.
  const trusted = [...new Set([...(classified ? AUTO_TRUSTED_SHELL_COMMANDS : []), ...(verify ? [verify] : [])])];
  const cfg: ShellExecuteConfig = {
    ...(allowOnly.length > 0 ? { allowedCommands: allowOnly } : {}),
    ...(addl.length > 0 ? { additionalCommands: addl } : {}),
    ...(trusted.length > 0 ? { trustedCommands: trusted } : {}),
    ...(classified ? { allowlistMode: "classifier" as const } : {}),
    ...(o?.cwd ? { cwd: o.cwd } : {}),
    ...(o?.allowUnsafeCwd === true ? { allowUnsafeCwd: true } : {}),
    ...(o?.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
    ...(o?.maxOutputChars ? { maxOutputChars: o.maxOutputChars } : {}),
    ...(o?.commandAccess && o.commandAccess.length > 0 ? { commandAccess: { capabilities: [...o.commandAccess] } } : {}),
    ...(o?.sandbox ? { sandbox: o.sandbox } : {}),
  };
  return Object.keys(cfg).length > 0 ? cfg : true;
}

/**
 * Whether a build registers host `shell-execute`: `terminalTools`, `shell-execute` in the tool
 * pick, or shell command lists (stale client JSON may carry those without the pick). Pure,
 * exported for the pin that a tools-off chat never gets the shell.
 */
export function shellExecuteRequested(
  params: Pick<
    BuildCortexAgentParams,
    "terminalTools" | "tools" | "additionalToolNames" | "terminalShellAdditionalCommands" | "terminalShellAllowedCommands"
  >,
): boolean {
  return (
    params.terminalTools === true ||
    mergeCortexUiToolNames(params.tools, params.additionalToolNames).includes("shell-execute") ||
    splitCortexListInput(params.terminalShellAdditionalCommands).length > 0 ||
    splitCortexListInput(params.terminalShellAllowedCommands).length > 0
  );
}

/** Cortex synthesis names → framework `reasoning.synthesis` ("none" = not set). */
const SYNTHESIS: Readonly<Record<string, "auto" | "fast" | "deep">> = { auto: "auto", template: "fast", llm: "deep" };

/**
 * The `tools` block: the allow-list (the user's pick, kernel tools, meta-tools, sub-agent and
 * host tool names), the workspace and the shell. `allowedTools` is set only when the agent gets
 * a tool layer; `terminal` only when the host shell is requested.
 */
function toolsDraft(params: BuildCortexAgentParams): Record<string, unknown> | undefined {
  const shell = shellExecuteRequested(params);
  const userTools = mergeCortexUiToolNames(params.tools, params.additionalToolNames);
  if (shell && !userTools.includes("shell-execute")) userTools.push("shell-execute");
  const extraNames = (params.extraTools ?? []).map((t) => t.definition.name);
  const agentToolNames = params.agentTools?.map((t) => t.toolName) ?? [];
  const toolLayer =
    (params.mcpConfigs?.length ?? 0) > 0 ||
    agentToolNames.length > 0 ||
    params.dynamicSubAgents?.enabled === true ||
    userTools.length > 0 ||
    extraNames.length > 0 ||
    params.metaTools?.enabled === true ||
    shell;
  const workspace = params.workspace?.trim();
  const out: Record<string, unknown> = {
    ...(toolLayer
      ? {
          allowedTools: mergeCortexAllowedTools(userTools, params.metaTools, {
            spawnAgent: params.dynamicSubAgents?.enabled === true,
            agentToolNames: [...agentToolNames, ...extraNames],
          }),
        }
      : params.tools && params.tools.length > 0
        ? { allowedTools: migrateLegacyCliToolNames(params.tools) }
        : {}),
    ...(workspace ? { workspace } : {}),
    ...(params.additionalRoots && params.additionalRoots.length > 0 ? { additionalRoots: params.additionalRoots } : {}),
    ...(shell ? { terminal: shellTerminalOption(params) } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Recursively merge `over` into `base`, returning a new object. Objects merge
 * key-by-key; scalars/arrays from `over` replace `base`. Used to layer the
 * curated cortex config (`over`) on top of the generic rawConfig overrides
 * (`base`) so curated controls always win on overlapping keys.
 */
function deepMerge(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const cur = out[k];
    if (
      v && typeof v === "object" && !Array.isArray(v) &&
      cur && typeof cur === "object" && !Array.isArray(cur)
    ) {
      out[k] = deepMerge(cur as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * `params` plus the MCP servers the custom toolsets in its tool pick bring (tool names are expanded
 * by `mergeCortexUiToolNames`). A server already in `mcpConfigs` is not added twice.
 */
function withToolsetMcpServers(params: BuildCortexAgentParams): BuildCortexAgentParams {
  const picked = [...(params.tools ?? []), ...splitCortexListInput(params.additionalToolNames)];
  const { configs: extra, unavailable } = customToolsetMcp(picked);
  for (const u of unavailable) {
    cortexLog("warn", "toolsets", `MCP server "${u.name}" is switched off; a toolset that selects it brings nothing from it`, { tools: [...u.tools] });
  }
  if (extra.length === 0) return params;
  const have = new Set((params.mcpConfigs ?? []).map((c) => c.name));
  return { ...params, mcpConfigs: [...(params.mcpConfigs ?? []), ...extra.filter((c) => !have.has(c.name))] };
}

export function cortexParamsToAgentConfig(
  rawParams: BuildCortexAgentParams,
  nameFallback?: string,
): AgentConfig {
  const params = withToolsetMcpServers(rawParams);
  const name = params.agentName?.trim() || nameFallback || `cortex-desk-${Date.now()}`;
  const provider = (params.provider ?? process.env.CORTEX_RUNNER_PROVIDER ?? "test") as AgentConfig["provider"];

  const draft: Record<string, unknown> = { name, provider };
  // Stable identity (chat session / saved agent): memory keyed on it survives restarts.
  if (params.agentId) draft.agentId = params.agentId;

  const modelStr = params.model?.trim();
  if (modelStr) draft.model = modelStr;

  if (params.temperature != null) draft.temperature = params.temperature;
  if (params.maxTokens) draft.maxTokens = params.maxTokens;
  if (typeof params.thinking === "boolean") draft.thinking = params.thinking;
  // num_ctx only when the user set one. Unset, the framework sizes it per model:
  // Ollama's probed capability gives min(model max, 32768) (llm-provider
  // `local-probe.ts`), and `.withHarness({ numCtxPolicy: "demand" })` grows it per
  // request. The old fixed 8192 here overrode both: a 262k-context model ran out of
  // window at a 7.5k prompt (trace 01M73GND, 2026-11-10).
  if (typeof params.numCtx === "number" && params.numCtx > 0) {
    draft.numCtx = params.numCtx;
  }

  // No model sentinel needed: agentConfigToBuilder applies temperature/maxTokens/
  // numCtx/thinking independently of `model` (framework fix, audit C1/C2).

  if (params.systemPrompt?.trim()) draft.systemPrompt = params.systemPrompt.trim();

  const reasoning: Record<string, unknown> = {};
  if (params.strategy) {
    reasoning.defaultStrategy = params.strategy;
  }
  if (params.strategySwitching === true) reasoning.enableStrategySwitching = true;
  if (params.auditRationale === true) reasoning.auditRationale = true;
  const synthesis = params.contextSynthesis ? SYNTHESIS[params.contextSynthesis] : undefined;
  if (synthesis) reasoning.synthesis = synthesis;
  if (params.harness && Object.keys(params.harness).length > 0) reasoning.harness = { ...params.harness };
  if (Object.keys(reasoning).length > 0) draft.reasoning = reasoning;

  // Cortex agents always run the full reasoning kernel (calibration, tool-call
  // healing, strategy selection/switching, durable checkpoint + HITL approval
  // gate). The legacy `useReasoning: false` inline-think toggle is gone (the
  // framework deleted the inline execution arm in v0.16) — durable runs still
  // force reasoning on, but that is now the only mode.
  const enableReasoning = true;
  const prevFeatures =
    draft.features && typeof draft.features === "object" && !Array.isArray(draft.features)
      ? (draft.features as Record<string, unknown>)
      : {};
  draft.features = { ...prevFeatures, reasoning: enableReasoning };

  const execution: Record<string, unknown> = {};
  const rawExec =
    params.rawConfig?.execution && typeof params.rawConfig.execution === "object" && !Array.isArray(params.rawConfig.execution)
      ? (params.rawConfig.execution as Record<string, unknown>)
      : undefined;
  const hasRawMaxIterations = rawExec !== undefined && Object.hasOwn(rawExec, "maxIterations") && rawExec.maxIterations !== undefined;
  const resolvedTier = params.tierProfile ? resolveTierProfile(params.tierProfile) : undefined;
  if (params.maxIterations && params.maxIterations > 0) execution.maxIterations = params.maxIterations;
  else if (!hasRawMaxIterations) {
    execution.maxIterations = resolvedTier?.contextEconomy.maxIterations ?? CORTEX_DEFAULT_MAX_ITERATIONS;
  }
  if (params.minIterations && params.minIterations > 0) execution.minIterations = params.minIterations;
  if (params.timeout && params.timeout > 0) execution.timeoutMs = params.timeout;
  if (params.retryPolicy?.enabled === true && params.retryPolicy.maxRetries > 0) {
    execution.retryPolicy = {
      maxRetries: params.retryPolicy.maxRetries,
      backoffMs: params.retryPolicy.backoffMs ?? 1000,
    };
  }
  if (Object.keys(execution).length > 0) draft.execution = execution;

  const tools = toolsDraft(params);
  if (tools) {
    const rawTools =
      params.rawConfig?.tools && typeof params.rawConfig.tools === "object" && !Array.isArray(params.rawConfig.tools)
        ? (params.rawConfig.tools as Record<string, unknown>)
        : undefined;
    const hasRawSchemaBudget =
      rawTools !== undefined &&
      Object.hasOwn(rawTools, "schemaBudget") &&
      rawTools.schemaBudget !== undefined;
    if (!hasRawSchemaBudget) {
      const effectiveTier =
        params.tierProfile ??
        resolveProfile(modelStr ?? "", undefined, provider).tier;
      const postureSchemaBudget = defaultPostureSchemaBudget(
        parseToolPosture(params.toolPolicy?.tools?.posture),
        effectiveTier,
      );
      if (postureSchemaBudget !== undefined) {
        tools.schemaBudget = postureSchemaBudget;
      }
    }
    draft.tools = tools;
  }

  // All tiers off = memory off (no layer, nothing recalled into the prompt).
  if (params.memory && (params.memory.working === true || params.memory.episodic === true || params.memory.semantic === true)) {
    const tier =
      params.memory.episodic === true || params.memory.semantic === true ? "enhanced" : "standard";
    draft.memory = { tier };
  }
  // Cortex default: memory on when the caller made no memory choice (no tiers, no raw
  // `memory`). An explicit all-off `memory` is a choice: no layer.
  const memoryOn = !params.memory && !draft.memory && params.rawConfig?.memory === undefined;

  // Cortex default: meta-tools on unless `enabled: false`. Desk users get the agent's
  // own inspection tools (brief/find/recall) without opting in; `pulse`, `harnessSkill`
  // and `todo` stay opt-in.
  if ((params.metaTools?.enabled ?? true) === true) {
    const m = params.metaTools;
    draft.metaTools = {
      brief: m?.brief ?? true,
      find: m?.find ?? true,
      pulse: m?.pulse ?? false,
      recall: m?.recall ?? true,
      harnessSkill: m?.harnessSkill ?? false,
      todo: m?.todo ?? false,
      ...todoGuidanceOption(m),
    };
  }

  // Any skills config turns skills on: `withSkills()` with no paths still discovers the
  // run's workspace skills. Chat sessions always pass one; desk runs and saved agents
  // only when they set paths, pins, `global` or `workspace: false` (parseCortexSkillsConfig).
  // Like the framework, only `workspace: false` is stored; absent means the default dirs scan.
  if (params.skills) {
    draft.skills = {
      ...(params.skills.paths.length > 0 ? { paths: [...params.skills.paths] } : {}),
      ...(params.skills.activate?.length ? { activate: [...params.skills.activate] } : {}),
      ...(params.skills.global === true ? { global: true } : {}),
      ...(params.skills.workspace === false ? { workspace: false } : {}),
    };
  }

  if (params.agentTools && params.agentTools.length > 0) {
    draft.agentTools = params.agentTools.map((at) =>
      at.kind === "remote"
        ? { name: at.toolName, remoteUrl: at.remoteUrl }
        : {
            name: at.toolName,
            agent: {
              name: at.agent.name,
              ...(at.agent.description ? { description: at.agent.description } : {}),
              ...(at.agent.provider ? { provider: at.agent.provider } : {}),
              ...(at.agent.model ? { model: at.agent.model } : {}),
              ...(at.agent.tools && at.agent.tools.length > 0 ? { tools: [...at.agent.tools] } : {}),
              ...(at.agent.maxIterations ? { maxIterations: at.agent.maxIterations } : {}),
              ...(at.agent.systemPrompt ? { systemPrompt: at.agent.systemPrompt } : {}),
              ...(at.agent.access === "read-only" ? { access: "read-only" as const } : {}),
            },
          },
    );
  }
  if (params.dynamicSubAgents?.enabled) {
    const { maxIterations, maxRecursionDepth, model, allowedModels, tools, charter } = params.dynamicSubAgents;
    draft.dynamicSubAgents = {
      ...(charter === true ? { charter: true } : {}),
      ...(maxIterations ? { maxIterations } : {}),
      ...(maxRecursionDepth && maxRecursionDepth > 0 ? { maxRecursionDepth } : {}),
      ...(model ? { model } : {}),
      ...(allowedModels && allowedModels.length > 0 ? { allowedModels: [...allowedModels] } : {}),
      ...(tools
        ? {
            tools: {
              ...(tools.allow ? { allow: [...tools.allow] } : {}),
              ...(tools.deny && tools.deny.length > 0 ? { deny: [...tools.deny] } : {}),
              ...(tools.access === "read-only" ? { access: "read-only" as const } : {}),
            },
          }
        : {}),
    };
  }

  if (params.verificationStep === "reflect") draft.verificationStep = { mode: "reflect" };

  const tc = params.taskContext;
  if (tc && Object.keys(tc).length > 0) draft.taskContext = { ...tc };

  if (params.documents && params.documents.length > 0) {
    draft.documents = params.documents.map((d) => ({
      source: d.source,
      ...(d.content !== undefined ? { content: d.content } : {}),
      ...(d.format !== undefined ? { format: d.format } : {}),
      ...(d.chunkStrategy !== undefined ? { chunkStrategy: d.chunkStrategy } : {}),
      ...(d.maxChunkSize !== undefined ? { maxChunkSize: d.maxChunkSize } : {}),
      ...(d.allowPrivateHosts !== undefined ? { allowPrivateHosts: d.allowPrivateHosts } : {}),
    }));
  }

  if (params.modelRouting?.enabled) {
    draft.modelRouting = {
      ...(params.modelRouting.minTier ? { minTier: params.modelRouting.minTier } : {}),
      ...(params.modelRouting.tierModels ? { tierModels: { ...params.modelRouting.tierModels } } : {}),
    };
  }

  // A limit of 0 (the UI's "unset" default) means NO cap — never pass it as a real
  // limit, or the guard fires on the first token (tokens ≥ 0 → budget_exceeded).
  const tokenLimit = typeof params.budget?.tokenLimit === "number" && params.budget.tokenLimit > 0 ? params.budget.tokenLimit : undefined;
  const costLimit = typeof params.budget?.costLimit === "number" && params.budget.costLimit > 0 ? params.budget.costLimit : undefined;
  if (tokenLimit !== undefined || costLimit !== undefined) {
    draft.budget = {
      ...(tokenLimit !== undefined ? { tokenLimit } : {}),
      ...(costLimit !== undefined ? { costLimit } : {}),
      // Set by a Cortex per-run budget (`services/budget-gate.ts`); a saved config has none.
      ...(typeof params.budget?.warningRatio === "number" && params.budget.warningRatio > 0 && params.budget.warningRatio < 1 ? { warningRatio: params.budget.warningRatio } : {}),
    };
  }

  if (params.grounding?.mode) {
    draft.grounding = {
      mode: params.grounding.mode,
      ...(params.grounding.tolerance != null ? { tolerance: params.grounding.tolerance } : {}),
    };
  }
  // Always-on at "block" in the framework; set only to override.
  if (params.fabricationGuard) draft.fabricationGuard = params.fabricationGuard;

  // Durable runs: opted in only. A `detach` approval policy without them waits
  // live in process (runtime HumanGate); with them the pause survives a restart.
  if (isDurableBuild(params)) {
    draft.durableRuns = {
      ...(params.durableRuns?.dir ? { dir: params.durableRuns.dir } : {}),
      ...(params.durableRuns?.checkpointEvery !== undefined ? { checkpointEvery: params.durableRuns.checkpointEvery } : {}),
      // No `retention` here: the framework default (`compactCheckpoints: false`) keeps every
      // iteration's checkpoint, which "Fork from here" needs. An explicit `rawConfig.durableRuns.retention`
      // is applied on top by the generic overlay.
    };
    // Agentic-UI interaction rail (`request_user_input` pauses): on with durable
    // runs, where a pause can persist and resume. An AgentConfig path since
    // runtime 078365780 (was a Cortex overlay).
    // An explicit `rawConfig.userInteraction` (e.g. `{ timeoutMs }`) is kept.
    if (params.rawConfig?.userInteraction === undefined) draft.userInteraction = true;
  }
  // Without durable runs `userInteraction` is the framework's LIVE ask: the run
  // waits in process for an answer (`respondToInteraction`). It rides `rawConfig`
  // like any AgentConfig path (Lab Execution · "Ask me questions", chat default).

  // Typed structured output: plain JSON Schema in the AgentConfig (runtime
  // 7d4664da2). Lenient by default (`objectError` on a miss); `throw` fails the run.
  if (params.outputSchema && Object.keys(params.outputSchema).length > 0) {
    draft.outputSchema = params.outputSchema;
    if (params.outputSchemaOnParseFail === "throw") draft.outputSchemaOptions = { onParseFail: "throw" };
  }

  if (params.guardrails?.enabled === true) {
    const g = params.guardrails;
    // Explicit detector switch wins; else the legacy threshold (> 0 = on); else on.
    const on = (flag: boolean | undefined, threshold: number | undefined): boolean =>
      flag ?? (threshold != null ? threshold > 0 : true);
    draft.guardrails = {
      injection: on(g.injection, g.injectionThreshold),
      pii: on(g.pii, g.piiThreshold),
      toxicity: on(g.toxicity, g.toxicityThreshold),
      ...(g.customBlocklist && g.customBlocklist.length > 0 ? { customBlocklist: [...g.customBlocklist] } : {}),
    };
  }

  const persona = personaToConfig(params.persona);
  if (persona) draft.persona = persona;

  if (params.observabilityVerbosity && params.observabilityVerbosity !== "off") {
    draft.observability = {
      verbosity: params.observabilityVerbosity,
      live: true,
    };
    draft.logging = {
      level: params.observabilityVerbosity === "verbose" ? "debug" : "info",
      format: "json",
      output: "file",
      filePath: process.env.CORTEX_AGENT_LOG_FILE ?? ".cortex/logs/agent-debug.log",
    };
  }

  if (params.observability?.checklist !== undefined) {
    const prevObs =
      draft.observability && typeof draft.observability === "object" && !Array.isArray(draft.observability)
        ? (draft.observability as Record<string, unknown>)
        : {};
    draft.observability = { ...prevObs, checklist: params.observability.checklist };
  }

  // Run traces off (chat `traceRuns: false`). A trace dir (`tracing: { dir }`) is
  // Cortex host wiring and stays an overlay in build-cortex-agent.ts.
  if (params.tracing === false) {
    const prevObs =
      draft.observability && typeof draft.observability === "object" && !Array.isArray(draft.observability)
        ? (draft.observability as Record<string, unknown>)
        : {};
    draft.observability = { ...prevObs, tracing: false };
  }

  if (params.fallbacks?.enabled === true && params.fallbacks.providers?.length) {
    draft.fallbacks = {
      providers: [...params.fallbacks.providers],
      ...(params.fallbacks.errorThreshold != null ? { errorThreshold: params.fallbacks.errorThreshold } : {}),
    };
  }

  if (params.mcpConfigs && params.mcpConfigs.length > 0) {
    draft.mcpServers = params.mcpConfigs;
  }

  if (params.healthCheck === true) {
    const prev =
      draft.features && typeof draft.features === "object" && !Array.isArray(draft.features)
        ? (draft.features as Record<string, unknown>)
        : {};
    draft.features = { ...prev, healthCheck: true };
  }

  draft.features = {
    ...(draft.features as Record<string, unknown>),
    ...(memoryOn ? { memory: true } : {}),
    ...(params.runtimeVerification === true ? { verification: true } : {}),
    ...(params.streaming === true ? { streaming: true } : {}),
    // Desk / runner pause, resume and stop call ReactiveAgent.pause|resume|stop (KillSwitchService).
    killSwitch: true,
  };

  // Approval gate: the framework key as is (mode, tools, shell command rules).
  if (params.approvalPolicy) {
    const ap = params.approvalPolicy;
    draft.approvalPolicy = {
      mode: ap.mode,
      ...(ap.tools && ap.tools.length > 0 ? { tools: [...ap.tools] } : {}),
      ...(ap.commands && ap.commands.length > 0 ? { commands: [...ap.commands] } : {}),
    };
  }

  // Gateway (access control, inbound queue, crons): the framework's own shape, passed as is.
  // Absent access control is the framework's fail-closed default (nobody may message the agent);
  // Cortex adds no default of its own. `.withChannels` needs the gateway, so channel adapters
  // imply at least an empty gateway block. Cortex mounts the webhook adapters on their own
  // ingress port itself (`GatewayChannelHost`), so with adapters the framework's ingress
  // (`gateway.ingress`) is switched off: it would serve the same adapter a second time at
  // `/channels/<id>` on `gateway.port`.
  if ((params.channelAdapters?.length ?? 0) > 0) draft.gateway = { ...params.gateway, ingress: { channels: false } };
  else if (params.gateway) draft.gateway = params.gateway;

  // Generic framework-config overrides (type-introspected renderer): layer the
  // curated `draft` OVER rawConfig so curated cortex controls win, while
  // advanced framework-only fields the UI doesn't curate still flow through.
  // Decode validates the merged result — an invalid override fails cleanly here.
  // `rawConfig.mcpServers` is dropped (raw-config-trust.ts): MCP servers come only from saved,
  // enabled rows (`params.mcpConfigs`), never from overrides an imported file could carry.
  const raw = params.rawConfig ? stripUntrustedBuildKeys(params.rawConfig) : undefined;
  const effective = raw && Object.keys(raw).length > 0 ? deepMerge(raw, draft) : draft;

  return Schema.decodeUnknownSync(AgentConfigSchema)(effective);
}
