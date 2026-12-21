/**
 * Flat `Effect.Schema` Cortex Chat tools for the `cortex-settings` skill pack:
 * - `get_cortex_settings_summary` (read-only; non-secret prefs + key presence booleans only)
 * - `get_model_calibration` (read-only; calibration view for a model)
 * - `update_cortex_preference` (immediate non-secret preference write via shared `services/preferences.ts`)
 * - `update_budget_limit` (approval-gated spend cap create/update via shared `budget-evaluator` / `budget-queries` / `budget-alerts`)
 */
import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { defineTool, type DefinedTool } from "@reactive-agents/tools";
import {
  budgetExists,
  countBudgets,
  getBudget,
  insertBudget,
  listBudgets,
  updateBudget,
} from "../db/budget-queries.js";
import { allBudgetStatuses, evaluateAlerts } from "./budget-alerts.js";
import { MAX_BUDGETS, validateBudgetInput } from "./budget-evaluator.js";
import {
  PREFERENCE_KEYS,
  getPreferences,
  parsePreferenceEntry,
  patchPreferences,
} from "./preferences.js";
import { checkOutboundUrl } from "../outbound-url.js";
import { listProviders } from "../api/models.js";
import { makeModelCalibrationReader, type ModelCalibrationReader } from "./model-calibration.js";
import { effectiveOllamaEndpoint, normalizeOllamaEndpoint } from "./ollama-cloud.js";
import { installedProviderKeyStore, type ProviderKeyStore } from "./provider-key-store.js";
import type { DeskSkillPackName } from "./cortex-desk-skills.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { AUTONOMIC_STRATEGIES, AUTONOMIC_TIER_PROFILES } from "./autonomics-policy.js";

/** Dependencies needed by the `cortex-settings` chat tool pack. */
export interface SettingsChatToolsDeps {
  readonly db: CortexDb;
  readonly keyStore?: ProviderKeyStore | null | undefined;
  readonly ollamaEndpoint?: (() => string) | undefined;
  readonly listOllamaModels?: ((endpoint: string) => Promise<readonly string[]>) | undefined;
  readonly voiceEnabled?: (() => { readonly stt: boolean; readonly tts: boolean }) | undefined;
  readonly webSearchEnabled?: (() => boolean) | undefined;
  readonly calibrationReader?: ModelCalibrationReader | undefined;
  readonly defaultProvider?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly onMutated?: ((pack: DeskSkillPackName, action: string, id: string) => void) | undefined;
}

const optStr = (description: string) => Schema.optional(Schema.String.annotations({ description }));
const optNum = (description: string) => Schema.optional(Schema.Number.annotations({ description }));

const EmptyInput = Schema.Struct({});

const CalibrationInput = Schema.Struct({
  model: Schema.String.annotations({ description: "Model id to inspect calibration for (e.g. qwen3:4b)." }),
});

const UpdatePreferenceInput = Schema.Struct({
  key: Schema.String.annotations({
    description:
      "Non-secret preference key to update (e.g. theme, motion, defaultProvider, defaultModel, ollamaEndpoint, notificationLevel, notificationsEnabled, runRetentionDays, debugMode, tooltipsEnabled, voiceLanguage, voiceMicMode, voiceAutoSend, voiceSilenceMs, voiceRate, voiceBrowserVoice, voiceAutoSpeak, voiceBargeIn).",
  }),
  value: Schema.String.annotations({
    description:
      'New value as a string (booleans: "true"/"false", numbers: e.g. "30" or "1.25", strings: e.g. "light" or "ollama").',
  }),
});

const UpdateBudgetLimitInput = Schema.Struct({
  scope: Schema.Literal("global", "agent", "model").annotations({
    description: 'Budget scope: "global", "agent", or "model" (requires user approval).',
  }),
  scopeId: optStr('Agent id or model id when scope is "agent" or "model". Omit for "global".'),
  period: Schema.Literal("run", "day", "month").annotations({
    description: 'Budget period: "run", "day", or "month".',
  }),
  limitUsd: Schema.Number.annotations({
    description: "Spend cap in USD (positive finite number).",
  }),
  warnPct: optNum("Optional warning threshold percentage (1–99, default 80)."),
  enabled: Schema.optional(
    Schema.Boolean.annotations({ description: "Enable (true, default) or disable (false) the budget." }),
  ),
  budgetId: optStr("Optional existing budget id to update directly."),
});

const SETTINGS_ENUM_HINTS: Readonly<Record<string, readonly string[]>> = {
  key: PREFERENCE_KEYS,
  scope: ["global", "agent", "model"],
  period: ["run", "day", "month"],
};

function withSettingsHints(tool: DefinedTool): DefinedTool {
  return {
    ...tool,
    definition: {
      ...tool.definition,
      parameters: tool.definition.parameters.map((p) => {
        const enumHint = SETTINGS_ENUM_HINTS[p.name];
        const next = p.type === "array" && !p.items ? { ...p, items: { type: "string" } } : p;
        return enumHint && !next.enum ? { ...next, enum: [...enumHint] } : next;
      }),
    },
  };
}

function errorMessageOf(err: unknown): string {
  if (typeof err === "object" && err !== null && "message" in err) {
    return String((err as { readonly message?: unknown }).message);
  }
  return String(err);
}

/** Build the 4 flat `Effect.Schema` tools for the `cortex-settings` desk skill pack. */
export function makeSettingsChatTools(deps: SettingsChatToolsDeps): readonly DefinedTool[] {
  const summaryTool = defineTool({
    name: "get_cortex_settings_summary",
    description:
      "Read-only summary of all non-secret preferences, providers, default model, Ollama models, budgets, voice/search flags, and key presence booleans (never secrets).",
    input: EmptyInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async () => {
      const preferences = await Effect.runPromise(getPreferences(deps.db));
      const keyStore = deps.keyStore === undefined ? installedProviderKeyStore() : deps.keyStore;
      // Map key status to booleans ONLY (never emit masked strings or secret values).
      const listedKeys = keyStore ? keyStore.list() : null;
      const keyPresence =
        listedKeys && listedKeys.ok
          ? listedKeys.value.map((k) => ({
              provider: k.provider,
              configured: k.source !== "none",
              envSet: k.envSet,
              stored: k.stored !== null,
              source: k.source,
            }))
          : [];

      const providers = listProviders().map((p) => ({
        id: p.id,
        label: p.label,
        local: p.local,
      }));

      const endpoint = (deps.ollamaEndpoint ?? effectiveOllamaEndpoint)();
      let ollamaModels: readonly string[] = [];
      let ollamaReachable = false;
      if (deps.listOllamaModels) {
        try {
          ollamaModels = await deps.listOllamaModels(endpoint);
          ollamaReachable = true;
        } catch {
          ollamaModels = [];
          ollamaReachable = false;
        }
      }

      const budgets = allBudgetStatuses(deps.db, Date.now()).map((s) => ({
        id: s.budget.id,
        scope: s.budget.scope,
        period: s.budget.period,
        limitUsd: s.budget.limitUsd,
        spentUsd: s.spentUsd,
        pct: s.pct,
        state: s.state,
      }));

      const voice = deps.voiceEnabled ? deps.voiceEnabled() : { stt: false, tts: false };
      const webSearchEnabled = deps.webSearchEnabled ? deps.webSearchEnabled() : false;

      return JSON.stringify({
        preferences,
        defaultProvider: deps.defaultProvider ?? preferences.defaultProvider,
        defaultModel: deps.defaultModel ?? preferences.defaultModel,
        providers,
        keyPresence,
        ollamaReachable,
        ollamaModels,
        budgets,
        voice,
        webSearchEnabled,
        supportedStrategies: [...AUTONOMIC_STRATEGIES],
        tierProfiles: [...AUTONOMIC_TIER_PROFILES],
      });
    },
  });

  const calibrationTool = defineTool({
    name: "get_model_calibration",
    description: "Read-only model calibration view (shipped/learned settings, observations, entropy, and bandit stats).",
    input: CalibrationInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const reader = deps.calibrationReader ?? makeModelCalibrationReader();
      const view = reader.read(args.model.trim());
      return JSON.stringify(view);
    },
  });

  const updatePreferenceTool = withSettingsHints(
    defineTool({
      name: "update_cortex_preference",
      description:
        "Update a single non-secret Cortex preference (Appearance, Defaults, Notifications, Storage, Developer, Voice UX). Delegates to the shared preferences service and syncs live in the browser. Never accepts secrets.",
      input: UpdatePreferenceInput,
      riskLevel: "low",
      mutatesExternalState: false,
      handler: async (args) => {
        const parsed = parsePreferenceEntry(args.key, args.value);
        if (!parsed.ok) return `error: ${parsed.error}`;
        let valueToSave: string | number | boolean | null = parsed.value;
        if (parsed.key === "ollamaEndpoint" && typeof parsed.value === "string" && parsed.value.trim() !== "") {
          const normalized = normalizeOllamaEndpoint(parsed.value);
          if (!normalized) {
            return "error: ollamaEndpoint must be an http(s) URL such as http://localhost:11434 or https://ollama.com.";
          }
          const checked = await checkOutboundUrl(normalized);
          if (!checked.ok) {
            return `error: ollamaEndpoint is not allowed: ${checked.reason}.`;
          }
          valueToSave = normalized;
        }
        try {
          const preferences = await Effect.runPromise(
            patchPreferences(deps.db, { [parsed.key]: valueToSave }),
          );
          deps.onMutated?.("cortex-settings", "preference", parsed.key);
          return JSON.stringify({
            ok: true,
            key: parsed.key,
            value: preferences[parsed.key],
            preferences,
          });
        } catch (err) {
          return `error: ${errorMessageOf(err)}`;
        }
      },
    }),
  );

  const updateBudgetLimitTool = withSettingsHints(
    defineTool({
      name: "update_budget_limit",
      description:
        "Create or update a Cortex spend budget cap (global, agent, or model; run, day, or month). Always requires user approval.",
      input: UpdateBudgetLimitInput,
      riskLevel: "high",
      requiresApproval: true,
      mutatesExternalState: true,
      handler: async (args) => {
        const normalizedScopeId = args.scope === "global" ? null : (args.scopeId?.trim() || null);
        const existingById = args.budgetId ? getBudget(deps.db, args.budgetId) : null;
        if (args.budgetId && !existingById) {
          return `error: budget "${args.budgetId}" not found.`;
        }
        const existingByKey =
          existingById ??
          listBudgets(deps.db).find(
            (b) => b.scope === args.scope && (b.scopeId ?? null) === normalizedScopeId && b.period === args.period,
          ) ??
          null;

        const candidate = {
          ...(existingByKey ?? {}),
          scope: args.scope,
          scopeId: normalizedScopeId,
          period: args.period,
          limitUsd: args.limitUsd,
          ...(args.warnPct !== undefined ? { warnPct: args.warnPct } : {}),
          ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        };
        const checked = validateBudgetInput(candidate);
        if (!checked.ok) return `error: ${checked.error}`;

        const now = Date.now();
        if (existingByKey) {
          if (budgetExists(deps.db, checked.value, existingByKey.id)) {
            return "error: A budget with this scope and period already exists.";
          }
          updateBudget(deps.db, existingByKey.id, checked.value, now);
          evaluateAlerts(deps.db, now);
          deps.onMutated?.("cortex-settings", "budget", existingByKey.id);
          return JSON.stringify({
            ok: true,
            action: "updated",
            budget: getBudget(deps.db, existingByKey.id),
          });
        }

        if (countBudgets(deps.db) >= MAX_BUDGETS) {
          return `error: At most ${MAX_BUDGETS} budgets. Remove one first.`;
        }
        if (budgetExists(deps.db, checked.value)) {
          return "error: A budget with this scope and period already exists.";
        }
        const id = `bud-${randomUUID().slice(0, 8)}`;
        const created = insertBudget(deps.db, id, checked.value, now);
        evaluateAlerts(deps.db, now);
        deps.onMutated?.("cortex-settings", "budget", id);
        return JSON.stringify({ ok: true, action: "created", budget: created });
      },
    }),
  );

  return [summaryTool, calibrationTool, updatePreferenceTool, updateBudgetLimitTool];
}
