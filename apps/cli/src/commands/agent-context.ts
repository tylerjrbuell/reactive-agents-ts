import {
  DECISION_GATE_STATUSES,
  DURABLE_WAIT_STATUSES,
  STIMULUS_OUTCOMES,
  WORK_ITEM_STATUSES,
} from "@reactive-agents/runtime";
import { VERSION } from "../banner.js";
import { box, fail, kv, muted, section } from "../ui.js";

/** Schema version for `rax agent-context --json` output. */
export const AGENT_CONTEXT_SCHEMA_VERSION = 1 as const;

const HELP = `
  Usage: rax agent-context [options]

  Print a machine-readable schema summary of the rax CLI for chat and
  autonomic sessions. Read-only; never invokes an LLM or writes to disk.

  Options:
    --command <name>  Filter output to a single top-level command
    --json            Output machine-readable JSON
    --help, -h        Show this help

  Example:
    rax agent-context --json
    rax agent-context --command autonomic --json
`.trimEnd();

/** Option descriptor included in {@link AgentContextSubcommandSchema}. */
export interface AgentContextOptionSchema {
  readonly flag: string;
  readonly value?: string;
  readonly description: string;
  readonly required?: boolean;
}

/** Subcommand descriptor included in {@link AgentContextCommandSchema}. */
export interface AgentContextSubcommandSchema {
  readonly name: string;
  readonly usage: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly supportsJson: boolean;
  readonly options: readonly AgentContextOptionSchema[];
}

/** Top-level command descriptor included in {@link AgentContextSummary}. */
export interface AgentContextCommandSchema {
  readonly name: string;
  readonly summary: string;
  readonly contracts: readonly string[];
  readonly subcommands: readonly AgentContextSubcommandSchema[];
}

/** Machine-readable CLI schema summary returned by {@link buildAgentContext}. */
export interface AgentContextSummary {
  readonly schemaVersion: typeof AGENT_CONTEXT_SCHEMA_VERSION;
  readonly cli: "rax";
  readonly version: string;
  readonly enums: {
    readonly workItemStatuses: readonly string[];
    readonly decisionGateStatuses: readonly string[];
    readonly stimulusOutcomes: readonly string[];
    readonly durableWaitStatuses: readonly string[];
    readonly quietHoursPolicies: readonly string[];
    readonly wakeModes: readonly string[];
  };
  readonly commands: readonly AgentContextCommandSchema[];
}

const COMMAND_CATALOG: readonly AgentContextCommandSchema[] = [
  {
    name: "agent-context",
    summary: "Emit machine-readable CLI schema summary for chat and autonomic sessions",
    contracts: ["cli-schema"],
    subcommands: [
      {
        name: "(root)",
        usage: "rax agent-context [--command <name>] [--json]",
        description: "Print all registered CLI schemas or filter to one command",
        readOnly: true,
        supportsJson: true,
        options: [
          { flag: "--command", value: "<name>", description: "Filter to a single command" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
    ],
  },
  {
    name: "bot",
    summary: "Manage BotHome manifests, durable WorkItems, DecisionGates, and inbox facts",
    contracts: ["BotHome", "RunStore", "WorkItem", "DecisionGate", "StimulusEvaluated"],
    subcommands: [
      {
        name: "create",
        usage: "rax bot create <id> [options]",
        description: "Scaffold and validate a BotHome manifest (--propose opens a DecisionGate)",
        readOnly: false,
        supportsJson: true,
        options: [
          { flag: "--name", value: "<name>", description: "Human-readable bot name" },
          { flag: "--out", value: "<path>", description: "Exact output file path" },
          { flag: "--dir", value: "<dir>", description: "Directory for manifests (default .reactive-agents/bots)" },
          { flag: "--default-action", value: "allow|deny", description: "Default tool policy action" },
          { flag: "--allow", value: "<csv>", description: "Comma-separated allowed tool names" },
          { flag: "--deny", value: "<csv>", description: "Comma-separated denied tool names" },
          { flag: "--require-approval", value: "<csv>", description: "Comma-separated tools requiring approval" },
          { flag: "--budget-daily", value: "<n>", description: "Daily cost budget limit" },
          { flag: "--propose", description: "Open a DecisionGate instead of writing the manifest directly" },
          { flag: "--db", value: "<path>", description: "Target RunStore database path" },
          { flag: "--force", description: "Overwrite an existing manifest file" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
      {
        name: "list",
        usage: "rax bot list [--dir <dir>] [--json]",
        description: "List and validate BotHome manifests from disk",
        readOnly: true,
        supportsJson: true,
        options: [
          { flag: "--dir", value: "<dir>", description: "Directory to scan (default .reactive-agents/bots)" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
      {
        name: "validate",
        usage: "rax bot validate <manifest-path> [--json]",
        description: "Validate and compile a BotHome manifest JSON file",
        readOnly: true,
        supportsJson: true,
        options: [{ flag: "--json", description: "Output machine-readable JSON" }],
      },
      {
        name: "inbox",
        usage: "rax bot inbox [--agent <id>] [--status <s>] [--gate-status <s>] [--outcome <o>] [--limit <n>] [--db <path>] [--json]",
        description: "List durable WorkItems, DecisionGates, and recent StimulusEvaluated facts",
        readOnly: true,
        supportsJson: true,
        options: [
          { flag: "--agent", value: "<id>", description: "Filter work items by agent id" },
          { flag: "--status", value: "<status>", description: "Filter work items by lifecycle status" },
          { flag: "--gate-status", value: "<status>", description: "Filter decision gates by status" },
          { flag: "--outcome", value: "<outcome>", description: "Filter stimulus evaluations by outcome" },
          { flag: "--limit", value: "<n>", description: "Max rows per section" },
          { flag: "--db", value: "<path>", description: "RunStore database path" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
      {
        name: "show",
        usage: "rax bot show <workItemId> [--db <path>] [--json]",
        description: "Show a WorkItem with transitions, DecisionGates, and stimuli",
        readOnly: true,
        supportsJson: true,
        options: [
          { flag: "--db", value: "<path>", description: "RunStore database path" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
      {
        name: "answer",
        usage: "rax bot answer <gateId> [--decision approved|denied] [--answer <t>] [--note <t>] [--by <a>] [--db <path>] [--json]",
        description: "Answer or decide a pending DecisionGate",
        readOnly: false,
        supportsJson: true,
        options: [
          { flag: "--decision", value: "approved|denied", description: "Binary approval decision" },
          { flag: "--answer", value: "<text>", description: "Freeform answer text" },
          { flag: "--note", value: "<text>", description: "Optional rationale" },
          { flag: "--by", value: "<actor>", description: "Actor identifier" },
          { flag: "--db", value: "<path>", description: "RunStore database path" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
      {
        name: "item add",
        usage: "rax bot item add --agent <id> --title <text> [--id <id>] [--status <s>] [--db <path>] [--json]",
        description: "Create a durable WorkItem at version 1",
        readOnly: false,
        supportsJson: true,
        options: [
          { flag: "--agent", value: "<id>", description: "Owning agent id", required: true },
          { flag: "--title", value: "<text>", description: "WorkItem title", required: true },
          { flag: "--id", value: "<workItemId>", description: "Optional explicit WorkItem id" },
          { flag: "--status", value: "<status>", description: "Initial status (default planned)" },
          { flag: "--db", value: "<path>", description: "RunStore database path" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
      {
        name: "item set",
        usage: "rax bot item set <workItemId> --expected-version <n> --status <s> [--db <path>] [--json]",
        description: "Transition a WorkItem using expectedVersion optimistic concurrency",
        readOnly: false,
        supportsJson: true,
        options: [
          { flag: "--expected-version", value: "<n>", description: "Expected current version", required: true },
          { flag: "--status", value: "<status>", description: "Target status", required: true },
          { flag: "--title", value: "<text>", description: "Optional updated title" },
          { flag: "--reason", value: "<text>", description: "Optional transition reason" },
          { flag: "--db", value: "<path>", description: "RunStore database path" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
      {
        name: "item done",
        usage: "rax bot item done <workItemId> --expected-version <n> [--reason <text>] [--db <path>] [--json]",
        description: "Mark a WorkItem done using expectedVersion optimistic concurrency",
        readOnly: false,
        supportsJson: true,
        options: [
          { flag: "--expected-version", value: "<n>", description: "Expected current version", required: true },
          { flag: "--reason", value: "<text>", description: "Optional completion reason" },
          { flag: "--db", value: "<path>", description: "RunStore database path" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
    ],
  },
  {
    name: "autonomic",
    summary: "Manage Autonomics triggers, schedules, and run/wait evaluations",
    contracts: ["StimulusPipeline", "WaitService", "StimulusEvaluated", "DecisionGate"],
    subcommands: [
      {
        name: "trigger-options",
        usage: "rax autonomic trigger-options [--json]",
        description: "List supported combinators, outcomes, wait statuses, and quiet-hours policies",
        readOnly: true,
        supportsJson: true,
        options: [{ flag: "--json", description: "Output machine-readable JSON" }],
      },
      {
        name: "create",
        usage: "rax autonomic create <ruleId> [options]",
        description: "Create a validated autonomic trigger definition (--propose opens a DecisionGate)",
        readOnly: false,
        supportsJson: true,
        options: [
          { flag: "--event", value: "<name>", description: "Trigger event name" },
          { flag: "--agent", value: "<id>", description: "Target agent id" },
          { flag: "--rule-config", value: "<path>", description: "JSON file with StimulusRuleConfig combinators" },
          { flag: "--dedupe-ttl", value: "<window>", description: "Deduplication window (e.g. 5m, 1h)" },
          { flag: "--debounce", value: "<window>", description: "Debounce quiet window (e.g. 30s, 2m)" },
          { flag: "--cooldown", value: "<window>", description: "Edge-trigger cooldown window" },
          { flag: "--quiet-start", value: "<HH:MM>", description: "Quiet-hours start time" },
          { flag: "--quiet-end", value: "<HH:MM>", description: "Quiet-hours end time" },
          { flag: "--quiet-tz", value: "<tz>", description: "IANA timezone (default UTC)" },
          { flag: "--quiet-policy", value: "defer|drop|digest", description: "Quiet-hours handling policy" },
          { flag: "--propose", description: "Open a DecisionGate instead of writing directly" },
          { flag: "--dir", value: "<dir>", description: "Directory for definitions (default .reactive-agents/autonomics)" },
          { flag: "--out", value: "<path>", description: "Exact output file path" },
          { flag: "--db", value: "<path>", description: "Target RunStore database path" },
          { flag: "--force", description: "Overwrite an existing trigger file" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
      {
        name: "list",
        usage: "rax autonomic list [--dir <dir>] [--json]",
        description: "List and validate saved autonomic trigger definitions",
        readOnly: true,
        supportsJson: true,
        options: [
          { flag: "--dir", value: "<dir>", description: "Directory to scan (default .reactive-agents/autonomics)" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
      {
        name: "runs",
        usage: "rax autonomic runs [--rule <id>] [--outcome <o>] [--wait-status <s>] [--since <window>] [--limit <n>] [--db <path>] [--json]",
        description: "Inspect StimulusEvaluated evaluations and DurableWait rows from RunStore",
        readOnly: true,
        supportsJson: true,
        options: [
          { flag: "--rule", value: "<id>", description: "Filter evaluations by rule id" },
          { flag: "--outcome", value: "<outcome>", description: "Filter evaluations by outcome" },
          { flag: "--wait-status", value: "<status>", description: "Filter durable waits by status" },
          { flag: "--since", value: "<window>", description: "Trailing window (e.g. 24h, 7d)" },
          { flag: "--limit", value: "<n>", description: "Max evaluation rows to return" },
          { flag: "--db", value: "<path>", description: "RunStore database path" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
    ],
  },
  {
    name: "reflex",
    summary: "Stimulus rules (canonical name; `autonomic` is a deprecated alias). `list` routes to Cortex when live",
    contracts: ["StimulusPipeline", "WaitService", "StimulusEvaluated"],
    subcommands: [
      {
        name: "list",
        usage: "rax reflex list [--bot <id>] [--local] [--url <u>] [--dir <dir>] [--json]",
        description: "List reflexes via Cortex reflex.list when reachable, else local definitions",
        readOnly: true,
        supportsJson: true,
        options: [
          { flag: "--bot", value: "<id>", description: "Filter by bot (autonomic) id (Cortex only)" },
          { flag: "--local", description: "Skip Cortex; use local files only (no network)" },
          { flag: "--url", value: "<u>", description: "Cortex base URL" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
    ],
  },
  {
    name: "trigger",
    summary: "Dry-run trigger simulation over RunStore StimulusEvaluated history",
    contracts: ["StimulusPipeline", "RunStore", "StimulusEvaluated"],
    subcommands: [
      {
        name: "simulate",
        usage: "rax trigger simulate [--rule <id>] [--rule-config <path>] [--since <w>] [--db <path>] [--json]",
        description: "Zero-token simulation over recorded evaluations",
        readOnly: true,
        supportsJson: true,
        options: [
          { flag: "--rule", value: "<id>", description: "Filter by rule id" },
          { flag: "--rule-config", value: "<path>", description: "JSON StimulusRuleConfig path" },
          { flag: "--since", value: "<window>", description: "Trailing window (e.g. 24h)" },
          { flag: "--db", value: "<path>", description: "RunStore database path" },
          { flag: "--json", description: "Output machine-readable JSON" },
        ],
      },
    ],
  },
  {
    name: "ps",
    summary: "List durable agent runs from RunStore",
    contracts: ["RunStore"],
    subcommands: [
      {
        name: "(root)",
        usage: "rax ps [--db <path>] [--all]",
        description: "List active or all recorded durable runs",
        readOnly: true,
        supportsJson: false,
        options: [
          { flag: "--db", value: "<path>", description: "RunStore database path" },
          { flag: "--all", description: "Include terminal runs" },
        ],
      },
    ],
  },
  {
    name: "attach",
    summary: "Poll a durable run until it reaches a terminal status",
    contracts: ["RunStore"],
    subcommands: [
      {
        name: "(root)",
        usage: "rax attach <runId> [--db <path>]",
        description: "Wait for a durable run to complete",
        readOnly: true,
        supportsJson: false,
        options: [{ flag: "--db", value: "<path>", description: "RunStore database path" }],
      },
    ],
  },
];

/**
 * Build the structured {@link AgentContextSummary} describing the CLI commands,
 * flags, and enum domains exposed by `rax`.
 */
export function buildAgentContext(commandFilter?: string): AgentContextSummary {
  const commands =
    commandFilter !== undefined
      ? COMMAND_CATALOG.filter((cmd) => cmd.name === commandFilter)
      : COMMAND_CATALOG;

  return {
    schemaVersion: AGENT_CONTEXT_SCHEMA_VERSION,
    cli: "rax",
    version: VERSION,
    enums: {
      workItemStatuses: WORK_ITEM_STATUSES,
      decisionGateStatuses: DECISION_GATE_STATUSES,
      stimulusOutcomes: STIMULUS_OUTCOMES,
      durableWaitStatuses: DURABLE_WAIT_STATUSES,
      quietHoursPolicies: ["defer", "drop", "digest"],
      wakeModes: ["event-driven", "scheduled", "hybrid"],
    },
    commands,
  };
}

/**
 * Entry point for `rax agent-context`.
 */
export async function runAgentContext(args: string[]): Promise<void> {
  let help = false;
  let json = false;
  let commandFilter: string | undefined;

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
    if (token === "--command") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        console.error(fail("--command requires a command name"));
        process.exitCode = 1;
        return;
      }
      commandFilter = value;
      i += 1;
      continue;
    }
    console.error(fail(`Unknown option: ${token}`));
    process.exitCode = 1;
    return;
  }

  if (help) {
    box(HELP, { title: " rax agent-context " });
    return;
  }

  const context = buildAgentContext(commandFilter);
  if (commandFilter !== undefined && context.commands.length === 0) {
    const message = `Unknown command for agent-context: ${commandFilter}`;
    if (json) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(fail(message));
    }
    process.exitCode = 1;
    return;
  }

  if (json) {
    console.log(JSON.stringify(context, null, 2));
    return;
  }

  console.log(section("rax Agent Context"));
  console.log(kv("schema", String(context.schemaVersion)));
  console.log(kv("version", context.version));
  console.log(kv("commands", String(context.commands.length)));
  console.log("");
  console.log(`  ${"COMMAND".padEnd(16)} ${"SUBCOMMANDS".padEnd(28)} SUMMARY`);
  for (const cmd of context.commands) {
    const subs = cmd.subcommands.map((sub) => sub.name).join(", ");
    console.log(`  ${cmd.name.padEnd(16)} ${subs.padEnd(28)} ${cmd.summary}`);
  }
  console.log("");
  console.log(muted("Use --json for full machine-readable flags, enums, and contract bindings."));
}
