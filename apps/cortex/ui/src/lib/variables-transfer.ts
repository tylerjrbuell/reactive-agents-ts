/**
 * Global variables in import and export, the UI side. The file format, validation and the plan are the
 * server's (`server/services/variable-transfer.ts`); this module reads the plan the three imports share
 * (variables file, prompt file, agent file), words it and builds the importer's choices for the wire; the calls to
 * the variables-file routes live in `variables-file.ts`. Pure.
 */

export type VariableAction = "create" | "same" | "keep" | "overwrite" | "rename" | "skip" | "map" | "needs-value" | "missing";
const ACTIONS: ReadonlySet<string> = new Set<VariableAction>(["create", "same", "keep", "overwrite", "rename", "skip", "map", "needs-value", "missing"]);

/** One variable of the plan. A secret never carries a value. */
export interface PlannedVariableView {
  readonly name: string;
  readonly action: VariableAction;
  /** The name the content uses after the import (differs on rename and map). */
  readonly finalName: string;
  readonly type: string;
  readonly secret: boolean;
  /** Whether the file carried it. */
  readonly bundled: boolean;
  readonly value?: string;
  readonly existingValue?: string;
  readonly description: string;
  readonly collides: boolean;
}

export type SatisfiedBy = "agent" | "global" | "builtin" | "missing";

/** How the target satisfies one name the imported content references (before the import). */
export interface VariableUseView {
  readonly name: string;
  readonly satisfiedBy: SatisfiedBy;
  readonly type?: string;
  readonly secret?: boolean;
}

/** The plan every import preview shows for its variables. */
export interface VariablesPlanView {
  readonly items: readonly PlannedVariableView[];
  readonly uses: readonly VariableUseView[];
  readonly counts: Readonly<Record<VariableAction, number>>;
  readonly renames: readonly { readonly from: string; readonly to: string }[];
  readonly notes: readonly string[];
  /** The plain globals here a variable may be mapped to. */
  readonly mapTargets: readonly string[];
}

/** A choice for one variable: `create`, `skip`, `keep`, `overwrite`, `rename`, `map:<existing>`, or `missing` (leave it). */
export type DecisionValue = string;

/** The importer's choices: a default for name collisions and a decision per variable. */
export interface ChoicesView {
  readonly collision: "keep" | "overwrite" | "rename";
  readonly byName: Readonly<Record<string, DecisionValue>>;
}

/** The collision choices, in the order the picker lists them. */
export const COLLISION_CHOICES: readonly { readonly value: ChoicesView["collision"]; readonly label: string; readonly description: string }[] = [
  { value: "keep", label: "Keep mine", description: "Keep the value defined here; do not import the file's." },
  { value: "overwrite", label: "Replace it", description: "Replace the value defined here with the file's." },
  { value: "rename", label: "Keep both", description: "Save the file's variable under a new name such as “name_2”." },
];

/** The starting choices: keep the target's value on a collision, no per-variable decisions. */
export const defaultChoices = (): ChoicesView => ({ collision: "keep", byName: {} });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** The server's plan, or undefined when it is not one. */
export function parsePlanView(v: unknown): VariablesPlanView | undefined {
  if (!isRecord(v) || !Array.isArray(v.items) || !Array.isArray(v.uses) || !isRecord(v.counts)) return undefined;
  const items: PlannedVariableView[] = [];
  for (const raw of v.items) {
    if (!isRecord(raw) || typeof raw.action !== "string" || !ACTIONS.has(raw.action)) return undefined;
    items.push({
      name: text(raw.name),
      action: raw.action as VariableAction,
      finalName: text(raw.finalName),
      type: text(raw.type),
      secret: raw.secret === true,
      bundled: raw.bundled === true,
      ...(typeof raw.value === "string" ? { value: raw.value } : {}),
      ...(typeof raw.existingValue === "string" ? { existingValue: raw.existingValue } : {}),
      description: text(raw.description),
      collides: raw.collides === true,
    });
  }
  const uses: VariableUseView[] = v.uses.filter(isRecord).map((u) => ({
    name: text(u.name),
    satisfiedBy: (["agent", "global", "builtin"] as const).find((s) => s === u.satisfiedBy) ?? "missing",
    ...(typeof u.type === "string" ? { type: u.type } : {}),
    ...(u.secret === true ? { secret: true } : {}),
  }));
  const c = v.counts;
  const counts = Object.fromEntries([...ACTIONS].map((a) => [a, typeof c[a] === "number" ? c[a] : 0])) as Record<VariableAction, number>;
  const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);
  const renames = (Array.isArray(v.renames) ? v.renames : []).filter(isRecord).map((r) => ({ from: text(r.from), to: text(r.to) }));
  return { items, uses, counts, renames, notes: strings(v.notes), mapTargets: strings(v.mapTargets) };
}

/** True when the plan has anything the importer should see: anything but variables already satisfied here. */
export const planNeedsAttention = (plan: VariablesPlanView): boolean => plan.items.some((i) => i.action !== "same");

const ACTION_LABEL: Readonly<Record<VariableAction, string>> = {
  create: "Will be created",
  same: "Already here",
  keep: "Keeps your value",
  overwrite: "Replaces your value",
  rename: "Saved under a new name",
  skip: "Skipped",
  map: "Uses one you have",
  "needs-value": "Needs a value here",
  missing: "Not defined",
};
/** The plan action in a few plain words. */
export const actionLabel = (a: VariableAction): string => ACTION_LABEL[a];

const USE_LABEL: Readonly<Record<SatisfiedBy, string>> = { agent: "set by the agent", global: "global variable", builtin: "built-in", missing: "not defined here" };
/** How a referenced name is satisfied, in plain words. */
export const useLabel = (s: SatisfiedBy): string => USE_LABEL[s];

/** One choice offered for a variable. */
export interface DecisionOption {
  readonly value: DecisionValue;
  readonly label: string;
}

/** The choice that matches what the plan does now. */
export function decisionOf(i: PlannedVariableView): DecisionValue {
  return i.action === "map" ? `map:${i.finalName}` : i.action === "rename" ? "rename" : i.action;
}

/** The choices for one variable (none for a variable already here or a secret: nothing to decide). */
export function decisionOptions(i: PlannedVariableView, mapTargets: readonly string[]): DecisionOption[] {
  if (i.action === "same" || i.action === "needs-value" || i.secret) return [];
  const maps = mapTargets.filter((t) => t !== i.name).map((t) => ({ value: `map:${t}`, label: `Use my {{${t}}}` }));
  if (i.action === "missing") return [{ value: "missing", label: "Leave it, define it later" }, ...maps];
  const head: DecisionOption[] = i.collides
    ? [
        { value: "keep", label: "Keep my value" },
        { value: "overwrite", label: "Replace with the file's" },
        { value: "rename", label: "Save the file's as a new name" },
      ]
    : [{ value: "create", label: "Create it with the file's value" }];
  return [...head, { value: "skip", label: "Skip it" }, ...maps];
}

/** A decision as the wire carries it; `missing` (leave it) is no decision. */
export function parseDecision(v: DecisionValue): { action: string; to?: string } | undefined {
  if (v === "missing") return undefined;
  if (v.startsWith("map:")) return { action: "map", to: v.slice("map:".length) };
  return { action: v };
}

/** `choices` with `name` decided as `value` (a copy; `missing` removes the decision). */
export function withDecision(choices: ChoicesView, name: string, value: DecisionValue): ChoicesView {
  const rest = Object.entries(choices.byName).filter(([k]) => k !== name);
  const byName = Object.fromEntries(parseDecision(value) === undefined ? rest : [...rest, [name, value]]);
  return { ...choices, byName };
}

/** The choices as the routes take them (`VariableChoicesBody`). */
export function choicesBody(c: ChoicesView): { collision: ChoicesView["collision"]; byName?: Record<string, { action: string; to?: string }> } {
  const entries = Object.entries(c.byName).flatMap(([name, v]) => {
    const d = parseDecision(v);
    return d === undefined ? [] : [[name, d] as const];
  });
  return { collision: c.collision, ...(entries.length > 0 ? { byName: Object.fromEntries(entries) } : {}) };
}
