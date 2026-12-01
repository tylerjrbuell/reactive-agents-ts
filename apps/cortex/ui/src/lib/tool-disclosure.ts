/**
 * Tool disclosure choices and the schema budget: one pure module for the Builder's Tools
 * section and the chat `/tools` picker (no duplicated lists). Maps to the framework's
 * `.withTools({ disclosure, schemaBudget })` through `rawConfig.tools`; Cortex never
 * re-defaults either (a cleared value means the framework default).
 */

/** Framework `.withTools({ disclosure })` values: how permitted tools are shown, never which are permitted. */
export type DisclosureChoice = "auto" | "all" | "discover";

/** Auto first: it is the framework default on every tier. */
export const DISCLOSURE_CHOICES: readonly DisclosureChoice[] = ["auto", "all", "discover"];

/** Short description of each choice (picker rows, Select descriptions, the summary line). */
export const disclosureLabel: Readonly<Record<DisclosureChoice, string>> = {
  auto: "fits tool schemas into a token budget, the rest as a name index",
  all: "every permitted tool's full schema, no budget",
  discover: "no schemas until the model calls discover-tools",
};

/**
 * Mirror of the framework's default `schemaBudget` (tokens per turn, `packages/reasoning` tool
 * schema allocator). Shown only as a placeholder and in summaries; never written into a config.
 */
export const FRAMEWORK_DEFAULT_SCHEMA_BUDGET = 4000;

/** Framework floor: `schemaBudget` below this throws `ToolsOptionError`. */
export const MIN_SCHEMA_BUDGET = 500;

/**
 * A saved disclosure value as a current choice. Legacy `index` (an alias of Auto in the
 * framework), `tier`, and anything unknown load as Auto: an old saved agent never errors.
 */
export function normalizeDisclosure(saved: unknown): DisclosureChoice {
  return saved === "all" || saved === "discover" ? saved : "auto";
}

/** Result of reading the budget field: a `value`, nothing (empty = framework default), or an `error` to show inline. */
export interface SchemaBudgetParse {
  readonly value?: number;
  readonly error?: string;
}

/** Field text to a budget: empty is valid (default); otherwise a whole number of at least {@link MIN_SCHEMA_BUDGET}. */
export function parseSchemaBudget(text: string): SchemaBudgetParse {
  const t = text.trim();
  if (t === "") return {};
  const n = /^\d+$/.test(t) ? Number(t) : Number.NaN;
  if (Number.isSafeInteger(n) && n >= MIN_SCHEMA_BUDGET) return { value: n };
  return { error: `Enter a whole number of tokens, ${MIN_SCHEMA_BUDGET} or more (or leave empty for the default ${FRAMEWORK_DEFAULT_SCHEMA_BUDGET}).` };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The stored `rawConfig.tools.schemaBudget`; undefined when unset (the framework default applies). */
export function schemaBudgetOf(rawConfig: unknown): number | undefined {
  const b = obj(obj(rawConfig).tools).schemaBudget;
  return typeof b === "number" && Number.isFinite(b) ? b : undefined;
}

/**
 * `rawConfig` with `tools.schemaBudget` set (or, with `undefined`, cleared), every other key kept.
 * An emptied `tools` object is dropped so a cleared field leaves the config as it was.
 */
export function schemaBudgetPatch(rawConfig: unknown, value: number | undefined): Record<string, unknown> {
  const raw = { ...obj(rawConfig) };
  const tools = { ...obj(raw.tools) };
  if (value === undefined) delete tools.schemaBudget;
  else tools.schemaBudget = value;
  if (Object.keys(tools).length > 0) raw.tools = tools;
  else delete raw.tools;
  return raw;
}
