import { Effect, Either } from "effect";
import { existsSync, readFileSync } from "node:fs";
import {
  compileBotHomePolicy,
  DECISION_GATE_STATUSES,
  RunStoreLive,
  RunStoreService,
  STIMULUS_OUTCOMES,
  WORK_ITEM_STATUSES,
  type DecisionGate,
  type DecisionGateApprovalChoice,
  type DecisionGateStatus,
  type StimulusEvaluated,
  type StimulusOutcome,
  type WorkItem,
  type WorkItemStatus,
  type WorkItemTransition,
} from "@reactive-agents/runtime";
import { discoverDbPaths, NO_DB_LOCATIONS } from "./ps.js";
import { runBotCreate, runBotItem, runBotList } from "./bot-manage.js";
import { box, fail, kv, muted, section, success } from "../ui.js";

const DEFAULT_INBOX_LIMIT = 20;
const MAX_INBOX_LIMIT = 200;

const HELP_ROOT = `
  Usage: rax bot <subcommand> [options]

  Autonomic / Bot (persistent agent): identity, memory, budget, workers.
  Triggers and automations are reflexes: see 'rax reflex'.
  Inspect and manage durable WorkItems, DecisionGates, StimulusEvaluated facts,
  and declarative BotHome policy manifests.

  Subcommands:
    create <id> [options]        Scaffold & validate a BotHome manifest (--propose for DecisionGate)
    list [--dir <dir>] [--json]  List and validate BotHome manifests
    item <add|set|done> [opts]   Manage WorkItems with expectedVersion concurrency
    inbox [options]              List work items, decision gates, and recent stimuli
    show <workItemId> [options]  Show a work item with transitions, gates, and stimuli
    answer <gateId> [options]    Answer or decide a pending decision gate
    validate <manifest-path>     Validate and compile a BotHome manifest JSON file

  Options:
    --help, -h                   Show this help

  Example:
    rax bot inbox --status needs_you --limit 10
`.trimEnd();

const HELP_INBOX = `
  Usage: rax bot inbox [options]

  List durable WorkItems, DecisionGates, and StimulusEvaluated facts from RunStore.
  Read-only; never invokes an LLM.

  Options:
    --agent <id>             Filter work items by agent id
    --status <status>        Filter work items (${WORK_ITEM_STATUSES.join(" | ")})
    --gate-status <status>   Filter decision gates (${DECISION_GATE_STATUSES.join(" | ")})
    --outcome <outcome>      Filter stimulus evaluations (${STIMULUS_OUTCOMES.join(" | ")})
    --limit <n>              Maximum rows per section (default ${DEFAULT_INBOX_LIMIT}, max ${MAX_INBOX_LIMIT})
    --db <path>              Only scan this RunStore db (skips glob discovery)
    --json                   Output machine-readable JSON
    --help, -h               Show this help

  Example:
    rax bot inbox --status needs_you --gate-status pending --json
`.trimEnd();

const HELP_SHOW = `
  Usage: rax bot show <workItemId> [options]

  Display a WorkItem alongside its transition history, linked DecisionGates,
  and StimulusEvaluated facts.

  Options:
    --db <path>    Only scan this RunStore db (skips glob discovery)
    --json         Output machine-readable JSON
    --help, -h     Show this help

  Example:
    rax bot show wi-123 --db ./runs.db
`.trimEnd();

const HELP_ANSWER = `
  Usage: rax bot answer <gateId> [options]

  Record a human decision or answer for a pending DecisionGate.
  At least one of --decision or --answer is required.

  Options:
    --decision <approved|denied>  Binary approval choice
    --answer <text>               Freeform answer text
    --note <text>                 Optional rationale stored as reason
    --by <actor>                  Actor identifier stored as decidedBy
    --db <path>                   Only scan this RunStore db (skips glob discovery)
    --json                        Output machine-readable JSON
    --help, -h                    Show this help

  Example:
    rax bot answer gate-42 --decision approved --by alice --note "Looks good"
`.trimEnd();

const HELP_VALIDATE = `
  Usage: rax bot validate <manifest-path> [options]

  Validate and compile a declarative BotHome manifest JSON file against the
  runtime policy compiler. No database or LLM calls.

  Options:
    --json       Output machine-readable JSON
    --help, -h   Show this help

  Example:
    rax bot validate ./bot-home.json
`.trimEnd();

const WORK_ITEM_STATUS_SET: ReadonlySet<string> = new Set(WORK_ITEM_STATUSES);
const DECISION_GATE_STATUS_SET: ReadonlySet<string> = new Set(DECISION_GATE_STATUSES);
const STIMULUS_OUTCOME_SET: ReadonlySet<string> = new Set(STIMULUS_OUTCOMES);
const APPROVAL_CHOICE_SET: ReadonlySet<string> = new Set(["approved", "denied"]);

function truncate(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, Math.max(0, maxLen - 3))}...` : text;
}

function parseLimit(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --limit "${raw}". Expected a positive integer between 1 and ${MAX_INBOX_LIMIT}.`);
  }
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1 || value > MAX_INBOX_LIMIT) {
    throw new Error(`Invalid --limit "${raw}". Expected an integer between 1 and ${MAX_INBOX_LIMIT}.`);
  }
  return value;
}

function resolveDbPaths(dbOverride?: string): { readonly paths: string[]; readonly error?: string } {
  if (dbOverride !== undefined) {
    if (!existsSync(dbOverride)) {
      return { paths: [], error: `RunStore database not found: ${dbOverride}` };
    }
    return { paths: [dbOverride] };
  }
  return { paths: discoverDbPaths() };
}

function printJsonError(error: string, extra?: Readonly<Record<string, unknown>>): void {
  console.log(JSON.stringify({ ok: false, error, ...(extra ?? {}) }, null, 2));
}

function hasHelpFlag(args: readonly string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

// ─── Subcommand: inbox ───

interface ParsedInboxArgs {
  readonly help: boolean;
  readonly json: boolean;
  readonly agentId?: string;
  readonly status?: WorkItemStatus;
  readonly gateStatus?: DecisionGateStatus;
  readonly outcome?: StimulusOutcome;
  readonly limit: number;
  readonly dbPath?: string;
  readonly error?: string;
}

function parseInboxArgs(args: readonly string[]): ParsedInboxArgs {
  let help = false;
  let json = false;
  let agentId: string | undefined;
  let status: WorkItemStatus | undefined;
  let gateStatus: DecisionGateStatus | undefined;
  let outcome: StimulusOutcome | undefined;
  let limit = DEFAULT_INBOX_LIMIT;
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
    if (token === "--agent") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, limit, error: "--agent requires an agent id argument" };
      }
      agentId = value;
      i += 1;
      continue;
    }
    if (token === "--status") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, limit, error: `--status requires one of: ${WORK_ITEM_STATUSES.join(", ")}` };
      }
      if (!WORK_ITEM_STATUS_SET.has(value)) {
        return {
          help,
          json,
          limit,
          error: `Invalid --status "${value}". Expected one of: ${WORK_ITEM_STATUSES.join(", ")}.`,
        };
      }
      status = value as WorkItemStatus;
      i += 1;
      continue;
    }
    if (token === "--gate-status") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return {
          help,
          json,
          limit,
          error: `--gate-status requires one of: ${DECISION_GATE_STATUSES.join(", ")}`,
        };
      }
      if (!DECISION_GATE_STATUS_SET.has(value)) {
        return {
          help,
          json,
          limit,
          error: `Invalid --gate-status "${value}". Expected one of: ${DECISION_GATE_STATUSES.join(", ")}.`,
        };
      }
      gateStatus = value as DecisionGateStatus;
      i += 1;
      continue;
    }
    if (token === "--outcome") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return {
          help,
          json,
          limit,
          error: `--outcome requires one of: ${STIMULUS_OUTCOMES.join(", ")}`,
        };
      }
      if (!STIMULUS_OUTCOME_SET.has(value)) {
        return {
          help,
          json,
          limit,
          error: `Invalid --outcome "${value}". Expected one of: ${STIMULUS_OUTCOMES.join(", ")}.`,
        };
      }
      outcome = value as StimulusOutcome;
      i += 1;
      continue;
    }
    if (token === "--limit") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, limit, error: `--limit requires an integer between 1 and ${MAX_INBOX_LIMIT}` };
      }
      try {
        limit = parseLimit(value);
      } catch (error) {
        return { help, json, limit, error: error instanceof Error ? error.message : String(error) };
      }
      i += 1;
      continue;
    }
    if (token === "--db") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, limit, error: "--db requires a path argument" };
      }
      dbPath = value;
      i += 1;
      continue;
    }
    return { help, json, limit, error: `Unknown option: ${token}` };
  }

  return {
    help,
    json,
    limit,
    ...(agentId !== undefined ? { agentId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(gateStatus !== undefined ? { gateStatus } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(dbPath !== undefined ? { dbPath } : {}),
  };
}

async function runInbox(args: readonly string[]): Promise<void> {
  if (hasHelpFlag(args)) {
    box(HELP_INBOX, { title: " rax bot inbox " });
    return;
  }

  const parsed = parseInboxArgs(args);
  if (parsed.error !== undefined) {
    console.error(fail(parsed.error));
    process.exitCode = 1;
    return;
  }

  const resolved = resolveDbPaths(parsed.dbPath);
  if (resolved.error !== undefined) {
    console.error(fail(resolved.error));
    process.exitCode = 1;
    return;
  }

  const dbPaths = resolved.paths;
  if (dbPaths.length === 0) {
    if (parsed.json) {
      console.log(
        JSON.stringify(
          {
            dbPaths,
            limit: parsed.limit,
            workItems: [],
            decisionGates: [],
            stimuli: [],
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

  const workItems: WorkItem[] = [];
  const decisionGates: DecisionGate[] = [];
  const stimuli: StimulusEvaluated[] = [];

  for (const dbPath of dbPaths) {
    const batch = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        const items = yield* store.listWorkItems({
          ...(parsed.agentId !== undefined ? { agentId: parsed.agentId } : {}),
          ...(parsed.status !== undefined ? { status: parsed.status } : {}),
        });
        const gates = yield* store.listDecisionGates({
          ...(parsed.gateStatus !== undefined ? { status: parsed.gateStatus } : {}),
        });
        const evaluations = yield* store.listStimulusEvaluations({
          ...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}),
          limit: parsed.limit,
        });
        return { items, gates, evaluations };
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );
    workItems.push(...batch.items);
    decisionGates.push(...batch.gates);
    stimuli.push(...batch.evaluations);
  }

  const sortedWorkItems = workItems
    .sort((a, b) => b.updatedAt - a.updatedAt || a.workItemId.localeCompare(b.workItemId))
    .slice(0, parsed.limit);

  const sortedGates = decisionGates
    .sort((a, b) => a.createdAt - b.createdAt || a.gateId.localeCompare(b.gateId))
    .slice(0, parsed.limit);

  const sortedStimuli = stimuli
    .sort((a, b) => b.timestamp - a.timestamp || a.evaluationId.localeCompare(b.evaluationId))
    .slice(0, parsed.limit);

  if (parsed.json) {
    console.log(
      JSON.stringify(
        {
          dbPaths,
          limit: parsed.limit,
          filters: {
            ...(parsed.agentId !== undefined ? { agentId: parsed.agentId } : {}),
            ...(parsed.status !== undefined ? { status: parsed.status } : {}),
            ...(parsed.gateStatus !== undefined ? { gateStatus: parsed.gateStatus } : {}),
            ...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}),
          },
          workItems: sortedWorkItems,
          decisionGates: sortedGates,
          stimuli: sortedStimuli,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(section("Bot Inbox"));
  console.log(kv("databases", String(dbPaths.length)));
  console.log(kv("work items", String(sortedWorkItems.length)));
  console.log(kv("decision gates", String(sortedGates.length)));
  console.log(kv("stimuli", String(sortedStimuli.length)));

  console.log(section("Work Items"));
  if (sortedWorkItems.length === 0) {
    console.log(muted("  (none)"));
  } else {
    console.log(`  ${"ID".padEnd(16)} ${"STATUS".padEnd(14)} ${"AGENT".padEnd(16)} TITLE`);
    for (const item of sortedWorkItems) {
      console.log(
        `  ${item.workItemId.padEnd(16)} ${item.status.padEnd(14)} ${item.agentId.padEnd(16)} ${truncate(item.title, 48)}`,
      );
    }
  }

  console.log(section("Decision Gates"));
  if (sortedGates.length === 0) {
    console.log(muted("  (none)"));
  } else {
    console.log(`  ${"GATE ID".padEnd(16)} ${"STATUS".padEnd(12)} ${"WORK ITEM".padEnd(16)} PROMPT`);
    for (const gate of sortedGates) {
      console.log(
        `  ${gate.gateId.padEnd(16)} ${gate.status.padEnd(12)} ${gate.workItemId.padEnd(16)} ${truncate(gate.prompt, 48)}`,
      );
    }
  }

  console.log(section("Stimuli"));
  if (sortedStimuli.length === 0) {
    console.log(muted("  (none)"));
  } else {
    console.log(`  ${"OUTCOME".padEnd(22)} ${"RULE".padEnd(16)} ${"ENTITY".padEnd(20)} REASON`);
    for (const stim of sortedStimuli) {
      console.log(
        `  ${stim.outcome.padEnd(22)} ${stim.ruleId.padEnd(16)} ${stim.entityKey.padEnd(20)} ${truncate(stim.reason, 40)}`,
      );
    }
  }
}

// ─── Subcommand: show ───

interface ParsedShowArgs {
  readonly help: boolean;
  readonly json: boolean;
  readonly workItemId?: string;
  readonly dbPath?: string;
  readonly error?: string;
}

function parseShowArgs(args: readonly string[]): ParsedShowArgs {
  let help = false;
  let json = false;
  let workItemId: string | undefined;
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
    if (token === "--db") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, error: "--db requires a path argument" };
      }
      dbPath = value;
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      return { help, json, error: `Unknown option: ${token}` };
    }
    if (workItemId === undefined) {
      workItemId = token;
      continue;
    }
    return { help, json, error: `Unexpected positional argument: ${token}` };
  }

  if (!help && workItemId === undefined) {
    return { help, json, error: "show requires a <workItemId> argument" };
  }

  return {
    help,
    json,
    ...(workItemId !== undefined ? { workItemId } : {}),
    ...(dbPath !== undefined ? { dbPath } : {}),
  };
}

async function runShow(args: readonly string[]): Promise<void> {
  if (hasHelpFlag(args)) {
    box(HELP_SHOW, { title: " rax bot show " });
    return;
  }

  const parsed = parseShowArgs(args);
  if (parsed.error !== undefined) {
    console.error(fail(parsed.error));
    process.exitCode = 1;
    return;
  }

  const workItemId = parsed.workItemId!;
  const resolved = resolveDbPaths(parsed.dbPath);
  if (resolved.error !== undefined) {
    console.error(fail(resolved.error));
    process.exitCode = 1;
    return;
  }

  const dbPaths = resolved.paths;
  let found:
    | {
        readonly dbPath: string;
        readonly workItem: WorkItem;
        readonly transitions: readonly WorkItemTransition[];
        readonly gates: readonly DecisionGate[];
        readonly stimuli: readonly StimulusEvaluated[];
      }
    | undefined;

  for (const dbPath of dbPaths) {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        const workItem = yield* store.getWorkItem(workItemId);
        if (workItem === undefined) return undefined;
        const transitions = yield* store.listWorkItemTransitions(workItemId);
        const gates = yield* store.listDecisionGates({ workItemId });
        const stimuli = yield* store.listStimulusEvaluations({ workItemId });
        return { dbPath, workItem, transitions, gates, stimuli };
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );
    if (result !== undefined) {
      found = result;
      break;
    }
  }

  if (found === undefined) {
    const message = `WorkItem not found: ${workItemId}`;
    if (parsed.json) {
      printJsonError(message, { workItemId });
    } else {
      console.error(fail(message));
    }
    process.exitCode = 1;
    return;
  }

  if (parsed.json) {
    console.log(JSON.stringify(found, null, 2));
    return;
  }

  console.log(section("Work Item"));
  console.log(kv("id", found.workItem.workItemId));
  console.log(kv("agent", found.workItem.agentId));
  console.log(kv("status", found.workItem.status));
  console.log(kv("version", String(found.workItem.version)));
  console.log(kv("title", found.workItem.title));
  if (found.workItem.description !== undefined) {
    console.log(kv("description", found.workItem.description));
  }
  if (found.workItem.runId !== undefined) {
    console.log(kv("runId", found.workItem.runId));
  }
  console.log(kv("db", found.dbPath));

  console.log(section("Transitions"));
  if (found.transitions.length === 0) {
    console.log(muted("  (none)"));
  } else {
    for (const tr of found.transitions) {
      const from = tr.fromStatus ?? "∅";
      const reason = tr.reason ? ` — ${tr.reason}` : "";
      console.log(`  v${tr.version} ${from} -> ${tr.toStatus}${reason}`);
    }
  }

  console.log(section("Decision Gates"));
  if (found.gates.length === 0) {
    console.log(muted("  (none)"));
  } else {
    for (const gate of found.gates) {
      const decision = gate.decision ? ` [${gate.decision}]` : "";
      console.log(`  ${gate.gateId} (${gate.status}${decision}) — ${gate.prompt}`);
    }
  }

  console.log(section("Stimuli"));
  if (found.stimuli.length === 0) {
    console.log(muted("  (none)"));
  } else {
    for (const stim of found.stimuli) {
      console.log(`  [${stim.outcome}] ${stim.ruleId} (${stim.entityKey}) — ${stim.reason}`);
    }
  }
}

// ─── Subcommand: answer ───

interface ParsedAnswerArgs {
  readonly help: boolean;
  readonly json: boolean;
  readonly gateId?: string;
  readonly decision?: DecisionGateApprovalChoice;
  readonly answer?: string;
  readonly note?: string;
  readonly by?: string;
  readonly dbPath?: string;
  readonly error?: string;
}

function parseAnswerArgs(args: readonly string[]): ParsedAnswerArgs {
  let help = false;
  let json = false;
  let gateId: string | undefined;
  let decision: DecisionGateApprovalChoice | undefined;
  let answer: string | undefined;
  let note: string | undefined;
  let by: string | undefined;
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
    if (token === "--decision") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, error: "--decision requires approved or denied" };
      }
      if (!APPROVAL_CHOICE_SET.has(value)) {
        return { help, json, error: `Invalid --decision "${value}". Expected "approved" or "denied".` };
      }
      decision = value as DecisionGateApprovalChoice;
      i += 1;
      continue;
    }
    if (token === "--answer") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        return { help, json, error: "--answer requires a text argument" };
      }
      answer = value;
      i += 1;
      continue;
    }
    if (token === "--note") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        return { help, json, error: "--note requires a text argument" };
      }
      note = value;
      i += 1;
      continue;
    }
    if (token === "--by") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { help, json, error: "--by requires an actor argument" };
      }
      by = value;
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
    if (token.startsWith("-")) {
      return { help, json, error: `Unknown option: ${token}` };
    }
    if (gateId === undefined) {
      gateId = token;
      continue;
    }
    return { help, json, error: `Unexpected positional argument: ${token}` };
  }

  if (!help && gateId === undefined) {
    return { help, json, error: "answer requires a <gateId> argument" };
  }
  if (!help && decision === undefined && answer === undefined) {
    return { help, json, error: "answer requires at least one of --decision <approved|denied> or --answer <text>" };
  }

  return {
    help,
    json,
    ...(gateId !== undefined ? { gateId } : {}),
    ...(decision !== undefined ? { decision } : {}),
    ...(answer !== undefined ? { answer } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(by !== undefined ? { by } : {}),
    ...(dbPath !== undefined ? { dbPath } : {}),
  };
}

async function runAnswer(args: readonly string[]): Promise<void> {
  if (hasHelpFlag(args)) {
    box(HELP_ANSWER, { title: " rax bot answer " });
    return;
  }

  const parsed = parseAnswerArgs(args);
  if (parsed.error !== undefined) {
    console.error(fail(parsed.error));
    process.exitCode = 1;
    return;
  }

  const gateId = parsed.gateId!;
  const resolved = resolveDbPaths(parsed.dbPath);
  if (resolved.error !== undefined) {
    console.error(fail(resolved.error));
    process.exitCode = 1;
    return;
  }

  let matchedDbPath: string | undefined;
  for (const dbPath of resolved.paths) {
    const existing = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        return yield* store.getDecisionGate(gateId);
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );
    if (existing !== undefined) {
      matchedDbPath = dbPath;
      break;
    }
  }

  if (matchedDbPath === undefined) {
    const message = `DecisionGate not found: ${gateId}`;
    if (parsed.json) {
      printJsonError(message, { gateId });
    } else {
      console.error(fail(message));
    }
    process.exitCode = 1;
    return;
  }

  const outcome = await Effect.runPromise(
    Effect.either(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        return yield* store.answerDecisionGate({
          gateId,
          ...(parsed.decision !== undefined ? { decision: parsed.decision } : {}),
          ...(parsed.answer !== undefined ? { answer: parsed.answer } : {}),
          ...(parsed.note !== undefined ? { reason: parsed.note } : {}),
          ...(parsed.by !== undefined ? { decidedBy: parsed.by } : {}),
        });
      }).pipe(Effect.provide(RunStoreLive(matchedDbPath))),
    ),
  );

  if (Either.isLeft(outcome)) {
    const err = outcome.left;
    const message = err.message;
    if (parsed.json) {
      printJsonError(message, { gateId, tag: err._tag });
    } else {
      console.error(fail(message));
    }
    process.exitCode = 1;
    return;
  }

  const { gate, idempotent } = outcome.right;
  if (parsed.json) {
    console.log(JSON.stringify({ ok: true, dbPath: matchedDbPath, idempotent, gate }, null, 2));
    return;
  }

  console.log(
    success(
      idempotent
        ? `DecisionGate ${gate.gateId} already answered identically (idempotent).`
        : `DecisionGate ${gate.gateId} recorded.`,
    ),
  );
  console.log(kv("status", gate.status));
  if (gate.decision !== undefined) {
    console.log(kv("decision", gate.decision));
  }
  if (gate.answer !== undefined) {
    console.log(kv("answer", String(gate.answer)));
  }
  if (gate.decidedBy !== undefined) {
    console.log(kv("decidedBy", gate.decidedBy));
  }
  if (gate.reason !== undefined) {
    console.log(kv("note", gate.reason));
  }
}

// ─── Subcommand: validate ───

interface ParsedValidateArgs {
  readonly help: boolean;
  readonly json: boolean;
  readonly manifestPath?: string;
  readonly error?: string;
}

function parseValidateArgs(args: readonly string[]): ParsedValidateArgs {
  let help = false;
  let json = false;
  let manifestPath: string | undefined;

  for (const token of args) {
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token.startsWith("-")) {
      return { help, json, error: `Unknown option: ${token}` };
    }
    if (manifestPath === undefined) {
      manifestPath = token;
      continue;
    }
    return { help, json, error: `Unexpected positional argument: ${token}` };
  }

  if (!help && manifestPath === undefined) {
    return { help, json, error: "validate requires a <manifest-path> argument" };
  }

  return {
    help,
    json,
    ...(manifestPath !== undefined ? { manifestPath } : {}),
  };
}

async function runValidate(args: readonly string[]): Promise<void> {
  if (hasHelpFlag(args)) {
    box(HELP_VALIDATE, { title: " rax bot validate " });
    return;
  }

  const parsed = parseValidateArgs(args);
  if (parsed.error !== undefined) {
    console.error(fail(parsed.error));
    process.exitCode = 1;
    return;
  }

  const manifestPath = parsed.manifestPath!;
  if (!existsSync(manifestPath)) {
    const message = `Manifest file not found: ${manifestPath}`;
    if (parsed.json) {
      printJsonError(message, { manifestPath });
    } else {
      console.error(fail(message));
    }
    process.exitCode = 1;
    return;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const message = `Invalid JSON in manifest "${manifestPath}": ${detail}`;
    if (parsed.json) {
      printJsonError(message, { manifestPath });
    } else {
      console.error(fail(message));
    }
    process.exitCode = 1;
    return;
  }

  const compiledEither = await Effect.runPromise(Effect.either(compileBotHomePolicy(raw)));
  if (Either.isLeft(compiledEither)) {
    const err = compiledEither.left;
    const message = `${err.reason}: ${err.message}`;
    if (parsed.json) {
      printJsonError(message, { manifestPath, reason: err.reason });
    } else {
      console.error(fail(message));
    }
    process.exitCode = 1;
    return;
  }

  const compiled = compiledEither.right;
  const toolRuleCount = Object.keys(compiled.policy.tools.rules ?? {}).length;

  if (parsed.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          manifestPath,
          id: compiled.manifest.id,
          name: compiled.manifest.name,
          schemaVersion: compiled.manifest.schemaVersion,
          defaultAction: compiled.policy.tools.defaultAction ?? "deny",
          toolRuleCount,
          cost: compiled.cost ?? null,
          quietHours: compiled.quietHours ?? null,
          wake: compiled.wake ?? null,
          triageEnabled: compiled.models.triageEnabled,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(success(`BotHome manifest valid: ${compiled.manifest.id}`));
  console.log(kv("name", compiled.manifest.name));
  console.log(kv("schema", String(compiled.manifest.schemaVersion)));
  console.log(kv("default action", compiled.policy.tools.defaultAction ?? "deny"));
  console.log(kv("tool rules", String(toolRuleCount)));
  if (compiled.cost?.budgetLimits !== undefined) {
    console.log(kv("budgets", JSON.stringify(compiled.cost.budgetLimits)));
  } else {
    console.log(kv("budgets", "none"));
  }
  if (compiled.quietHours !== undefined) {
    console.log(
      kv(
        "quiet hours",
        `${compiled.quietHours.start}-${compiled.quietHours.end} ${compiled.quietHours.timezone} (${compiled.quietHours.policy}, enabled=${String(compiled.quietHours.enabled)})`,
      ),
    );
  } else {
    console.log(kv("quiet hours", "none"));
  }
  console.log(kv("triage enabled", String(compiled.models.triageEnabled)));
}

// ─── Entry Point ───

/**
 * Entry point for `rax bot`.
 * Implements `create`, `list`, `item`, `inbox`, `show`, `answer`, and `validate`.
 */
export async function runBot(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    box(HELP_ROOT, { title: " rax bot " });
    return;
  }

  const subcommand = args[0]!;
  const rest = args.slice(1);

  switch (subcommand) {
    case "create":
      await runBotCreate(rest);
      return;
    case "list":
      await runBotList(rest);
      return;
    case "item":
      await runBotItem(rest);
      return;
    case "inbox":
      await runInbox(rest);
      return;
    case "show":
      await runShow(rest);
      return;
    case "answer":
      await runAnswer(rest);
      return;
    case "validate":
      await runValidate(rest);
      return;
    default:
      console.error(fail(`Unknown bot subcommand: ${subcommand}`));
      console.error(muted("Usage: rax bot <create|list|item|inbox|show|answer|validate> [options]"));
      process.exitCode = 1;
  }
}
