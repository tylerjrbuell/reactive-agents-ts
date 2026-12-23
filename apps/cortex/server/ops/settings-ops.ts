/**
 * `settings.*` Cortex operations.
 * Delegates directly to `services/preferences.ts`, `services/ollama-cloud.ts`,
 * `services/provider-key-store.ts`, `services/model-calibration.ts`,
 * `db/budget-queries.ts`, and `services/budget-evaluator.ts`.
 */
import { randomUUID } from "node:crypto";
import { Effect, Either, Schema } from "effect";
import {
  budgetExists,
  countBudgets,
  getBudget,
  insertBudget,
  listBudgets,
  updateBudget,
} from "../db/budget-queries.js";
import { evaluateAlerts } from "../services/budget-alerts.js";
import { MAX_BUDGETS, validateBudgetInput } from "../services/budget-evaluator.js";
import { makeModelCalibrationReader } from "../services/model-calibration.js";
import {
  OLLAMA_CLOUD_ENDPOINT,
  effectiveOllamaEndpoint,
  isLoopbackEndpoint,
  isOllamaCloud,
} from "../services/ollama-cloud.js";
import { getPreferences, patchPreferences, validatePreferencesPatch } from "../services/preferences.js";
import {
  CortexOpError,
  EmptyInputSchema,
  UnknownRecordSchema,
  defineCortexOp,
  notifyMutated,
  opErrorMessage,
  optBool,
  optNum,
  optStr,
  requireTrimmed,
  type AnyCortexOp,
} from "./types.js";

const UpdateSettingsInput = Schema.Struct({
  patch: UnknownRecordSchema.annotations({ description: "Partial non-secret preferences object." }),
});

const CalibrationInput = Schema.Struct({
  model: Schema.String.annotations({ description: "Model ID to inspect calibration for." }),
});

const SetBudgetInput = Schema.Struct({
  budgetId: optStr("Optional existing budget ID to update."),
  scope: Schema.Literal("global", "agent", "model").annotations({
    description: "Budget scope: global, agent, or model.",
  }),
  scopeId: optStr("Agent ID or model ID when scope is agent or model."),
  period: Schema.Literal("run", "day", "month").annotations({
    description: "Budget period: run, day, or month.",
  }),
  limitUsd: Schema.Number.annotations({ description: "Spend cap in USD (positive finite number)." }),
  warnPct: optNum("Optional warning threshold percentage."),
  enabled: optBool("Optional enabled flag (default true)."),
});

/** The preference `settings.update` refuses: see `services/verify-command.ts`. */
const OPERATOR_ONLY_PREFERENCE = "verifyCommand";

/** All `settings.*` operations. */
export const SETTINGS_OPS: readonly AnyCortexOp[] = [
  defineCortexOp({
    id: "settings.get",
    mcpName: "cortex_get_settings",
    mcpTitle: "Get Cortex Settings",
    summary: "Get non-secret Cortex preferences, Ollama endpoint status, and masked provider key status.",
    effect: "read",
    input: EmptyInputSchema,
    output: UnknownRecordSchema,
    run: (deps) =>
      Effect.gen(function* () {
        const preferences = yield* getPreferences(deps.db);
        const effective = effectiveOllamaEndpoint();
        const ollama = {
          endpoint: deps.ollamaEndpoint.get() ?? null,
          effective,
          cloud: isOllamaCloud(effective),
          local: isLoopbackEndpoint(effective),
          cloudEndpoint: OLLAMA_CLOUD_ENDPOINT,
        };
        const keysRes = deps.providerKeys.list();
        const providerKeys = keysRes.ok ? keysRes.value : [];
        return { preferences, ollama, providerKeys };
      }),
  }),

  defineCortexOp({
    id: "settings.update",
    mcpName: "cortex_update_settings",
    mcpTitle: "Update Cortex Settings",
    summary: "Update non-secret Cortex preferences while rejecting any secret or key fields.",
    effect: "write",
    offerable: true,
    input: UpdateSettingsInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const rawPatch: Record<string, unknown> =
          input.patch !== null && typeof input.patch === "object" && !Array.isArray(input.patch)
            ? input.patch
            : { ...input };
        // The verify command runs as a trusted shell command at the exit gate, so only the desk user
        // sets it (Settings page). An op caller, a run token or the in-chat `cortex` tool included,
        // must not choose a command that later runs unasked (services/verify-command.ts).
        if (Object.hasOwn(rawPatch, OPERATOR_ONLY_PREFERENCE)) {
          return yield* Effect.fail(
            new CortexOpError({
              message: `"${OPERATOR_ONLY_PREFERENCE}" is set by the person in Settings, not through ops. Ask them to change it there.`,
              code: "operator-only",
              details: { key: OPERATOR_ONLY_PREFERENCE },
            }),
          );
        }
        const checked = validatePreferencesPatch(rawPatch);
        if (Either.isLeft(checked)) {
          return yield* Effect.fail(
            new CortexOpError({
              message: checked.left.message,
              code: "invalid-preferences",
              details: { key: checked.left.key },
            }),
          );
        }
        const updatedKeys = Object.keys(checked.right);
        const preferences = yield* patchPreferences(deps.db, checked.right).pipe(
          Effect.mapError((err) => new CortexOpError({ message: opErrorMessage(err), code: "invalid-preferences" })),
        );
        if (updatedKeys.length > 0) {
          notifyMutated(deps, "settings", "preference", updatedKeys.join(","));
        }
        return { preferences, updatedKeys };
      }),
  }),

  defineCortexOp({
    id: "settings.calibration",
    summary: "Inspect local model calibration profile and benchmark metrics for a model ID.",
    effect: "read",
    input: CalibrationInput,
    output: Schema.Unknown,
    run: (deps, input) =>
      Effect.gen(function* () {
        const model = yield* requireTrimmed(input.model, "model");
        const reader = deps.calibrationReader ?? makeModelCalibrationReader();
        return yield* Effect.sync(() => reader.read(model));
      }),
  }),

  defineCortexOp({
    id: "settings.setBudget",
    summary: "Create or update a Cortex spend budget limit for global, agent, or model scope.",
    effect: "write",
    offerable: true,
    input: SetBudgetInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const normalizedScopeId = input.scope === "global" ? null : (input.scopeId?.trim() || null);
        const existingById = input.budgetId ? getBudget(deps.db, input.budgetId) : null;
        if (input.budgetId && !existingById) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Budget "${input.budgetId}" not found.`, code: "not-found" }),
          );
        }
        const existingByKey =
          existingById ??
          listBudgets(deps.db).find(
            (b) => b.scope === input.scope && (b.scopeId ?? null) === normalizedScopeId && b.period === input.period,
          ) ??
          null;
        const candidate = {
          ...(existingByKey ?? {}),
          scope: input.scope,
          scopeId: normalizedScopeId,
          period: input.period,
          limitUsd: input.limitUsd,
          ...(input.warnPct !== undefined ? { warnPct: input.warnPct } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        };
        const checked = validateBudgetInput(candidate);
        if (!checked.ok) {
          return yield* Effect.fail(new CortexOpError({ message: checked.error, code: "invalid-budget" }));
        }
        const now = Date.now();
        if (existingByKey) {
          if (budgetExists(deps.db, checked.value, existingByKey.id)) {
            return yield* Effect.fail(
              new CortexOpError({ message: "A budget with this scope and period already exists.", code: "conflict" }),
            );
          }
          updateBudget(deps.db, existingByKey.id, checked.value, now);
          evaluateAlerts(deps.db, now);
          notifyMutated(deps, "budgets", "update", existingByKey.id);
          return { ok: true, action: "updated", budget: getBudget(deps.db, existingByKey.id) };
        }
        if (countBudgets(deps.db) >= MAX_BUDGETS) {
          return yield* Effect.fail(
            new CortexOpError({ message: `At most ${MAX_BUDGETS} budgets allowed.`, code: "limit-reached" }),
          );
        }
        if (budgetExists(deps.db, checked.value)) {
          return yield* Effect.fail(
            new CortexOpError({ message: "A budget with this scope and period already exists.", code: "conflict" }),
          );
        }
        const id = randomUUID();
        insertBudget(deps.db, id, checked.value, now);
        evaluateAlerts(deps.db, now);
        notifyMutated(deps, "budgets", "create", id);
        return { ok: true, action: "created", budget: getBudget(deps.db, id) };
      }),
  }),
];
