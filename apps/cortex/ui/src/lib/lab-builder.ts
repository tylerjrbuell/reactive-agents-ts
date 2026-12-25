/**
 * Lab Builder rules: the builder's config shape, the ad-hoc launch action menu,
 * Edit & Rerun prefill from a run snapshot, and loading a saved agent's config.
 */
import { normalizeVariables } from "./template/normalize-variables.js";
import { type AgentConfig, type CortexAgentToolConfig, type CortexDynamicSubAgents, defaultConfig, hydrateAgentConfig, personaFrom } from "./types/agent-config.js";
import { formatRelativeTime } from "@reactive-agents/ui-core";
import { approvalPolicyFrom, asksBeforeRiskyToolsFrom } from "./approval-policy.js";
import type { ToolPosture } from "./tool-posture.js";

/** The Builder's config: AgentConfig plus the builder-only blocks it always carries. */
export type BuilderAgentConfig = AgentConfig & {
  maxTokens: number;
  timeout: number;
  retryPolicy: { enabled: boolean; maxRetries: number; backoffMs: number };
  fallbacks: { enabled: boolean; providers: string[]; errorThreshold: number };
  metaTools: { enabled: boolean; brief: boolean; find: boolean; pulse: boolean; recall: boolean; harnessSkill: boolean };
  observabilityVerbosity: "off" | "minimal" | "normal" | "verbose";
  mcpServerIds: string[];
  agentTools: CortexAgentToolConfig[];
  dynamicSubAgents: CortexDynamicSubAgents;
};

/** Base config for Builder / forms: static defaults + Cortex Settings default provider, model and tool posture. */
export function builderDefaults(s: { defaultProvider: string; defaultModel: string; defaultToolPosture?: ToolPosture }): BuilderAgentConfig {
  const base = defaultConfig() as BuilderAgentConfig;
  return {
    ...base,
    provider: s.defaultProvider,
    model: s.defaultModel,
    ...(s.defaultToolPosture ? { toolPosture: s.defaultToolPosture } : {}),
  };
}

/** What the ad-hoc launch button does. */
export type BuilderAdHocAction = "run" | "save" | "save-run";

/** The ad-hoc action menu rows. */
export const BUILDER_ADHOC_ACTIONS: { id: BuilderAdHocAction; label: string; hint: string }[] = [
  { id: "run", label: "Run without saving", hint: "One-off run; nothing is stored under Saved agents." },
  { id: "save", label: "Save", hint: "Store the agent without starting a run." },
  { id: "save-run", label: "Save and run", hint: "Store the agent and start its first run." },
];

/** One row of the launch panel's config summary. */
export interface LaunchSummaryRow {
  readonly label: string;
  readonly value: string;
}

/**
 * The launch panel's summary of what will run (Bench `lab.html`): model,
 * strategy (its display name when known), tools selected (the host shell
 * counts) and the workspace folder.
 */
export function launchSummaryOf(
  config: Pick<AgentConfig, "provider" | "model" | "strategy" | "tools" | "terminalTools" | "workspace">,
  strategyLabel?: string,
): readonly LaunchSummaryRow[] {
  const tools = new Set(config.tools);
  if (config.terminalTools) tools.add("shell-execute");
  return [
    { label: "Model", value: [config.provider, config.model?.trim() || "default model"].filter(Boolean).join(" / ") },
    { label: "Strategy", value: strategyLabel?.trim() || config.strategy },
    { label: "Tools", value: tools.size === 0 ? "None" : String(tools.size) },
    { label: "Workspace", value: config.workspace?.trim() || "None" },
  ];
}

/** The example agent "Load example" puts in the Builder, over the current defaults. */
export function exampleBuilderConfig(defaults: BuilderAgentConfig): BuilderAgentConfig {
  return {
    ...defaults,
    agentName: "my-research-agent",
    systemPrompt: "You are a thorough research assistant. Always cite sources.",
    strategy: "plan-execute-reflect",
    tools: ["web-search", "file-write"],
    memory: { ...defaults.memory, working: true, episodic: true, semantic: false },
  };
}

/** The part of a server import (`POST /api/agent-config/import`) the Builder loads. */
export interface BuilderImportSource {
  /** `agent-spec` / `agent-config` fields come from the server's mapping; `cortex-lab` is the file's own builder config. */
  readonly format: "agent-spec" | "agent-config" | "cortex-lab";
  readonly fields: Record<string, unknown>;
}

/**
 * An imported agent file loaded into the Builder, nested blocks merged over the
 * defaults. Mapped fields (Agent Spec, plain AgentConfig) are in the stored shape
 * (`outputSchema`, `harness`, `documents` as JSON values), so they are hydrated
 * first; a Lab builder config (old envelope, panel export) loads as it always did.
 */
export function builderConfigFromImport(defaults: BuilderAgentConfig, imported: BuilderImportSource): BuilderAgentConfig {
  const source = imported.format === "cortex-lab" ? imported.fields : hydrateAgentConfig({ ...imported.fields });
  return builderConfigFromAgent(defaults, source as BuilderAgentConfig);
}

/** Inputs the ad-hoc primary button reads. */
export interface AdHocButtonState {
  readonly action: BuilderAdHocAction;
  readonly busy: boolean;
  readonly prompt: string;
  readonly name: string;
}

/** The ad-hoc primary button is disabled while busy or when its action lacks a prompt / name. */
export function adHocPrimaryDisabled(s: AdHocButtonState): boolean {
  if (s.busy) return true;
  switch (s.action) {
    case "run":
      return !s.prompt.trim();
    case "save":
      return !s.name.trim();
    case "save-run":
      return !s.name.trim() || !s.prompt.trim();
    default:
      return true;
  }
}

/** Tooltip on the Save and run button when the task is empty. */
export function adHocPrimaryTitle(s: AdHocButtonState): string | undefined {
  if (s.action !== "save-run") return undefined;
  if (!s.prompt.trim()) return "Add a task: it is stored on the agent and used for the first run.";
  return undefined;
}

/** Friendly schedule presets → cron expressions. */
export const SCHEDULE_PRESETS = [
  { label: "Every minute",    cron: "* * * * *"    },
  { label: "Every 5 minutes", cron: "*/5 * * * *"  },
  { label: "Every 15 minutes",cron: "*/15 * * * *" },
  { label: "Every hour",      cron: "0 * * * *"    },
  { label: "Every day 9am",   cron: "0 9 * * *"    },
  { label: "Every Mon 9am",   cron: "0 9 * * MON"  },
  { label: "Every weekday 9am",cron:"0 9 * * 1-5"  },
  { label: "First of month",  cron: "0 9 1 * *"    },
];

/**
 * Builder config prefilled from a run's launch snapshot, merged OVER the current config.
 *
 * The snapshot is the server's `LaunchParams`, the same blob a saved agent or a chat session
 * stores, so it goes through `hydrateAgentConfig`: the one inverse of `cortexRunsPostBody` (it
 * turns the stored object forms of outputSchema/harness/documents back into panel text, the
 * server gate shape back into the approval policy, and so on). Only keys the snapshot actually
 * holds are taken, so a snapshot that predates a field keeps that field's current value.
 */
export function prefillFromSnapshot(current: BuilderAgentConfig, snapshot: Record<string, unknown>): BuilderAgentConfig {
  const hydrated: Record<string, unknown> = Object.fromEntries(Object.entries(hydrateAgentConfig(snapshot)));
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(snapshot)) {
    if (snapshot[key] === undefined || snapshot[key] === null) continue;
    if (key === "prompt" || (key in hydrated && !SNAPSHOT_ONLY_KEYS.has(key))) patch[key] = hydrated[key];
  }
  // The gate may be held under either shape (or both); the hydrated form reads both.
  if (snapshot.approvalPolicy !== undefined || snapshot.durableRuns !== undefined) {
    patch.approvalPolicy = hydrated.approvalPolicy;
  }
  return { ...current, ...patch } as BuilderAgentConfig;
}

/** Snapshot keys that describe the run, not the builder form: values for template variables. */
const SNAPSHOT_ONLY_KEYS: ReadonlySet<string> = new Set(["variableValues"]);

/** A saved agent's config loaded into the Builder: nested blocks merged over the defaults. */
export function builderConfigFromAgent(defaults: BuilderAgentConfig, sourceConfig: BuilderAgentConfig): BuilderAgentConfig {
  return {
    ...defaults,
    ...sourceConfig,
    memory: { ...defaults.memory, ...sourceConfig.memory },
    guardrails: { ...defaults.guardrails, ...sourceConfig.guardrails },
    persona: personaFrom({ ...defaults.persona, ...sourceConfig.persona }),
    retryPolicy: { ...defaults.retryPolicy, ...sourceConfig.retryPolicy },
    metaTools: { ...defaults.metaTools, ...sourceConfig.metaTools },
    fallbacks: {
      ...defaults.fallbacks,
      ...sourceConfig.fallbacks,
      providers: [...(sourceConfig.fallbacks?.providers ?? defaults.fallbacks.providers)],
    },
    mcpServerIds: [...(sourceConfig.mcpServerIds ?? defaults.mcpServerIds)],
    agentTools: [...(sourceConfig.agentTools ?? defaults.agentTools)],
    dynamicSubAgents: {
      ...defaults.dynamicSubAgents,
      ...sourceConfig.dynamicSubAgents,
    },
    taskContext: { ...defaults.taskContext, ...(sourceConfig.taskContext ?? {}) },
    variables: normalizeVariables(sourceConfig.variables),
    healthCheck: sourceConfig.healthCheck ?? defaults.healthCheck,
    // Stored configs carry the approval gate in the server shape (or the old durableRuns one).
    durableRuns: { enabled: sourceConfig.durableRuns?.enabled !== false },
    approvalPolicy: approvalPolicyFrom(sourceConfig as unknown as Record<string, unknown>),
    askBeforeRiskyTools: asksBeforeRiskyToolsFrom(sourceConfig as unknown as Record<string, unknown>),
    skills: {
      paths: [...(sourceConfig.skills?.paths ?? defaults.skills.paths)],
      ...(sourceConfig.skills?.activate?.length
        ? { activate: [...sourceConfig.skills.activate] }
        : {}),
      ...(sourceConfig.skills?.global === true ? { global: true } : {}),
      ...(sourceConfig.skills?.workspace === false ? { workspace: false as const } : {}),
    },
  };
}

/** "never", or ui-core `formatRelativeTime` ("just now", "5 minutes ago", "2 hours ago"). */
export function relativeTime(ts?: number, now: number = Date.now()): string {
  return ts ? formatRelativeTime(ts, now) : "never";
}
