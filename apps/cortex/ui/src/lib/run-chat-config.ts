/**
 * What "Continue in chat" can carry over from a run, and what it cannot.
 *
 * A run Cortex started stores its launch snapshot (`launchParams`). A run an external
 * process reported (for example `rax serve` through the Cortex reporter) has none:
 * its only record of the config is `AgentStarted.config`, the run-started config the
 * harness stamps. That record is a summary (`builder.provider`, `builder.model`,
 * `builder.maxIterations`, `builder.memoryTier`, `builder.tools` as a count plus the
 * meta-tool names, and the harness `mechanisms`), not a replayable builder config.
 * This module maps the part of it a chat can express into the chat body and names
 * every part that falls back to chat defaults, so the UI never reports "defaults"
 * without saying which fields and why. Pure: no fetch, no store.
 */

/** Where a chat session's config came from. */
export type ChatConfigSource = "saved-agent" | "snapshot" | "run-started" | "reported" | "defaults";

/** One field the chat could not inherit and the reason. */
export interface ChatConfigFallback {
  readonly field: string;
  readonly reason: string;
}

/** The honest account of one "Continue in chat": what was inherited, what fell back. */
export interface ChatConfigReport {
  readonly source: ChatConfigSource;
  /** Field names the chat took from the run (or from its saved agent). */
  readonly inherited: readonly string[];
  /** Field names the chat runs on defaults for, each with the reason. */
  readonly defaulted: readonly ChatConfigFallback[];
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
const rec = (v: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Readonly<Record<string, unknown>>) : undefined;

/** The run-started config: `config` of the first `AgentStarted` event, when the run recorded one. */
export function runStartedConfigOf(events: readonly { readonly type: string; readonly payload?: unknown }[]): Readonly<Record<string, unknown>> | undefined {
  for (const e of events) {
    if (e.type !== "AgentStarted") continue;
    return rec(rec(e.payload)?.config);
  }
  return undefined;
}

/** The agent config fields a run-started record maps onto in a chat body. */
export interface RunStartedChatConfig {
  readonly config: Readonly<Record<string, unknown>>;
  /** Builder facts the record holds that a chat cannot restore, with the reason. */
  readonly notRestorable: readonly ChatConfigFallback[];
}

/**
 * Map `AgentStarted.config` to chat body fields. Takes `builder.provider`,
 * `builder.model` and `builder.maxIterations`; `strategy` comes from the run's
 * resolved strategy (the config record does not carry it). Fields the record holds
 * only in summary form are returned in `notRestorable` instead of being guessed.
 */
export function chatConfigFromRunStarted(startedConfig: unknown, strategy?: string): RunStartedChatConfig {
  const builder = rec(rec(startedConfig)?.builder);
  const config: Record<string, unknown> = {};
  const notRestorable: ChatConfigFallback[] = [];
  const provider = str(builder?.provider);
  // Provider and model travel as a pair: a model without its provider names nothing.
  if (provider) {
    config.provider = provider;
    const model = str(builder?.model);
    if (model) config.model = model;
  }
  const maxIterations = num(builder?.maxIterations);
  if (maxIterations !== undefined) config.maxIterations = maxIterations;
  const strat = str(strategy);
  if (strat) config.strategy = strat;
  if (builder?.tools !== undefined) notRestorable.push({ field: "tools", reason: "the run recorded a count of built-in tools, not their names" });
  if (builder?.memoryTier !== undefined) notRestorable.push({ field: "memory", reason: "the run recorded a memory tier, not the working, episodic and semantic switches" });
  return { config, notRestorable };
}

/** Fields no run record carries, one short name each so the notice can list them. */
const NEVER_RECORDED_FIELDS = ["persona", "prompt", "guardrails", "MCP", "workspace"] as const;
const neverRecorded = (reason: string): ChatConfigFallback[] => NEVER_RECORDED_FIELDS.map((field) => ({ field, reason }));

/** Report for a run that has a launch snapshot or a saved agent: nothing fell back. */
export function snapshotReport(source: "snapshot" | "saved-agent", inherited: readonly string[]): ChatConfigReport {
  return { source, inherited, defaulted: [] };
}

/** Report for a run that has only its run-started record (an externally reported run). */
export function runStartedReport(mapped: RunStartedChatConfig, providerFromDefaults: boolean): ChatConfigReport {
  const inherited = Object.keys(mapped.config);
  const defaulted: ChatConfigFallback[] = [
    ...(providerFromDefaults ? [{ field: "provider and model", reason: "the run reported neither" }] : []),
    ...mapped.notRestorable,
    ...neverRecorded("an externally reported run has no launch snapshot"),
  ];
  return { source: providerFromDefaults ? "defaults" : "run-started", inherited, defaulted };
}

/** Report for a run with no snapshot and no run-started config (provider/model from vitals or defaults). */
export function unrecordedReport(inherited: readonly string[], providerFromDefaults: boolean): ChatConfigReport {
  return {
    source: providerFromDefaults ? "defaults" : "reported",
    inherited,
    defaulted: [
      ...(providerFromDefaults ? [{ field: "provider and model", reason: "the run reported neither" }] : []),
      ...neverRecorded("the run recorded no launch settings"),
    ],
  };
}

/** Longest toast body that still lists what was kept. */
const NOTICE_MAX = 110;

/**
 * The toast text for a report. Short on purpose: field names only, no reasons (the
 * reasons stay on `report.defaulted`). With nothing defaulted there is a title and no body.
 */
export function chatConfigNotice(report: ChatConfigReport): { readonly title: string; readonly message?: string } {
  if (report.defaulted.length === 0) return { title: "Chat opened with this run's config" };
  const kept = report.inherited.map((f) => (f === "maxIterations" ? "iterations" : f)).join(", ");
  const fell = report.defaulted.map((d) => d.field).join(", ");
  const full = `${kept ? `Kept: ${kept}. ` : ""}Defaults: ${fell}.`;
  // The toast stays short: when the full line is long, name only what fell back (the title says the rest was kept).
  return { title: "Chat opened from this run", message: full.length > NOTICE_MAX ? `Defaults: ${fell}.` : full };
}
