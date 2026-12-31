// rax diagnose — forensic CLI for recorded trace files.
//
// Thin dispatcher over @reactive-agents/diagnose. The standalone
// `rax-diagnose` binary remains available for backwards compatibility but
// this is the canonical entry point in v0.11+.

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  listCommand,
  replayCommand,
  grepCommand,
  diffCommand,
  debriefCommand,
  replayRunCommand,
  signalsCommand,
  botFactsCommand,
  causeCommand,
  attributeCommand,
} from "@reactive-agents/diagnose";
import {
  lintTraceFile,
  clusterTraceLintResults,
  type TraceLintReport,
  type TraceLintClusterSummary,
} from "@reactive-agents/trace";
import { fail, info } from "../ui.js";
import { DIAGNOSE_SUBCOMMANDS } from "./diagnose-subcommands.js";

export { DIAGNOSE_SUBCOMMANDS };

const HELP = `
  Usage: rax diagnose <subcommand> [options]

  Subcommands:
    list [--limit <n>]                       Show recent traces
    replay <runId> [--raw|--json] [--only=k1,k2]
                                             Pretty-print trace timeline
    replay-run <runId> [--json]              Show recorded-run metadata for re-execution via the replay() API
    grep <runId> "<expr>"                    Filter events with a JS predicate (e is the event)
    diff <runIdA> <runIdB>                   Structural diff between two runs
    debrief <runId> [--json]                 Decision timeline with rationale (why this path)
    signals <runId> [--json]                 Harness signals never rendered / ignored / contradicted
    bot-facts <runId|path> [--json]          Summary of persistent bot facts (homes, work items, wakeups, gates, waits)
    cause <runId|path> [--json]              Deterministic cause of how the run ended, with evidence
    cause --all [dir] [--real]               Tally causes across a directory of traces (--real drops synthetic traces)
    attribute <runId|path> [--json]          Is it the harness or the model? Verdict, reason, divergence turn, evidence
    attribute --all [dir] [--real]           Tally attributions across a directory of traces (counts by verdict/reason)
    lint <trace-file-or-dir> [--json] [--strict]
                                             Run zero-token deterministic invariant checks on a trace file or directory

  Run IDs:
    - bare ULID resolves under ~/.reactive-agents/traces/
    - absolute path to a .jsonl file
    - "latest" — most recently modified trace

  Examples:
    rax diagnose list
    rax diagnose replay latest
    rax diagnose replay 01KQ81... --only=verifier-verdict,harness-signal-injected
    rax diagnose grep latest "e.kind === 'verifier-verdict' && !e.verified"
    rax diagnose diff 01KQ80... 01KQ81...
    rax diagnose replay-run latest --json
    rax diagnose bot-facts latest --json
    rax diagnose lint ~/.reactive-agents/traces --strict

  Env:
    REACTIVE_AGENTS_TRACE_DIR  override the default trace directory
    REACTIVE_AGENTS_TRACE=off  disable trace recording in agent runs
`.trimEnd();

function collectTraceFiles(targetPath: string): string[] {
  const stat = statSync(targetPath);
  if (stat.isFile()) return [targetPath];
  if (!stat.isDirectory()) {
    throw new Error(`lint target is neither a file nor a directory: ${targetPath}`);
  }
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(fullPath);
      }
    }
  };
  walk(targetPath);
  files.sort();
  return files;
}

function renderLintReport(
  target: string,
  strict: boolean,
  summary: TraceLintClusterSummary,
  reports: readonly TraceLintReport[],
): string {
  const lines: string[] = [
    `Trace lint: ${summary.totalRuns} run(s), ${summary.cleanRuns} clean, ${summary.errorCount} error(s), ${summary.warnCount} warn(s)${strict ? " [strict]" : ""}`,
  ];
  if (summary.totalRuns === 0) {
    lines.push(`  No .jsonl trace files found under ${target}`);
    return lines.join("\n");
  }
  if (summary.errorCount === 0 && summary.warnCount === 0) {
    lines.push("  All traces passed invariant checks.");
    return lines.join("\n");
  }
  if (summary.topClusters.length > 0) {
    lines.push("", "Top clusters:");
    const ruleW = Math.max(4, ...summary.topClusters.map((c) => c.ruleId.length));
    const modelW = Math.max(5, ...summary.topClusters.map((c) => c.model.length));
    lines.push(
      `  ${"SEVERITY".padEnd(8)}  ${"RULE".padEnd(ruleW)}  ${"MODEL".padEnd(modelW)}  ${"RUNS".padStart(4)}  ${"IMPACT".padStart(6)}`,
    );
    for (const c of summary.topClusters) {
      lines.push(
        `  ${c.severity.padEnd(8)}  ${c.ruleId.padEnd(ruleW)}  ${c.model.padEnd(modelW)}  ${String(c.affectedRuns).padStart(4)}  ${String(c.impact).padStart(6)}`,
      );
    }
  }
  lines.push("", "Violations:");
  for (const r of reports) {
    for (const v of r.violations) {
      const loc: string[] = [];
      if (v.seq !== undefined) loc.push(`seq=${v.seq}`);
      if (v.iter !== undefined) loc.push(`iter=${v.iter}`);
      const locSuffix = loc.length > 0 ? ` (${loc.join(", ")})` : "";
      lines.push(`  [${v.severity}] ${v.runId} ${v.ruleId}${locSuffix}: ${v.detail}`);
    }
  }
  return lines.join("\n");
}

function parseFlags(argv: readonly string[]): {
  positional: string[];
  flags: Map<string, string | boolean>;
} {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (const token of argv) {
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 0) flags.set(token.slice(2, eq), token.slice(eq + 1));
      else flags.set(token.slice(2), true);
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

export async function runDiagnose(argv: string[]): Promise<void> {
  const sub = argv[0];
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    console.log(HELP);
    return;
  }
  const { positional, flags } = parseFlags(argv.slice(1));

  switch (sub) {
    case "list": {
      const limitFlag = flags.get("limit");
      const limit = typeof limitFlag === "string" ? Number(limitFlag) : undefined;
      await listCommand({ limit });
      return;
    }
    case "replay": {
      const id = positional[0];
      if (!id) throw new Error("replay requires a runId. Try: rax diagnose replay latest");
      const raw = Boolean(flags.get("raw"));
      const json = Boolean(flags.get("json"));
      const onlyFlag = flags.get("only");
      const only = typeof onlyFlag === "string" ? onlyFlag.split(",").map((s) => s.trim()) : undefined;
      await replayCommand(id, { raw, json, only });
      return;
    }
    case "replay-run": {
      const id = positional[0];
      if (!id) throw new Error("replay-run requires a runId. Try: rax diagnose replay-run latest");
      const json = Boolean(flags.get("json"));
      await replayRunCommand(id, { json });
      return;
    }
    case "grep": {
      const id = positional[0];
      const expr = positional[1];
      if (!id || !expr) throw new Error("grep requires <runId> and a JS expression");
      await grepCommand(id, expr);
      return;
    }
    case "diff": {
      const a = positional[0];
      const b = positional[1];
      if (!a || !b) throw new Error("diff requires two runIds");
      await diffCommand(a, b);
      return;
    }
    case "debrief": {
      const id = positional[0];
      if (!id) throw new Error("debrief requires a runId. Try: rax diagnose debrief latest");
      const json = Boolean(flags.get("json"));
      await debriefCommand(id, { json });
      return;
    }
    case "signals": {
      const id = positional[0];
      if (!id) throw new Error("signals requires a runId. Try: rax diagnose signals latest");
      await signalsCommand(id, { json: Boolean(flags.get("json")) });
      return;
    }
    case "bot-facts": {
      const id = positional[0];
      if (!id) throw new Error("bot-facts requires a runId or path. Try: rax diagnose bot-facts latest");
      await botFactsCommand(id, { json: Boolean(flags.get("json")) });
      return;
    }
    case "cause": {
      const json = Boolean(flags.get("json"));
      if (flags.get("all")) {
        await causeCommand(positional[0], { all: true, json, real: Boolean(flags.get("real")) });
        return;
      }
      const target = positional[0];
      if (!target) throw new Error("cause requires a runId or path. Try: rax diagnose cause latest (or: cause --all [dir])");
      await causeCommand(target, { json });
      return;
    }
    case "attribute": {
      const json = Boolean(flags.get("json"));
      if (flags.get("all")) {
        await attributeCommand(positional[0], { all: true, json, real: Boolean(flags.get("real")) });
        return;
      }
      const target = positional[0];
      if (!target) throw new Error("attribute requires a runId or path. Try: rax diagnose attribute latest (or: attribute --all [dir])");
      await attributeCommand(target, { json });
      return;
    }
    case "lint": {
      const target = positional[0];
      if (!target) {
        throw new Error("lint requires a trace file or directory. Try: rax diagnose lint <trace-file-or-dir>");
      }
      const json = Boolean(flags.get("json"));
      const strict = Boolean(flags.get("strict"));
      const files = collectTraceFiles(target);
      const reports: TraceLintReport[] = [];
      for (const file of files) {
        reports.push(await lintTraceFile(file));
      }
      const summary = clusterTraceLintResults(reports);
      if (json) {
        console.log(JSON.stringify({ target, strict, ...summary, reports }, null, 2));
      } else {
        console.log(renderLintReport(target, strict, summary, reports));
      }
      const failed = summary.errorCount > 0 || (strict && summary.warnCount > 0);
      process.exitCode = failed ? 1 : 0;
      return;
    }
    default:
      console.error(fail(`Unknown diagnose subcommand: ${sub}`));
      console.error(info("Run `rax diagnose --help` to see available subcommands."));
      process.exit(1);
  }
}
