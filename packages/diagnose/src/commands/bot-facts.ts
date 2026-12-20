// `rax diagnose bot-facts <runId|path>` — summarize persistent bot fact events.
//
// Reads a trace, aggregates BotHomeFact, WorkItemFact, WakeupBoundaryFact,
// DecisionGateFact, and WaitServiceFact records, and prints either JSON
// (`--json`) or a human-readable diagnostic summary.

import { analyzeBotFacts, loadTrace, renderBotFactsReport } from "@reactive-agents/trace";
import { resolveTracePath } from "../lib/resolve.js";

export interface BotFactsOpts {
  readonly json?: boolean;
}

export async function botFactsCommand(idOrPath: string, opts: BotFactsOpts = {}): Promise<void> {
  const trace = await loadTrace(await resolveTracePath(idOrPath));
  const summary = analyzeBotFacts(trace.events);
  console.log(opts.json ? JSON.stringify(summary, null, 2) : renderBotFactsReport(summary));
}
