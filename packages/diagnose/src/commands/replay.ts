// `rax diagnose replay <runId>` — pretty-print a trace as a structured timeline.
//
// Default view groups events by iteration, shows timing, signals key transitions
// (verifier rejections, harness signals, strategy switches). Use --raw to get
// per-event lines or --json for the full JSONL stream.

import { loadTrace, renderRunCost, runCost, traceStats, verdictRejected, type TraceEvent } from "@reactive-agents/trace";
import { resolveTracePath } from "../lib/resolve.js";
import { judgmentsFromLedgerEvent, type ApprovalJudgment } from "../lib/approval-judgments.js";
import {
  badge, bold, cyan, dim, fmtMs, gray, green, red, truncate, yellow, indent,
} from "../lib/format.js";

export interface ReplayOpts {
  readonly raw?: boolean;
  readonly json?: boolean;
  readonly only?: readonly string[]; // filter to these kinds
}

export async function replayCommand(idOrPath: string, opts: ReplayOpts = {}): Promise<void> {
  const path = await resolveTracePath(idOrPath);
  const trace = await loadTrace(path);
  const stats = traceStats(trace);

  if (opts.json) {
    for (const ev of trace.events) console.log(JSON.stringify(ev));
    return;
  }

  // ── Header ──
  console.log("");
  console.log(bold(`Trace ${trace.runId}`));
  console.log(dim(`  ${path}`));
  console.log("");

  // ── Stats line ──
  const statsParts = [
    `${trace.events.length} events`,
    `${stats.iterations} iter`,
    `${stats.toolCalls} tools`,
    `${stats.llmExchanges} llm`,
    stats.verifierRejections > 0
      ? red(`${stats.verifierRejections}/${stats.verifierVerdicts} verifier rejections`)
      : `${stats.verifierVerdicts} verifier verdicts`,
    stats.harnessSignalsInjected > 0
      ? yellow(`${stats.harnessSignalsInjected} harness signals`)
      : `${stats.harnessSignalsInjected} harness signals`,
    `${stats.totalTokens} tok`,
    `cost ${renderRunCost(runCost(trace.events))}`,
    fmtMs(stats.durationMs),
  ];
  console.log(`${dim("│")} ${statsParts.join(`  ${dim("·")}  `)}`);
  console.log("");

  // ── Raw mode: one event per line ──
  if (opts.raw) {
    for (const ev of trace.events) {
      if (opts.only && !opts.only.includes(ev.kind)) continue;
      console.log(formatEventLine(ev));
    }
    return;
  }

  // ── Grouped timeline by iteration ──
  const filtered = opts.only
    ? trace.events.filter((e) => opts.only!.includes(e.kind))
    : trace.events;

  let lastIter = -2;
  for (const ev of filtered) {
    if (ev.iter !== lastIter && ev.iter >= 0) {
      console.log(bold(`\n── iter ${ev.iter} ──`));
      lastIter = ev.iter;
    } else if (ev.iter < 0 && lastIter !== -2) {
      // separator after iteration body, before final events
      lastIter = -2;
      console.log("");
    }
    console.log(indent(formatEventLine(ev), 2));
  }
  console.log("");
}

/** One replay line for an `approval-judged` run-ledger fact (internal, exported for tests). */
export function formatApprovalJudgment(j: ApprovalJudgment): string {
  const color = j.decision === "approve" ? green : j.decision === "deny" ? red : yellow;
  const tier = j.model ? `${j.tier}/${j.model}` : j.tier;
  const conf = j.confidence !== undefined ? ` conf=${j.confidence.toFixed(2)}` : "";
  return `${badge("approval", color)} ${j.toolName} [${j.effect}] ${tier} ${color(j.decision)}${conf} ${fmtMs(j.latencyMs)} ${dim(truncate(j.rationale, 100))}`;
}

export function formatEventLine(ev: TraceEvent): string {
  const ts = dim(`[+${ev.seq}]`);
  switch (ev.kind) {
    case "run-started":
      return `${ts} ${badge("run-start", cyan)} task model=${ev.model} provider=${ev.provider}`;
    case "run-completed": {
      const status = ev.status === "success" ? green(ev.status) : red(ev.status);
      // Spend known at result time (debrief excluded; the billed total is the
      // later run-cost-finalized line). Unknown completeness on old traces.
      const cost = renderRunCost({ totalCostUsd: ev.totalCostUsd, complete: ev.costComplete, source: "run-completed" });
      return `${ts} ${badge("run-end", cyan)} ${status} tokens=${ev.totalTokens} cost=${cost} ${fmtMs(ev.durationMs)}`;
    }
    case "run-cost-finalized":
      return `${ts} ${badge("run-cost", cyan)} billed=${renderRunCost({ totalCostUsd: ev.totalCostUsd, complete: ev.costComplete, source: "run-cost-finalized" })}`;
    case "kernel-state-snapshot": {
      const stepStr = Object.entries(ev.stepsByType)
        .map(([k, n]) => `${k}=${n}`)
        .join(" ");
      const out = ev.outputLen > 0 ? ` out=${ev.outputLen}b` : "";
      return `${ts} ${badge("snapshot", gray)} status=${ev.status} steps=${ev.stepsCount} (${stepStr || "-"})${out} tools=[${ev.toolsUsed.join(",")}]`;
    }
    case "verifier-verdict": {
      const rejected = verdictRejected(ev);
      const ok = rejected ? red("✗") : ev.verified ? green("✓") : yellow("✓ (warnings)");
      return `${ts} ${badge("verifier", rejected ? red : green)} ${ok} ${ev.summary}`;
    }
    case "guard-fired":
      return `${ts} ${badge("guard", yellow)} ${ev.guard}=${ev.outcome} ${dim(ev.reason)}`;
    case "harness-signal-injected":
      return `${ts} ${badge("harness", yellow)} ${ev.signalKind} ${dim(`(${ev.origin})`)} ${truncate(ev.contentPreview, 100)}`;
    case "llm-exchange": {
      const tokens = ev.response.tokensIn !== undefined ? `in=${ev.response.tokensIn} out=${ev.response.tokensOut}` : "";
      const tools = ev.response.toolCalls?.length ? ` tools=[${ev.response.toolCalls.map((t) => t.name).join(",")}]` : "";
      return `${ts} ${badge("llm", cyan)} ${ev.requestKind} ${ev.model} ${tokens}${tools} ${fmtMs(ev.response.durationMs)}`;
    }
    case "tool-call-start":
      return `${ts} ${badge("tool", cyan)} → ${ev.toolName}`;
    case "tool-call-end":
      return `${ts} ${badge("tool", ev.ok ? green : red)} ← ${ev.toolName} ${ev.ok ? "ok" : "FAIL"} ${fmtMs(ev.durationMs)}${ev.error ? ` ${dim(ev.error)}` : ""}`;
    case "entropy-scored":
      return `${ts} ${badge("entropy", gray)} ${ev.composite.toFixed(2)}`;
    case "decision-evaluated":
      return `${ts} ${badge("decide", cyan)} ${ev.decisionType} conf=${ev.confidence.toFixed(2)} ${dim(ev.reason)}`;
    case "intervention-dispatched":
      return `${ts} ${badge("interv", cyan)} ${ev.decisionType} → ${ev.patchKind}`;
    case "intervention-suppressed":
      return `${ts} ${badge("interv", gray)} ${ev.decisionType} suppressed (${ev.reason})`;
    case "strategy-switched":
      return `${ts} ${badge("strategy", yellow)} ${ev.from} → ${ev.to} ${dim(ev.reason)}`;
    case "phase-enter":
    case "phase-exit":
      return `${ts} ${badge(ev.kind, gray)} ${ev.phase}${ev.durationMs !== undefined ? ` ${fmtMs(ev.durationMs)}` : ""}`;
    case "iteration-enter":
      return `${ts} ${badge(ev.kind, gray)}`;
    case "iteration-exit": {
      // Core ReasoningIterationProgress: one loop finished (the canonical loop count).
      const tools = ev.toolsThisStep?.length ? ` tools=[${ev.toolsThisStep.join(",")}]` : "";
      const of = ev.maxIterations !== undefined ? `/${ev.maxIterations}` : "";
      return `${ts} ${badge("loop", gray)} ${ev.iter}${of}${ev.strategy ? ` ${dim(ev.strategy)}` : ""}${tools}`;
    }
    case "structured-output-reported": {
      const r = ev.report;
      const how = r.outcome === "success" ? `layer=${r.layer ?? "?"}` : `failed ${r.failure?.kind ?? "?"}`;
      return `${ts} ${badge("structured", r.outcome === "success" ? green : red)} ${how} attempts=${r.attempts}${r.repairs.length ? ` repairs=[${r.repairs.join(",")}]` : ""}`;
    }
    case "state-patch-applied":
      return `${ts} ${badge("patch", gray)} ${ev.patchKind}`;
    case "message-appended":
      return `${ts} ${badge("msg", gray)} ${ev.role} (${ev.tokenCount} tok)`;
    case "tool-surface-resolved": {
      // Hidden/narrowed reasons are the diagnostic payload; visible list stays terse.
      const hidden = ev.reasons.filter((r) => !r.reason.startsWith("visible:"));
      const hiddenStr = hidden.length
        ? ` hidden=[${hidden.map((r) => `${r.tool}: ${r.reason}`).join("; ")}]`
        : "";
      return `${ts} ${badge("surface", cyan)} visible=[${ev.visible.join(",")}] callable=${ev.callable.length}/${ev.visible.length}${dim(hiddenStr)}`;
    }
    case "contract-compiled": {
      // The goal-compiler node: what DONE means for this run. Deliverables are
      // the load-bearing payload (the outstanding items the projector renders).
      const delivStr = ev.deliverables.length
        ? ` deliverables=[${ev.deliverables.map((d) => d.id).join(",")}]`
        : "";
      return `${ts} ${badge("contract", cyan)} horizon=${ev.horizon} requirements=${ev.requirements.length}${dim(delivStr)}`;
    }
    case "assessment": {
      // The perception node: where the run stands. Phase + pace band + the one
      // progress currency (evidenceDelta) are the load-bearing payload.
      const reqs = `req=${ev.requirementsSatisfied}/${ev.requirementsSatisfied + ev.requirementsOutstanding}`;
      const deliv = ev.deliverablesProduced + ev.deliverablesMissing > 0
        ? ` deliv=${ev.deliverablesProduced}/${ev.deliverablesProduced + ev.deliverablesMissing}`
        : "";
      return `${ts} ${badge("assess", cyan)} phase=${ev.phase} pace=${ev.band} Δ=${ev.evidenceDelta} ${reqs}${deliv}${dim(` burn=${ev.burnRatio.toFixed(2)}`)}`;
    }
    case "projection-rendered": {
      // The projection node (last DAG node): what the model actually saw. Dropped
      // refs are the load-bearing diagnostic (evidence pushed out of the window).
      const dropped = ev.droppedRefs.length ? ` dropped=[${ev.droppedRefs.join(",")}]` : "";
      return `${ts} ${badge("project", cyan)} sections=[${ev.sections.join(",")}] refs=${ev.refs.length} chars=${ev.chars}${dim(dropped)}`;
    }
    case "control-resolution": {
      // The action-selection node: competing proposals → ONE action. The proposal
      // set (source→action) is the load-bearing diagnostic (what was overruled).
      const proposed = ev.proposals.length
        ? ` in=[${ev.proposals.map((p) => `${p.source}:${p.action}`).join(",")}]`
        : "";
      return `${ts} ${badge("control", yellow)} → ${ev.action}${dim(proposed)} ${dim(ev.reason)}`;
    }
    case "bot-home-fact": {
      const color = ev.action === "rejected" ? red : cyan;
      const ver = ev.schemaVersion !== undefined ? ` v${ev.schemaVersion}` : "";
      const reason = ev.reason ? ` ${dim(ev.reason)}` : "";
      return `${ts} ${badge("bot-home", color)} ${ev.action} agent=${ev.agentId}${ver}${reason}`;
    }
    case "work-item-fact": {
      const transition = ev.fromStatus ? `${ev.fromStatus}→${ev.toStatus}` : ev.toStatus;
      const ver = ev.version !== undefined ? ` v${ev.version}` : "";
      const actor = ev.actor ? ` by=${ev.actor}` : "";
      const reason = ev.reason ? ` ${dim(ev.reason)}` : "";
      return `${ts} ${badge("work-item", cyan)} ${ev.workItemId}${ver} ${ev.action} ${transition}${actor}${reason}`;
    }
    case "wakeup-boundary-fact": {
      const color = ev.outcome === "rejected" || ev.outcome === "budgeted" ? red : ev.outcome === "deduped" ? yellow : green;
      const origin = ev.origin ? ` origin=${ev.origin}` : "";
      const sender = ev.senderId ? ` sender=${ev.senderId}` : "";
      const field = ev.field ? ` field=${ev.field}` : "";
      const reason = ev.reason ? ` ${dim(ev.reason)}` : "";
      return `${ts} ${badge("wakeup", color)} ${ev.outcome}${origin}${sender}${field}${reason}`;
    }
    case "decision-gate-fact": {
      const color = ev.decision === "denied" || ev.action === "expired" ? red : ev.action === "opened" ? yellow : green;
      const decision = ev.decision ? ` decision=${ev.decision}` : "";
      const reason = ev.reason ? ` ${dim(ev.reason)}` : "";
      return `${ts} ${badge("gate", color)} ${ev.gateKind}:${ev.action} gate=${ev.gateId} workItem=${ev.workItemId}${decision}${reason}`;
    }
    case "wait-service-fact": {
      const color = ev.action === "expired" ? red : ev.action === "cancelled" || ev.action === "deduped" ? yellow : cyan;
      const target = ev.eventName ? ` event=${ev.eventName}` : "";
      const deadline = ev.deadlineAt !== undefined ? ` deadline=${ev.deadlineAt}` : "";
      const reason = ev.reason ? ` ${dim(ev.reason)}` : "";
      return `${ts} ${badge("wait", color)} ${ev.action} wait=${ev.waitId}${target}${deadline}${reason}`;
    }
    case "ledger-entry": {
      const judged = judgmentsFromLedgerEvent(ev);
      if (judged.length === 0) return `${ts} ${dim(ev.kind)}`;
      return judged.map((j) => `${ts} ${formatApprovalJudgment(j)}`).join("\n");
    }
    default: {
      // Exhaustiveness via cast — keeps the switch open to future kinds.
      const e = ev as { kind: string };
      return `${ts} ${dim(e.kind)}`;
    }
  }
}
