/**
 * AgentConfig (framework schema) -> Lab builder fields: the inverse of
 * `cortexParamsToAgentConfig`, used when the Lab imports an agent file.
 *
 * Every setting a curated Lab control owns is mapped to that control, in the
 * Lab's own config shape (the UI `AgentConfig`: `agentName`, `strategy`,
 * `memory: { working, episodic, semantic }`, ...). Whatever no curated control
 * owns stays AgentConfig data under `rawConfig`, the Lab's generic framework
 * options, which `cortexParamsToAgentConfig` merges back under the curated
 * values. So nothing in the file is dropped: a value is either in a Lab
 * control or in `rawConfig`, and the agent Cortex builds from the imported
 * fields is the agent the file describes (pinned by `agent-file.test.ts`).
 *
 * Settings the forward mapping always writes (the reasoning kernel, the
 * desk kill switch, kernel tool names in the allow-list) are removed here so
 * they do not reappear as generic overrides.
 *
 * MCP servers: Cortex attaches saved servers by id and keeps their
 * credentials in its own store, so a file's server is attached when a saved
 * server has the same name; any other is reported, never created from the file.
 */
import type { AgentConfig } from "@reactive-agents/runtime";
import { parseCortexPersona, peelLegacyInstructions } from "./cortex-persona.js";
import { parseCortexAdditionalRoots } from "./cortex-additional-roots.js";
import { parseSubAgentPolicy } from "./cortex-agent-config.js";

/** A saved Cortex MCP server, as far as matching a file's server needs. */
export interface SavedMcpServerRef {
  readonly id: string;
  readonly name: string;
}

/** The Lab fields for an imported AgentConfig. */
export interface CortexLabFields {
  /** Lab builder fields (the UI `AgentConfig` shape); every curated control is set. */
  readonly fields: Record<string, unknown>;
  /** MCP servers in the config with no saved Cortex server of the same name (not attached). */
  readonly unmatchedMcpServers: readonly string[];
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const objOf = (v: unknown): Obj => (isObj(v) ? { ...v } : {});
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Tool names `mergeCortexAllowedTools` always adds; never a user pick. */
const KERNEL_TOOLS: ReadonlySet<string> = new Set(["final-answer", "task-complete", "context-status"]);
/** Meta tools whose names `mergeCortexAllowedTools` adds when switched on. */
const META_TOOL_KEYS = ["brief", "find", "pulse", "recall", "todo"] as const;
/** Framework `reasoning.synthesis` -> Cortex `contextSynthesis` (inverse of `SYNTHESIS`). */
const SYNTHESIS_TO_CORTEX: Readonly<Record<string, string>> = { auto: "auto", fast: "template", deep: "llm" };
const VERBOSITY: ReadonlySet<string> = new Set(["minimal", "normal", "verbose"]);

/** Put `rest` under `raw[key]` when anything is left in it. */
const keep = (raw: Obj, key: string, rest: Obj): void => {
  if (Object.keys(rest).length > 0) raw[key] = rest;
};

/** `tools`: the allow-list back to the user's pick, the workspace and the host shell. */
function toolFields(config: AgentConfig, fields: Obj, raw: Obj, exclude: ReadonlySet<string>): void {
  const tools = objOf(config.tools);
  const allowed = strings(tools.allowedTools);
  delete tools.allowedTools;
  fields.tools = allowed.filter((n) => !KERNEL_TOOLS.has(n) && !exclude.has(n));
  fields.additionalToolNames = "";
  if (typeof tools.workspace === "string") {
    fields.workspace = tools.workspace;
    delete tools.workspace;
  }
  const roots = parseCortexAdditionalRoots(tools.additionalRoots);
  if (roots) {
    fields.additionalRoots = roots;
    delete tools.additionalRoots;
  }
  const terminal = tools.terminal;
  if (terminal === true) {
    fields.terminalTools = true;
    delete tools.terminal;
  } else if (isObj(terminal)) {
    fields.terminalTools = true;
    const t = { ...terminal };
    const allow = strings(t.allowedCommands);
    if (allow.length > 0) fields.terminalShellAllowedCommands = allow.join(", ");
    const add = strings(t.additionalCommands);
    if (add.length > 0) fields.terminalShellAdditionalCommands = add.join(", ");
    delete t.allowedCommands;
    delete t.additionalCommands;
    const options: Obj = {};
    for (const k of ["cwd", "timeoutMs", "maxOutputChars"] as const) {
      if (t[k] !== undefined) {
        options[k] = t[k];
        delete t[k];
      }
    }
    if (t.allowUnsafeCwd === true) {
      options.allowUnsafeCwd = true;
      delete t.allowUnsafeCwd;
    }
    if (t.sandbox === "docker") {
      options.sandbox = "docker";
      delete t.sandbox;
    }
    const access = objOf(t.commandAccess);
    const capabilities = strings(access.capabilities);
    if (capabilities.length > 0 && Object.keys(access).length === 1) {
      options.commandAccess = capabilities;
      delete t.commandAccess;
    }
    if (Object.keys(options).length > 0) fields.terminalShellOptions = options;
    if (Object.keys(t).length > 0) tools.terminal = t;
    else delete tools.terminal;
  }
  keep(raw, "tools", tools);
}

/** `agentTools`: each entry back to the Lab's local / remote shape, or all of them generic. */
function agentToolEntries(v: AgentConfig["agentTools"]): Obj[] | undefined {
  const out: Obj[] = [];
  for (const entry of v ?? []) {
    const e: Obj = { ...entry };
    if (typeof e.remoteUrl === "string" && Object.keys(e).length === 2) {
      out.push({ kind: "remote", toolName: e.name, remoteUrl: e.remoteUrl });
      continue;
    }
    const agent = e.agent;
    const known = ["name", "description", "provider", "model", "tools", "maxIterations", "systemPrompt", "access"];
    if (!isObj(agent) || Object.keys(e).length !== 2 || Object.keys(agent).some((k) => !known.includes(k))) return undefined;
    out.push({ kind: "local", toolName: e.name, agent: { ...agent } });
  }
  return out;
}

/** The persona's seven fields back to the Lab, one for one; an older file's joined instructions are peeled out first. */
function personaFields(p: Obj): Obj {
  const q = parseCortexPersona(peelLegacyInstructions(p)) ?? { enabled: true };
  return {
    enabled: true,
    name: q.name ?? "",
    role: q.role ?? "",
    background: q.background ?? "",
    instructions: q.instructions ?? "",
    tone: q.tone ?? "",
    traits: q.traits ?? [],
    responseStyle: q.responseStyle ?? "",
  };
}

/**
 * The Lab builder fields for `config`.
 *
 * @param config - A decoded AgentConfig (from an agent file).
 * @param savedMcp - Cortex's saved MCP servers; a file server attaches to the one with its name.
 */
export function agentConfigToCortexFields(config: AgentConfig, savedMcp: readonly SavedMcpServerRef[] = []): CortexLabFields {
  const fields: Obj = {};
  const raw: Obj = {};
  const rest: Obj = { ...config };
  const mapped = [
    "name", "provider", "model", "temperature", "maxTokens", "numCtx", "thinking", "systemPrompt", "reasoning",
    "features", "execution", "tools", "memory", "metaTools", "skills", "agentTools", "dynamicSubAgents",
    "verificationStep", "taskContext", "documents", "modelRouting", "budget", "grounding", "fabricationGuard",
    "durableRuns", "userInteraction", "outputSchema", "outputSchemaOptions", "guardrails", "persona",
    "observability", "logging", "fallbacks", "mcpServers", "approvalPolicy",
  ];
  for (const k of mapped) delete rest[k];

  // ── Model ─────────────────────────────────────────────────────────────
  fields.agentName = config.name;
  fields.provider = config.provider;
  fields.model = config.model ?? "";
  if (config.temperature !== undefined) fields.temperature = config.temperature;
  fields.maxTokens = config.maxTokens ?? 0;
  fields.numCtx = config.numCtx ?? 0;
  if (typeof config.thinking === "boolean") fields.thinking = config.thinking;
  else if (config.thinking !== undefined) raw.thinking = config.thinking;
  fields.systemPrompt = config.systemPrompt ?? "";

  // ── Reasoning ─────────────────────────────────────────────────────────
  const reasoning = objOf(config.reasoning);
  fields.strategy = typeof reasoning.defaultStrategy === "string" ? reasoning.defaultStrategy : "reactive";
  delete reasoning.defaultStrategy;
  fields.strategySwitching = reasoning.enableStrategySwitching === true;
  if (reasoning.enableStrategySwitching === true) delete reasoning.enableStrategySwitching;
  fields.auditRationale = reasoning.auditRationale === true;
  if (reasoning.auditRationale === true) delete reasoning.auditRationale;
  const synthesis = typeof reasoning.synthesis === "string" ? SYNTHESIS_TO_CORTEX[reasoning.synthesis] : undefined;
  fields.contextSynthesis = synthesis ?? "none";
  if (synthesis) delete reasoning.synthesis;
  fields.harness = isObj(reasoning.harness) ? reasoning.harness : "";
  delete reasoning.harness;
  keep(raw, "reasoning", reasoning);

  // ── Feature flags ─────────────────────────────────────────────────────
  // `reasoning` and `killSwitch` are always on in Cortex builds; the forward mapping re-adds them.
  const features = objOf(config.features);
  if (features.reasoning === true) delete features.reasoning;
  if (features.killSwitch === true) delete features.killSwitch;
  fields.healthCheck = features.healthCheck === true;
  if (features.healthCheck === true) delete features.healthCheck;
  fields.runtimeVerification = features.verification === true;
  if (features.verification === true) delete features.verification;

  // ── Execution ─────────────────────────────────────────────────────────
  const execution = objOf(config.execution);
  fields.maxIterations = typeof execution.maxIterations === "number" ? execution.maxIterations : 0;
  fields.minIterations = typeof execution.minIterations === "number" ? execution.minIterations : 0;
  fields.timeout = typeof execution.timeoutMs === "number" ? execution.timeoutMs : 0;
  delete execution.maxIterations;
  delete execution.minIterations;
  delete execution.timeoutMs;
  const retry = objOf(execution.retryPolicy);
  if (typeof retry.maxRetries === "number" && retry.maxRetries > 0) {
    fields.retryPolicy = { enabled: true, maxRetries: retry.maxRetries, backoffMs: typeof retry.backoffMs === "number" ? retry.backoffMs : 1000 };
    delete execution.retryPolicy;
  } else fields.retryPolicy = { enabled: false, maxRetries: 3, backoffMs: 1000 };
  keep(raw, "execution", execution);

  // ── Meta tools, sub-agents (their names leave the tool pick) ──────────
  const exclude = new Set<string>();
  const meta = config.metaTools;
  if (isObj(meta)) {
    const m: Obj = { ...meta };
    const out: Obj = { enabled: true };
    for (const k of [...META_TOOL_KEYS, "harnessSkill"] as const) {
      out[k] = m[k] === true;
      delete m[k];
    }
    for (const k of META_TOOL_KEYS) if (out[k] === true) exclude.add(k);
    if (isObj(m.todoGuidance)) {
      out.todoGuidance = m.todoGuidance;
      delete m.todoGuidance;
    }
    fields.metaTools = out;
    keep(raw, "metaTools", m);
  } else {
    fields.metaTools = { enabled: false, brief: false, find: false, pulse: false, recall: false, harnessSkill: false, todo: false };
    if (meta === false) raw.metaTools = false;
  }

  const agentTools = agentToolEntries(config.agentTools);
  if (agentTools) {
    fields.agentTools = agentTools;
    for (const t of agentTools) if (typeof t.toolName === "string") exclude.add(t.toolName);
  } else {
    fields.agentTools = [];
    if (config.agentTools !== undefined) raw.agentTools = config.agentTools;
  }
  const dyn = objOf(config.dynamicSubAgents);
  if (config.dynamicSubAgents !== undefined) {
    exclude.add("spawn-agent");
    exclude.add("spawn-agents");
    exclude.add("manage-agents");
    fields.dynamicSubAgents = {
      enabled: true,
      maxIterations: typeof dyn.maxIterations === "number" ? dyn.maxIterations : 0,
      ...(typeof dyn.maxRecursionDepth === "number" ? { maxRecursionDepth: dyn.maxRecursionDepth } : {}),
      ...parseSubAgentPolicy(dyn),
    };
    delete dyn.maxIterations;
    delete dyn.maxRecursionDepth;
    delete dyn.model;
    delete dyn.allowedModels;
    delete dyn.charter;
    delete dyn.tools;
    keep(raw, "dynamicSubAgents", dyn);
  } else fields.dynamicSubAgents = { enabled: false, maxIterations: 8 };

  toolFields(config, fields, raw, exclude);

  // ── Memory ────────────────────────────────────────────────────────────
  const memory = objOf(config.memory);
  const tier = memory.tier;
  delete memory.tier;
  const on = tier === "standard" || tier === "enhanced" || features.memory === true;
  fields.memory = { working: on, episodic: tier === "enhanced", semantic: false };
  if (tier !== undefined && tier !== "standard" && tier !== "enhanced") memory.tier = tier;
  delete features.memory;
  keep(raw, "memory", memory);
  keep(raw, "features", features);

  // ── Skills, context, documents ────────────────────────────────────────
  const skills = objOf(config.skills);
  fields.skills = {
    paths: strings(skills.paths),
    ...(strings(skills.activate).length > 0 ? { activate: strings(skills.activate) } : {}),
    ...(skills.global === true ? { global: true } : {}),
    ...(skills.workspace === false ? { workspace: false } : {}),
  };
  delete skills.paths;
  delete skills.activate;
  if (skills.global === true) delete skills.global;
  if (skills.workspace === false) delete skills.workspace;
  keep(raw, "skills", skills);

  const vs = objOf(config.verificationStep);
  fields.verificationStep = vs.mode === "reflect" && Object.keys(vs).length === 1 ? "reflect" : "none";
  if (config.verificationStep !== undefined && fields.verificationStep === "none") raw.verificationStep = config.verificationStep;

  fields.taskContext = { ...(config.taskContext ?? {}) };
  fields.documents = config.documents ? [...config.documents] : "";

  // ── Routing, budget, grounding, guards ────────────────────────────────
  const routing = objOf(config.modelRouting);
  fields.modelRouting = config.modelRouting === undefined
    ? { enabled: false }
    : {
        enabled: true,
        ...(typeof routing.minTier === "string" ? { minTier: routing.minTier } : {}),
        ...(isObj(routing.tierModels) ? { tierModels: routing.tierModels } : {}),
      };
  delete routing.minTier;
  delete routing.tierModels;
  keep(raw, "modelRouting", routing);

  const budget = objOf(config.budget);
  fields.budget = {
    tokenLimit: typeof budget.tokenLimit === "number" ? budget.tokenLimit : 0,
    costLimit: typeof budget.costLimit === "number" ? budget.costLimit : 0,
  };
  delete budget.tokenLimit;
  delete budget.costLimit;
  keep(raw, "budget", budget);

  const grounding = objOf(config.grounding);
  const gMode = grounding.mode;
  if (gMode === "warn" || gMode === "block") {
    fields.grounding = { mode: gMode };
    delete grounding.mode;
  } else fields.grounding = { mode: "off" };
  keep(raw, "grounding", grounding);

  fields.fabricationGuard = { mode: config.fabricationGuard ?? "default" };

  const guard = objOf(config.guardrails);
  if (config.guardrails !== undefined) {
    fields.guardrails = {
      enabled: true,
      injection: guard.injection !== false,
      pii: guard.pii !== false,
      toxicity: guard.toxicity !== false,
      customBlocklist: strings(guard.customBlocklist),
    };
    for (const k of ["injection", "pii", "toxicity", "customBlocklist"]) delete guard[k];
    keep(raw, "guardrails", guard);
  } else fields.guardrails = { enabled: false };

  const persona = objOf(config.persona);
  if (config.persona !== undefined) {
    fields.persona = personaFields(persona);
    for (const k of ["name", "role", "background", "instructions", "tone", "traits", "responseStyle"]) delete persona[k];
    keep(raw, "persona", persona);
  } else fields.persona = { enabled: false };

  // ── Durable runs, questions, structured output ────────────────────────
  const durable = objOf(config.durableRuns);
  fields.durableRuns = { enabled: config.durableRuns !== undefined };
  delete durable.enabled;
  keep(raw, "durableRuns", durable);
  // With durable runs Cortex turns the question rail on itself; anything else is kept as is.
  if (!(config.durableRuns !== undefined && config.userInteraction === true) && config.userInteraction !== undefined) {
    raw.userInteraction = config.userInteraction;
  }

  fields.outputSchema = config.outputSchema ?? "";
  const osOptions = objOf(config.outputSchemaOptions);
  fields.outputSchemaOnParseFail = osOptions.onParseFail === "throw" ? "throw" : "degrade";
  if (osOptions.onParseFail === "throw") delete osOptions.onParseFail;
  keep(raw, "outputSchemaOptions", osOptions);

  // ── Observability ─────────────────────────────────────────────────────
  const obs = objOf(config.observability);
  if (typeof obs.verbosity === "string" && VERBOSITY.has(obs.verbosity)) {
    fields.observabilityVerbosity = obs.verbosity;
    delete obs.verbosity;
    if (obs.live === true) delete obs.live;
    // The forward mapping writes Cortex's own agent log file with the verbosity; the file's path is this host's.
  } else {
    fields.observabilityVerbosity = "off";
    if (config.logging !== undefined) raw.logging = config.logging;
  }
  if (typeof obs.checklist === "boolean") {
    fields.observability = { checklist: obs.checklist };
    delete obs.checklist;
  }
  keep(raw, "observability", obs);

  const fallbacks = objOf(config.fallbacks);
  const fbProviders = strings(fallbacks.providers);
  if (fbProviders.length > 0) {
    fields.fallbacks = { enabled: true, providers: fbProviders, errorThreshold: typeof fallbacks.errorThreshold === "number" ? fallbacks.errorThreshold : 3 };
    delete fallbacks.providers;
    delete fallbacks.errorThreshold;
  } else fields.fallbacks = { enabled: false, providers: [], errorThreshold: 3 };
  keep(raw, "fallbacks", fallbacks);

  // ── MCP servers: attach saved servers by name ─────────────────────────
  const unmatched: string[] = [];
  const ids: string[] = [];
  for (const server of config.mcpServers ?? []) {
    const saved = savedMcp.find((s) => s.name === server.name);
    if (saved) ids.push(saved.id);
    else unmatched.push(server.name);
  }
  fields.mcpServerIds = ids;

  // ── Approvals ─────────────────────────────────────────────────────────
  // A rule-less policy is Cortex's "ask before risky tools" default; no policy is that switch off.
  const policy = objOf(config.approvalPolicy);
  const gatedTools = strings(policy.tools);
  const commands = strings(policy.commands);
  fields.askBeforeRiskyTools = config.approvalPolicy !== undefined;
  if (gatedTools.length > 0 || commands.length > 0) {
    fields.approvalPolicy = { mode: policy.mode === "block" ? "block" : "detach", tools: gatedTools, commands };
  }
  for (const k of ["mode", "tools", "commands"]) delete policy[k];
  keep(raw, "approvalPolicy", policy);

  fields.rawConfig = { ...rest, ...raw };
  return { fields, unmatchedMcpServers: unmatched };
}
