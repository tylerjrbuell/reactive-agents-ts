/**
 * The chat snapshot a saved prompt can carry (server: `services/prompt-snapshot.ts`): the chat
 * session's agent config as it was when the prompt was saved, and optionally how the prompt runs
 * (`runAs`: a message, a /loop, or a goal). This module is the pure rule for saving one from the
 * session and for using one: what the summary says, what applying would change, whether to ask
 * first, and what each `runAs` starts through the existing /loop and /goal paths. No I/O here;
 * `prompt-snapshot-apply.ts` runs it.
 *
 * The server sweeps credentials before storing, so a stored config can be partial (`omitted`
 * names the keys): applying keeps the session's current value for those, never wipes it.
 */
import type { GoalWire, ScheduleWire } from "./goal-view.js";

/** A goal criterion as the goal endpoint takes it. */
export type SnapshotCriterion = { id?: string; text: string; check: { kind: "rubric" } | { kind: "must-include"; value: string } | { kind: "regex"; pattern: string } };

/** How using the prompt starts it; absent or `message` is the plain behavior (insert the text). */
export type PromptRunAs =
  | { kind: "message" }
  | { kind: "loop"; scheduleKind: "loop" | "cron"; spec: string; ttlMs?: number; maxCostUsd?: number }
  | { kind: "goal"; criteria?: SnapshotCriterion[]; budget?: { maxSegments?: number; maxCostUsd?: number; maxTokens?: number; maxWallClockMs?: number } };

/** What a prompt stores besides its text. */
export interface PromptSnapshot {
  config?: Record<string, unknown>;
  omitted?: string[];
  runAs?: PromptRunAs;
}

/** Session-owned keys: never part of a snapshot, never replaced by one. */
export const SESSION_KEYS: ReadonlySet<string> = new Set(["boundAgent", "runId", "seedTurns", "name"]);

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A snapshot from the wire; anything malformed or empty reads as none. */
export function normalizeSnapshot(raw: unknown): PromptSnapshot | null {
  if (!isObj(raw)) return null;
  const config = isObj(raw.config) && Object.keys(raw.config).length > 0 ? raw.config : undefined;
  const runAs = isObj(raw.runAs) && (raw.runAs.kind === "loop" || raw.runAs.kind === "goal") ? (raw.runAs as PromptRunAs) : undefined;
  const omitted = Array.isArray(raw.omitted) ? raw.omitted.filter((k): k is string => typeof k === "string") : undefined;
  if (!config && !runAs) return null;
  return { ...(config ? { config } : {}), ...(omitted && omitted.length > 0 ? { omitted } : {}), ...(runAs ? { runAs } : {}) };
}

/** The config part of the session's stored config: the keys a snapshot may hold. */
export function snapshotableConfig(cfg: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) if (!SESSION_KEYS.has(k) && v !== undefined && v !== null) out[k] = v;
  return out;
}

/** The small badge a prompt row shows, or null for a plain prompt. */
export function snapshotBadge(s: PromptSnapshot | null | undefined): string | null {
  if (!s) return null;
  const run = s.runAs && s.runAs.kind !== "message" ? s.runAs.kind : null;
  if (s.config && run) return `config + ${run}`;
  return s.config ? "config" : run;
}

const short = (s: string, n = 60): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const count = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;

/** A readable list of what a config holds (one short line per setting group); never prints secrets. */
export function configSummary(config: Readonly<Record<string, unknown>>): string[] {
  const lines: string[] = [];
  const used = new Set<string>();
  const take = (...keys: string[]): void => keys.forEach((k) => used.add(k));
  if (typeof config.provider === "string" || typeof config.model === "string") {
    lines.push(`Model: ${[config.provider, config.model].filter((x): x is string => typeof x === "string").join(" / ")}`);
    take("provider", "model");
  }
  if (typeof config.strategy === "string") lines.push(`Strategy: ${config.strategy}`), take("strategy");
  const persona = config.persona;
  if (isObj(persona)) lines.push(`Persona${typeof persona.name === "string" ? `: ${persona.name}` : ""}`), take("persona");
  if (typeof config.systemPrompt === "string") lines.push("System prompt"), take("systemPrompt");
  if (Array.isArray(config.tools)) lines.push(`Tools: ${config.tools.length === 0 ? "none" : count(config.tools.length, "selection")}`), take("tools");
  if (Array.isArray(config.mcpServerIds) && config.mcpServerIds.length > 0) lines.push(`MCP: ${count(config.mcpServerIds.length, "server")}`), take("mcpServerIds");
  if (config.enableTools === false) lines.push("Tools off"), take("enableTools");
  if (config.terminalTools === true) lines.push("Terminal on"), take("terminalTools", "terminalShellOptions");
  if (typeof config.workspace === "string") {
    const roots = Array.isArray(config.additionalRoots) ? config.additionalRoots.length : 0;
    lines.push(`Workspace: ${short(config.workspace)}${roots > 0 ? ` + ${count(roots, "extra folder")}` : ""}`);
    take("workspace", "additionalRoots");
  }
  if (typeof config.maxIterations === "number") lines.push(`Max iterations: ${config.maxIterations}`), take("maxIterations");
  const rest = Object.keys(config).filter((k) => !used.has(k) && !SESSION_KEYS.has(k));
  if (rest.length > 0) lines.push(`${count(rest.length, "other setting")}`);
  return lines;
}

/** One line for what a `runAs` will do with `text`; empty for a message. */
export function runAsSummary(runAs: PromptRunAs | undefined, text: string): string {
  if (!runAs || runAs.kind === "message") return "";
  if (runAs.kind === "loop") {
    const when = runAs.scheduleKind === "cron" ? `on schedule "${runAs.spec}"` : `every ${runAs.spec}`;
    return `Re-runs ${when}: ${short(text, 80)}`;
  }
  const b = runAs.budget;
  const limits = [b?.maxSegments ? count(b.maxSegments, "segment") : "", b?.maxCostUsd ? `$${b.maxCostUsd}` : "", b?.maxTokens ? `${b.maxTokens} tokens` : ""].filter(Boolean);
  return `Pursues the goal: ${short(text, 80)}${limits.length > 0 ? ` (up to ${limits.join(", ")})` : " (default budget)"}`;
}

/** The run settings an open chat currently has that a prompt could save (each offered, default off). */
export interface CapturedRunAs {
  loop?: PromptRunAs;
  goal?: PromptRunAs;
}

/** A goal criterion's check as a snapshot keeps it, or null when the wire did not carry the pattern or value (an older server). */
function snapshotCheckOf(check: GoalWire["criteria"][number]["check"]): SnapshotCriterion["check"] | null {
  if (check.kind === "rubric") return { kind: "rubric" };
  if (check.kind === "regex") return check.pattern ? { kind: "regex", pattern: check.pattern } : null;
  return check.value ? { kind: "must-include", value: check.value } : null;
}

/** The loop a snapshot keeps: its schedule plus its lifetime (`expiresAt - createdAt`) and per-fire cost cap when the wire has them. */
function loopRunAsOf(s: ScheduleWire): PromptRunAs {
  const ttlMs = s.createdAt !== undefined ? s.expiresAt - s.createdAt : 0;
  return {
    kind: "loop",
    scheduleKind: s.kind,
    spec: s.spec,
    ...(ttlMs > 0 ? { ttlMs } : {}),
    ...(s.maxCostUsd !== undefined && s.maxCostUsd > 0 ? { maxCostUsd: s.maxCostUsd } : {}),
  };
}

/** What the session's active loop and goal hold. A finished goal or an expired loop is not offered. */
export function captureRunAs(goal: GoalWire | null, schedules: readonly ScheduleWire[], now: number = Date.now()): CapturedRunAs {
  const live = schedules.find((s) => s.expiresAt > now);
  const goalLive = goal && (goal.status === "active" || goal.status === "paused" || goal.status === "proposed") ? goal : null;
  const criteria = (goalLive?.criteria ?? []).flatMap((c): SnapshotCriterion[] => {
    const check = snapshotCheckOf(c.check);
    return check ? [{ id: c.id, text: c.text, check }] : [];
  });
  const budget = goalLive ? { maxSegments: goalLive.budget.maxSegments, ...(goalLive.budget.maxCostUsd ? { maxCostUsd: goalLive.budget.maxCostUsd } : {}), ...(goalLive.budget.maxTokens ? { maxTokens: goalLive.budget.maxTokens } : {}), ...(goalLive.budget.maxWallClockMs ? { maxWallClockMs: goalLive.budget.maxWallClockMs } : {}) } : undefined;
  return {
    ...(live ? { loop: loopRunAsOf(live) } : {}),
    ...(goalLive ? { goal: { kind: "goal", ...(criteria.length > 0 ? { criteria } : {}), ...(budget ? { budget } : {}) } as PromptRunAs } : {}),
  };
}

/** What the save form holds. */
export interface SnapshotChoice {
  includeConfig: boolean;
  /** `message` keeps today's behavior. */
  runAs: "message" | "loop" | "goal";
}

/** The snapshot to save for a choice, or null (a plain prompt) when it holds nothing. */
export function buildSnapshot(cfg: Readonly<Record<string, unknown>>, choice: SnapshotChoice, captured: CapturedRunAs): PromptSnapshot | null {
  const config = choice.includeConfig ? snapshotableConfig(cfg) : {};
  const runAs = choice.runAs === "loop" ? captured.loop : choice.runAs === "goal" ? captured.goal : undefined;
  return normalizeSnapshot({ ...(Object.keys(config).length > 0 ? { config } : {}), ...(runAs ? { runAs } : {}) });
}

/** Stable JSON (sorted keys) so equal configs compare equal whatever their key order. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/** One setting a snapshot would change. */
export interface ConfigChange {
  readonly key: string;
  readonly kind: "added" | "changed" | "removed";
}

/** What applying a snapshot's config does to the session. */
export interface ConfigPlan {
  /** `none` = nothing to change, `refuse-bound` = the chat is bound to a saved agent. */
  readonly action: "none" | "apply" | "refuse-bound";
  /** The whole config the session will hold afterwards (what the replace sends). */
  readonly target: Record<string, unknown>;
  readonly changes: readonly ConfigChange[];
  /** Ask first: it replaces or removes settings, or changes the model or tools. */
  readonly needsConfirm: boolean;
  /** The agent the chat is bound to, when `action` is `refuse-bound`. */
  readonly boundTo?: string;
}

const CRITICAL: ReadonlySet<string> = new Set(["provider", "model", "tools", "mcpServerIds", "enableTools", "terminalTools", "workspace", "additionalRoots"]);

/**
 * Compare a snapshot with the session's config. Keys the sweep omitted keep their current value. Pure.
 * @param boundTo - the saved agent's name when the chat is bound to one.
 */
export function planConfigApply(snapshot: PromptSnapshot, cfg: Readonly<Record<string, unknown>>, boundTo?: string): ConfigPlan {
  const current = snapshotableConfig(cfg);
  if (!snapshot.config) return { action: "none", target: current, changes: [], needsConfirm: false };
  if (boundTo !== undefined) return { action: "refuse-bound", target: current, changes: [], needsConfirm: false, boundTo };
  const target: Record<string, unknown> = { ...snapshot.config };
  for (const k of snapshot.omitted ?? []) {
    if (k in current) target[k] = current[k];
    else delete target[k];
  }
  const changes: ConfigChange[] = [];
  for (const k of new Set([...Object.keys(current), ...Object.keys(target)])) {
    const had = k in current;
    const has = k in target;
    if (had && has && stable(current[k]) === stable(target[k])) continue;
    changes.push({ key: k, kind: !had ? "added" : !has ? "removed" : "changed" });
  }
  const needsConfirm = changes.some((c) => c.kind !== "added" || CRITICAL.has(c.key));
  return { action: changes.length > 0 ? "apply" : "none", target, changes, needsConfirm };
}

/** Words for the changes, for the confirm dialog and the note: `model, strategy changed; terminalTools removed`. */
export function changeWords(changes: readonly ConfigChange[]): string {
  const by = (kind: ConfigChange["kind"]): string[] => changes.filter((c) => c.kind === kind).map((c) => c.key);
  return (["changed", "added", "removed"] as const)
    .map((k) => (by(k).length > 0 ? `${by(k).join(", ")} ${k}` : ""))
    .filter(Boolean)
    .join("; ");
}

/** What starting a `runAs` calls on the existing paths: the schedule body, or the goal proposal. */
export type RunAsStart =
  | { readonly kind: "loop"; readonly scheduleKind: "loop" | "cron"; readonly spec: string; readonly prompt: string; readonly ttlMs?: number; readonly maxCostUsd?: number }
  | { readonly kind: "goal"; readonly objective: string; readonly criteria?: SnapshotCriterion[]; readonly budget?: NonNullable<Extract<PromptRunAs, { kind: "goal" }>["budget"]> };

/** The start for a `runAs` with the prompt's final text (variables filled); null for a message. */
export function runAsStart(runAs: PromptRunAs | undefined, text: string): RunAsStart | null {
  if (!runAs || runAs.kind === "message") return null;
  if (runAs.kind === "loop") {
    return { kind: "loop", scheduleKind: runAs.scheduleKind, spec: runAs.spec, prompt: text, ...(runAs.ttlMs ? { ttlMs: runAs.ttlMs } : {}), ...(runAs.maxCostUsd ? { maxCostUsd: runAs.maxCostUsd } : {}) };
  }
  return { kind: "goal", objective: text, ...(runAs.criteria ? { criteria: runAs.criteria } : {}), ...(runAs.budget ? { budget: runAs.budget } : {}) };
}
