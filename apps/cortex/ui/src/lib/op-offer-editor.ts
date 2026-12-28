/**
 * Pure inline-editing helpers for Cortex `OpOfferCard`:
 * - Maps validated offer `input` records (including nested `config` / `patch` objects)
 *   into typed form field descriptors (`text`, `textarea`, `select`, `checkbox`, `number`).
 * - Supports switching reflex `kind` (`schedule` <-> `event`, `webhook`, `condition`, etc.)
 *   so relevant nested `config` fields appear immediately and stay editable.
 * - Produces a clean, normalized payload for `POST /api/ops/offers/:offerId/accept`.
 */
import { humanizeFieldKey } from "$lib/stores/op-offers.js";

/** Supported inline control types for Offer Card fields. */
export type OfferFieldControl = "text" | "textarea" | "select" | "segmented" | "checkbox" | "number";

/** Option entry for `<select>` offer fields. */
export interface OfferSelectOption {
  readonly value: string;
  readonly label: string;
}

/** Single editable field descriptor derived from an offer's input object. */
export interface OfferFieldDescriptor {
  readonly path: readonly string[];
  readonly id: string;
  readonly label: string;
  readonly control: OfferFieldControl;
  readonly mono: boolean;
  readonly options?: readonly OfferSelectOption[];
  readonly placeholder?: string;
  readonly rows?: number;
  readonly isArray?: boolean;
}

/** Grouped sub-section of nested fields (e.g. `config` -> "Trigger config"). */
export interface OfferFieldGroup {
  readonly key: string;
  readonly label: string;
  readonly fields: readonly OfferFieldDescriptor[];
}

/** Complete structured form layout for an `OpOfferCard`. */
export interface OfferEditorLayout {
  readonly topFields: readonly OfferFieldDescriptor[];
  readonly groups: readonly OfferFieldGroup[];
}

const TOOL_POSTURE_OPTIONS: readonly OfferSelectOption[] = [
  { value: "read-only", label: "Read-only" },
  { value: "require-approval", label: "Require approval" },
  { value: "edits-only", label: "Edits only" },
  { value: "auto", label: "Auto" },
  { value: "answer-for-me", label: "Answer for me" },
  { value: "explicit", label: "Explicit" },
];

const REFLEX_KIND_OPTIONS: readonly OfferSelectOption[] = [
  { value: "schedule", label: "Schedule" },
  { value: "event", label: "Event" },
  { value: "webhook", label: "Webhook" },
  { value: "delta_poll", label: "Delta poll" },
  { value: "mcp_poll", label: "MCP poll" },
  { value: "local_watch", label: "Local watch" },
  { value: "socket", label: "Socket" },
  { value: "condition", label: "Condition" },
  { value: "manual", label: "Manual" },
];

const PROVIDER_OPTIONS: readonly OfferSelectOption[] = [
  { value: "anthropic", label: "Anthropic" },
  { value: "openai", label: "OpenAI" },
  { value: "gemini", label: "Gemini" },
  { value: "ollama", label: "Ollama" },
  { value: "litellm", label: "LiteLLM" },
  { value: "test", label: "Test" },
];

const HTTP_METHOD_OPTIONS: readonly OfferSelectOption[] = [
  { value: "GET", label: "GET" },
  { value: "POST", label: "POST" },
  { value: "PUT", label: "PUT" },
  { value: "PATCH", label: "PATCH" },
  { value: "DELETE", label: "DELETE" },
];

const THEME_OPTIONS: readonly OfferSelectOption[] = [
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
  { value: "system", label: "System" },
];

const MOTION_OPTIONS: readonly OfferSelectOption[] = [
  { value: "system", label: "System" },
  { value: "reduce", label: "Reduce" },
];

const NOTIFICATION_LEVEL_OPTIONS: readonly OfferSelectOption[] = [
  { value: "all", label: "All" },
  { value: "completions", label: "Completions" },
  { value: "failures", label: "Failures" },
  { value: "none", label: "None" },
];

const VOICE_MIC_MODE_OPTIONS: readonly OfferSelectOption[] = [
  { value: "toggle", label: "Toggle" },
  { value: "push-to-talk", label: "Push to talk" },
];

const BUDGET_SCOPE_OPTIONS: readonly OfferSelectOption[] = [
  { value: "global", label: "Global" },
  { value: "agent", label: "Agent" },
  { value: "model", label: "Model" },
];

const BUDGET_PERIOD_OPTIONS: readonly OfferSelectOption[] = [
  { value: "run", label: "Run" },
  { value: "day", label: "Day" },
  { value: "month", label: "Month" },
];

const TEXTAREA_KEYS = new Set([
  "prompt",
  "soul",
  "description",
  "systemPrompt",
  "promptTemplate",
  "instructions",
  "message",
  "body",
]);

const NUMBER_KEYS = new Set([
  "intervalSeconds",
  "maxIterations",
  "conditionThreshold",
  "timeoutMs",
  "cooldownSeconds",
  "maxConcurrent",
  "budgetUsd",
  "dailyBudgetUsd",
  "monthlyBudgetUsd",
  "limitUsd",
  "warnPct",
  "runRetentionDays",
  "voiceSilenceMs",
  "voiceRate",
  "port",
]);

const BOOLEAN_KEYS = new Set([
  "enabled",
  "paused",
  "active",
  "autoApprove",
  "notificationsEnabled",
  "debugMode",
  "tooltipsEnabled",
  "seenOnboarding",
  "voiceAutoSend",
  "voiceAutoSpeak",
  "voiceBargeIn",
]);

const MONO_KEYS = new Set([
  "id",
  "botId",
  "autonomicId",
  "triggerId",
  "serverId",
  "model",
  "cron",
  "eventName",
  "webhookPath",
  "url",
  "connectUrl",
  "handshakeUrl",
  "path",
  "paths",
  "toolName",
  "conditionMetric",
  "intervalSeconds",
  "maxIterations",
  "conditionThreshold",
]);

const FIELD_PLACEHOLDERS: Readonly<Record<string, string>> = {
  cron: "0 9 * * *",
  intervalSeconds: "300",
  eventName: "run.completed",
  webhookPath: "/hooks/my-trigger",
  url: "https://example.com/status",
  path: "/path/to/watch",
  conditionMetric: "error_rate",
  conditionThreshold: "0.25",
  soul: "Define role, operating rules, autonomy boundaries, and output format…",
  prompt: "Default task prompt…",
  description: "Short description…",
};

interface ReflexKindFieldSpec {
  readonly key: string;
  readonly control: OfferFieldControl;
}

const REFLEX_CONFIG_KEYS_BY_KIND: Readonly<Record<string, readonly ReflexKindFieldSpec[]>> = {
  schedule: [
    { key: "cron", control: "text" },
    { key: "intervalSeconds", control: "number" },
  ],
  event: [{ key: "eventName", control: "text" }],
  webhook: [{ key: "webhookPath", control: "text" }],
  condition: [
    { key: "conditionMetric", control: "text" },
    { key: "conditionThreshold", control: "number" },
  ],
  delta_poll: [
    { key: "url", control: "text" },
    { key: "method", control: "select" },
    { key: "intervalSeconds", control: "number" },
  ],
  local_watch: [{ key: "path", control: "text" }],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deep-clone an offer's input object into a mutable draft record. */
export function cloneOfferDraft(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const clone = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(clone);
    if (isPlainRecord(val)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = clone(v);
      }
      return out;
    }
    return val;
  };
  return clone(input) as Record<string, unknown>;
}

/** Read a nested value from a draft record by key path. */
export function readDraftPath(draft: Readonly<Record<string, unknown>>, path: readonly string[]): unknown {
  let cursor: unknown = draft;
  for (const segment of path) {
    if (!isPlainRecord(cursor)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

/** Immutably write a nested value into a draft record by key path. */
export function writeDraftPath(
  draft: Readonly<Record<string, unknown>>,
  path: readonly string[],
  value: unknown,
): Record<string, unknown> {
  if (path.length === 0) return { ...draft };
  const [head, ...rest] = path;
  if (head === undefined) return { ...draft };
  if (rest.length === 0) {
    return { ...draft, [head]: value };
  }
  const existing = draft[head];
  const child = isPlainRecord(existing) ? existing : {};
  return {
    ...draft,
    [head]: writeDraftPath(child, rest, value),
  };
}

/**
 * When a user switches `kind` on a `reflex.*` offer, ensure `config` exists
 * and prune stale primary keys from other trigger kinds so validation stays clean.
 */
export function applyDraftFieldChange(
  draft: Readonly<Record<string, unknown>>,
  opId: string,
  path: readonly string[],
  value: unknown,
): Record<string, unknown> {
  let next = writeDraftPath(draft, path, value);
  if (opId.startsWith("reflex.") && path.length === 1 && path[0] === "kind" && typeof value === "string") {
    const existingConfig = isPlainRecord(next.config) ? { ...next.config } : {};
    const specs = REFLEX_CONFIG_KEYS_BY_KIND[value] ?? [];
    const allowedForKind = new Set(specs.map((s) => s.key));
    // Clear conflicting single-kind keys when switching kinds so stale cron/eventName doesn't block validation.
    for (const [otherKind, otherSpecs] of Object.entries(REFLEX_CONFIG_KEYS_BY_KIND)) {
      if (otherKind === value) continue;
      for (const spec of otherSpecs) {
        if (!allowedForKind.has(spec.key) && spec.key in existingConfig) {
          delete existingConfig[spec.key];
        }
      }
    }
    next = { ...next, config: existingConfig };
  }
  return next;
}

function withCurrentOption(
  base: readonly OfferSelectOption[],
  currentValue: unknown,
): readonly OfferSelectOption[] {
  const strVal = typeof currentValue === "string" ? currentValue.trim() : "";
  if (strVal !== "" && !base.some((opt) => opt.value === strVal)) {
    return [{ value: strVal, label: strVal }, ...base];
  }
  return base;
}

function segmentedOptionsFor(
  key: string,
  currentValue: unknown,
): readonly OfferSelectOption[] | undefined {
  if (key === "theme") return withCurrentOption(THEME_OPTIONS, currentValue);
  if (key === "motion") return withCurrentOption(MOTION_OPTIONS, currentValue);
  return undefined;
}

function selectOptionsFor(
  key: string,
  opId: string,
  currentValue: unknown,
): readonly OfferSelectOption[] | undefined {
  let base: readonly OfferSelectOption[] | undefined;
  if (key === "toolPosture" || key === "defaultToolPosture") base = TOOL_POSTURE_OPTIONS;
  else if (key === "kind" && opId.startsWith("reflex.")) base = REFLEX_KIND_OPTIONS;
  else if (key === "provider" || key === "defaultProvider") base = PROVIDER_OPTIONS;
  else if (key === "method") base = HTTP_METHOD_OPTIONS;
  else if (key === "notificationLevel") base = NOTIFICATION_LEVEL_OPTIONS;
  else if (key === "voiceMicMode") base = VOICE_MIC_MODE_OPTIONS;
  else if (key === "scope" && opId.startsWith("settings.")) base = BUDGET_SCOPE_OPTIONS;
  else if (key === "period" && opId.startsWith("settings.")) base = BUDGET_PERIOD_OPTIONS;
  if (!base) return undefined;

  return withCurrentOption(base, currentValue);
}

function describeLeafField(
  path: readonly string[],
  value: unknown,
  opId: string,
  overrideControl?: OfferFieldControl,
): OfferFieldDescriptor {
  const leafKey = path[path.length - 1] ?? "";
  const id = path.join(".");
  const label = humanizeFieldKey(leafKey);
  const segmentedOptions = segmentedOptionsFor(leafKey, value);
  const selectOptions = segmentedOptions ? undefined : selectOptionsFor(leafKey, opId, value);
  const options = segmentedOptions ?? selectOptions;

  let control: OfferFieldControl = overrideControl ?? "text";
  if (!overrideControl) {
    if (segmentedOptions) {
      control = "segmented";
    } else if (selectOptions) {
      control = "select";
    } else if (typeof value === "boolean" || BOOLEAN_KEYS.has(leafKey)) {
      control = "checkbox";
    } else if (typeof value === "number" || NUMBER_KEYS.has(leafKey)) {
      control = "number";
    } else if (
      TEXTAREA_KEYS.has(leafKey) ||
      (typeof value === "string" && (value.includes("\n") || value.length > 90))
    ) {
      control = "textarea";
    } else {
      control = "text";
    }
  }

  const mono =
    control !== "textarea" &&
    control !== "checkbox" &&
    control !== "segmented" &&
    (MONO_KEYS.has(leafKey) || control === "number");

  const rows =
    control === "textarea"
      ? leafKey === "soul" || leafKey === "systemPrompt"
        ? 4
        : 3
      : undefined;

  const placeholder = FIELD_PLACEHOLDERS[leafKey];

  return {
    path,
    id,
    label,
    control,
    mono,
    ...(options ? { options } : {}),
    ...(placeholder ? { placeholder } : {}),
    ...(rows ? { rows } : {}),
    ...(Array.isArray(value) ? { isArray: true } : {}),
  };
}

function collectNestedFields(
  record: Readonly<Record<string, unknown>>,
  prefix: readonly string[],
  opId: string,
  out: OfferFieldDescriptor[],
): void {
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === null) continue;
    const nextPath = [...prefix, key];
    if (isPlainRecord(value)) {
      collectNestedFields(value, nextPath, opId, out);
    } else {
      out.push(describeLeafField(nextPath, value, opId));
    }
  }
}

/** Build top-level fields and grouped nested sub-sections (e.g. `config`) for an Offer Card. */
export function buildOfferEditorLayout(
  draft: Readonly<Record<string, unknown>>,
  opId: string,
): OfferEditorLayout {
  const topFields: OfferFieldDescriptor[] = [];
  const groups: OfferFieldGroup[] = [];

  let configRecord: Record<string, unknown> | undefined;
  const nonNullEntries = Object.entries(draft).filter(
    ([, value]) => value !== undefined && value !== null,
  );
  const singlePatchWrapper =
    nonNullEntries.length === 1 &&
    nonNullEntries[0]?.[0] === "patch" &&
    isPlainRecord(nonNullEntries[0][1]);

  for (const [key, value] of nonNullEntries) {
    if (isPlainRecord(value)) {
      if (key === "config") {
        configRecord = value;
        continue;
      }
      if (key === "patch" && (opId === "settings.update" || singlePatchWrapper)) {
        collectNestedFields(value, [key], opId, topFields);
        continue;
      }
      const nestedFields: OfferFieldDescriptor[] = [];
      collectNestedFields(value, [key], opId, nestedFields);
      if (nestedFields.length > 0) {
        groups.push({
          key,
          label: humanizeFieldKey(key),
          fields: nestedFields,
        });
      }
      continue;
    }
    topFields.push(describeLeafField([key], value, opId));
  }

  // Always render nested `config` cleanly, and for `reflex.*` ensure kind-relevant config keys are editable.
  const isReflex = opId.startsWith("reflex.");
  const reflexKind = typeof draft.kind === "string" ? draft.kind.trim() : "";
  const kindSpecs = isReflex ? (REFLEX_CONFIG_KEYS_BY_KIND[reflexKind] ?? []) : [];

  if (configRecord !== undefined || kindSpecs.length > 0) {
    const cfg = configRecord ?? {};
    const configFields: OfferFieldDescriptor[] = [];
    collectNestedFields(cfg, ["config"], opId, configFields);

    const existingIds = new Set(configFields.map((f) => f.id));
    for (const spec of kindSpecs) {
      const id = `config.${spec.key}`;
      if (!existingIds.has(id)) {
        configFields.push(describeLeafField(["config", spec.key], undefined, opId, spec.control));
      }
    }

    if (configFields.length > 0) {
      groups.unshift({
        key: "config",
        label: isReflex ? "Trigger config" : "Config",
        fields: configFields,
      });
    }
  }

  return { topFields, groups };
}

/** Format a draft value for display inside an `<input>` or `<textarea>`. */
export function formatDraftControlValue(value: unknown, isArray?: boolean): string {
  if (value === undefined || value === null) return "";
  if (isArray && Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(", ");
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/** Parse an edited control string back into a typed draft value. */
export function parseDraftControlValue(
  raw: string,
  descriptor: OfferFieldDescriptor,
): unknown {
  if (descriptor.control === "number") {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (descriptor.isArray) {
    return raw
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  return raw;
}

/**
 * Produce a clean payload to send to `POST /api/ops/offers/:offerId/accept`
 * by omitting empty optional nested `config` entries left untouched during kind switches.
 */
export function buildOfferSubmitInput(
  draft: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const cleanObject = (obj: Readonly<Record<string, unknown>>, stripEmptyStrings: boolean): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (value === undefined) continue;
      if (stripEmptyStrings && typeof value === "string" && value.trim() === "") continue;
      if (isPlainRecord(value)) {
        const cleaned = cleanObject(value, true);
        if (Object.keys(cleaned).length > 0) {
          out[key] = cleaned;
        }
        continue;
      }
      out[key] = value;
    }
    return out;
  };
  return cleanObject(draft, false);
}
