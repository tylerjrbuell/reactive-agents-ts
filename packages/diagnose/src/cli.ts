#!/usr/bin/env node
// rax-diagnose — first-class harness diagnostic CLI (Sprint 3.6).
//
// Usage:
//   rax-diagnose list                    # show recent traces
//   rax-diagnose replay <runId>          # pretty-print timeline (use "latest" for most recent)
//   rax-diagnose replay <runId> --raw    # one-event-per-line, no grouping
//   rax-diagnose replay <runId> --json   # raw JSONL stream
//   rax-diagnose replay <runId> --only=verifier-verdict,harness-signal-injected
//   rax-diagnose grep <runId> "<expr>"   # filter via JS predicate; output JSONL
//   rax-diagnose diff <runIdA> <runIdB>  # structural diff between two runs
//
// Run IDs: bare ULID (resolves under ~/.reactive-agents/traces/), absolute
// path to a .jsonl file, or the literal "latest" alias.

import { listCommand } from "./commands/list.js";
import { replayCommand } from "./commands/replay.js";
import { replayRunCommand } from "./commands/replay-run.js";
import { grepCommand } from "./commands/grep.js";
import { diffCommand } from "./commands/diff.js";
import { debriefCommand } from "./commands/debrief.js";
import { signalsCommand } from "./commands/signals.js";
import { botFactsCommand } from "./commands/bot-facts.js";
import { causeCommand } from "./commands/cause.js";
import { attributeCommand } from "./commands/attribute.js";
import { dossierCommand } from "./commands/dossier.js";
import { parseSegmentFlag } from "./lib/segments.js";
import { DiagnoseUsageError } from "./errors.js";

interface ParsedArgs {
  readonly command: string;
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | boolean>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const command = argv[0] ?? "help";
  const rest = argv.slice(1);
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (const token of rest) {
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 0) {
        flags.set(token.slice(2, eq), token.slice(eq + 1));
      } else {
        flags.set(token.slice(2), true);
      }
    } else {
      positional.push(token);
    }
  }
  return { command, positional, flags };
}

/** A `--flag=N` value as a number; a bare or non-numeric flag becomes NaN so the command rejects it. */
function parsePositiveFlag(v: string | boolean | undefined): number | undefined {
  if (v === undefined) return undefined;
  return typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
}

function printHelp(): void {
  console.log(`rax-diagnose — harness diagnostic CLI

Commands:
  list                            Show recent traces
  replay <runId> [--raw|--json]   Pretty-print timeline; --only=k1,k2 to filter
  replay-run <runId> [--json]     Show recorded run metadata for re-execution via the replay() API
  grep <runId> "<expr>"           Filter events with a JS predicate (e is the event)
  diff <runIdA> <runIdB>          Structural diff between two runs
  debrief <runId> [--json]        Decision timeline with rationale (why this path)
  signals <runId> [--json]        Harness signals never rendered / ignored / contradicted
  bot-facts <runId|path> [--json] Summary of persistent bot facts (homes, work items, wakeups, gates, waits)
  cause <runId|path> [--json]     Why the run ended as it did (deterministic cause, confidence, evidence)
  cause --all [dir] [--real]      Tally causes across a directory of traces (cohort mode)
  attribute <runId|path> [--json] Is it the harness or the model? (verdict, reason, divergence turn, evidence)
  attribute --all [dir] [--real]  Tally attributions across a directory of traces (counts by verdict/reason)
  dossier [dir] [--real] [--json] [--top=N] [--evidence-limit=N]
                                  Ranked, evidence-linked harness improvement proposals from the
                                  harness-verdict failed runs (counts and trace evidence only)
  cause|attribute ... --segment=<n|all>
                                  A file holding several runs under one runId (e.g. Cortex Continue):
                                  report run n (1-based) or each run; default the last

Run IDs:
  - bare ULID resolves under ~/.reactive-agents/traces/ or <cwd>/.reactive-agents/traces/
  - absolute path to a .jsonl file
  - "latest" — most recently modified trace across both directories

Examples:
  rax-diagnose list
  rax-diagnose replay latest
  rax-diagnose replay 01KQ81... --only=verifier-verdict,harness-signal-injected
  rax-diagnose grep latest "e.kind === 'verifier-verdict' && !e.verified"
  rax-diagnose diff 01KQ80... 01KQ81...

Env:
  REACTIVE_AGENTS_TRACE_DIR  override trace directory search to this ONE dir
                             (default: search both ~/.reactive-agents/traces
                             and <cwd>/.reactive-agents/traces)
  REACTIVE_AGENTS_TRACE=off  disable trace recording in agent runs
`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  try {
    switch (args.command) {
      case "list": {
        const limitFlag = args.flags.get("limit");
        const limit = typeof limitFlag === "string" ? Number(limitFlag) : undefined;
        await listCommand({ limit });
        return;
      }
      case "replay": {
        const id = args.positional[0];
        if (!id) throw new DiagnoseUsageError({ message: "replay requires a runId. Try: rax-diagnose replay latest" });
        const raw = Boolean(args.flags.get("raw"));
        const json = Boolean(args.flags.get("json"));
        const onlyFlag = args.flags.get("only");
        const only = typeof onlyFlag === "string" ? onlyFlag.split(",").map((s) => s.trim()) : undefined;
        await replayCommand(id, { raw, json, only });
        return;
      }
      case "replay-run": {
        const id = args.positional[0];
        if (!id) throw new DiagnoseUsageError({ message: "replay-run requires a runId. Try: rax-diagnose replay-run latest" });
        const json = Boolean(args.flags.get("json"));
        await replayRunCommand(id, { json });
        return;
      }
      case "grep": {
        const id = args.positional[0];
        const expr = args.positional[1];
        if (!id || !expr) throw new DiagnoseUsageError({ message: "grep requires <runId> and a JS expression" });
        await grepCommand(id, expr);
        return;
      }
      case "diff": {
        const a = args.positional[0];
        const b = args.positional[1];
        if (!a || !b) throw new DiagnoseUsageError({ message: "diff requires two runIds" });
        await diffCommand(a, b);
        return;
      }
      case "debrief": {
        const id = args.positional[0];
        if (!id) throw new DiagnoseUsageError({ message: "debrief requires a runId. Try: rax-diagnose debrief latest" });
        const json = Boolean(args.flags.get("json"));
        await debriefCommand(id, { json });
        return;
      }
      case "signals": {
        const id = args.positional[0];
        if (!id) {
          console.error("Error: signals requires a runId. Try: rax-diagnose signals latest");
          process.exit(2);
        }
        await signalsCommand(id, { json: Boolean(args.flags.get("json")) });
        return;
      }
      case "bot-facts": {
        const id = args.positional[0];
        if (!id) throw new DiagnoseUsageError({ message: "bot-facts requires a runId or path. Try: rax-diagnose bot-facts latest" });
        await botFactsCommand(id, { json: Boolean(args.flags.get("json")) });
        return;
      }
      case "cause": {
        const all = Boolean(args.flags.get("all"));
        const target = args.positional[0];
        await causeCommand(target, { json: Boolean(args.flags.get("json")), all, real: Boolean(args.flags.get("real")), segment: parseSegmentFlag(args.flags.get("segment")) });
        return;
      }
      case "attribute": {
        const all = Boolean(args.flags.get("all"));
        const target = args.positional[0];
        await attributeCommand(target, { json: Boolean(args.flags.get("json")), all, real: Boolean(args.flags.get("real")), segment: parseSegmentFlag(args.flags.get("segment")) });
        return;
      }
      case "dossier": {
        await dossierCommand(args.positional[0], {
          json: Boolean(args.flags.get("json")),
          real: Boolean(args.flags.get("real")),
          top: parsePositiveFlag(args.flags.get("top")),
          evidenceLimit: parsePositiveFlag(args.flags.get("evidence-limit")),
        });
        return;
      }
      case "help":
      case "--help":
      case "-h":
        printHelp();
        return;
      default:
        console.error(`Unknown command: ${args.command}`);
        console.error("Run with --help to see available commands.");
        process.exit(2);
    }
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }
}

void main();
