/**
 * Run settings a saved prompt brings (`cortex_prompts.attachments_json`, beside its tools): the
 * strategy, model (+ provider), workspace and skills of the task recipe. Picking the prompt applies
 * them to the agent config in hand; this is the pure rule. Names are the `AgentConfig` ones
 * (`strategy`, `provider`, `model`, `workspace`, `skills.paths` / `skills.activate`), never a second model.
 *
 * Rules: an unset hint changes nothing; a set one overrides its field; skills are unioned like tools
 * (never removed). A hint whose target cannot be used now (unknown strategy, provider without a key,
 * a refused workspace) is skipped and named. Undo restores the previous value of exactly the fields the
 * pick changed, and only while the field still holds what the pick set (a later edit by the user stays).
 * Provider and model travel as a pair in the editor; a provider hint with no model leaves the model as is.
 */

/** The hints a prompt carries; each absent when unset. Server `PromptAttachments` has the same keys. */
export interface PromptRunHints {
  strategy?: string;
  provider?: string;
  model?: string;
  workspace?: string;
  skills?: { paths: string[]; activate: string[] };
}

/** Config fields the rule reads; a desk `AgentConfig` and a chat session's stored config both fit. */
export interface RunHintFields {
  strategy?: unknown;
  provider?: unknown;
  model?: unknown;
  workspace?: unknown;
  skills?: unknown;
}

/** What can be used right now; every part is optional because a lookup that failed must never block a pick. */
export interface RunHintAvailability {
  /** Known strategy ids (the capability manifest). */
  readonly strategies?: ReadonlySet<string>;
  /** Provider id to the reason it cannot be picked (`chat-provider-pick.ts` `ProviderBlocks`). */
  readonly providerBlocks?: Readonly<Record<string, string>>;
  /** Workspace path to why the server refused it. */
  readonly workspaceProblems?: Readonly<Record<string, string>>;
}

/** The config fields a pick writes; spread into a desk config or PATCH to a chat session. */
export interface RunHintPatch {
  strategy?: string;
  provider?: string;
  model?: string;
  workspace?: string;
  skills?: { paths: string[]; activate?: string[]; global?: boolean };
}

type ScalarField = "strategy" | "provider" | "model" | "workspace";

/** One scalar field the pick changed: what it was and what the pick set it to. */
export interface RunHintChange {
  field: ScalarField;
  from: string;
  to: string;
}

export interface RunHintResult {
  /** What to write; null when nothing changed. */
  patch: RunHintPatch | null;
  changes: RunHintChange[];
  /** Skill folders and names the pick added (the config already had the rest). */
  addedSkills: { paths: string[]; activate: string[] };
  /** What changed, in words: `strategy plan-execute-reflect`, `model m`, `skills a, b`. */
  summary: string[];
  /** Hints left out, each with its reason. */
  skipped: string[];
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const clean = (v: unknown): string[] => [...new Set(list(v).map((s) => s.trim()).filter((s) => s !== ""))];
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** Read the hints out of a wire `attachments` value; anything malformed or empty reads as unset. */
export function normalizeRunHints(raw: Record<string, unknown>): PromptRunHints {
  const strategy = text(raw.strategy);
  const provider = text(raw.provider);
  const model = text(raw.model);
  const workspace = text(raw.workspace);
  const s = rec(raw.skills);
  const paths = clean(s.paths);
  const activate = clean(s.activate);
  return {
    ...(strategy ? { strategy } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(workspace ? { workspace } : {}),
    ...(paths.length > 0 || activate.length > 0 ? { skills: { paths, activate } } : {}),
  };
}

/** True when the prompt sets any run hint. */
export function hasRunHints(h: PromptRunHints): boolean {
  return Boolean(h.strategy || h.provider || h.model || h.workspace || (h.skills && (h.skills.paths.length > 0 || h.skills.activate.length > 0)));
}

/** One item per non-blank line of a textarea, trimmed (the skills lists in the editor). */
export function linesOf(s: string): string[] {
  return s.split("\n").map((l) => l.trim()).filter((l) => l !== "");
}

/**
 * The editor's change rule: set the given hints on `a` and keep everything else. A blank value clears its
 * hint (the key is removed), emptied skills are removed, and a provider that is cleared or switched takes
 * the model with it (the model belonged to the old provider) unless the change names one.
 */
export function withRunHints<T extends PromptRunHints>(a: T, change: PromptRunHints): T {
  const out: PromptRunHints = { ...a };
  for (const k of ["strategy", "provider", "model", "workspace"] as const) {
    if (!(k in change)) continue;
    const v = change[k]?.trim() ?? "";
    if (v === "") delete out[k];
    else out[k] = v;
  }
  if ("provider" in change && change.provider?.trim() !== a.provider && !("model" in change)) delete out.model;
  if ("skills" in change) {
    const s = change.skills;
    if (s && (s.paths.length > 0 || s.activate.length > 0)) out.skills = s;
    else delete out.skills;
  }
  return out as T;
}

/** Apply the hints to `cfg`. Pure; see the module note for the rules. */
export function applyRunHints(cfg: RunHintFields, hints: PromptRunHints, availability: RunHintAvailability = {}): RunHintResult {
  const patch: RunHintPatch = {};
  const changes: RunHintChange[] = [];
  const summary: string[] = [];
  const skipped: string[] = [];
  const set = (field: ScalarField, to: string, words: string): void => {
    patch[field] = to;
    changes.push({ field, from: str(cfg[field]), to });
    summary.push(words);
  };
  const differs = (field: ScalarField, to: string): boolean => str(cfg[field]) !== to;

  if (hints.strategy && differs("strategy", hints.strategy)) {
    if (availability.strategies && !availability.strategies.has(hints.strategy)) skipped.push(`strategy ${hints.strategy} (not a known strategy)`);
    else set("strategy", hints.strategy, `strategy ${hints.strategy}`);
  }

  // The model belongs to the provider in force after this pick; an unusable provider takes its model with it.
  let providerUsable = true;
  if (hints.provider && differs("provider", hints.provider)) {
    const block = availability.providerBlocks?.[hints.provider];
    if (block !== undefined) {
      providerUsable = false;
      skipped.push(`provider ${hints.provider} (${block})`);
    } else set("provider", hints.provider, `provider ${hints.provider}`);
  }
  if (hints.model) {
    if (!providerUsable) skipped.push(`model ${hints.model} (provider ${hints.provider} is not available)`);
    else if (differs("model", hints.model)) set("model", hints.model, `model ${hints.model}`);
  }

  if (hints.workspace && differs("workspace", hints.workspace)) {
    const problem = availability.workspaceProblems?.[hints.workspace];
    if (problem !== undefined) skipped.push(`workspace ${hints.workspace} (${problem})`);
    else set("workspace", hints.workspace, `workspace ${hints.workspace}`);
  }

  const current = rec(cfg.skills);
  const havePaths = list(current.paths);
  const haveActivate = list(current.activate);
  const addedSkills = {
    paths: (hints.skills?.paths ?? []).filter((p, i, a) => !havePaths.includes(p) && a.indexOf(p) === i),
    activate: (hints.skills?.activate ?? []).filter((n, i, a) => !haveActivate.includes(n) && a.indexOf(n) === i),
  };
  if (addedSkills.paths.length > 0 || addedSkills.activate.length > 0) {
    const activate = [...haveActivate, ...addedSkills.activate];
    const { activate: _drop, ...rest } = current;
    patch.skills = { ...rest, paths: [...havePaths, ...addedSkills.paths], ...(activate.length > 0 ? { activate } : {}) };
    summary.push(`skills ${[...addedSkills.activate, ...addedSkills.paths].join(", ")}`);
  }

  return { patch: summary.length > 0 ? patch : null, changes, addedSkills, summary, skipped };
}

/**
 * The patch that takes a pick back: each changed field returns to what it was, unless the user changed
 * it since (then it stays); the pick's skills are removed from the config as it is NOW.
 */
export function undoRunHints(cfg: RunHintFields, r: Pick<RunHintResult, "changes" | "addedSkills">): RunHintPatch {
  const patch: RunHintPatch = {};
  for (const c of r.changes) if (str(cfg[c.field]) === c.to) patch[c.field] = c.from;
  if (r.addedSkills.paths.length > 0 || r.addedSkills.activate.length > 0) {
    const current = rec(cfg.skills);
    const activate = list(current.activate).filter((n) => !r.addedSkills.activate.includes(n));
    const { activate: _drop, ...rest } = current;
    patch.skills = { ...rest, paths: list(current.paths).filter((p) => !r.addedSkills.paths.includes(p)), ...(activate.length > 0 ? { activate } : {}) };
  }
  return patch;
}
