import { Effect, Either } from "effect";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  DURABLE_WAIT_STATUSES,
  RunStoreLive,
  RunStoreService,
  STIMULUS_OUTCOMES,
  type DurableWait,
  type DurableWaitStatus,
  type StimulusEvaluated,
  type StimulusOutcome,
  type StimulusRuleConfig,
} from "@reactive-agents/runtime";
import { discoverDbPaths, NO_DB_LOCATIONS } from "./ps.js";
import { loadRuleConfig, parseDurationMs, parseRuleConfig, parseSinceWindow } from "./trigger.js";
import { box, fail, kv, muted, section, success } from "../ui.js";
import { runAutonomicScaffold, runAutonomicValidate } from "./autonomic-scaffold.js";

/** Default directory where `rax autonomic create` writes and `rax autonomic list` scans definitions. */
export const DEFAULT_AUTONOMIC_DIR = ".reactive-agents/autonomics";
const DEFAULT_RUNS_LIMIT = 25;
const MAX_RUNS_LIMIT = 200;

const STIMULUS_OUTCOME_SET: ReadonlySet<string> = new Set(STIMULUS_OUTCOMES);
const WAIT_STATUS_SET: ReadonlySet<string> = new Set(DURABLE_WAIT_STATUSES);
const QUIET_POLICIES = ["defer", "drop", "digest"] as const;
const QUIET_POLICY_SET: ReadonlySet<string> = new Set(QUIET_POLICIES);

const HELP_ROOT = `
  Usage: rax autonomic <subcommand> [options]

  Manage Autonomics trigger definitions and inspect StimulusPipeline / WaitService
  run history on the C1 RunStore.

  Subcommands:
    trigger-options   Show supported combinators, outcomes, and wait statuses
    create <ruleId>   Create a validated trigger definition (--propose for DecisionGate)
    list              List and validate saved autonomic trigger definitions
    runs              Inspect StimulusEvaluated evaluations and DurableWait entries

  Options:
    --help, -h        Show this help

  Example:
    rax autonomic trigger-options --json
    rax autonomic create pr-review --event github.pr.opened --dedupe-ttl 10m
    rax autonomic runs --rule pr-review --since 24h
`.trimEnd();

const HELP_OPTIONS = `
  Usage: rax autonomic trigger-options [options]

  Display supported StimulusPipeline combinators, StimulusEvaluated outcomes,
  DurableWait statuses, and quiet-hours policies. Read-only.

  Options:
    --json       Output machine-readable JSON
    --help, -h   Show this help
`.trimEnd();

const HELP_CREATE = `
  Usage: rax autonomic create <ruleId> [options]

  Create a validated autonomic trigger definition JSON file over shipped
  StimulusRuleConfig combinators. Use --propose to open a pending DecisionGate
  on RunStore instead of writing directly to disk.

  Options:
    --event <name>            Trigger event name (e.g. github.pr.opened)
    --agent <id>              Target agent id
    --description <text>      Optional trigger description
    --enabled <true|false>    Whether the trigger is enabled (default: true)
    --rule-config <path>      Base JSON file with StimulusRuleConfig combinators
    --dedupe-ttl <window>     Deduplication TTL window (e.g. 5m, 1h)
    --debounce <window>       Burst-coalescing debounce window (e.g. 30s, 2m)
    --cooldown <window>       Edge-trigger cooldown window (e.g. 15m)
    --quiet-start <HH:MM>     Quiet-hours start time
    --quiet-end <HH:MM>       Quiet-hours end time
    --quiet-tz <tz>           Quiet-hours IANA timezone (default: UTC)
    --quiet-policy <p>        Quiet-hours policy (defer | drop | digest)
    --dir <dir>               Output directory (default: ${DEFAULT_AUTONOMIC_DIR})
    --out <path>              Exact output file path
    --propose                 Open a DecisionGate instead of writing directly
    --by <actor>              Actor identifier for --propose records
    --db <path>               Target RunStore database path for --propose
    --force                   Overwrite an existing trigger definition file
    --json                    Output machine-readable JSON
    --help, -h                Show this help

  Example:
    rax autonomic create pr-review --event pr.opened --dedupe-ttl 5m --debounce 30s
`.trimEnd();

const HELP_LIST = `
  Usage: rax autonomic list [options]

  Scan a directory for autonomic trigger definition JSON files and validate
  each combinator config. Read-only.

  Options:
    --dir <dir>   Directory to scan (default: ${DEFAULT_AUTONOMIC_DIR})
    --json        Output machine-readable JSON
    --help, -h    Show this help
`.trimEnd();

const HELP_RUNS = `
  Usage: rax autonomic runs [options]

  Inspect recorded StimulusEvaluated evaluations and DurableWait entries from
  RunStore. Read-only; never invokes an LLM.

  Options:
    --rule <id>            Filter evaluations by rule id
    --outcome <outcome>    Filter evaluations (${STIMULUS_OUTCOMES.join(" | ")})
    --wait-status <s>      Filter durable waits (${DURABLE_WAIT_STATUSES.join(" | ")})
    --since <window>       Trailing time window (e.g. 30m, 24h, 7d)
    --limit <n>            Max evaluation rows (default ${DEFAULT_RUNS_LIMIT}, max ${MAX_RUNS_LIMIT})
    --db <path>            Only scan this RunStore db (skips glob discovery)
    --json                 Output machine-readable JSON
    --help, -h             Show this help

  Example:
    rax autonomic runs --rule pr-review --outcome fired --since 24h --json
`.trimEnd();

/** Schema version for persisted autonomic trigger definitions. */
export const AUTONOMIC_TRIGGER_SCHEMA_VERSION = 1 as const;

/** Persisted autonomic trigger definition written by `rax autonomic create`. */
export interface AutonomicTriggerDefinition {
  readonly schemaVersion: typeof AUTONOMIC_TRIGGER_SCHEMA_VERSION;
  readonly ruleId: string;
  readonly enabled: boolean;
  readonly event?: string;
  readonly agentId?: string;
  readonly description?: string;
  readonly ruleConfig: StimulusRuleConfig;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Command name shown in help: `rax reflex` (canonical) or `rax autonomic` (deprecated alias). */
export type StimulusCommandName = "reflex" | "autonomic";

/** Print a help box, rewriting the `rax autonomic` prefix to the invoked command name. */
function printHelp(text: string, cmd: StimulusCommandName, sub?: string): void {
  const title = sub === undefined ? ` rax ${cmd} ` : ` rax ${cmd} ${sub} `;
  box(text.replaceAll("rax autonomic", `rax ${cmd}`), { title });
}

function hasHelpFlag(args: readonly string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

function printJsonError(error: string, extra?: Readonly<Record<string, unknown>>): void {
  console.log(JSON.stringify({ ok: false, error, ...(extra ?? {}) }, null, 2));
}

function truncate(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, Math.max(0, maxLen - 3))}...` : text;
}

function resolveReadDbPaths(dbOverride?: string): { readonly paths: string[]; readonly error?: string } {
  if (dbOverride !== undefined) {
    if (!existsSync(dbOverride)) {
      return { paths: [], error: `RunStore database not found: ${dbOverride}` };
    }
    return { paths: [dbOverride] };
  }
  return { paths: discoverDbPaths() };
}

function resolveWriteDbPath(dbOverride?: string): string {
  if (dbOverride !== undefined) return dbOverride;
  const discovered = discoverDbPaths();
  if (discovered.length > 0) return discovered[0]!;
  return join(".reactive-agents", "runs.db");
}

function validateTriggerDefinition(raw: unknown): AutonomicTriggerDefinition {
  if (!isPlainObject(raw)) {
    throw new Error("Autonomic trigger definition must be a JSON object.");
  }
  if (raw.schemaVersion !== AUTONOMIC_TRIGGER_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported schemaVersion "${String(raw.schemaVersion)}". Expected ${AUTONOMIC_TRIGGER_SCHEMA_VERSION}.`,
    );
  }
  if (typeof raw.ruleId !== "string" || raw.ruleId.trim().length === 0) {
    throw new Error('Field "ruleId" must be a non-empty string.');
  }
  if (typeof raw.enabled !== "boolean") {
    throw new Error('Field "enabled" must be a boolean.');
  }
  if (raw.event !== undefined && (typeof raw.event !== "string" || raw.event.trim().length === 0)) {
    throw new Error('Field "event" must be a non-empty string when provided.');
  }
  if (raw.agentId !== undefined && (typeof raw.agentId !== "string" || raw.agentId.trim().length === 0)) {
    throw new Error('Field "agentId" must be a non-empty string when provided.');
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    throw new Error('Field "description" must be a string when provided.');
  }
  const ruleConfig = parseRuleConfig(raw.ruleConfig ?? {});
  return {
    schemaVersion: AUTONOMIC_TRIGGER_SCHEMA_VERSION,
    ruleId: raw.ruleId.trim(),
    enabled: raw.enabled,
    ...(raw.event !== undefined ? { event: raw.event.trim() } : {}),
    ...(raw.agentId !== undefined ? { agentId: raw.agentId.trim() } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    ruleConfig,
  };
}

function summarizeCombinators(config: StimulusRuleConfig): string {
  const parts: string[] = [];
  if (config.dedupe !== undefined) parts.push(`dedupe=${config.dedupe.ttlMs}ms`);
  if (config.debounce !== undefined) parts.push(`debounce=${config.debounce.windowMs}ms`);
  if (config.edgeTrigger !== undefined) {
    parts.push(
      config.edgeTrigger.cooldownMs !== undefined
        ? `edge(${config.edgeTrigger.cooldownMs}ms)`
        : "edge",
    );
  }
  if (config.quietHours !== undefined) {
    parts.push(`quiet(${config.quietHours.start}-${config.quietHours.end})`);
  }
  return parts.length > 0 ? parts.join(", ") : "none";
}

// ─── Subcommand: trigger-options ───

/**
 * Return the structured options catalog for `rax autonomic trigger-options`.
 */
export function buildAutonomicTriggerOptions() {
  return {
    schemaVersion: AUTONOMIC_TRIGGER_SCHEMA_VERSION,
    defaultDir: DEFAULT_AUTONOMIC_DIR,
    combinators: [
      {
        name: "dedupe",
        flag: "--dedupe-ttl <window>",
        field: "dedupe.ttlMs",
        description: "Suppress duplicate stimuli within the TTL window",
      },
      {
        name: "debounce",
        flag: "--debounce <window>",
        field: "debounce.windowMs",
        description: "Coalesce rapid bursts before firing the latest stimulus",
      },
      {
        name: "edgeTrigger",
        flag: "--cooldown <window>",
        field: "edgeTrigger.cooldownMs",
        description: "Fire only on stateHash changes with optional cooldown",
      },
      {
        name: "quietHours",
        flag: "--quiet-start/--quiet-end/--quiet-tz/--quiet-policy",
        field: "quietHours",
        description: "Defer, drop, or digest stimuli arriving during a daily window",
      },
    ],
    quietHoursPolicies: QUIET_POLICIES,
    stimulusOutcomes: STIMULUS_OUTCOMES,
    durableWaitStatuses: DURABLE_WAIT_STATUSES,
  };
}

async function runTriggerOptions(args: readonly string[], cmd: StimulusCommandName): Promise<void> {
  if (hasHelpFlag(args)) {
    printHelp(HELP_OPTIONS, cmd, "trigger-options");
    return;
  }

  const json = args.includes("--json");
  for (const token of args) {
    if (token === "--json") {
      continue;
    }
    const message = `Unknown option: ${token}`;
    if (json) printJsonError(message);
    else console.error(fail(message));
    process.exitCode = 1;
    return;
  }

  const options = buildAutonomicTriggerOptions();
  if (json) {
    console.log(JSON.stringify(options, null, 2));
    return;
  }

  console.log(section("Autonomic Trigger Options"));
  console.log(kv("default dir", options.defaultDir));
  console.log(kv("quiet policies", options.quietHoursPolicies.join(", ")));
  console.log(kv("stimulus outcomes", options.stimulusOutcomes.join(", ")));
  console.log(kv("wait statuses", options.durableWaitStatuses.join(", ")));
  console.log(section("Combinators"));
  for (const combo of options.combinators) {
    console.log(`  ${combo.name.padEnd(14)} ${combo.flag.padEnd(36)} ${combo.description}`);
  }
}

// ─── Subcommand: create ───

async function runCreate(args: readonly string[], cmd: StimulusCommandName): Promise<void> {
  if (hasHelpFlag(args)) {
    printHelp(HELP_CREATE, cmd, "create");
    return;
  }

  const json = args.includes("--json");
  let ruleId: string | undefined;
  let event: string | undefined;
  let agentId: string | undefined;
  let description: string | undefined;
  let enabled = true;
  let ruleConfigPath: string | undefined;
  let dedupeTtlMs: number | undefined;
  let debounceMs: number | undefined;
  let cooldownMs: number | undefined;
  let hasEdgeTrigger = false;
  let quietStart: string | undefined;
  let quietEnd: string | undefined;
  let quietTz: string | undefined;
  let quietPolicy: "defer" | "drop" | "digest" | undefined;
  let dir = DEFAULT_AUTONOMIC_DIR;
  let outPath: string | undefined;
  let propose = false;
  let by: string | undefined;
  let dbPath: string | undefined;
  let force = false;

  const failCmd = (message: string): void => {
    if (json) printJsonError(message);
    else console.error(fail(message));
    process.exitCode = 1;
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--propose") {
      propose = true;
      continue;
    }
    if (token === "--force") {
      force = true;
      continue;
    }
    const next = args[i + 1];
    if (token === "--event") {
      if (!next || next.startsWith("-")) return failCmd("--event requires an event name");
      event = next;
      i += 1;
      continue;
    }
    if (token === "--agent") {
      if (!next || next.startsWith("-")) return failCmd("--agent requires an agent id");
      agentId = next;
      i += 1;
      continue;
    }
    if (token === "--description") {
      if (next === undefined || next.startsWith("-")) return failCmd("--description requires a string argument");
      description = next;
      i += 1;
      continue;
    }
    if (token === "--enabled") {
      if (next !== "true" && next !== "false") return failCmd('--enabled requires "true" or "false"');
      enabled = next === "true";
      i += 1;
      continue;
    }
    if (token === "--rule-config") {
      if (!next || next.startsWith("-")) return failCmd("--rule-config requires a file path");
      ruleConfigPath = next;
      i += 1;
      continue;
    }
    if (token === "--dedupe-ttl") {
      if (!next || next.startsWith("-")) return failCmd("--dedupe-ttl requires a duration window");
      try {
        dedupeTtlMs = parseDurationMs(next, "--dedupe-ttl");
      } catch (error) {
        return failCmd(error instanceof Error ? error.message : String(error));
      }
      i += 1;
      continue;
    }
    if (token === "--debounce") {
      if (!next || next.startsWith("-")) return failCmd("--debounce requires a duration window");
      try {
        debounceMs = parseDurationMs(next, "--debounce");
      } catch (error) {
        return failCmd(error instanceof Error ? error.message : String(error));
      }
      i += 1;
      continue;
    }
    if (token === "--cooldown") {
      if (!next || next.startsWith("-")) return failCmd("--cooldown requires a duration window");
      try {
        cooldownMs = parseDurationMs(next, "--cooldown");
        hasEdgeTrigger = true;
      } catch (error) {
        return failCmd(error instanceof Error ? error.message : String(error));
      }
      i += 1;
      continue;
    }
    if (token === "--quiet-start") {
      if (!next || next.startsWith("-")) return failCmd("--quiet-start requires HH:MM");
      quietStart = next;
      i += 1;
      continue;
    }
    if (token === "--quiet-end") {
      if (!next || next.startsWith("-")) return failCmd("--quiet-end requires HH:MM");
      quietEnd = next;
      i += 1;
      continue;
    }
    if (token === "--quiet-tz") {
      if (!next || next.startsWith("-")) return failCmd("--quiet-tz requires an IANA timezone");
      quietTz = next;
      i += 1;
      continue;
    }
    if (token === "--quiet-policy") {
      if (!next || !QUIET_POLICY_SET.has(next)) {
        return failCmd("--quiet-policy requires one of: defer, drop, digest");
      }
      quietPolicy = next as "defer" | "drop" | "digest";
      i += 1;
      continue;
    }
    if (token === "--dir") {
      if (!next || next.startsWith("-")) return failCmd("--dir requires a directory path");
      dir = next;
      i += 1;
      continue;
    }
    if (token === "--out") {
      if (!next || next.startsWith("-")) return failCmd("--out requires a file path");
      outPath = next;
      i += 1;
      continue;
    }
    if (token === "--by") {
      if (!next || next.startsWith("-")) return failCmd("--by requires an actor identifier");
      by = next;
      i += 1;
      continue;
    }
    if (token === "--db") {
      if (!next || next.startsWith("-")) return failCmd("--db requires a database path");
      dbPath = next;
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      return failCmd(`Unknown option: ${token}`);
    }
    if (ruleId === undefined) {
      ruleId = token;
      continue;
    }
    return failCmd(`Unexpected positional argument: ${token}`);
  }

  if (!ruleId) {
    return failCmd("create requires a <ruleId> argument");
  }
  if ((quietStart !== undefined) !== (quietEnd !== undefined)) {
    return failCmd("Both --quiet-start and --quiet-end are required when configuring quiet hours");
  }

  let baseConfig: StimulusRuleConfig = {};
  if (ruleConfigPath !== undefined) {
    try {
      baseConfig = loadRuleConfig(ruleConfigPath);
    } catch (error) {
      return failCmd(error instanceof Error ? error.message : String(error));
    }
  }

  const mergedRaw: Record<string, unknown> = {
    ...(baseConfig.dedupe !== undefined ? { dedupe: baseConfig.dedupe } : {}),
    ...(baseConfig.debounce !== undefined ? { debounce: baseConfig.debounce } : {}),
    ...(baseConfig.edgeTrigger !== undefined ? { edgeTrigger: baseConfig.edgeTrigger } : {}),
    ...(baseConfig.quietHours !== undefined ? { quietHours: baseConfig.quietHours } : {}),
  };

  if (dedupeTtlMs !== undefined) {
    mergedRaw.dedupe = { ttlMs: dedupeTtlMs };
  }
  if (debounceMs !== undefined) {
    mergedRaw.debounce = { windowMs: debounceMs };
  }
  if (hasEdgeTrigger) {
    mergedRaw.edgeTrigger = cooldownMs !== undefined ? { cooldownMs } : {};
  }
  if (quietStart !== undefined && quietEnd !== undefined) {
    mergedRaw.quietHours = {
      enabled: true,
      start: quietStart,
      end: quietEnd,
      ...(quietTz !== undefined ? { timezone: quietTz } : {}),
      ...(quietPolicy !== undefined ? { policy: quietPolicy } : {}),
    };
  }

  let ruleConfig: StimulusRuleConfig;
  try {
    ruleConfig = parseRuleConfig(mergedRaw);
  } catch (error) {
    return failCmd(error instanceof Error ? error.message : String(error));
  }

  const definition: AutonomicTriggerDefinition = {
    schemaVersion: AUTONOMIC_TRIGGER_SCHEMA_VERSION,
    ruleId,
    enabled,
    ...(event !== undefined ? { event } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(description !== undefined ? { description } : {}),
    ruleConfig,
  };

  const targetPath = resolve(outPath ?? join(dir, `${ruleId}.trigger.json`));

  if (propose) {
    const targetDb = resolveWriteDbPath(dbPath);
    const dbParent = dirname(targetDb);
    if (!existsSync(dbParent)) {
      mkdirSync(dbParent, { recursive: true });
    }
    const shortId = randomUUID().slice(0, 8);
    const workItemId = `wi-autonomic-${ruleId}-${shortId}`;
    const gateId = `gate-autonomic-${ruleId}-${shortId}`;

    const outcome = await Effect.runPromise(
      Effect.either(
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          const workItem = yield* store.createWorkItem({
            workItemId,
            agentId: agentId ?? "autonomic",
            title: `Create autonomic trigger: ${ruleId}`,
            description: `Pending approval to write ${targetPath}`,
            status: "needs_you",
            actor: by,
            metadata: {
              action: "autonomic.create",
              triggerPath: targetPath,
              definition,
            },
          });
          const gate = yield* store.openDecisionGate({
            gateId,
            workItemId: workItem.workItemId,
            kind: "approval",
            prompt: `Approve creating autonomic trigger "${ruleId}" at ${targetPath}?`,
            options: ["approved", "denied"],
          });
          return { workItem, gate };
        }).pipe(Effect.provide(RunStoreLive(targetDb))),
      ),
    );

    if (Either.isLeft(outcome)) {
      const err = outcome.left;
      if (json) printJsonError(err.message, { tag: err._tag, dbPath: targetDb });
      else console.error(fail(err.message));
      process.exitCode = 1;
      return;
    }

    const { workItem, gate } = outcome.right;
    if (json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: "proposed",
            dbPath: targetDb,
            triggerPath: targetPath,
            workItemId: workItem.workItemId,
            gateId: gate.gateId,
            gate,
            definition,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(success(`Proposed autonomic trigger "${ruleId}" via DecisionGate ${gate.gateId}`));
    console.log(kv("workItemId", workItem.workItemId));
    console.log(kv("gateId", gate.gateId));
    console.log(kv("target path", targetPath));
    return;
  }

  if (existsSync(targetPath) && !force) {
    return failCmd(`Trigger definition already exists: ${targetPath} (use --force to overwrite)`);
  }

  const outDir = dirname(targetPath);
  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }
  writeFileSync(targetPath, `${JSON.stringify(definition, null, 2)}\n`, "utf8");

  if (json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "created",
          triggerPath: targetPath,
          definition,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(success(`Autonomic trigger created: ${targetPath}`));
  console.log(kv("ruleId", definition.ruleId));
  console.log(kv("enabled", String(definition.enabled)));
  if (definition.event !== undefined) console.log(kv("event", definition.event));
  if (definition.agentId !== undefined) console.log(kv("agent", definition.agentId));
  console.log(kv("combinators", summarizeCombinators(definition.ruleConfig)));
}

// ─── Subcommand: list ───

interface TriggerListEntry {
  readonly path: string;
  readonly valid: boolean;
  readonly ruleId?: string;
  readonly enabled?: boolean;
  readonly event?: string;
  readonly agentId?: string;
  readonly combinators?: string;
  readonly error?: string;
}

async function runList(args: readonly string[], cmd: StimulusCommandName): Promise<void> {
  if (hasHelpFlag(args)) {
    printHelp(HELP_LIST, cmd, "list");
    return;
  }

  const json = args.includes("--json");
  let dir = DEFAULT_AUTONOMIC_DIR;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--dir") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        const message = "--dir requires a directory path argument";
        if (json) printJsonError(message);
        else console.error(fail(message));
        process.exitCode = 1;
        return;
      }
      dir = value;
      i += 1;
      continue;
    }
    const message = `Unknown option: ${token}`;
    if (json) printJsonError(message);
    else console.error(fail(message));
    process.exitCode = 1;
    return;
  }

  const resolvedDir = resolve(dir);
  const triggers: TriggerListEntry[] = [];

  if (existsSync(resolvedDir)) {
    const files = readdirSync(resolvedDir)
      .filter((entry) => entry.endsWith(".json"))
      .sort((a, b) => a.localeCompare(b));

    for (const file of files) {
      const fullPath = join(resolvedDir, file);
      try {
        const raw: unknown = JSON.parse(readFileSync(fullPath, "utf8"));
        const def = validateTriggerDefinition(raw);
        triggers.push({
          path: fullPath,
          valid: true,
          ruleId: def.ruleId,
          enabled: def.enabled,
          ...(def.event !== undefined ? { event: def.event } : {}),
          ...(def.agentId !== undefined ? { agentId: def.agentId } : {}),
          combinators: summarizeCombinators(def.ruleConfig),
        });
      } catch (error) {
        triggers.push({
          path: fullPath,
          valid: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  if (json) {
    console.log(JSON.stringify({ dir: resolvedDir, triggers }, null, 2));
    return;
  }

  console.log(section("Autonomic Triggers"));
  console.log(kv("dir", resolvedDir));
  console.log(kv("count", String(triggers.length)));
  if (triggers.length === 0) {
    console.log(muted("  (none)"));
    return;
  }
  console.log(`  ${"RULE".padEnd(18)} ${"VALID".padEnd(8)} ${"ON".padEnd(7)} ${"EVENT".padEnd(20)} COMBINATORS`);
  for (const item of triggers) {
    console.log(
      `  ${(item.ruleId ?? "-").padEnd(18)} ${String(item.valid).padEnd(8)} ${String(item.enabled ?? "-").padEnd(7)} ${(item.event ?? "-").padEnd(20)} ${item.valid ? item.combinators : truncate(item.error ?? "invalid", 36)}`,
    );
  }
}

// ─── Subcommand: runs ───

async function runRuns(args: readonly string[], cmd: StimulusCommandName): Promise<void> {
  if (hasHelpFlag(args)) {
    printHelp(HELP_RUNS, cmd, "runs");
    return;
  }

  const json = args.includes("--json");
  let ruleId: string | undefined;
  let outcome: StimulusOutcome | undefined;
  let waitStatus: DurableWaitStatus | undefined;
  let sinceMs: number | undefined;
  let limit = DEFAULT_RUNS_LIMIT;
  let dbPath: string | undefined;

  const failCmd = (message: string): void => {
    if (json) printJsonError(message);
    else console.error(fail(message));
    process.exitCode = 1;
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    const next = args[i + 1];
    if (token === "--rule") {
      if (!next || next.startsWith("-")) return failCmd("--rule requires a rule id");
      ruleId = next;
      i += 1;
      continue;
    }
    if (token === "--outcome") {
      if (!next || !STIMULUS_OUTCOME_SET.has(next)) {
        return failCmd(`--outcome requires one of: ${STIMULUS_OUTCOMES.join(", ")}`);
      }
      outcome = next as StimulusOutcome;
      i += 1;
      continue;
    }
    if (token === "--wait-status") {
      if (!next || !WAIT_STATUS_SET.has(next)) {
        return failCmd(`--wait-status requires one of: ${DURABLE_WAIT_STATUSES.join(", ")}`);
      }
      waitStatus = next as DurableWaitStatus;
      i += 1;
      continue;
    }
    if (token === "--since") {
      if (!next || next.startsWith("-")) return failCmd("--since requires a duration window");
      try {
        sinceMs = parseSinceWindow(next);
      } catch (error) {
        return failCmd(error instanceof Error ? error.message : String(error));
      }
      i += 1;
      continue;
    }
    if (token === "--limit") {
      if (!next || !/^\d+$/.test(next)) {
        return failCmd(`--limit requires an integer between 1 and ${MAX_RUNS_LIMIT}`);
      }
      const value = Number(next);
      if (value < 1 || value > MAX_RUNS_LIMIT) {
        return failCmd(`--limit requires an integer between 1 and ${MAX_RUNS_LIMIT}`);
      }
      limit = value;
      i += 1;
      continue;
    }
    if (token === "--db") {
      if (!next || next.startsWith("-")) return failCmd("--db requires a path argument");
      dbPath = next;
      i += 1;
      continue;
    }
    return failCmd(`Unknown option: ${token}`);
  }

  const resolved = resolveReadDbPaths(dbPath);
  if (resolved.error !== undefined) {
    return failCmd(resolved.error);
  }

  const dbPaths = resolved.paths;
  if (dbPaths.length === 0) {
    if (json) {
      console.log(
        JSON.stringify(
          {
            dbPaths,
            limit,
            outcomeCounts: {},
            waitStatusCounts: {},
            evaluations: [],
            waits: [],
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

  const evaluations: StimulusEvaluated[] = [];
  const waits: DurableWait[] = [];

  for (const candidate of dbPaths) {
    const batch = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        const evals = yield* store.listStimulusEvaluations({
          ...(ruleId !== undefined ? { ruleId } : {}),
          ...(outcome !== undefined ? { outcome } : {}),
          ...(sinceMs !== undefined ? { since: sinceMs } : {}),
          limit,
        });
        const durableWaits = yield* store.listDurableWaits({
          ...(waitStatus !== undefined ? { status: waitStatus } : {}),
        });
        return { evals, durableWaits };
      }).pipe(Effect.provide(RunStoreLive(candidate))),
    );
    evaluations.push(...batch.evals);
    waits.push(...batch.durableWaits);
  }

  const sortedEvaluations = evaluations
    .sort((a, b) => b.timestamp - a.timestamp || a.evaluationId.localeCompare(b.evaluationId))
    .slice(0, limit);

  const sortedWaits = waits
    .sort((a, b) => b.createdAt - a.createdAt || a.waitId.localeCompare(b.waitId))
    .slice(0, limit);

  const outcomeCounts: Record<string, number> = {};
  for (const ev of sortedEvaluations) {
    outcomeCounts[ev.outcome] = (outcomeCounts[ev.outcome] ?? 0) + 1;
  }

  const waitStatusCounts: Record<string, number> = {};
  for (const w of sortedWaits) {
    waitStatusCounts[w.status] = (waitStatusCounts[w.status] ?? 0) + 1;
  }

  if (json) {
    console.log(
      JSON.stringify(
        {
          dbPaths,
          limit,
          filters: {
            ...(ruleId !== undefined ? { ruleId } : {}),
            ...(outcome !== undefined ? { outcome } : {}),
            ...(waitStatus !== undefined ? { waitStatus } : {}),
            ...(sinceMs !== undefined ? { sinceMs } : {}),
          },
          outcomeCounts,
          waitStatusCounts,
          evaluations: sortedEvaluations,
          waits: sortedWaits,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(section("Autonomic Runs"));
  console.log(kv("databases", String(dbPaths.length)));
  console.log(kv("evaluations", String(sortedEvaluations.length)));
  console.log(kv("waits", String(sortedWaits.length)));

  console.log(section("Evaluations"));
  if (sortedEvaluations.length === 0) {
    console.log(muted("  (none)"));
  } else {
    console.log(`  ${"OUTCOME".padEnd(22)} ${"RULE".padEnd(16)} ${"ENTITY".padEnd(20)} REASON`);
    for (const ev of sortedEvaluations) {
      console.log(
        `  ${ev.outcome.padEnd(22)} ${ev.ruleId.padEnd(16)} ${ev.entityKey.padEnd(20)} ${truncate(ev.reason, 40)}`,
      );
    }
  }

  console.log(section("Durable Waits"));
  if (sortedWaits.length === 0) {
    console.log(muted("  (none)"));
  } else {
    console.log(`  ${"WAIT ID".padEnd(18)} ${"STATUS".padEnd(18)} ${"EVENT".padEnd(20)} DEADLINE`);
    for (const wait of sortedWaits) {
      console.log(
        `  ${wait.waitId.padEnd(18)} ${wait.status.padEnd(18)} ${wait.eventName.padEnd(20)} ${new Date(wait.deadlineAt).toISOString()}`,
      );
    }
  }
}

// ─── Entry Point ───

/**
 * Entry point for `rax reflex` and its deprecated alias `rax autonomic`.
 * Implements `trigger-options`, `create`, `list`, and `runs`. `cmd` is the
 * invoked command name, used only in help and usage text.
 */
export async function runAutonomic(args: string[], cmd: StimulusCommandName = "autonomic"): Promise<void> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printHelp(HELP_ROOT, cmd);
    return;
  }

  const subcommand = args[0]!;
  const rest = args.slice(1);

  switch (subcommand) {
    case "trigger-options":
      await runTriggerOptions(rest, cmd);
      return;
    case "create":
      await runCreate(rest, cmd);
      return;
    case "list":
      await runList(rest, cmd);
      return;
    case "runs":
      await runRuns(rest, cmd);
      return;
    case "scaffold":
      await runAutonomicScaffold(rest);
      return;
    case "validate":
      await runAutonomicValidate(rest);
      return;
    default:
      console.error(fail(`Unknown ${cmd} subcommand: ${subcommand}`));
      console.error(muted(`Usage: rax ${cmd} <trigger-options|create|list|runs|scaffold|validate> [options]`));
      process.exitCode = 1;
  }
}
