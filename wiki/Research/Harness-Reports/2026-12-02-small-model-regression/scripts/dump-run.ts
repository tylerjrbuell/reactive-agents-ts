/**
 * dump-run.ts: compact per-run timeline from the Cortex event store (read-only).
 *
 * Usage: bun dump-run.ts <db> <runId> [--full]
 * Prints one line per model call (iteration), tool call, guard/harness signal,
 * verifier verdict and the terminal event. Used by the 2026-12-02 small-model
 * regression report to classify the loop shape of each run.
 */
import { Database } from "bun:sqlite";

const [dbPath, runId, flag] = process.argv.slice(2);
if (!dbPath || !runId) {
  console.error("usage: bun dump-run.ts <db> <runId> [--full]");
  process.exit(2);
}
const full = flag === "--full";
const db = new Database(dbPath, { readonly: true });
const rows = db
  .query<{ seq: number; type: string; payload: string }, [string]>(
    "select seq, type, payload from cortex_events where run_id = ? order by seq",
  )
  .all(runId);

const clip = (s: unknown, n: number): string => {
  const t = typeof s === "string" ? s : JSON.stringify(s);
  if (t === undefined) return "";
  const one = t.replace(/\s+/g, " ");
  return one.length > n ? `${one.slice(0, n)}…(${one.length})` : one;
};

const quietGuards = new Set(["capability-resolved", "profile-overrides-applied", "calibration-effect"]);

for (const r of rows) {
  const p = JSON.parse(r.payload) as Record<string, unknown>;
  switch (r.type) {
    case "AgentStarted": {
      const cfg = p.config as Record<string, unknown> | undefined;
      const b = (cfg?.builder ?? {}) as Record<string, unknown>;
      console.log(`#${r.seq} START model=${String(p.model)} origin=${String(p.origin)} strategy=${String(b.strategy)} maxIt=${String(b.maxIterations)} task=${clip(p.task, 200)}`);
      console.log(`   tools=${clip((b.tools as Record<string, unknown> | undefined)?.allowedNames, 300)} disclosure=${clip(cfg?.disclosure, 200)}`);
      console.log(`   version=${clip((cfg as Record<string, unknown> | undefined)?.version ?? (cfg as Record<string, unknown> | undefined)?.frameworkVersion ?? "?", 60)}`);
      break;
    }
    case "LLMExchangeEmitted": {
      const msgs = (p.messages as Array<Record<string, unknown>>) ?? [];
      const resp = (p.response ?? p.output ?? p.content) as unknown;
      const tc = (p.toolCalls ?? (p.response as Record<string, unknown> | undefined)?.toolCalls) as unknown;
      const usage = (p.usage ?? p.tokens) as unknown;
      console.log(`#${r.seq} LLM it=${String(p.iteration)} purpose=${String(p.purpose)} msgs=${msgs.length} sysChars=${String((p.systemPrompt as string | undefined)?.length)} tools=[${clip(p.toolSchemaNames, 160)}] usage=${clip(usage, 120)}`);
      if (full) {
        const last = msgs[msgs.length - 1];
        console.log(`     lastMsg(${String(last?.role)})=${clip(last?.content, 400)}`);
      }
      console.log(`     resp=${clip(resp, full ? 600 : 220)} tc=${clip(tc, 300)}`);
      break;
    }
    case "ToolCallStarted":
      console.log(`#${r.seq} TOOL> it=${String(p.iteration)} ${String(p.toolName)} ${clip(p.args, 200)}`);
      break;
    case "ToolCallCompleted":
      console.log(`#${r.seq} TOOL< ${String(p.toolName)} ok=${String(p.success)} ${clip(p.result ?? p.error, full ? 500 : 200)}`);
      break;
    case "GuardFiredEmitted":
      if (!quietGuards.has(String(p.guard)) || full)
        console.log(`#${r.seq} GUARD it=${String(p.iteration)} ${String(p.guard)}:${String(p.outcome)} ${clip(p.reason, 220)}`);
      break;
    case "HarnessSignalInjectedEmitted":
      console.log(`#${r.seq} SIGNAL it=${String(p.iteration)} ${String(p.signalKind)}/${String(p.origin)} ${clip(p.contentPreview, 220)}`);
      break;
    case "VerifierVerdictEmitted":
      console.log(`#${r.seq} VERDICT action=${String(p.action)} verified=${String(p.verified)} ${clip(p.summary, 200)}`);
      break;
    case "ContextPressure":
      if (full) console.log(`#${r.seq} PRESSURE ${String(p.tokensUsed)}/${String(p.tokensAvailable)} ${String(p.level)}`);
      break;
    case "PlanRecorded":
    case "PlanStepStatusChanged":
    case "InterventionDispatched":
      console.log(`#${r.seq} ${r.type} ${clip(p, 260)}`);
      break;
    case "AgentCompleted":
      console.log(`#${r.seq} END success=${String(p.success)} it=${String(p.totalIterations)} tok=${String(p.totalTokens)} term=${String(p.terminationReason)} err=${clip(p.error, 160)} out=${clip(p.output, 200)}`);
      break;
    case "ChatTurn":
      console.log(`#${r.seq} CHATTURN ${clip(p, 300)}`);
      break;
    default:
      break;
  }
}
