/**
 * Resolved-run-config snapshot + run-origin resolution.
 *
 * Owns: the `{ mechanisms, disclosure, builder, env, skills? }` document stamped on
 * `AgentStarted.config` (and therefore `run-started.config` in the trace) and
 * the {@link resolveRunOrigin} rule behind `AgentStarted.origin`.
 *
 * Measurement only: nothing here is read back by the harness. The shape is the
 * base of the future MechanismRegistry — `mechanisms` is `{ id: state }`.
 *
 * Invariants:
 *  - Deterministic: fixed key order, sorted env keys, sorted tool names.
 *  - Secret-free: no prompts, no API/signing keys, no env values for keys that
 *    look secret, no path or free-text env values (only booleans/numbers), no
 *    `taskContext`/`environmentContext` values. Tool lists are
 *    names/counts only. Directory paths appear only for the additional roots
 *    a developer granted (`builder.tools.additionalRoots`).
 *  - Size-bounded: lists are capped; the whole document is capped at
 *    {@link RUN_CONFIG_MAX_CHARS} (over ⇒ `builder` tool-name lists dropped,
 *    `truncated: true`).
 */
import { isRunOrigin, type RunOrigin, type Task } from "@reactive-agents/core";
import type { CalibrationResolution } from "./execute-calibration-record.js";
import {
  actOrAnswerIsDefault,
  DEFAULT_REPETITION_BACKSTOP_FRACTION,
  llmRecoveryBudgetOf,
  resolveActOrAnswer,
  resolveFabricationGuardMode,
  resolveHarnessConfig,
  resolveHorizonProfile,
  stallThresholdInForce,
  type ActOrAnswerCalibration,
  type ResolvedHarness,
} from "@reactive-agents/reasoning";
import { resolveControllerConfig } from "@reactive-agents/reactive-intelligence";
import type { ReactiveAgentsConfig } from "../types.js";
import { disclosureFloor } from "./run-envelope-config.js";
import { disclosureHarness, resolveDisclosure, type ResolvedDisclosure } from "./tool-disclosure.js";
import { leanModeVerifier } from "../lean-verifier.js";
import { ORIGIN_CONTEXT_KEY, TOOL_POSTURE_CONTEXT_KEY, type ToolPosture } from "../chat/todo-seed.js";
import { APPROVAL_POSTURES } from "@reactive-agents/tools";
import type { RunSkillsRecord } from "./bootstrap/skill-resolve.js";

export const RUN_CONFIG_MAX_CHARS = 8 * 1024;
const LIST_CAP = 50;

const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL/i;
/** Values recorded verbatim: booleans and numbers. Anything else (paths, free text) records `<set>`. */
const FLAG_ENV_VALUE = /^(?:true|false|on|off|yes|no|-?\d+(?:\.\d+)?)$/i;

export type RunConfigSnapshot = {
  readonly mechanisms: Readonly<Record<string, unknown>>;
  readonly disclosure: ResolvedDisclosure;
  readonly builder: Readonly<Record<string, unknown>>;
  readonly env: Readonly<Record<string, string>>;
  /**
   * What skills the run saw (`engine/bootstrap/skill-resolve.ts`); present only
   * when `.withSkills()` is configured, so default runs carry no `skills` key.
   * `catalog` is capped at 50 entries; `catalogTotal` is set when capped.
   */
  readonly skills?: RunSkillsRecord & { readonly catalogTotal?: number };
  /**
   * The calibration the run resolved: per-field value and source, probe version
   * and tiers (`execute-calibration-record.ts`). `builder.calibration` stays the
   * requested mode string.
   */
  readonly calibration?: CalibrationResolution;
  readonly truncated?: true;
};

/**
 * `RA_*` env vars that are set (non-empty), sorted. A secret-looking name records
 * `<redacted>`; a boolean or number value records trimmed; any other value
 * (a path, free text) records `<set>`, so traces never carry home directories.
 * Same rule as the benchmarks provenance `raEnvFlags`.
 */
export function readRaEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(env).sort()) {
    if (!name.startsWith("RA_")) continue;
    const v = env[name]?.trim();
    if (v === undefined || v === "") continue;
    out[name] = SECRET_ENV_NAME.test(name) ? "<redacted>" : FLAG_ENV_VALUE.test(v) ? v : "<set>";
  }
  return out;
}

const names = (xs: readonly string[] | undefined): readonly string[] | undefined =>
  xs === undefined ? undefined : [...xs].sort().slice(0, LIST_CAP);

const capSkills = (s: RunSkillsRecord): NonNullable<RunConfigSnapshot["skills"]> =>
  s.catalog.length <= LIST_CAP
    ? s
    : { ...s, catalog: s.catalog.slice(0, LIST_CAP), catalogTotal: s.catalog.length };

const defined = (o: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/**
 * The `controller` object of `.withReactiveIntelligence()` options. The runtime
 * config types those options as `unknown`; anything that is not an object reads
 * as unset, which resolves to the controller defaults.
 */
function riControllerOption(options: unknown): Parameters<typeof resolveControllerConfig>[0] {
  if (typeof options !== "object" || options === null || !("controller" in options)) return undefined;
  const controller = options.controller;
  return typeof controller === "object" && controller !== null ? controller : undefined;
}

/**
 * Detect the lean harness. The flag is not carried on `ReactiveAgentsConfig`;
 * `withLeanHarness()` installs the shared {@link leanModeVerifier}, so its
 * identity is the marker.
 */
export function isLeanHarness(config: ReactiveAgentsConfig): boolean {
  return config.verifier === leanModeVerifier;
}

/**
 * The opted-in model escalation policy as recorded on `mechanisms.modelEscalation`,
 * or undefined when it is not configured or inert (blank target model). Only the
 * fields the caller set are recorded next to `enabled` and `model`.
 */
function modelEscalationRecord(config: ReactiveAgentsConfig): Record<string, unknown> | undefined {
  const esc = config.reasoningOptions?.modelEscalation;
  const model = esc?.model.trim();
  if (esc === undefined || model === undefined || model.length === 0) return undefined;
  return defined({
    enabled: true,
    model,
    maxEscalations: esc.maxEscalations,
    entropyThreshold: esc.entropyThreshold,
    stallIterations: esc.stallIterations,
    emptyArgsTurns: esc.emptyArgsTurns,
  });
}

/**
 * Build the resolved-config snapshot for one run. Pure apart from reading
 * `process.env` through `readRaEnv`/`resolveHarnessConfig`.
 */
export function buildRunConfigSnapshot(args: {
  readonly config: ReactiveAgentsConfig;
  readonly provider: string;
  readonly model: string;
  readonly lean: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly skills?: RunSkillsRecord;
  /**
   * The run's resolved calibration (`resolveCalibration`), the same value the
   * kernel receives, so `actOrAnswer: "auto"` records the mode the run uses.
   */
  readonly calibration?: { readonly actOrAnswer?: ActOrAnswerCalibration };
  /** Per-field record of the resolved calibration (value + source), stamped as `config.calibration`. */
  readonly calibrationResolution?: CalibrationResolution;
  /** `.withTools({ workspaceContext: true })` is on (`engine/workspace-context.ts`). Presence only, never the contents. */
  readonly workspaceContext?: boolean;
  /**
   * The run's additional roots (`.withTools({ additionalRoots })`, as bound in
   * the tools run slot), recorded as `builder.tools.additionalRoots` so a trace
   * reader sees the run's file and shell scope. Kept when the snapshot is
   * truncated.
   */
  readonly additionalRoots?: ReadonlyArray<{ readonly path: string; readonly access: string }>;
  /** Tool posture the run was started with ({@link readToolPosture}); stamped as `builder.toolPosture`, absent => no key. */
  readonly toolPosture?: ToolPosture;
}): RunConfigSnapshot {
  const { config, provider, model, lean } = args;
  const harness = resolveHarnessConfig(disclosureHarness(config), disclosureFloor(config));
  // Same inputs as the kernel's run-start resolve (reasoning `resolveRunStartHarness`):
  // the resolved calibration and `config.provider` (the kernel's `providerName`).
  // The 4th arg marks a never-configured OFF as "default-off" (vs "explicit").
  const actOrAnswer = resolveActOrAnswer(
    harness.actOrAnswer,
    args.calibration,
    String(config.provider ?? ""),
    actOrAnswerIsDefault(disclosureHarness(config)),
  );
  const disclosure = resolveDisclosure(config, harness, args.env ?? process.env);
  const additionalRoots =
    args.additionalRoots === undefined || args.additionalRoots.length === 0
      ? undefined
      : args.additionalRoots.slice(0, LIST_CAP).map((r) => ({ path: r.path, access: r.access }));
  // Resolved harness mechanisms (explicit config > env > tier default > default).
  // `satisfies` makes a new `ResolvedHarness` key a compile error until it is
  // recorded here; tests/run-config-harness-drift.test.ts pins the same at runtime.
  const harnessMechanisms = {
    lazyDisclosure: harness.lazyDisclosure,
    toolDiscovery: harness.toolDiscovery,
    toolIndex: harness.toolIndex,
    toolIndexMaxEntries: harness.toolIndexMaxEntries,
    disclosureMode: harness.disclosureMode,
    toolSchemaBudget: harness.toolSchemaBudget,
    verboseRules: harness.verboseRules,
    recencyBudgetChars: harness.recencyBudgetChars,
    toolResultBudgetChars: harness.toolResultBudgetChars,
    auditRationale: harness.auditRationale,
    treeOfThoughtExploreBudgetMs: harness.treeOfThoughtExploreBudgetMs,
    assemblyDebug: harness.assemblyDebug,
    // Presence only: the dump path itself stays out of the trace.
    promptDumpPathPrefix: harness.promptDumpPathPrefix !== undefined,
    numCtxPolicy: harness.numCtxPolicy,
    actOrAnswer: actOrAnswer.mode,
    actOrAnswerSource: actOrAnswer.source,
    inputCoverage: harness.inputCoverage === true,
    writeCoverage: harness.writeCoverage === true,
    actionGrounding: harness.actionGrounding === true,
    // Presence only: the command text stays out of the trace.
    verifyCommand: harness.verifyCommand !== undefined,
    stableToolList: harness.stableToolList === true,
    compactCallConstraints: harness.compactCallConstraints === true,
    budgetAnswerTurn: harness.budgetAnswerTurn === true,
    leanThinking: harness.leanThinking === true,
    computeOffload: harness.computeOffload === true,
    planToolCatalog: harness.planToolCatalog === true,
    planBudget: harness.planBudget === true,
    autoTick: harness.autoTick !== false,
    bookkeepingRefund: harness.bookkeepingRefund !== false,
    planRecon: harness.planRecon === true,
    wrapUpReserve: harness.wrapUpReserve === true,
    todoWrapUp: harness.todoWrapUp === true,
    parallelToolHint: harness.parallelToolHint ?? false,
    leanFinalTurn: harness.leanFinalTurn === true,
    resourceMeter: harness.resourceMeter === true,
    observationMasking: harness.observationMasking ?? false,
    finalTurnThinking: harness.finalTurnThinking ?? "off",
    fullToolSchemaFill: harness.fullToolSchemaFill ?? false,
    inputPrefetch: harness.inputPrefetch === true,
    recallFromStart: harness.recallFromStart === true,
    llmRecoveryBudget: llmRecoveryBudgetOf(harness),
    repetitionBackstop: harness.repetitionBackstop ?? { iterationFraction: DEFAULT_REPETITION_BACKSTOP_FRACTION },
    // The act-time guards switched off, and configured ids that name no guard.
    disabledGuards: harness.disabledGuards ?? [],
    ignoredGuardIds: harness.ignoredGuardIds ?? [],
  } satisfies { readonly [K in keyof ResolvedHarness]-?: unknown } & { readonly actOrAnswerSource: unknown };
  // The reactive controller's decisions, resolved by the same rule the RI layer
  // composes the controller with. Off when reactive intelligence is off.
  const controller = config.enableReactiveIntelligence === true
    ? resolveControllerConfig(riControllerOption(config.reactiveIntelligenceOptions))
    : undefined;
  const mechanisms = defined({
    leanHarness: lean,
    longHorizon: config.horizonProfile === "long",
    adaptiveHarness: config.adaptiveHarness === true,
    strategySwitching: config.strategySwitching?.enabled === true,
    reactiveIntelligence: config.enableReactiveIntelligence === true,
    // Present only with reactive intelligence on: `composed` says whether a
    // controller layer runs; the flags name the decisions it may fire.
    reactiveController: controller,
    memory: config.enableMemory === true,
    experienceLearning: config.enableExperienceLearning === true,
    memoryConsolidation: config.enableMemoryConsolidation === true,
    selfImprovement: config.enableSelfImprovement === true,
    guardrails: config.enableGuardrails,
    verification: config.enableVerification,
    costTracking: config.enableCostTracking,
    audit: config.enableAudit,
    killSwitch: config.enableKillSwitch === true,
    behavioralContracts: config.enableBehavioralContracts === true,
    durableRuns: config.durableRuns !== undefined,
    approvalPolicy: config.approvalPolicy?.mode ?? false,
    grounding: config.grounding?.mode ?? false,
    fabricationGuard: resolveFabricationGuardMode(config.fabricationGuard, args.env),
    stallPolicy: config.stallPolicy !== undefined,
    stallThreshold: stallThresholdInForce(
      config.stallPolicy,
      controller?.composed === true,
      resolveHorizonProfile({ horizonProfile: config.horizonProfile, maxIterations: config.maxIterations }),
    ),
    customVerifier: config.verifier !== undefined && !lean,
    modelRouting: config.modelRouting !== undefined,
    modelEscalation: modelEscalationRecord(config),
    contract: config.taskContract !== undefined,
    workspaceContext: args.workspaceContext === true,
    ...harnessMechanisms,
  });
  const contract = config.taskContract;
  const metaOn = config.metaTools
    ? Object.entries(config.metaTools as Record<string, unknown>)
        .filter(([, v]) => v === true || (typeof v === "object" && v !== null))
        .map(([k]) => k)
    : undefined;
  const builder = defined({
    provider,
    model,
    toolPosture: args.toolPosture,
    strategy: config.defaultStrategy,
    maxIterations: config.maxIterations,
    minIterations: config.minIterations,
    executionTimeoutMs: config.executionTimeoutMs,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    numCtx: config.numCtx,
    // Ollama model residency (`.withProvider("ollama", { keepAlive })`); absent = provider default.
    ollamaKeepAlive: config.ollamaKeepAlive,
    thinking: config.thinking,
    calibration:
      config.calibration === undefined
        ? undefined
        : typeof config.calibration === "string"
          ? config.calibration
          : "custom",
    memoryTier: config.memoryTier,
    verificationOnReject: config.verificationOnReject,
    maxVerificationRetries: config.maxVerificationRetries,
    budgetLimits: config.budgetLimits,
    retryPolicy: config.retryPolicy,
    strategySwitching: config.strategySwitching,
    harness: config.reasoningOptions?.harness,
    requiredTools: config.requiredTools
      ? defined({
          count: config.requiredTools.tools?.length ?? 0,
          adaptive: config.requiredTools.adaptive,
          maxRetries: config.requiredTools.maxRetries,
        })
      : undefined,
    contract: contract
      ? {
          toolRequirements: contract.tools.length,
          required: contract.tools.filter((t) => t.kind === "required").length,
          forbidden: contract.tools.filter((t) => t.kind === "forbidden").length,
          fixtures: contract.fixtures?.length ?? 0,
        }
      : undefined,
    tools: defined({
      allowed: config.allowedTools?.length,
      forbidden: config.forbiddenTools?.length,
      focused: config.focusedTools?.length,
      builtins:
        config.builtins === undefined
          ? undefined
          : typeof config.builtins === "boolean"
            ? config.builtins
            : config.builtins.length,
      metaTools: names(metaOn),
      allowedNames: names(config.allowedTools),
      forbiddenNames: names(config.forbiddenTools),
      additionalRoots,
    }),
  });
  const env = readRaEnv(args.env);
  const skills = args.skills === undefined ? {} : { skills: capSkills(args.skills) };
  const resolvedCalibration = args.calibrationResolution === undefined ? {} : { calibration: args.calibrationResolution };
  const snap: RunConfigSnapshot = { mechanisms, disclosure, builder, env, ...skills, ...resolvedCalibration };
  if (JSON.stringify(snap).length <= RUN_CONFIG_MAX_CHARS) return snap;
  const { tools: _tools, harness: _harness, ...rest } = builder;
  // The file/shell scope survives truncation: it is the run's write scope.
  const slim = additionalRoots === undefined ? rest : { ...rest, tools: { additionalRoots } };
  return { mechanisms, disclosure, builder: slim, env, ...skills, ...resolvedCalibration, truncated: true };
}

export type { ToolPosture };

/** The six accepted postures: the canonical approval presets (one source, `@reactive-agents/tools`) plus `"explicit"`. */
const TOOL_POSTURES: readonly string[] = [...APPROVAL_POSTURES, "explicit"];

/**
 * Narrow an unknown value (task carrier or persisted store cell) to one of the
 * six {@link ToolPosture} values; anything else reads as unset.
 */
export function parseToolPosture(value: unknown): ToolPosture | undefined {
  return typeof value === "string" && TOOL_POSTURES.includes(value) ? (value as ToolPosture) : undefined;
}

/**
 * The run's tool posture from the task carrier. Anything but the six postures
 * (invalid string, non-string, absent) reads as unset.
 */
export function readToolPosture(task: Pick<Task, "metadata">): ToolPosture | undefined {
  const v = (task.metadata?.context as Record<string, unknown> | undefined)?.[TOOL_POSTURE_CONTEXT_KEY];
  return parseToolPosture(v);
}

export function resolveRunOrigin(task: Pick<Task, "metadata">): RunOrigin {
  const ctx = task.metadata?.context as Record<string, unknown> | undefined;
  const explicit = ctx?.[ORIGIN_CONTEXT_KEY];
  if (isRunOrigin(explicit)) return explicit;
  const rc = ctx?.["runContext"] as { depth?: number } | undefined;
  if (ctx?.["parentAgentId"] || (typeof rc?.depth === "number" && rc.depth > 0)) return "subagent";
  return "user";
}
