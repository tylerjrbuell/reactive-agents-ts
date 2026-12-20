import { Effect } from "effect";
import { existsSync, readFileSync } from "node:fs";
import {
  RunStoreLive,
  RunStoreService,
  simulateTriggerRule,
  type StimulusEvaluated,
  type StimulusRuleConfig,
  type TriggerSimulationBreakdownEntry,
  type TriggerSimulationResult,
  type TriggerSimulationSample,
} from "@reactive-agents/runtime";
import { discoverDbPaths, NO_DB_LOCATIONS } from "./ps.js";
import { box, fail, kv, muted, section } from "../ui.js";

const HELP = `
  Usage: rax trigger simulate [options]

  Dry-run trigger simulation over recorded RunStore StimulusEvaluated history.
  Zero LLM calls, zero timers, zero writes.

  Options:
    --rule <id>           Only evaluate facts recorded for this rule id
    --rule-config <path>  JSON file with StimulusRuleConfig combinators to simulate
    --since <window>      Only include facts within the trailing window (e.g. 30m, 24h, 7d, 60s, 500ms)
    --db <path>           Only scan this RunStore db (skips glob discovery)
    --json                Output machine-readable JSON
    --help, -h            Show this help

  Example:
    rax trigger simulate --rule pr-review --rule-config ./rule.json --since 24h
`.trimEnd();

const DURATION_UNITS_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/;
const HH_MM_PATTERN = /^\d{2}:\d{2}$/;
const QUIET_HOURS_POLICIES = new Set(["defer", "drop", "digest"]);
const ALLOWED_RULE_CONFIG_KEYS = new Set(["dedupe", "debounce", "edgeTrigger", "quietHours"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate a parsed JSON object as a JSON-serializable {@link StimulusRuleConfig}
 * for `rax trigger simulate --rule-config <path>`.
 *
 * @throws Error when `raw` is not a plain object or contains invalid fields.
 */
export function parseRuleConfig(raw: unknown): StimulusRuleConfig {
  if (!isPlainObject(raw)) {
    throw new Error("Rule config must be a JSON object.");
  }

  for (const key of Object.keys(raw)) {
    if (key === "precheck" || key === "cancelOn") {
      throw new Error(
        `Rule config field "${key}" is function-valued and cannot be loaded from JSON. Omit it from --rule-config.`,
      );
    }
    if (!ALLOWED_RULE_CONFIG_KEYS.has(key)) {
      throw new Error(
        `Unknown rule config field "${key}". Allowed fields: dedupe, debounce, edgeTrigger, quietHours.`,
      );
    }
  }

  let dedupe: StimulusRuleConfig["dedupe"];
  if (raw.dedupe !== undefined) {
    if (!isPlainObject(raw.dedupe)) {
      throw new Error('Rule config field "dedupe" must be an object.');
    }
    if (typeof raw.dedupe.ttlMs !== "number" || !Number.isFinite(raw.dedupe.ttlMs) || raw.dedupe.ttlMs <= 0) {
      throw new Error('Rule config field "dedupe.ttlMs" must be a finite positive number.');
    }
    if (raw.dedupe.key !== undefined) {
      throw new Error('Rule config field "dedupe.key" is function-valued and cannot be loaded from JSON.');
    }
    dedupe = { ttlMs: raw.dedupe.ttlMs };
  }

  let debounce: StimulusRuleConfig["debounce"];
  if (raw.debounce !== undefined) {
    if (!isPlainObject(raw.debounce)) {
      throw new Error('Rule config field "debounce" must be an object.');
    }
    if (
      typeof raw.debounce.windowMs !== "number" ||
      !Number.isFinite(raw.debounce.windowMs) ||
      raw.debounce.windowMs <= 0
    ) {
      throw new Error('Rule config field "debounce.windowMs" must be a finite positive number.');
    }
    if (raw.debounce.key !== undefined) {
      throw new Error('Rule config field "debounce.key" is function-valued and cannot be loaded from JSON.');
    }
    debounce = { windowMs: raw.debounce.windowMs };
  }

  let edgeTrigger: StimulusRuleConfig["edgeTrigger"];
  if (raw.edgeTrigger !== undefined) {
    if (!isPlainObject(raw.edgeTrigger)) {
      throw new Error('Rule config field "edgeTrigger" must be an object.');
    }
    if (raw.edgeTrigger.stateHash !== undefined) {
      throw new Error(
        'Rule config field "edgeTrigger.stateHash" is function-valued and cannot be loaded from JSON.',
      );
    }
    const cooldownMs = raw.edgeTrigger.cooldownMs;
    if (cooldownMs !== undefined && (typeof cooldownMs !== "number" || !Number.isFinite(cooldownMs) || cooldownMs < 0)) {
      throw new Error('Rule config field "edgeTrigger.cooldownMs" must be a finite non-negative number.');
    }
    edgeTrigger = cooldownMs !== undefined ? { cooldownMs } : {};
  }

  let quietHours: StimulusRuleConfig["quietHours"];
  if (raw.quietHours !== undefined) {
    if (!isPlainObject(raw.quietHours)) {
      throw new Error('Rule config field "quietHours" must be an object.');
    }
    const { enabled, start, end, timezone, policy } = raw.quietHours;
    if (enabled !== undefined && typeof enabled !== "boolean") {
      throw new Error('Rule config field "quietHours.enabled" must be a boolean.');
    }
    if (typeof start !== "string" || !HH_MM_PATTERN.test(start)) {
      throw new Error('Rule config field "quietHours.start" must be a string matching HH:MM.');
    }
    if (typeof end !== "string" || !HH_MM_PATTERN.test(end)) {
      throw new Error('Rule config field "quietHours.end" must be a string matching HH:MM.');
    }
    if (timezone !== undefined && (typeof timezone !== "string" || timezone.trim().length === 0)) {
      throw new Error('Rule config field "quietHours.timezone" must be a non-empty string.');
    }
    if (policy !== undefined && (typeof policy !== "string" || !QUIET_HOURS_POLICIES.has(policy))) {
      throw new Error('Rule config field "quietHours.policy" must be one of: defer, drop, digest.');
    }
    quietHours = {
      start,
      end,
      ...(enabled !== undefined ? { enabled } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      ...(policy !== undefined ? { policy: policy as "defer" | "drop" | "digest" } : {}),
    };
  }

  return {
    ...(dedupe !== undefined ? { dedupe } : {}),
    ...(debounce !== undefined ? { debounce } : {}),
    ...(edgeTrigger !== undefined ? { edgeTrigger } : {}),
    ...(quietHours !== undefined ? { quietHours } : {}),
  };
}

/**
 * Load and validate a {@link StimulusRuleConfig} JSON file from disk.
 *
 * @throws Error when the file is missing, unreadable, invalid JSON, or fails validation.
 */
export function loadRuleConfig(configPath: string): StimulusRuleConfig {
  if (!existsSync(configPath)) {
    throw new Error(`Rule config file not found: ${configPath}`);
  }
  const text = readFileSync(configPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in rule config file "${configPath}": ${detail}`);
  }
  return parseRuleConfig(parsed);
}

/**
 * Parse a positive duration string such as `"24h"`, `"7d"`, `"30m"`, `"60s"`,
 * or `"500ms"` into milliseconds.
 *
 * @throws Error when `raw` is not a positive duration with a supported suffix.
 */
export function parseDurationMs(raw: string, flagName: string = "duration"): number {
  const trimmed = raw.trim();
  const match = DURATION_PATTERN.exec(trimmed);
  if (match === null) {
    throw new Error(
      `Invalid ${flagName} duration "${raw}". Expected a positive number with suffix ms, s, m, h, or d (e.g. 24h, 7d, 30m).`,
    );
  }
  const amount = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(amount) || amount <= 0 || unit === undefined) {
    throw new Error(`Invalid ${flagName} duration "${raw}". Duration must be greater than zero.`);
  }
  const multiplier = DURATION_UNITS_MS[unit];
  if (multiplier === undefined) {
    throw new Error(`Unsupported duration unit "${unit}" in "${raw}".`);
  }
  return Math.floor(amount * multiplier);
}

/**
 * Parse a trailing duration window such as `"24h"`, `"7d"`, `"30m"`, `"60s"`,
 * or `"500ms"` into an epoch-millisecond lower bound relative to `nowMs`.
 *
 * @throws Error when `raw` is not a positive duration with a supported suffix.
 */
export function parseSinceWindow(raw: string, nowMs: number = Date.now()): number {
  return Math.floor(nowMs - parseDurationMs(raw, "--since"));
}

/**
 * Read {@link StimulusEvaluated} facts from the given RunStore SQLite paths
 * without writing or invoking any LLM.
 */
export async function collectStimulusEvaluations(
  dbPaths: readonly string[],
  filter: { readonly ruleId?: string; readonly since?: number } = {},
): Promise<StimulusEvaluated[]> {
  const queryFilter = {
    ...(filter.ruleId !== undefined ? { ruleId: filter.ruleId } : {}),
    ...(filter.since !== undefined ? { since: filter.since } : {}),
  };

  const collected: StimulusEvaluated[] = [];
  for (const dbPath of dbPaths) {
    const facts = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        return yield* store.listStimulusEvaluations(queryFilter);
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );
    collected.push(...facts);
  }

  return collected.sort(
    (a, b) => a.timestamp - b.timestamp || a.evaluationId.localeCompare(b.evaluationId),
  );
}

function formatBreakdownTable(
  title: string,
  entries: readonly TriggerSimulationBreakdownEntry[],
): string[] {
  const lines: string[] = [];
  lines.push(section(title));
  const keyWidth = Math.max(12, ...entries.map((entry) => entry.key.length)) + 2;
  lines.push(
    `  ${"KEY".padEnd(keyWidth)} ${"TOTAL".padStart(6)} ${"FIRE".padStart(6)} ${"DEDUP".padStart(6)} ${"DEBN".padStart(6)} ${"EDGE".padStart(6)} ${"PRE".padStart(6)} ${"QUIET".padStart(6)} ${"CNCL".padStart(6)}`,
  );
  for (const entry of entries) {
    lines.push(
      `  ${entry.key.padEnd(keyWidth)} ${String(entry.totalEvaluated).padStart(6)} ${String(entry.wouldFire).padStart(6)} ${String(entry.deduped).padStart(6)} ${String(entry.debounced).padStart(6)} ${String(entry.edgeSuppressed).padStart(6)} ${String(entry.precheckSkipped).padStart(6)} ${String(entry.quietHoursDeferred).padStart(6)} ${String(entry.cancelled).padStart(6)}`,
    );
  }
  return lines;
}

function formatSampleLines(
  label: string,
  samples: readonly TriggerSimulationSample[],
): string[] {
  if (samples.length === 0) return [];
  const lines: string[] = [`  ${label}:`];
  for (const sample of samples) {
    lines.push(
      `    - [${sample.outcome}] ${sample.ruleId} (${sample.entityKey}) — ${sample.reason}`,
    );
  }
  return lines;
}

/**
 * Render a deterministic, human-readable summary table for a trigger simulation.
 */
export function formatSimulationSummary(
  result: TriggerSimulationResult,
  meta: {
    readonly dbPaths: readonly string[];
    readonly ruleId?: string;
    readonly ruleConfigPath?: string;
    readonly since?: string;
  },
): string {
  const lines: string[] = [];
  lines.push(section("Trigger Simulation"));
  lines.push(kv("databases", String(meta.dbPaths.length)));
  if (meta.ruleId !== undefined) {
    lines.push(kv("rule", meta.ruleId));
  }
  if (meta.ruleConfigPath !== undefined) {
    lines.push(kv("rule config", meta.ruleConfigPath));
  }
  if (meta.since !== undefined) {
    lines.push(kv("since", meta.since));
  }

  lines.push(section("Totals"));
  const rows: ReadonlyArray<readonly [string, number]> = [
    ["total evaluated", result.totalEvaluated],
    ["fired", result.wouldFire],
    ["deduped", result.deduped],
    ["debounced", result.debounced],
    ["edge_suppressed", result.edgeSuppressed],
    ["precheck_skipped", result.precheckSkipped],
    ["quiet_hours_deferred", result.quietHoursDeferred],
    ["cancelled", result.cancelled],
  ];
  for (const [label, count] of rows) {
    lines.push(`  ${label.padEnd(22)} ${String(count).padStart(6)}`);
  }

  if (result.byRule.length > 0) {
    lines.push(...formatBreakdownTable("By Rule", result.byRule));
  }

  if (result.byEntity.length > 0) {
    lines.push(...formatBreakdownTable("By Entity", result.byEntity));
  }

  const firedLines = formatSampleLines("Fired", result.samples.fired);
  const suppressedLines = formatSampleLines("Suppressed", result.samples.suppressed);
  if (firedLines.length > 0 || suppressedLines.length > 0) {
    lines.push(section("Samples"));
    lines.push(...firedLines, ...suppressedLines);
  }

  return lines.join("\n");
}

interface ParsedSimulateArgs {
  readonly help: boolean;
  readonly json: boolean;
  readonly ruleId?: string;
  readonly ruleConfigPath?: string;
  readonly since?: string;
  readonly dbPath?: string;
  readonly error?: string;
}

function parseSimulateArgs(args: readonly string[]): ParsedSimulateArgs {
  let help = false;
  let json = false;
  let ruleId: string | undefined;
  let ruleConfigPath: string | undefined;
  let since: string | undefined;
  let dbPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--rule") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, error: "--rule requires a rule id argument" };
      }
      ruleId = value;
      i += 1;
      continue;
    }
    if (token === "--rule-config") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, error: "--rule-config requires a JSON file path argument" };
      }
      ruleConfigPath = value;
      i += 1;
      continue;
    }
    if (token === "--since") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, error: "--since requires a duration window argument (e.g. 24h, 7d)" };
      }
      since = value;
      i += 1;
      continue;
    }
    if (token === "--db") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, error: "--db requires a path argument" };
      }
      dbPath = value;
      i += 1;
      continue;
    }
    return { help, json, error: `Unknown option: ${token}` };
  }

  return {
    help,
    json,
    ...(ruleId !== undefined ? { ruleId } : {}),
    ...(ruleConfigPath !== undefined ? { ruleConfigPath } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(dbPath !== undefined ? { dbPath } : {}),
  };
}

/**
 * Entry point for `rax trigger`. Currently implements `rax trigger simulate`.
 */
export async function runTrigger(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    box(HELP, { title: " rax trigger " });
    return;
  }

  const subcommand = args[0]!;
  if (subcommand !== "simulate") {
    console.error(fail(`Unknown trigger subcommand: ${subcommand}`));
    console.error(muted("Usage: rax trigger simulate [--rule <id>] [--since <window>] [--db <path>] [--json]"));
    process.exitCode = 1;
    return;
  }

  const parsed = parseSimulateArgs(args.slice(1));
  if (parsed.help) {
    box(HELP, { title: " rax trigger simulate " });
    return;
  }
  if (parsed.error !== undefined) {
    console.error(fail(parsed.error));
    process.exitCode = 1;
    return;
  }

  let sinceMs: number | undefined;
  if (parsed.since !== undefined) {
    try {
      sinceMs = parseSinceWindow(parsed.since);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(fail(message));
      process.exitCode = 1;
      return;
    }
  }

  let ruleConfig: StimulusRuleConfig | undefined;
  if (parsed.ruleConfigPath !== undefined) {
    try {
      ruleConfig = loadRuleConfig(parsed.ruleConfigPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(fail(message));
      process.exitCode = 1;
      return;
    }
  }

  if (parsed.dbPath !== undefined && !existsSync(parsed.dbPath)) {
    console.error(fail(`RunStore database not found: ${parsed.dbPath}`));
    process.exitCode = 1;
    return;
  }

  const dbPaths = parsed.dbPath !== undefined ? [parsed.dbPath] : discoverDbPaths();

  if (dbPaths.length === 0) {
    if (parsed.json) {
      const empty = simulateTriggerRule([], ruleConfig);
      console.log(
        JSON.stringify(
          {
            ruleId: parsed.ruleId,
            ...(parsed.ruleConfigPath !== undefined ? { ruleConfigPath: parsed.ruleConfigPath } : {}),
            ...(ruleConfig !== undefined ? { ruleConfig } : {}),
            since: parsed.since,
            sinceMs,
            dbPaths,
            ...empty,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(muted(`No RunStore databases found under ${NO_DB_LOCATIONS}.`));
    return;
  }

  const events = await collectStimulusEvaluations(dbPaths, {
    ...(parsed.ruleId !== undefined ? { ruleId: parsed.ruleId } : {}),
    ...(sinceMs !== undefined ? { since: sinceMs } : {}),
  });

  const result = simulateTriggerRule(events, ruleConfig);

  if (parsed.json) {
    console.log(
      JSON.stringify(
        {
          ruleId: parsed.ruleId,
          ...(parsed.ruleConfigPath !== undefined ? { ruleConfigPath: parsed.ruleConfigPath } : {}),
          ...(ruleConfig !== undefined ? { ruleConfig } : {}),
          since: parsed.since,
          sinceMs,
          dbPaths,
          ...result,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (events.length === 0) {
    console.log(muted("No StimulusEvaluated facts matched the requested filter."));
    console.log(
      formatSimulationSummary(result, {
        dbPaths,
        ...(parsed.ruleId !== undefined ? { ruleId: parsed.ruleId } : {}),
        ...(parsed.ruleConfigPath !== undefined ? { ruleConfigPath: parsed.ruleConfigPath } : {}),
        ...(parsed.since !== undefined ? { since: parsed.since } : {}),
      }),
    );
    return;
  }

  console.log(
    formatSimulationSummary(result, {
      dbPaths,
      ...(parsed.ruleId !== undefined ? { ruleId: parsed.ruleId } : {}),
      ...(parsed.ruleConfigPath !== undefined ? { ruleConfigPath: parsed.ruleConfigPath } : {}),
      ...(parsed.since !== undefined ? { since: parsed.since } : {}),
    }),
  );
}
