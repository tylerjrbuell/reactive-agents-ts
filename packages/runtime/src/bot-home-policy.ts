/**
 * bot-home-policy.ts — Declarative BotHome manifest schema and deterministic
 * policy compiler (Train 4 Slice 1).
 *
 * Compiles a validated BotHome autonomy manifest directly into the shipped
 * fail-closed runtime policy boundary (`PolicyOptions`, `RuntimeToolPolicyOptions`,
 * `ToolPolicyRule`, `BudgetLimits`) without introducing a second policy engine.
 */
import { Data, Effect, ParseResult, Schema } from "effect";
import { DEFAULT_BUDGET_LIMITS, type BudgetLimits } from "@reactive-agents/cost";
import type {
  ToolPolicyAction,
  ToolPolicyRule,
  ToolPolicyScope,
} from "@reactive-agents/tools";
import type {
  PolicyOptions,
  RuntimeToolPolicyOptions,
  ToolPolicyCostOptions,
  ToolPolicyIdentityOptions,
} from "./runtime-policy-layer.js";
import { emitBotFact } from "./services/bot-fact-emitter.js";

/** Current supported BotHome manifest schema version. */
export const BOT_HOME_SCHEMA_VERSION = 1 as const;

/** Structured failure reasons emitted by {@link BotHomePolicyCompileError}. */
export type BotHomePolicyCompileErrorReason =
  | "invalid-manifest"
  | "invalid-rule"
  | "conflicting-rules"
  | "invalid-budget"
  | "invalid-triage-config";

/**
 * Typed fail-closed error returned by {@link compileBotHomePolicy} when a
 * BotHome manifest fails schema decoding, rule conflict checks, budget
 * validation, or opt-in triage model validation.
 */
export class BotHomePolicyCompileError extends Data.TaggedError(
  "BotHomePolicyCompileError",
)<{
  readonly reason: BotHomePolicyCompileErrorReason;
  readonly message: string;
  readonly cause?: unknown;
}> {}

// ─── Schemas ───

/** Effect Schema for per-tool policy actions matching {@link ToolPolicyAction}. */
export const BotHomeToolActionSchema = Schema.Literal(
  "allow",
  "deny",
  "require-approval",
);
/** Per-tool policy action (`"allow" | "deny" | "require-approval"`). */
export type BotHomeToolAction = typeof BotHomeToolActionSchema.Type;

/** Effect Schema for tool budget scopes matching {@link ToolPolicyScope}. */
export const BotHomeToolScopeSchema = Schema.Literal(
  "session",
  "agent",
  "global",
);
/** Tool budget accounting scope (`"session" | "agent" | "global"`). */
export type BotHomeToolScope = typeof BotHomeToolScopeSchema.Type;

/** Effect Schema for a detailed per-tool policy and budget rule. */
export const BotHomeToolRuleSchema = Schema.Struct({
  action: BotHomeToolActionSchema,
  reason: Schema.optional(Schema.String),
  maxCalls: Schema.optional(Schema.Number),
  maxCost: Schema.optional(Schema.Number),
  costPerCall: Schema.optional(Schema.Number),
  scope: Schema.optional(BotHomeToolScopeSchema),
});
/** Detailed per-tool policy and budget rule in a BotHome manifest. */
export type BotHomeToolRule = typeof BotHomeToolRuleSchema.Type;

/** Effect Schema for shorthand and detailed per-tool rules. */
export const BotHomeToolRulesSchema = Schema.Struct({
  allow: Schema.optional(Schema.Array(Schema.String)),
  deny: Schema.optional(Schema.Array(Schema.String)),
  requireApproval: Schema.optional(Schema.Array(Schema.String)),
  rules: Schema.optional(
    Schema.Record({ key: Schema.String, value: BotHomeToolRuleSchema }),
  ),
});
/** Per-tool rules section of a BotHome autonomy manifest. */
export type BotHomeToolRules = typeof BotHomeToolRulesSchema.Type;

/** Effect Schema for partial cost budget limits compiled into {@link BudgetLimits}. */
export const BotHomeBudgetLimitsSchema = Schema.Struct({
  perRequest: Schema.optional(Schema.Number),
  perSession: Schema.optional(Schema.Number),
  daily: Schema.optional(Schema.Number),
  monthly: Schema.optional(Schema.Number),
});
/** Partial cost budget limits in a BotHome manifest. */
export type BotHomeBudgetLimits = typeof BotHomeBudgetLimitsSchema.Type;

/** Effect Schema for runtime `CostService` budget enforcement settings. */
export const BotHomeCostBudgetSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  defaultEstimatedCost: Schema.optional(Schema.Number),
  limits: Schema.optional(BotHomeBudgetLimitsSchema),
});
/** Cost budget section of a BotHome autonomy manifest. */
export type BotHomeCostBudget = typeof BotHomeCostBudgetSchema.Type;

/** Effect Schema for default per-tool budget fields inherited by non-deny rules. */
export const BotHomeToolDefaultsSchema = Schema.Struct({
  maxCalls: Schema.optional(Schema.Number),
  maxCost: Schema.optional(Schema.Number),
  costPerCall: Schema.optional(Schema.Number),
  scope: Schema.optional(BotHomeToolScopeSchema),
});
/** Default per-tool budget fields inherited by non-deny rules. */
export type BotHomeToolDefaults = typeof BotHomeToolDefaultsSchema.Type;

/** Effect Schema for combined cost and per-tool default budgets. */
export const BotHomeBudgetsSchema = Schema.Struct({
  cost: Schema.optional(BotHomeCostBudgetSchema),
  toolDefaults: Schema.optional(BotHomeToolDefaultsSchema),
});
/** Budgets section of a BotHome autonomy manifest. */
export type BotHomeBudgets = typeof BotHomeBudgetsSchema.Type;

/** Effect Schema for BotHome quiet-hours scheduling configuration. */
export const BotHomeQuietHoursSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  start: Schema.String,
  end: Schema.String,
  timezone: Schema.optional(Schema.String),
  policy: Schema.optional(Schema.Literal("defer", "drop", "digest")),
});
/** Quiet-hours configuration in a BotHome manifest. */
export type BotHomeQuietHours = typeof BotHomeQuietHoursSchema.Type;

/** Effect Schema for BotHome wake / heartbeat policy configuration. */
export const BotHomeWakeSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  mode: Schema.optional(Schema.Literal("event-driven", "scheduled", "hybrid")),
  debounceMs: Schema.optional(Schema.Number),
  cooldownMs: Schema.optional(Schema.Number),
  maxConsecutiveSkips: Schema.optional(Schema.Number),
  silenceToken: Schema.optional(Schema.String),
});
/** Wake policy configuration in a BotHome manifest. */
export type BotHomeWake = typeof BotHomeWakeSchema.Type;

/** Effect Schema for BotHome principal identity and authorization mapping. */
export const BotHomeIdentitySchema = Schema.Struct({
  principalId: Schema.String,
  type: Schema.optional(
    Schema.Literal("primary", "worker", "orchestrator", "specialist"),
  ),
  role: Schema.optional(Schema.String),
  requireAuthorization: Schema.optional(Schema.Boolean),
  action: Schema.optional(
    Schema.Literal("read", "write", "execute", "delete", "admin"),
  ),
  resourcePrefix: Schema.optional(Schema.String),
});
/** Principal identity configuration in a BotHome manifest. */
export type BotHomeIdentity = typeof BotHomeIdentitySchema.Type;

/** Effect Schema for a model reference (`workModel` or opt-in `triageModel`). */
export const BotHomeModelRefSchema = Schema.Struct({
  provider: Schema.optional(Schema.String),
  model: Schema.String,
});
/** Model reference in a BotHome manifest. */
export type BotHomeModelRef = typeof BotHomeModelRefSchema.Type;

/** Effect Schema for BotHome model routing configuration (triage is opt-in, default-off). */
export const BotHomeModelsSchema = Schema.Struct({
  workModel: Schema.optional(BotHomeModelRefSchema),
  triageModel: Schema.optional(BotHomeModelRefSchema),
  enableTriage: Schema.optional(Schema.Boolean),
});
/** Model routing configuration in a BotHome manifest. */
export type BotHomeModels = typeof BotHomeModelsSchema.Type;

/** Effect Schema for BotHome autonomy rules, budgets, quiet hours, and wake policy. */
export const BotHomeAutonomySchema = Schema.Struct({
  defaultAction: Schema.optional(Schema.Literal("allow", "deny")),
  defaultReason: Schema.optional(Schema.String),
  defaultScope: Schema.optional(BotHomeToolScopeSchema),
  timeoutMs: Schema.optional(Schema.Number),
  tools: Schema.optional(BotHomeToolRulesSchema),
  budgets: Schema.optional(BotHomeBudgetsSchema),
  quietHours: Schema.optional(BotHomeQuietHoursSchema),
  wake: Schema.optional(BotHomeWakeSchema),
});
/** Autonomy policy section of a BotHome manifest. */
export type BotHomeAutonomy = typeof BotHomeAutonomySchema.Type;

/** Effect Schema for a declarative BotHome manifest (v1). */
export const BotHomeManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(BOT_HOME_SCHEMA_VERSION),
  id: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  identity: Schema.optional(BotHomeIdentitySchema),
  autonomy: BotHomeAutonomySchema,
  models: Schema.optional(BotHomeModelsSchema),
});
/** Decoded BotHome manifest (v1). */
export type BotHomeManifest = typeof BotHomeManifestSchema.Type;

// ─── Compiler Options & Compiled Output Types ───

/** Options accepted by {@link compileBotHomePolicy}. */
export interface CompileBotHomePolicyOptions {
  /** Optional approval callback wired into `compiled.policy.tools.onApprove`. */
  readonly onApprove?: RuntimeToolPolicyOptions["onApprove"];
  /** Optional escalation callback wired into `compiled.policy.tools.onEscalate`. */
  readonly onEscalate?: RuntimeToolPolicyOptions["onEscalate"];
}

/** Compiled principal identity metadata produced by {@link compileBotHomePolicy}. */
export interface CompiledBotHomeIdentity {
  readonly principalId: string;
  readonly type: "primary" | "worker" | "orchestrator" | "specialist";
  readonly role?: string;
  readonly action: "read" | "write" | "execute" | "delete" | "admin";
  readonly resourcePrefix: string;
  readonly required: boolean;
}

/** Compiled cost enforcement configuration produced by {@link compileBotHomePolicy}. */
export interface CompiledBotHomeCost {
  readonly enabled: boolean;
  readonly defaultEstimatedCost: number;
  readonly budgetLimits?: BudgetLimits;
}

/** Compiled quiet-hours schedule produced by {@link compileBotHomePolicy}. */
export interface CompiledBotHomeQuietHours {
  readonly enabled: boolean;
  readonly start: string;
  readonly end: string;
  readonly timezone: string;
  readonly policy: "defer" | "drop" | "digest";
}

/** Compiled wake policy produced by {@link compileBotHomePolicy}. */
export interface CompiledBotHomeWake {
  readonly enabled: boolean;
  readonly mode: "event-driven" | "scheduled" | "hybrid";
  readonly debounceMs: number;
  readonly cooldownMs: number;
  readonly maxConsecutiveSkips?: number;
  readonly silenceToken?: string;
}

/** Compiled model routing seam produced by {@link compileBotHomePolicy}. */
export interface CompiledBotHomeModels {
  readonly triageEnabled: boolean;
  readonly workModel?: BotHomeModelRef;
  readonly triageModel?: BotHomeModelRef;
}

/**
 * Deterministic compiled output of {@link compileBotHomePolicy}, targeting the
 * shipped runtime `PolicyOptions` / `ToolPolicyGate` boundary directly.
 */
export interface CompiledBotHomePolicy {
  readonly manifest: BotHomeManifest;
  readonly policy: PolicyOptions & { readonly tools: RuntimeToolPolicyOptions };
  readonly identity: CompiledBotHomeIdentity | undefined;
  readonly cost: CompiledBotHomeCost | undefined;
  readonly quietHours: CompiledBotHomeQuietHours | undefined;
  readonly wake: CompiledBotHomeWake | undefined;
  readonly models: CompiledBotHomeModels;
}

// ─── Validation Helpers ───

const START_HH_MM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const END_HH_MM_RE = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;

const decodeManifestStrict = Schema.decodeUnknown(BotHomeManifestSchema, {
  errors: "all",
  onExcessProperty: "error",
});

function compileFail(
  reason: BotHomePolicyCompileErrorReason,
  message: string,
  cause?: unknown,
): Effect.Effect<never, BotHomePolicyCompileError> {
  return Effect.fail(
    new BotHomePolicyCompileError({
      reason,
      message,
      ...(cause !== undefined ? { cause } : {}),
    }),
  );
}

function validateNonEmptyString(
  value: string,
  field: string,
): Effect.Effect<string, BotHomePolicyCompileError> {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return compileFail(
      "invalid-manifest",
      `BotHome manifest field "${field}" must be a non-empty string.`,
    );
  }
  return Effect.succeed(trimmed);
}

function validateNonNegativeFinite(
  value: number,
  field: string,
  reason: BotHomePolicyCompileErrorReason,
): Effect.Effect<number, BotHomePolicyCompileError> {
  if (!Number.isFinite(value) || value < 0) {
    return compileFail(
      reason,
      `BotHome field "${field}" must be a finite number >= 0 (received ${String(value)}).`,
    );
  }
  return Effect.succeed(value);
}

function validateNonNegativeInt(
  value: number,
  field: string,
  reason: BotHomePolicyCompileErrorReason,
): Effect.Effect<number, BotHomePolicyCompileError> {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    return compileFail(
      reason,
      `BotHome field "${field}" must be a finite non-negative integer (received ${String(value)}).`,
    );
  }
  return Effect.succeed(value);
}

function validateToolPattern(
  pattern: string,
  source: string,
): Effect.Effect<string, BotHomePolicyCompileError> {
  const trimmed = pattern.trim();
  if (trimmed.length === 0 || trimmed !== pattern) {
    return compileFail(
      "invalid-rule",
      `BotHome tool pattern in "${source}" must be non-empty without leading or trailing whitespace (received ${JSON.stringify(pattern)}).`,
    );
  }
  return Effect.succeed(pattern);
}

function validateModelRef(
  ref: BotHomeModelRef,
  field: string,
): Effect.Effect<BotHomeModelRef, BotHomePolicyCompileError> {
  return Effect.gen(function* () {
    const model = yield* validateNonEmptyString(ref.model, `${field}.model`);
    const provider =
      ref.provider !== undefined
        ? yield* validateNonEmptyString(ref.provider, `${field}.provider`)
        : undefined;
    return provider !== undefined ? { provider, model } : { model };
  });
}

function compileToolRules(
  tools: BotHomeToolRules | undefined,
  toolDefaults: BotHomeToolDefaults | undefined,
): Effect.Effect<Readonly<Record<string, ToolPolicyRule>>, BotHomePolicyCompileError> {
  return Effect.gen(function* () {
    const ruleMap = new Map<string, ToolPolicyRule>();

    const registerShorthand = (
      patterns: readonly string[] | undefined,
      action: ToolPolicyAction,
      source: string,
    ): Effect.Effect<void, BotHomePolicyCompileError> =>
      Effect.gen(function* () {
        if (!patterns) return;
        for (const rawPattern of patterns) {
          const pattern = yield* validateToolPattern(rawPattern, source);
          const existing = ruleMap.get(pattern);
          if (existing !== undefined && existing.action !== action) {
            return yield* compileFail(
              "conflicting-rules",
              `Conflicting BotHome policy actions for tool pattern "${pattern}": "${existing.action}" vs "${action}".`,
            );
          }
          if (existing === undefined) {
            ruleMap.set(pattern, { action });
          }
        }
      });

    yield* registerShorthand(tools?.allow, "allow", "autonomy.tools.allow");
    yield* registerShorthand(tools?.deny, "deny", "autonomy.tools.deny");
    yield* registerShorthand(
      tools?.requireApproval,
      "require-approval",
      "autonomy.tools.requireApproval",
    );

    if (tools?.rules) {
      for (const [rawPattern, rule] of Object.entries(tools.rules)) {
        const pattern = yield* validateToolPattern(rawPattern, "autonomy.tools.rules");
        if (rule.maxCalls !== undefined) {
          yield* validateNonNegativeInt(
            rule.maxCalls,
            `autonomy.tools.rules.${pattern}.maxCalls`,
            "invalid-budget",
          );
        }
        if (rule.maxCost !== undefined) {
          yield* validateNonNegativeFinite(
            rule.maxCost,
            `autonomy.tools.rules.${pattern}.maxCost`,
            "invalid-budget",
          );
        }
        if (rule.costPerCall !== undefined) {
          yield* validateNonNegativeFinite(
            rule.costPerCall,
            `autonomy.tools.rules.${pattern}.costPerCall`,
            "invalid-budget",
          );
        }

        const existing = ruleMap.get(pattern);
        if (existing !== undefined && existing.action !== rule.action) {
          return yield* compileFail(
            "conflicting-rules",
            `Conflicting BotHome policy actions for tool pattern "${pattern}": "${existing.action}" vs "${rule.action}".`,
          );
        }

        ruleMap.set(pattern, {
          action: rule.action,
          ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
          ...(rule.maxCalls !== undefined ? { maxCalls: rule.maxCalls } : {}),
          ...(rule.maxCost !== undefined ? { maxCost: rule.maxCost } : {}),
          ...(rule.costPerCall !== undefined ? { costPerCall: rule.costPerCall } : {}),
          ...(rule.scope !== undefined ? { scope: rule.scope } : {}),
        });
      }
    }

    const sortedPatterns = Array.from(ruleMap.keys()).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    const compiledRules: Record<string, ToolPolicyRule> = {};
    for (const pattern of sortedPatterns) {
      const base = ruleMap.get(pattern)!;
      if (base.action === "deny") {
        compiledRules[pattern] = base;
      } else {
        const maxCalls = base.maxCalls ?? toolDefaults?.maxCalls;
        const maxCost = base.maxCost ?? toolDefaults?.maxCost;
        const costPerCall = base.costPerCall ?? toolDefaults?.costPerCall;
        const scope = base.scope ?? toolDefaults?.scope;
        compiledRules[pattern] = {
          action: base.action,
          ...(base.reason !== undefined ? { reason: base.reason } : {}),
          ...(maxCalls !== undefined ? { maxCalls } : {}),
          ...(maxCost !== undefined ? { maxCost } : {}),
          ...(costPerCall !== undefined ? { costPerCall } : {}),
          ...(scope !== undefined ? { scope } : {}),
        };
      }
    }

    return compiledRules;
  });
}

// ─── Public Compiler ───

/**
 * Validate and deterministically compile a declarative BotHome manifest into
 * the shipped runtime policy boundary (`PolicyOptions`, `RuntimeToolPolicyOptions`,
 * `ToolPolicyRule`, `BudgetLimits`).
 *
 * Fail-closed guarantees:
 * - Rejects unknown keys, invalid types, and unsupported schema versions.
 * - Defaults `autonomy.defaultAction` to `"deny"` when omitted.
 * - Rejects conflicting actions for the same tool pattern.
 * - Keeps `triageModel` opt-in and default-off unless `models.enableTriage === true`.
 *
 * @param input - Unknown candidate BotHome manifest payload
 * @param options - Optional runtime wiring hooks (such as `onApprove`)
 * @returns Effect producing {@link CompiledBotHomePolicy} or failing with {@link BotHomePolicyCompileError}
 */
function extractCandidateAgentId(input: unknown): string {
  if (
    typeof input === "object" &&
    input !== null &&
    "id" in input &&
    typeof (input as { readonly id?: unknown }).id === "string"
  ) {
    const trimmed = (input as { readonly id: string }).id.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "unknown";
}

function compileBotHomePolicyImpl(
  input: unknown,
  options?: CompileBotHomePolicyOptions,
): Effect.Effect<CompiledBotHomePolicy, BotHomePolicyCompileError> {
  return Effect.gen(function* () {
    const manifest = yield* decodeManifestStrict(input).pipe(
      Effect.mapError(
        (parseErr) =>
          new BotHomePolicyCompileError({
            reason: "invalid-manifest",
            message: `Invalid BotHome manifest: ${ParseResult.TreeFormatter.formatErrorSync(parseErr)}`,
            cause: parseErr,
          }),
      ),
    );

    yield* validateNonEmptyString(manifest.id, "id");
    yield* validateNonEmptyString(manifest.name, "name");

    const { autonomy } = manifest;

    if (autonomy.timeoutMs !== undefined) {
      if (!Number.isFinite(autonomy.timeoutMs) || autonomy.timeoutMs <= 0) {
        return yield* compileFail(
          "invalid-manifest",
          `BotHome field "autonomy.timeoutMs" must be a finite positive number (received ${String(autonomy.timeoutMs)}).`,
        );
      }
    }

    // Validate toolDefaults budgets
    const toolDefaults = autonomy.budgets?.toolDefaults;
    if (toolDefaults?.maxCalls !== undefined) {
      yield* validateNonNegativeInt(
        toolDefaults.maxCalls,
        "autonomy.budgets.toolDefaults.maxCalls",
        "invalid-budget",
      );
    }
    if (toolDefaults?.maxCost !== undefined) {
      yield* validateNonNegativeFinite(
        toolDefaults.maxCost,
        "autonomy.budgets.toolDefaults.maxCost",
        "invalid-budget",
      );
    }
    if (toolDefaults?.costPerCall !== undefined) {
      yield* validateNonNegativeFinite(
        toolDefaults.costPerCall,
        "autonomy.budgets.toolDefaults.costPerCall",
        "invalid-budget",
      );
    }

    // Compile cost budget configuration
    let compiledCost: CompiledBotHomeCost | undefined;
    let runtimeCostOptions: ToolPolicyCostOptions | undefined;
    const rawCost = autonomy.budgets?.cost;
    if (rawCost !== undefined) {
      if (rawCost.defaultEstimatedCost !== undefined) {
        yield* validateNonNegativeFinite(
          rawCost.defaultEstimatedCost,
          "autonomy.budgets.cost.defaultEstimatedCost",
          "invalid-budget",
        );
      }
      let budgetLimits: BudgetLimits | undefined;
      if (rawCost.limits !== undefined) {
        const perRequest =
          rawCost.limits.perRequest !== undefined
            ? yield* validateNonNegativeFinite(
                rawCost.limits.perRequest,
                "autonomy.budgets.cost.limits.perRequest",
                "invalid-budget",
              )
            : DEFAULT_BUDGET_LIMITS.perRequest;
        const perSession =
          rawCost.limits.perSession !== undefined
            ? yield* validateNonNegativeFinite(
                rawCost.limits.perSession,
                "autonomy.budgets.cost.limits.perSession",
                "invalid-budget",
              )
            : DEFAULT_BUDGET_LIMITS.perSession;
        const daily =
          rawCost.limits.daily !== undefined
            ? yield* validateNonNegativeFinite(
                rawCost.limits.daily,
                "autonomy.budgets.cost.limits.daily",
                "invalid-budget",
              )
            : DEFAULT_BUDGET_LIMITS.daily;
        const monthly =
          rawCost.limits.monthly !== undefined
            ? yield* validateNonNegativeFinite(
                rawCost.limits.monthly,
                "autonomy.budgets.cost.limits.monthly",
                "invalid-budget",
              )
            : DEFAULT_BUDGET_LIMITS.monthly;
        budgetLimits = { perRequest, perSession, daily, monthly };
      }

      const enabled = rawCost.enabled ?? true;
      const defaultEstimatedCost = rawCost.defaultEstimatedCost ?? 0;
      compiledCost = {
        enabled,
        defaultEstimatedCost,
        ...(budgetLimits !== undefined ? { budgetLimits } : {}),
      };
      runtimeCostOptions = {
        enabled,
        ...(rawCost.defaultEstimatedCost !== undefined
          ? { defaultEstimatedCost: rawCost.defaultEstimatedCost }
          : {}),
      };
    }

    // Compile identity configuration
    let compiledIdentity: CompiledBotHomeIdentity | undefined;
    let runtimeIdentityOptions: ToolPolicyIdentityOptions | undefined;
    if (manifest.identity !== undefined) {
      const principalId = yield* validateNonEmptyString(
        manifest.identity.principalId,
        "identity.principalId",
      );
      const role =
        manifest.identity.role !== undefined
          ? yield* validateNonEmptyString(manifest.identity.role, "identity.role")
          : undefined;
      let resourcePrefix = "tools";
      if (manifest.identity.resourcePrefix !== undefined) {
        const rawPrefix = yield* validateNonEmptyString(
          manifest.identity.resourcePrefix,
          "identity.resourcePrefix",
        );
        const normalizedPrefix = rawPrefix.replace(/\/+$/, "");
        if (normalizedPrefix.length === 0) {
          return yield* compileFail(
            "invalid-manifest",
            `BotHome field "identity.resourcePrefix" must contain non-slash characters.`,
          );
        }
        resourcePrefix = normalizedPrefix;
      }
      const required = manifest.identity.requireAuthorization ?? true;
      const action = manifest.identity.action ?? "execute";
      const type = manifest.identity.type ?? "primary";

      compiledIdentity = {
        principalId,
        type,
        ...(role !== undefined ? { role } : {}),
        action,
        resourcePrefix,
        required,
      };
      runtimeIdentityOptions = {
        enabled: required,
        action,
        resourceForTool: (toolName: string) => `${resourcePrefix}/${toolName}`,
      };
    }

    // Compile quiet hours
    let compiledQuietHours: CompiledBotHomeQuietHours | undefined;
    if (autonomy.quietHours !== undefined) {
      const qh = autonomy.quietHours;
      if (!START_HH_MM_RE.test(qh.start)) {
        return yield* compileFail(
          "invalid-manifest",
          `BotHome field "autonomy.quietHours.start" must be HH:MM in 00:00–23:59 (received ${JSON.stringify(qh.start)}).`,
        );
      }
      if (!END_HH_MM_RE.test(qh.end)) {
        return yield* compileFail(
          "invalid-manifest",
          `BotHome field "autonomy.quietHours.end" must be HH:MM in 00:00–24:00 (received ${JSON.stringify(qh.end)}).`,
        );
      }
      const timezone =
        qh.timezone !== undefined
          ? yield* validateNonEmptyString(qh.timezone, "autonomy.quietHours.timezone")
          : "UTC";
      compiledQuietHours = {
        enabled: qh.enabled ?? true,
        start: qh.start,
        end: qh.end,
        timezone,
        policy: qh.policy ?? "defer",
      };
    }

    // Compile wake configuration
    let compiledWake: CompiledBotHomeWake | undefined;
    if (autonomy.wake !== undefined) {
      const wake = autonomy.wake;
      const debounceMs =
        wake.debounceMs !== undefined
          ? yield* validateNonNegativeFinite(
              wake.debounceMs,
              "autonomy.wake.debounceMs",
              "invalid-manifest",
            )
          : 0;
      const cooldownMs =
        wake.cooldownMs !== undefined
          ? yield* validateNonNegativeFinite(
              wake.cooldownMs,
              "autonomy.wake.cooldownMs",
              "invalid-manifest",
            )
          : 0;
      const maxConsecutiveSkips =
        wake.maxConsecutiveSkips !== undefined
          ? yield* validateNonNegativeInt(
              wake.maxConsecutiveSkips,
              "autonomy.wake.maxConsecutiveSkips",
              "invalid-manifest",
            )
          : undefined;
      const silenceToken =
        wake.silenceToken !== undefined
          ? yield* validateNonEmptyString(
              wake.silenceToken,
              "autonomy.wake.silenceToken",
            )
          : undefined;
      compiledWake = {
        enabled: wake.enabled ?? true,
        mode: wake.mode ?? "event-driven",
        debounceMs,
        cooldownMs,
        ...(maxConsecutiveSkips !== undefined ? { maxConsecutiveSkips } : {}),
        ...(silenceToken !== undefined ? { silenceToken } : {}),
      };
    }

    // Compile models seam (triage is opt-in, default-off)
    const rawModels = manifest.models;
    const workModel =
      rawModels?.workModel !== undefined
        ? yield* validateModelRef(rawModels.workModel, "models.workModel")
        : undefined;
    const validatedTriageModel =
      rawModels?.triageModel !== undefined
        ? yield* validateModelRef(rawModels.triageModel, "models.triageModel")
        : undefined;

    const triageEnabled = rawModels?.enableTriage === true;
    if (triageEnabled && validatedTriageModel === undefined) {
      return yield* compileFail(
        "invalid-triage-config",
        `BotHome manifest sets "models.enableTriage: true" without providing "models.triageModel".`,
      );
    }

    const compiledModels: CompiledBotHomeModels = {
      triageEnabled,
      ...(workModel !== undefined ? { workModel } : {}),
      ...(triageEnabled && validatedTriageModel !== undefined
        ? { triageModel: validatedTriageModel }
        : {}),
    };

    // Compile tool policy rules
    const rules = yield* compileToolRules(autonomy.tools, toolDefaults);
    const defaultAction = autonomy.defaultAction ?? "deny";
    const defaultScope: ToolPolicyScope =
      autonomy.defaultScope ?? toolDefaults?.scope ?? "session";

    const toolsPolicy: RuntimeToolPolicyOptions = {
      rules,
      defaultAction,
      defaultScope,
      ...(autonomy.defaultReason !== undefined
        ? { defaultReason: autonomy.defaultReason }
        : {}),
      ...(autonomy.timeoutMs !== undefined ? { timeoutMs: autonomy.timeoutMs } : {}),
      ...(runtimeIdentityOptions !== undefined
        ? { identity: runtimeIdentityOptions }
        : {}),
      ...(runtimeCostOptions !== undefined ? { cost: runtimeCostOptions } : {}),
      ...(options?.onApprove !== undefined ? { onApprove: options.onApprove } : {}),
      ...(options?.onEscalate !== undefined ? { onEscalate: options.onEscalate } : {}),
    };

    return {
      manifest,
      policy: { tools: toolsPolicy },
      identity: compiledIdentity,
      cost: compiledCost,
      quietHours: compiledQuietHours,
      wake: compiledWake,
      models: compiledModels,
    };
  });
}

export function compileBotHomePolicy(
  input: unknown,
  options?: CompileBotHomePolicyOptions,
): Effect.Effect<CompiledBotHomePolicy, BotHomePolicyCompileError> {
  return compileBotHomePolicyImpl(input, options).pipe(
    Effect.tap((compiled) =>
      emitBotFact({
        _tag: "BotHomeFact",
        agentId: compiled.manifest.id,
        action: "compiled",
        schemaVersion: compiled.manifest.schemaVersion,
        timestamp: Date.now(),
      }),
    ),
    Effect.tapError((err) =>
      emitBotFact({
        _tag: "BotHomeFact",
        agentId: extractCandidateAgentId(input),
        action: "rejected",
        reason: err.reason,
        timestamp: Date.now(),
      }),
    ),
  );
}
