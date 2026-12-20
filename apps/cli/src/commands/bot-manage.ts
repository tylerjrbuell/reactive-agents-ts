import { Effect, Either } from "effect";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  BOT_HOME_SCHEMA_VERSION,
  compileBotHomePolicy,
  RunStoreLive,
  RunStoreService,
  WORK_ITEM_STATUSES,
  type BotHomeAutonomy,
  type BotHomeBudgetLimits,
  type BotHomeManifest,
  type WorkItemStatus,
} from "@reactive-agents/runtime";
import { discoverDbPaths } from "./ps.js";
import { box, fail, kv, muted, section, success } from "../ui.js";

/** Default directory where `rax bot create` writes and `rax bot list` scans manifests. */
export const DEFAULT_BOT_DIR = ".reactive-agents/bots";

const WORK_ITEM_STATUS_SET: ReadonlySet<string> = new Set(WORK_ITEM_STATUSES);
const DEFAULT_ACTION_SET: ReadonlySet<string> = new Set(["allow", "deny"]);
const QUIET_POLICY_SET: ReadonlySet<string> = new Set(["defer", "drop", "digest"]);
const WAKE_MODE_SET: ReadonlySet<string> = new Set(["event-driven", "scheduled", "hybrid"]);

const HELP_CREATE = `
  Usage: rax bot create <id> [options]

  Scaffold a declarative BotHome manifest (v1) and validate it with the runtime
  policy compiler. Use --propose to open a pending DecisionGate on RunStore
  instead of writing the manifest directly to disk.

  Options:
    --name <name>                 Human-readable name (default: <id>)
    --description <text>          Optional manifest description
    --out <path>                  Exact output file path
    --dir <dir>                   Output directory (default: ${DEFAULT_BOT_DIR})
    --default-action <allow|deny> Default tool policy action (default: deny)
    --allow <csv>                 Comma-separated allowed tool names
    --deny <csv>                  Comma-separated denied tool names
    --require-approval <csv>      Comma-separated tools requiring approval
    --budget-request <n>          Per-request USD budget limit
    --budget-session <n>          Per-session USD budget limit
    --budget-daily <n>            Daily USD budget limit
    --budget-monthly <n>          Monthly USD budget limit
    --quiet-start <HH:MM>         Quiet-hours start time
    --quiet-end <HH:MM>           Quiet-hours end time
    --quiet-tz <tz>               Quiet-hours IANA timezone (default: UTC)
    --quiet-policy <p>            Quiet-hours policy (defer | drop | digest)
    --wake-mode <mode>            Wake policy mode (event-driven | scheduled | hybrid)
    --propose                     Open a DecisionGate instead of writing the file
    --work-item <id>              Attach --propose gate to an existing WorkItem id
    --by <actor>                  Actor identifier for --propose records
    --db <path>                   Target RunStore database path for --propose
    --force                       Overwrite an existing manifest file
    --json                        Output machine-readable JSON
    --help, -h                    Show this help

  Example:
    rax bot create triage --default-action deny --allow read_file,search --budget-daily 5
    rax bot create triage --propose --db ./runs.db --json
`.trimEnd();

const HELP_LIST = `
  Usage: rax bot list [options]

  Scan a directory for BotHome manifest JSON files and validate each with the
  runtime policy compiler. Read-only; never invokes an LLM.

  Options:
    --dir <dir>   Directory to scan (default: ${DEFAULT_BOT_DIR})
    --json        Output machine-readable JSON
    --help, -h    Show this help

  Example:
    rax bot list --dir ./bots --json
`.trimEnd();

const HELP_ITEM = `
  Usage: rax bot item <add|set|done> [options]

  Manage durable WorkItems on the C1 RunStore with optimistic concurrency.

  Subcommands:
    add    Create a new WorkItem at version 1
    set    Transition a WorkItem (requires --expected-version and --status)
    done   Mark a WorkItem done (requires --expected-version)

  Options:
    --help, -h   Show this help

  Example:
    rax bot item add --agent triage --title "Inspect alert" --db ./runs.db
    rax bot item set wi-1 --expected-version 1 --status in_progress --db ./runs.db
    rax bot item done wi-1 --expected-version 2 --db ./runs.db
`.trimEnd();

function printJsonError(error: string, extra?: Readonly<Record<string, unknown>>): void {
  console.log(JSON.stringify({ ok: false, error, ...(extra ?? {}) }, null, 2));
}

function hasHelpFlag(args: readonly string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

function parseCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function parseFiniteNumber(raw: string, flagName: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected a finite number.`);
  }
  return value;
}

function parsePositiveInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected a positive integer.`);
  }
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected an integer >= 1.`);
  }
  return value;
}

function resolveWriteDbPath(dbOverride?: string): string {
  if (dbOverride !== undefined) {
    return dbOverride;
  }
  const discovered = discoverDbPaths();
  if (discovered.length > 0) {
    return discovered[0]!;
  }
  return join(".reactive-agents", "runs.db");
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

function truncate(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, Math.max(0, maxLen - 3))}...` : text;
}

// ─── Subcommand: bot create ───

interface ParsedCreateArgs {
  readonly help: boolean;
  readonly json: boolean;
  readonly id?: string;
  readonly name?: string;
  readonly description?: string;
  readonly outPath?: string;
  readonly dir: string;
  readonly defaultAction: "allow" | "deny";
  readonly allow: readonly string[];
  readonly deny: readonly string[];
  readonly requireApproval: readonly string[];
  readonly budgetRequest?: number;
  readonly budgetSession?: number;
  readonly budgetDaily?: number;
  readonly budgetMonthly?: number;
  readonly quietStart?: string;
  readonly quietEnd?: string;
  readonly quietTz?: string;
  readonly quietPolicy?: "defer" | "drop" | "digest";
  readonly wakeMode?: "event-driven" | "scheduled" | "hybrid";
  readonly propose: boolean;
  readonly workItemId?: string;
  readonly by?: string;
  readonly dbPath?: string;
  readonly force: boolean;
  readonly error?: string;
}

function parseCreateArgs(args: readonly string[]): ParsedCreateArgs {
  let help = false;
  const json = args.includes("--json");
  let id: string | undefined;
  let name: string | undefined;
  let description: string | undefined;
  let outPath: string | undefined;
  let dir = DEFAULT_BOT_DIR;
  let defaultAction: "allow" | "deny" = "deny";
  const allow: string[] = [];
  const deny: string[] = [];
  const requireApproval: string[] = [];
  let budgetRequest: number | undefined;
  let budgetSession: number | undefined;
  let budgetDaily: number | undefined;
  let budgetMonthly: number | undefined;
  let quietStart: string | undefined;
  let quietEnd: string | undefined;
  let quietTz: string | undefined;
  let quietPolicy: "defer" | "drop" | "digest" | undefined;
  let wakeMode: "event-driven" | "scheduled" | "hybrid" | undefined;
  let propose = false;
  let workItemId: string | undefined;
  let by: string | undefined;
  let dbPath: string | undefined;
  let force = false;

  const failParse = (error: string): ParsedCreateArgs => ({
    help,
    json,
    dir,
    defaultAction,
    allow,
    deny,
    requireApproval,
    propose,
    force,
    error,
  });

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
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
    if (token === "--name") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--name requires a string argument");
      name = value;
      i += 1;
      continue;
    }
    if (token === "--description") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) return failParse("--description requires a string argument");
      description = value;
      i += 1;
      continue;
    }
    if (token === "--out") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--out requires a file path argument");
      outPath = value;
      i += 1;
      continue;
    }
    if (token === "--dir") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--dir requires a directory path argument");
      dir = value;
      i += 1;
      continue;
    }
    if (token === "--default-action") {
      const value = args[i + 1];
      if (!value || !DEFAULT_ACTION_SET.has(value)) {
        return failParse('--default-action requires "allow" or "deny"');
      }
      defaultAction = value as "allow" | "deny";
      i += 1;
      continue;
    }
    if (token === "--allow") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--allow requires comma-separated tool names");
      allow.push(...parseCsv(value));
      i += 1;
      continue;
    }
    if (token === "--deny") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--deny requires comma-separated tool names");
      deny.push(...parseCsv(value));
      i += 1;
      continue;
    }
    if (token === "--require-approval") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--require-approval requires comma-separated tool names");
      requireApproval.push(...parseCsv(value));
      i += 1;
      continue;
    }
    if (token === "--budget-request" || token === "--budget-session" || token === "--budget-daily" || token === "--budget-monthly") {
      const value = args[i + 1];
      if (value === undefined || (value.startsWith("-") && !/^-\d/.test(value))) {
        return failParse(`${token} requires a numeric argument`);
      }
      let num: number;
      try {
        num = parseFiniteNumber(value, token);
      } catch (error) {
        return failParse(error instanceof Error ? error.message : String(error));
      }
      if (token === "--budget-request") budgetRequest = num;
      else if (token === "--budget-session") budgetSession = num;
      else if (token === "--budget-daily") budgetDaily = num;
      else budgetMonthly = num;
      i += 1;
      continue;
    }
    if (token === "--quiet-start") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--quiet-start requires HH:MM");
      quietStart = value;
      i += 1;
      continue;
    }
    if (token === "--quiet-end") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--quiet-end requires HH:MM");
      quietEnd = value;
      i += 1;
      continue;
    }
    if (token === "--quiet-tz") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--quiet-tz requires an IANA timezone");
      quietTz = value;
      i += 1;
      continue;
    }
    if (token === "--quiet-policy") {
      const value = args[i + 1];
      if (!value || !QUIET_POLICY_SET.has(value)) {
        return failParse("--quiet-policy requires one of: defer, drop, digest");
      }
      quietPolicy = value as "defer" | "drop" | "digest";
      i += 1;
      continue;
    }
    if (token === "--wake-mode") {
      const value = args[i + 1];
      if (!value || !WAKE_MODE_SET.has(value)) {
        return failParse("--wake-mode requires one of: event-driven, scheduled, hybrid");
      }
      wakeMode = value as "event-driven" | "scheduled" | "hybrid";
      i += 1;
      continue;
    }
    if (token === "--work-item") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--work-item requires a work item id");
      workItemId = value;
      i += 1;
      continue;
    }
    if (token === "--by") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--by requires an actor identifier");
      by = value;
      i += 1;
      continue;
    }
    if (token === "--db") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) return failParse("--db requires a database path");
      dbPath = value;
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      return failParse(`Unknown option: ${token}`);
    }
    if (id === undefined) {
      id = token;
      continue;
    }
    return failParse(`Unexpected positional argument: ${token}`);
  }

  if (!help && id === undefined) {
    return failParse("create requires a <id> argument");
  }
  if ((quietStart !== undefined) !== (quietEnd !== undefined)) {
    return failParse("Both --quiet-start and --quiet-end are required when configuring quiet hours");
  }

  return {
    help,
    json,
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
    dir,
    defaultAction,
    allow,
    deny,
    requireApproval,
    ...(budgetRequest !== undefined ? { budgetRequest } : {}),
    ...(budgetSession !== undefined ? { budgetSession } : {}),
    ...(budgetDaily !== undefined ? { budgetDaily } : {}),
    ...(budgetMonthly !== undefined ? { budgetMonthly } : {}),
    ...(quietStart !== undefined ? { quietStart } : {}),
    ...(quietEnd !== undefined ? { quietEnd } : {}),
    ...(quietTz !== undefined ? { quietTz } : {}),
    ...(quietPolicy !== undefined ? { quietPolicy } : {}),
    ...(wakeMode !== undefined ? { wakeMode } : {}),
    propose,
    ...(workItemId !== undefined ? { workItemId } : {}),
    ...(by !== undefined ? { by } : {}),
    ...(dbPath !== undefined ? { dbPath } : {}),
    force,
  };
}

function buildBotManifest(parsed: ParsedCreateArgs): BotHomeManifest {
  const id = parsed.id!;
  const hasBudgets =
    parsed.budgetRequest !== undefined ||
    parsed.budgetSession !== undefined ||
    parsed.budgetDaily !== undefined ||
    parsed.budgetMonthly !== undefined;

  const budgetLimits: BotHomeBudgetLimits | undefined = hasBudgets
    ? {
        ...(parsed.budgetRequest !== undefined ? { perRequest: parsed.budgetRequest } : {}),
        ...(parsed.budgetSession !== undefined ? { perSession: parsed.budgetSession } : {}),
        ...(parsed.budgetDaily !== undefined ? { daily: parsed.budgetDaily } : {}),
        ...(parsed.budgetMonthly !== undefined ? { monthly: parsed.budgetMonthly } : {}),
      }
    : undefined;

  const hasTools =
    parsed.allow.length > 0 || parsed.deny.length > 0 || parsed.requireApproval.length > 0;

  const autonomy: BotHomeAutonomy = {
    defaultAction: parsed.defaultAction,
    ...(hasTools
      ? {
          tools: {
            ...(parsed.allow.length > 0 ? { allow: [...parsed.allow] } : {}),
            ...(parsed.deny.length > 0 ? { deny: [...parsed.deny] } : {}),
            ...(parsed.requireApproval.length > 0 ? { requireApproval: [...parsed.requireApproval] } : {}),
          },
        }
      : {}),
    ...(budgetLimits !== undefined ? { budgets: { cost: { enabled: true, limits: budgetLimits } } } : {}),
    ...(parsed.quietStart !== undefined && parsed.quietEnd !== undefined
      ? {
          quietHours: {
            enabled: true,
            start: parsed.quietStart,
            end: parsed.quietEnd,
            ...(parsed.quietTz !== undefined ? { timezone: parsed.quietTz } : {}),
            ...(parsed.quietPolicy !== undefined ? { policy: parsed.quietPolicy } : {}),
          },
        }
      : {}),
    ...(parsed.wakeMode !== undefined ? { wake: { enabled: true, mode: parsed.wakeMode } } : {}),
  };

  return {
    schemaVersion: BOT_HOME_SCHEMA_VERSION,
    id,
    name: parsed.name ?? id,
    ...(parsed.description !== undefined ? { description: parsed.description } : {}),
    autonomy,
  };
}

/**
 * Execute `rax bot create`.
 */
export async function runBotCreate(args: readonly string[]): Promise<void> {
  if (hasHelpFlag(args)) {
    box(HELP_CREATE, { title: " rax bot create " });
    return;
  }

  const parsed = parseCreateArgs(args);
  if (parsed.error !== undefined) {
    if (parsed.json) printJsonError(parsed.error);
    else console.error(fail(parsed.error));
    process.exitCode = 1;
    return;
  }

  const manifest = buildBotManifest(parsed);
  const compiledEither = await Effect.runPromise(Effect.either(compileBotHomePolicy(manifest)));
  if (Either.isLeft(compiledEither)) {
    const err = compiledEither.left;
    const message = `${err.reason}: ${err.message}`;
    if (parsed.json) printJsonError(message, { reason: err.reason });
    else console.error(fail(message));
    process.exitCode = 1;
    return;
  }

  const compiled = compiledEither.right;
  const manifestPath = resolve(parsed.outPath ?? join(parsed.dir, `${manifest.id}.bot.json`));
  const toolRuleCount = Object.keys(compiled.policy.tools.rules ?? {}).length;

  if (parsed.propose) {
    const dbPath = resolveWriteDbPath(parsed.dbPath);
    const parentDir = dirname(dbPath);
    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true });
    }

    const shortId = randomUUID().slice(0, 8);
    const targetWorkItemId = parsed.workItemId ?? `wi-bot-create-${manifest.id}-${shortId}`;
    const gateId = `gate-bot-create-${manifest.id}-${shortId}`;

    const outcome = await Effect.runPromise(
      Effect.either(
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          let workItem = yield* store.getWorkItem(targetWorkItemId);
          if (workItem === undefined) {
            if (parsed.workItemId !== undefined) {
              return yield* Effect.fail({
                _tag: "WorkItemNotFoundError" as const,
                message: `WorkItem not found: ${parsed.workItemId}`,
              });
            }
            workItem = yield* store.createWorkItem({
              workItemId: targetWorkItemId,
              agentId: manifest.id,
              title: `Create BotHome manifest: ${manifest.id}`,
              description: `Pending approval to write ${manifestPath}`,
              status: "needs_you",
              actor: parsed.by,
              metadata: {
                action: "bot.create",
                manifestPath,
                manifest,
              },
            });
          }
          const gate = yield* store.openDecisionGate({
            gateId,
            workItemId: workItem.workItemId,
            kind: "approval",
            prompt: `Approve creating BotHome manifest "${manifest.id}" at ${manifestPath}?`,
            options: ["approved", "denied"],
          });
          return { workItem, gate };
        }).pipe(Effect.provide(RunStoreLive(dbPath))),
      ),
    );

    if (Either.isLeft(outcome)) {
      const err = outcome.left;
      if (parsed.json) printJsonError(err.message, { tag: err._tag, dbPath });
      else console.error(fail(err.message));
      process.exitCode = 1;
      return;
    }

    const { workItem, gate } = outcome.right;
    if (parsed.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: "proposed",
            dbPath,
            manifestPath,
            workItemId: workItem.workItemId,
            gateId: gate.gateId,
            gate,
            manifest: {
              id: compiled.manifest.id,
              name: compiled.manifest.name,
              schemaVersion: compiled.manifest.schemaVersion,
              defaultAction: compiled.policy.tools.defaultAction ?? "deny",
              toolRuleCount,
            },
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(success(`Proposed BotHome manifest "${manifest.id}" via DecisionGate ${gate.gateId}`));
    console.log(kv("workItemId", workItem.workItemId));
    console.log(kv("gateId", gate.gateId));
    console.log(kv("target path", manifestPath));
    console.log(kv("db", dbPath));
    return;
  }

  if (existsSync(manifestPath) && !parsed.force) {
    const message = `Manifest already exists: ${manifestPath} (use --force to overwrite)`;
    if (parsed.json) printJsonError(message, { manifestPath });
    else console.error(fail(message));
    process.exitCode = 1;
    return;
  }

  const outDir = dirname(manifestPath);
  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  if (parsed.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "created",
          manifestPath,
          id: compiled.manifest.id,
          name: compiled.manifest.name,
          schemaVersion: compiled.manifest.schemaVersion,
          defaultAction: compiled.policy.tools.defaultAction ?? "deny",
          toolRuleCount,
          cost: compiled.cost ?? null,
          quietHours: compiled.quietHours ?? null,
          wake: compiled.wake ?? null,
          manifest,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(success(`BotHome manifest created: ${manifestPath}`));
  console.log(kv("id", compiled.manifest.id));
  console.log(kv("name", compiled.manifest.name));
  console.log(kv("default action", compiled.policy.tools.defaultAction ?? "deny"));
  console.log(kv("tool rules", String(toolRuleCount)));
}

// ─── Subcommand: bot list ───

interface BotListEntry {
  readonly path: string;
  readonly valid: boolean;
  readonly id?: string;
  readonly name?: string;
  readonly schemaVersion?: number;
  readonly defaultAction?: string;
  readonly toolRuleCount?: number;
  readonly error?: string;
}

/**
 * Execute `rax bot list`.
 */
export async function runBotList(args: readonly string[]): Promise<void> {
  if (hasHelpFlag(args)) {
    box(HELP_LIST, { title: " rax bot list " });
    return;
  }

  const json = args.includes("--json");
  let dir = DEFAULT_BOT_DIR;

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
  const bots: BotListEntry[] = [];

  if (existsSync(resolvedDir)) {
    const files = readdirSync(resolvedDir)
      .filter((entry) => entry.endsWith(".json"))
      .sort((a, b) => a.localeCompare(b));

    for (const file of files) {
      const fullPath = join(resolvedDir, file);
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(fullPath, "utf8"));
      } catch (error) {
        bots.push({
          path: fullPath,
          valid: false,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      const compiledEither = await Effect.runPromise(Effect.either(compileBotHomePolicy(raw)));
      if (Either.isLeft(compiledEither)) {
        bots.push({
          path: fullPath,
          valid: false,
          error: `${compiledEither.left.reason}: ${compiledEither.left.message}`,
        });
        continue;
      }
      const compiled = compiledEither.right;
      bots.push({
        path: fullPath,
        valid: true,
        id: compiled.manifest.id,
        name: compiled.manifest.name,
        schemaVersion: compiled.manifest.schemaVersion,
        defaultAction: compiled.policy.tools.defaultAction ?? "deny",
        toolRuleCount: Object.keys(compiled.policy.tools.rules ?? {}).length,
      });
    }
  }

  if (json) {
    console.log(JSON.stringify({ dir: resolvedDir, bots }, null, 2));
    return;
  }

  console.log(section("BotHome Manifests"));
  console.log(kv("dir", resolvedDir));
  console.log(kv("count", String(bots.length)));
  if (bots.length === 0) {
    console.log(muted("  (none)"));
    return;
  }
  console.log(`  ${"ID".padEnd(18)} ${"VALID".padEnd(8)} ${"DEFAULT".padEnd(10)} ${"RULES".padEnd(6)} PATH`);
  for (const bot of bots) {
    console.log(
      `  ${(bot.id ?? "-").padEnd(18)} ${String(bot.valid).padEnd(8)} ${(bot.defaultAction ?? "-").padEnd(10)} ${String(bot.toolRuleCount ?? "-").padEnd(6)} ${bot.valid ? bot.path : `${bot.path} (${truncate(bot.error ?? "invalid", 36)})`}`,
    );
  }
}

// ─── Subcommand: bot item (add | set | done) ───

async function runItemAdd(args: readonly string[]): Promise<void> {
  const json = args.includes("--json");
  let agentId: string | undefined;
  let title: string | undefined;
  let workItemId: string | undefined;
  let description: string | undefined;
  let status: WorkItemStatus = "planned";
  let runId: string | undefined;
  let actor: string | undefined;
  let reason: string | undefined;
  let dbPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--help" || token === "-h") {
      box(HELP_ITEM, { title: " rax bot item add " });
      return;
    }
    if (token === "--json") {
      continue;
    }
    const next = args[i + 1];
    if (token === "--agent") {
      if (!next || next.startsWith("-")) {
        console.error(fail("--agent requires an agent id"));
        process.exitCode = 1;
        return;
      }
      agentId = next;
      i += 1;
      continue;
    }
    if (token === "--title") {
      if (next === undefined || next.startsWith("-")) {
        console.error(fail("--title requires a string argument"));
        process.exitCode = 1;
        return;
      }
      title = next;
      i += 1;
      continue;
    }
    if (token === "--id") {
      if (!next || next.startsWith("-")) {
        console.error(fail("--id requires a workItemId argument"));
        process.exitCode = 1;
        return;
      }
      workItemId = next;
      i += 1;
      continue;
    }
    if (token === "--description") {
      if (next === undefined || next.startsWith("-")) {
        console.error(fail("--description requires a string argument"));
        process.exitCode = 1;
        return;
      }
      description = next;
      i += 1;
      continue;
    }
    if (token === "--status") {
      if (!next || !WORK_ITEM_STATUS_SET.has(next)) {
        console.error(fail(`--status requires one of: ${WORK_ITEM_STATUSES.join(", ")}`));
        process.exitCode = 1;
        return;
      }
      status = next as WorkItemStatus;
      i += 1;
      continue;
    }
    if (token === "--run") {
      if (!next || next.startsWith("-")) {
        console.error(fail("--run requires a runId argument"));
        process.exitCode = 1;
        return;
      }
      runId = next;
      i += 1;
      continue;
    }
    if (token === "--actor") {
      if (!next || next.startsWith("-")) {
        console.error(fail("--actor requires an actor identifier"));
        process.exitCode = 1;
        return;
      }
      actor = next;
      i += 1;
      continue;
    }
    if (token === "--reason") {
      if (next === undefined || next.startsWith("-")) {
        console.error(fail("--reason requires a string argument"));
        process.exitCode = 1;
        return;
      }
      reason = next;
      i += 1;
      continue;
    }
    if (token === "--db") {
      if (!next || next.startsWith("-")) {
        console.error(fail("--db requires a path argument"));
        process.exitCode = 1;
        return;
      }
      dbPath = next;
      i += 1;
      continue;
    }
    console.error(fail(`Unknown option: ${token}`));
    process.exitCode = 1;
    return;
  }

  if (!agentId || !title) {
    const message = "item add requires --agent <id> and --title <text>";
    if (json) printJsonError(message);
    else console.error(fail(message));
    process.exitCode = 1;
    return;
  }

  const targetDb = resolveWriteDbPath(dbPath);
  const parentDir = dirname(targetDb);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }
  const id = workItemId ?? `wi-${randomUUID().slice(0, 8)}`;

  const outcome = await Effect.runPromise(
    Effect.either(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        return yield* store.createWorkItem({
          workItemId: id,
          agentId,
          title,
          status,
          ...(description !== undefined ? { description } : {}),
          ...(runId !== undefined ? { runId } : {}),
          ...(actor !== undefined ? { actor } : {}),
          ...(reason !== undefined ? { reason } : {}),
        });
      }).pipe(Effect.provide(RunStoreLive(targetDb))),
    ),
  );

  if (Either.isLeft(outcome)) {
    const err = outcome.left;
    if (json) printJsonError(err.message, { tag: err._tag, workItemId: id });
    else console.error(fail(err.message));
    process.exitCode = 1;
    return;
  }

  const workItem = outcome.right;
  if (json) {
    console.log(JSON.stringify({ ok: true, dbPath: targetDb, workItem }, null, 2));
    return;
  }
  console.log(success(`WorkItem created: ${workItem.workItemId}`));
  console.log(kv("agent", workItem.agentId));
  console.log(kv("status", workItem.status));
  console.log(kv("version", String(workItem.version)));
  console.log(kv("title", workItem.title));
}

async function runItemTransition(
  args: readonly string[],
  forcedStatus?: WorkItemStatus,
): Promise<void> {
  const json = args.includes("--json");
  let workItemId: string | undefined;
  let expectedVersion: number | undefined;
  let status: WorkItemStatus | undefined = forcedStatus;
  let title: string | undefined;
  let description: string | undefined;
  let reason: string | undefined;
  let actor: string | undefined;
  let runId: string | undefined;
  let dbPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--help" || token === "-h") {
      box(HELP_ITEM, { title: forcedStatus ? ` rax bot item ${forcedStatus} ` : " rax bot item set " });
      return;
    }
    if (token === "--json") {
      continue;
    }
    if (token === "--expected-version") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        console.error(fail("--expected-version requires a positive integer"));
        process.exitCode = 1;
        return;
      }
      try {
        expectedVersion = parsePositiveInt(value, "--expected-version");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (json) printJsonError(message);
        else console.error(fail(message));
        process.exitCode = 1;
        return;
      }
      i += 1;
      continue;
    }
    if (token === "--status" && forcedStatus === undefined) {
      const value = args[i + 1];
      if (!value || !WORK_ITEM_STATUS_SET.has(value)) {
        const message = `--status requires one of: ${WORK_ITEM_STATUSES.join(", ")}`;
        if (json) printJsonError(message);
        else console.error(fail(message));
        process.exitCode = 1;
        return;
      }
      status = value as WorkItemStatus;
      i += 1;
      continue;
    }
    if (token === "--title") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        console.error(fail("--title requires a string argument"));
        process.exitCode = 1;
        return;
      }
      title = value;
      i += 1;
      continue;
    }
    if (token === "--description") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        console.error(fail("--description requires a string argument"));
        process.exitCode = 1;
        return;
      }
      description = value;
      i += 1;
      continue;
    }
    if (token === "--reason") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        console.error(fail("--reason requires a string argument"));
        process.exitCode = 1;
        return;
      }
      reason = value;
      i += 1;
      continue;
    }
    if (token === "--actor") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        console.error(fail("--actor requires an actor identifier"));
        process.exitCode = 1;
        return;
      }
      actor = value;
      i += 1;
      continue;
    }
    if (token === "--run") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        console.error(fail("--run requires a runId argument"));
        process.exitCode = 1;
        return;
      }
      runId = value;
      i += 1;
      continue;
    }
    if (token === "--db") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        console.error(fail("--db requires a path argument"));
        process.exitCode = 1;
        return;
      }
      dbPath = value;
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      const message = `Unknown option: ${token}`;
      if (json) printJsonError(message);
      else console.error(fail(message));
      process.exitCode = 1;
      return;
    }
    if (workItemId === undefined) {
      workItemId = token;
      continue;
    }
    const message = `Unexpected positional argument: ${token}`;
    if (json) printJsonError(message);
    else console.error(fail(message));
    process.exitCode = 1;
    return;
  }

  if (!workItemId) {
    const message = `${forcedStatus ? "item done" : "item set"} requires a <workItemId> argument`;
    if (json) printJsonError(message);
    else console.error(fail(message));
    process.exitCode = 1;
    return;
  }
  if (expectedVersion === undefined) {
    const message = `${forcedStatus ? "item done" : "item set"} requires --expected-version <n>`;
    if (json) printJsonError(message, { workItemId });
    else console.error(fail(message));
    process.exitCode = 1;
    return;
  }
  if (status === undefined) {
    const message = "item set requires --status <status>";
    if (json) printJsonError(message, { workItemId });
    else console.error(fail(message));
    process.exitCode = 1;
    return;
  }

  const resolved = resolveReadDbPaths(dbPath);
  if (resolved.error !== undefined) {
    if (json) printJsonError(resolved.error, { workItemId });
    else console.error(fail(resolved.error));
    process.exitCode = 1;
    return;
  }

  let matchedDbPath: string | undefined;
  for (const candidate of resolved.paths) {
    const existing = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        return yield* store.getWorkItem(workItemId);
      }).pipe(Effect.provide(RunStoreLive(candidate))),
    );
    if (existing !== undefined) {
      matchedDbPath = candidate;
      break;
    }
  }

  if (matchedDbPath === undefined) {
    const message = `WorkItem not found: ${workItemId}`;
    if (json) printJsonError(message, { workItemId, tag: "WorkItemNotFoundError" });
    else console.error(fail(message));
    process.exitCode = 1;
    return;
  }

  const outcome = await Effect.runPromise(
    Effect.either(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        return yield* store.transitionWorkItem({
          workItemId,
          expectedVersion,
          toStatus: status,
          ...(title !== undefined ? { title } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(actor !== undefined ? { actor } : {}),
          ...(runId !== undefined ? { runId } : {}),
        });
      }).pipe(Effect.provide(RunStoreLive(matchedDbPath))),
    ),
  );

  if (Either.isLeft(outcome)) {
    const err = outcome.left;
    const extra: Record<string, unknown> = { workItemId, tag: err._tag };
    if (err._tag === "WorkItemVersionConflictError") {
      extra.expectedVersion = err.expectedVersion;
      extra.actualVersion = err.actualVersion;
    }
    if (json) printJsonError(err.message, extra);
    else console.error(fail(err.message));
    process.exitCode = 1;
    return;
  }

  const workItem = outcome.right;
  if (json) {
    console.log(JSON.stringify({ ok: true, dbPath: matchedDbPath, workItem }, null, 2));
    return;
  }
  console.log(success(`WorkItem ${workItem.workItemId} -> ${workItem.status} (v${workItem.version})`));
  if (workItem.title) {
    console.log(kv("title", workItem.title));
  }
  console.log(kv("db", matchedDbPath));
}

/**
 * Execute `rax bot item <add|set|done>`.
 */
export async function runBotItem(args: readonly string[]): Promise<void> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    box(HELP_ITEM, { title: " rax bot item " });
    return;
  }
  const subcommand = args[0]!;
  const rest = args.slice(1);
  switch (subcommand) {
    case "add":
      await runItemAdd(rest);
      return;
    case "set":
      await runItemTransition(rest);
      return;
    case "done":
      await runItemTransition(rest, "done");
      return;
    default:
      console.error(fail(`Unknown bot item subcommand: ${subcommand}`));
      console.error(muted("Usage: rax bot item <add|set|done> [options]"));
      process.exitCode = 1;
  }
}
